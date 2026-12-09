#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <appmodel.h>
#include <sddl.h>
#include <shobjidl.h>
#include <cstdio>
#include <cwchar>
#include <memory>
#include <string>
#include <vector>

namespace {
using Handle = std::unique_ptr<void, decltype(&CloseHandle)>;

bool verifyProcess(HANDLE process, const wchar_t* package, const wchar_t* exe, const wchar_t* sid) {
    wchar_t fullName[PACKAGE_FULL_NAME_MAX_LENGTH + 1];
    UINT32 length = ARRAYSIZE(fullName);
    const LONG packageResult = GetPackageFullName(process, &length, fullName);
    wchar_t image[32768];
    DWORD imageLength = ARRAYSIZE(image);
    if (packageResult != ERROR_SUCCESS || std::wcscmp(fullName, package) != 0 ||
        !QueryFullProcessImageNameW(process, 0, image, &imageLength) ||
        CompareStringOrdinal(image, -1, exe, -1, TRUE) != CSTR_EQUAL) {
        std::fwprintf(stderr, L"Activated process identity mismatch, package_query=%ld\n", packageResult);
        return false;
    }

    HANDLE rawToken = nullptr;
    if (!OpenProcessToken(process, TOKEN_QUERY, &rawToken)) return false;
    const Handle token(rawToken, CloseHandle);
    DWORD bytes = 0;
    GetTokenInformation(token.get(), TokenUser, nullptr, 0, &bytes);
    if (!bytes) return false;
    std::vector<BYTE> user(bytes);
    LPWSTR actualSid = nullptr;
    TOKEN_ELEVATION elevation{};
    if (!GetTokenInformation(token.get(), TokenElevation, &elevation, sizeof(elevation), &bytes) ||
        !GetTokenInformation(token.get(), TokenUser, user.data(), static_cast<DWORD>(user.size()), &bytes) ||
        !ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(user.data())->User.Sid, &actualSid)) return false;
    const bool sameUser = std::wcscmp(actualSid, sid) == 0;
    std::wprintf(L"MSIX_RUNTIME_APP_TOKEN sid=%ls elevated=%lu\n", actualSid, elevation.TokenIsElevated);
    LocalFree(actualSid);
    return sameUser;
}

Handle createAuthorityPipe(const wchar_t* sid, std::wstring& name) {
    HANDLE rawToken = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &rawToken)) return {nullptr, CloseHandle};
    const Handle token(rawToken, CloseHandle);
    DWORD bytes = 0;
    GetTokenInformation(token.get(), TokenUser, nullptr, 0, &bytes);
    if (!bytes) return {nullptr, CloseHandle};
    std::vector<BYTE> user(bytes);
    LPWSTR rawSid = nullptr;
    if (!GetTokenInformation(token.get(), TokenUser, user.data(), bytes, &bytes) ||
        !ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(user.data())->User.Sid, &rawSid)) {
        return {nullptr, CloseHandle};
    }
    const std::unique_ptr<wchar_t, decltype(&LocalFree)> currentSid(rawSid, LocalFree);
    if (std::wcscmp(currentSid.get(), sid) != 0) return {nullptr, CloseHandle};

    GUID id{};
    wchar_t guid[39];
    if (FAILED(CoCreateGuid(&id)) || StringFromGUID2(id, guid, ARRAYSIZE(guid)) != ARRAYSIZE(guid)) {
        return {nullptr, CloseHandle};
    }
    name = std::wstring(L"\\\\.\\pipe\\Xpotato-Hub-CI-Authority-") + guid;
    const std::wstring sddl = std::wstring(L"D:P(A;;GA;;;") + currentSid.get() + L")";
    PSECURITY_DESCRIPTOR rawDescriptor = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1,
                                                               &rawDescriptor, nullptr)) {
        return {nullptr, CloseHandle};
    }
    const std::unique_ptr<void, decltype(&LocalFree)> descriptor(rawDescriptor, LocalFree);
    SECURITY_ATTRIBUTES security{sizeof(security), descriptor.get(), FALSE};
    HANDLE pipe = CreateNamedPipeW(name.c_str(),
        PIPE_ACCESS_OUTBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
        PIPE_TYPE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS, 1, 16, 0, 0, &security);
    return {pipe == INVALID_HANDLE_VALUE ? nullptr : pipe, CloseHandle};
}

bool finishPipeIo(HANDLE pipe, OVERLAPPED& io, DWORD& bytes) {
    if (GetOverlappedResultEx(pipe, &io, &bytes, 5000, FALSE)) return true;
    CancelIoEx(pipe, &io);
    GetOverlappedResult(pipe, &io, &bytes, TRUE);
    return false;
}

bool connectAuthority(HANDLE pipe) {
    const Handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr), CloseHandle);
    if (!event) return false;
    OVERLAPPED io{};
    io.hEvent = event.get();
    if (ConnectNamedPipe(pipe, &io)) return true;
    const DWORD error = GetLastError();
    DWORD bytes = 0;
    return error == ERROR_PIPE_CONNECTED ||
        (error == ERROR_IO_PENDING && finishPipeIo(pipe, io, bytes));
}

bool releaseAuthority(HANDLE pipe) {
    const Handle event(CreateEventW(nullptr, TRUE, FALSE, nullptr), CloseHandle);
    if (!event) return false;
    OVERLAPPED io{};
    io.hEvent = event.get();
    constexpr char release = 'R';
    DWORD bytes = 0;
    if (!WriteFile(pipe, &release, sizeof(release), &bytes, &io) &&
        (GetLastError() != ERROR_IO_PENDING || !finishPipeIo(pipe, io, bytes))) return false;
    return bytes == sizeof(release);
}

int activate(wchar_t** argv, bool authority) {
    const bool hub = std::wcscmp(argv[6], L"-") != 0;
    const Handle stop(hub ? OpenEventW(SYNCHRONIZE, FALSE, argv[6]) : nullptr, CloseHandle);
    if (hub && !stop) return 1;

    if (authority && hub) return 1;
    std::wstring pipeName;
    const Handle pipe = authority ? createAuthorityPipe(argv[5], pipeName) : Handle(nullptr, CloseHandle);
    if (authority && !pipe) {
        std::fwprintf(stderr, L"Could not create the CI authority rendezvous\n");
        return 1;
    }
    std::wstring arguments(argv[2]);
    if (authority) arguments = L"--ci-authority-rendezvous=" + pipeName + L" " + arguments;

    IApplicationActivationManager* rawManager = nullptr;
    HRESULT result = CoCreateInstance(CLSID_ApplicationActivationManager, nullptr, CLSCTX_LOCAL_SERVER,
                                      IID_PPV_ARGS(&rawManager));
    if (FAILED(result)) {
        std::fwprintf(stderr, L"CoCreateInstance HRESULT=0x%08lX\n", static_cast<unsigned long>(result));
        return 1;
    }
    const auto release = [](IApplicationActivationManager* manager) { manager->Release(); };
    const std::unique_ptr<IApplicationActivationManager, decltype(release)> manager(rawManager, release);
    DWORD pid = 0;
    result = manager->ActivateApplication(argv[1], arguments.c_str(), AO_NOERRORUI, &pid);
    std::wprintf(L"MSIX_RUNTIME_ACTIVATION aumid=%ls HRESULT=0x%08lX pid=%lu\n",
                 argv[1], static_cast<unsigned long>(result), pid);
    std::fflush(stdout);
    if (result != S_OK || !pid) return 1;

    if (authority) {
        ULONG clientPid = 0;
        if (!connectAuthority(pipe.get()) ||
            !GetNamedPipeClientProcessId(pipe.get(), &clientPid) || clientPid != pid) {
            std::fwprintf(stderr, L"CI authority rendezvous failed pid=%lu client_pid=%lu\n", pid, clientPid);
            return 1;
        }
    }

    const Handle process(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION |
                                     PROCESS_TERMINATE, FALSE, pid), CloseHandle);
    if (!process) {
        std::fwprintf(stderr, L"OpenProcess failed for activated process pid=%lu error=%lu\n", pid, GetLastError());
        return 1;
    }
    if (!verifyProcess(process.get(), argv[3], argv[4], argv[5])) {
        std::fwprintf(stderr, L"verifyProcess failed for activated process pid=%lu\n", pid);
        return 1;
    }
    if (authority) {
        if (!releaseAuthority(pipe.get())) {
            std::fwprintf(stderr, L"Could not release the CI authority rendezvous pid=%lu\n", pid);
            return 1;
        }
        std::wprintf(L"MSIX_RUNTIME_AUTHORITY_RENDEZVOUS pid=%lu\n", pid);
    }
    if (hub) {
        FILE* receipt = nullptr;
        const bool opened = _wfopen_s(&receipt, argv[7], L"w") == 0;
        bool recorded = false;
        if (opened) {
            recorded = std::fprintf(receipt, "%lu\n", pid) > 0;
            recorded = std::fclose(receipt) == 0 && recorded;
        }
        HANDLE events[] = { process.get(), stop.get() };
        const DWORD wait = recorded ? WaitForMultipleObjects(ARRAYSIZE(events), events, FALSE, 25000) : WAIT_FAILED;
        if (wait != WAIT_OBJECT_0) {
            // HubBoot owns the Node child in a kill-on-close job.
            if (!TerminateProcess(process.get(), 0) || WaitForSingleObject(process.get(), 5000) != WAIT_OBJECT_0) {
                std::fwprintf(stderr, L"Could not stop HubBoot pid=%lu error=%lu\n", pid, GetLastError());
                return 1;
            }
            return wait == WAIT_OBJECT_0 + 1 ? 0 : 1;
        }
    } else if (WaitForSingleObject(process.get(), 12000) != WAIT_OBJECT_0) {
        std::fwprintf(stderr, L"One-shot activation did not exit within 12 seconds pid=%lu\n", pid);
        if (TerminateProcess(process.get(), 1)) WaitForSingleObject(process.get(), 2500);
        return 1;
    }
    DWORD exitCode = 0;
    if (!GetExitCodeProcess(process.get(), &exitCode)) return 1;
    std::wprintf(L"MSIX_RUNTIME_APP_EXIT pid=%lu exit=%lu\n", pid, exitCode);
    // Return the installed executable's exit code for one-shot smoke invocations.
    return !hub && exitCode <= 255 ? static_cast<int>(exitCode) : 1;
}
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 8 && argc != 9) return 1;
    const bool authority = argc == 9;
    if (authority && std::wcscmp(argv[8], L"--ci-authority-rendezvous") != 0) return 1;
    const HRESULT result = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(result)) {
        std::fwprintf(stderr, L"CoInitializeEx HRESULT=0x%08lX\n", static_cast<unsigned long>(result));
        return 1;
    }
    const int status = activate(argv, authority);
    CoUninitialize();
    return status;
}
