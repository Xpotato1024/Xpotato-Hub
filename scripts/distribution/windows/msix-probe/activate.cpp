#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <appmodel.h>
#include <shobjidl.h>
#include <cstdio>
#include <cwchar>
#include <memory>
#include <string>
#include <vector>

using Handle = std::unique_ptr<void, decltype(&CloseHandle)>;

static void ReportToken(const wchar_t* stage, HANDLE process) {
    HANDLE rawToken = nullptr;
    if (!OpenProcessToken(process, TOKEN_QUERY, &rawToken)) {
        std::wprintf(L"%ls=UNVERIFIED open_token_error=%lu\n", stage, GetLastError());
        return;
    }
    const Handle token(rawToken, CloseHandle);
    TOKEN_ELEVATION elevation{};
    TOKEN_ELEVATION_TYPE type{};
    DWORD size = 0;
    if (!GetTokenInformation(token.get(), TokenElevation, &elevation, sizeof(elevation), &size) ||
        !GetTokenInformation(token.get(), TokenElevationType, &type, sizeof(type), &size)) {
        std::wprintf(L"%ls=UNVERIFIED elevation_query_error=%lu\n", stage, GetLastError());
        return;
    }

    size = 0;
    GetTokenInformation(token.get(), TokenGroups, nullptr, 0, &size);
    std::vector<BYTE> groups(size);
    BYTE adminSid[SECURITY_MAX_SID_SIZE];
    DWORD sidSize = sizeof(adminSid);
    if (!GetTokenInformation(token.get(), TokenGroups, groups.data(), size, &size) ||
        !CreateWellKnownSid(WinBuiltinAdministratorsSid, nullptr, adminSid, &sidSize)) {
        std::wprintf(L"%ls=UNVERIFIED group_query_error=%lu\n", stage, GetLastError());
        return;
    }
    const auto* tokenGroups = reinterpret_cast<const TOKEN_GROUPS*>(groups.data());
    bool adminGroup = false;
    for (DWORD i = 0; i < tokenGroups->GroupCount; ++i) {
        // Include deny-only membership from filtered administrator tokens.
        if (EqualSid(tokenGroups->Groups[i].Sid, adminSid)) {
            adminGroup = true;
            break;
        }
    }
    const bool standard = !elevation.TokenIsElevated && type == TokenElevationTypeDefault && !adminGroup;
    std::wprintf(L"%ls=%ls elevated=%lu elevation_type=%d administrators_sid=%d\n", stage,
                 standard ? L"STANDARD" : L"UNVERIFIED", elevation.TokenIsElevated, type, adminGroup);
}

static int Activate(const wchar_t* aumid, const wchar_t* package, const wchar_t* eventName) {
    const Handle ready(CreateEventW(nullptr, TRUE, FALSE, eventName), CloseHandle);
    const DWORD eventError = GetLastError();
    if (!ready || eventError == ERROR_ALREADY_EXISTS) {
        std::fwprintf(stderr, L"CreateEventW error=%lu\n", eventError);
        return 1;
    }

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
    result = manager->ActivateApplication(aumid, eventName, AO_NOERRORUI, &pid);
    std::wprintf(L"MSIX_ACTIVATION_CALL HRESULT=0x%08lX pid=%lu\n", static_cast<unsigned long>(result), pid);
    if (result != S_OK || !pid) {
        return 1;
    }

    const Handle hub(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid), CloseHandle);
    if (!hub) {
        std::fwprintf(stderr, L"OpenProcess pid=%lu error=%lu\n", pid, GetLastError());
        return 1;
    }
    wchar_t actualPackage[PACKAGE_FULL_NAME_MAX_LENGTH + 1];
    UINT32 size = ARRAYSIZE(actualPackage);
    const LONG packageResult = GetPackageFullName(hub.get(), &size, actualPackage);
    ReportToken(L"MSIX_HUB_TOKEN", hub.get());
    if (!SetEvent(ready.get())) {
        std::fwprintf(stderr, L"SetEvent error=%lu\n", GetLastError());
        return 1;
    }
    const DWORD wait = WaitForSingleObject(hub.get(), 20000);
    if (wait != WAIT_OBJECT_0) {
        std::fwprintf(stderr, L"Hub wait=%lu error=%lu\n", wait, wait == WAIT_FAILED ? GetLastError() : 0UL);
        return 1;
    }
    DWORD exitCode = 0;
    if (!GetExitCodeProcess(hub.get(), &exitCode)) {
        std::fwprintf(stderr, L"GetExitCodeProcess error=%lu\n", GetLastError());
        return 1;
    }
    std::wprintf(L"MSIX_HUB_EXIT pid=%lu exit=%lu (0x%08lX)\n", pid, exitCode, exitCode);
    if (packageResult != ERROR_SUCCESS || std::wstring(actualPackage) != package) {
        std::fwprintf(stderr, L"Unexpected activated package pid=%lu query_result=%ld\n", pid, packageResult);
        return 1;
    }
    return exitCode == 0 ? 0 : 1;
}

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && std::wstring(argv[1]) == L"--token") {
        ReportToken(L"MSIX_INSTALL_TOKEN", GetCurrentProcess());
        return 0;
    }
    if (argc != 4) {
        return 1;
    }
    const HRESULT result = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(result)) {
        std::fwprintf(stderr, L"CoInitializeEx HRESULT=0x%08lX\n", static_cast<unsigned long>(result));
        return 1;
    }
    const int status = Activate(argv[1], argv[2], argv[3]);
    CoUninitialize();
    return status;
}
