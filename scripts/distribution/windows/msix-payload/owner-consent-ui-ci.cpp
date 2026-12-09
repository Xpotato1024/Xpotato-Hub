#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <appmodel.h>
#include <appxpackaging.h>
#include <sddl.h>
#include <shlwapi.h>
#include <shobjidl.h>
#include <wrl/client.h>
#include <wtsapi32.h>
#include <cstdio>
#include <cwchar>
#include <memory>
#include <regex>
#include <string>
#include <vector>

#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "shlwapi.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "uuid.lib")
#pragma comment(lib, "wtsapi32.lib")

namespace {
using Microsoft::WRL::ComPtr;
using Handle = std::unique_ptr<void, decltype(&CloseHandle)>;
constexpr wchar_t dialogTitle[] = L"Xpotato Hub Owner Setup";

struct ManifestString {
    PWSTR value = nullptr;
    ~ManifestString() { CoTaskMemFree(value); }
};

int fail(const wchar_t* reason) {
    std::fwprintf(stderr, L"Owner consent CI: %ls\n", reason);
    return 1;
}

bool equals(const wchar_t* left, const wchar_t* right) {
    return left && right && std::wcscmp(left, right) == 0;
}

bool envIs(const wchar_t* name, const wchar_t* expected) {
    wchar_t value[32]{};
    const DWORD length = GetEnvironmentVariableW(name, value, ARRAYSIZE(value));
    return length && length < ARRAYSIZE(value) && equals(value, expected);
}

bool objectNamed(HANDLE object, const wchar_t* expected) {
    wchar_t name[64]{};
    return object && GetUserObjectInformationW(object, UOI_NAME, name, sizeof(name), nullptr) &&
        equals(name, expected);
}

bool interactiveDefaultDesktop() {
    if (!objectNamed(GetProcessWindowStation(), L"WinSta0") ||
        !objectNamed(GetThreadDesktop(GetCurrentThreadId()), L"Default")) return false;
    LPWSTR state = nullptr;
    DWORD bytes = 0;
    if (!WTSQuerySessionInformationW(WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION,
            WTSConnectState, &state, &bytes)) return false;
    const bool active = state && bytes >= sizeof(WTS_CONNECTSTATE_CLASS) &&
        *reinterpret_cast<const WTS_CONNECTSTATE_CLASS*>(state) == WTSActive;
    WTSFreeMemory(state);
    if (!active) return false;
    const HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
    if (!input) return false;
    const bool isDefault = objectNamed(input, L"Default");
    CloseDesktop(input);
    return isDefault;
}

bool sameUser(HANDLE process, PSID expected) {
    HANDLE rawToken = nullptr;
    if (!OpenProcessToken(process, TOKEN_QUERY, &rawToken)) return false;
    const Handle token(rawToken, CloseHandle);
    DWORD bytes = 0;
    GetTokenInformation(token.get(), TokenUser, nullptr, 0, &bytes);
    if (!bytes) return false;
    std::vector<BYTE> user(bytes);
    return GetTokenInformation(token.get(), TokenUser, user.data(), bytes, &bytes) &&
        EqualSid(reinterpret_cast<const TOKEN_USER*>(user.data())->User.Sid, expected);
}

bool samePath(const wchar_t* actual, const wchar_t* expected) {
    return CompareStringOrdinal(actual, -1, expected, -1, TRUE) == CSTR_EQUAL;
}

bool fixtureManifest(const wchar_t* package, const wchar_t* exe, const std::wstring& aumid) {
    wchar_t root[32768];
    UINT32 length = ARRAYSIZE(root);
    if (GetPackagePathByFullName(package, &length, root) != ERROR_SUCCESS) return false;
    const std::wstring directory = std::wstring(root) + L"\\";
    const std::wstring image = directory + L"HubBoot.exe";
    if (!samePath(image.c_str(), exe) || GetFileAttributesW(image.c_str()) == INVALID_FILE_ATTRIBUTES) {
        return false;
    }

    ComPtr<IStream> stream;
    if (FAILED(SHCreateStreamOnFileEx((directory + L"AppxManifest.xml").c_str(),
            STGM_READ | STGM_SHARE_DENY_WRITE, 0, FALSE, nullptr, stream.GetAddressOf()))) return false;
    ComPtr<IAppxFactory> factory;
    if (FAILED(CoCreateInstance(__uuidof(AppxFactory), nullptr, CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(factory.GetAddressOf())))) return false;
    ComPtr<IAppxManifestReader> manifest;
    ComPtr<IAppxManifestPackageId> identity;
    ManifestString fullName;
    ManifestString publisher;
    const std::wregex ciPublisher(
        LR"(CN=Xpotato Owner Consent CI-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})");
    if (FAILED(factory->CreateManifestReader(stream.Get(), manifest.GetAddressOf())) ||
        FAILED(manifest->GetPackageId(identity.GetAddressOf())) ||
        FAILED(identity->GetPackageFullName(&fullName.value)) || !equals(fullName.value, package) ||
        FAILED(identity->GetPublisher(&publisher.value)) || !publisher.value ||
        !std::regex_match(publisher.value, ciPublisher)) return false;

    ComPtr<IAppxManifestApplicationsEnumerator> applications;
    ComPtr<IAppxManifestApplication> application;
    BOOL hasCurrent = FALSE;
    ManifestString appId;
    ManifestString executable;
    return SUCCEEDED(manifest->GetApplications(applications.GetAddressOf())) &&
        SUCCEEDED(applications->GetHasCurrent(&hasCurrent)) && hasCurrent &&
        SUCCEEDED(applications->GetCurrent(application.GetAddressOf())) &&
        SUCCEEDED(application->GetAppUserModelId(&appId.value)) && equals(appId.value, aumid.c_str()) &&
        SUCCEEDED(application->GetStringValue(L"Executable", &executable.value)) &&
        equals(executable.value, L"HubBoot.exe") &&
        SUCCEEDED(applications->MoveNext(&hasCurrent)) && !hasCurrent;
}

bool verifyProcess(HANDLE process, DWORD pid, const wchar_t* package, const wchar_t* exe,
                   PSID sid, const wchar_t* aumid) {
    wchar_t fullName[PACKAGE_FULL_NAME_MAX_LENGTH + 1];
    UINT32 packageLength = ARRAYSIZE(fullName);
    wchar_t image[32768];
    DWORD imageLength = ARRAYSIZE(image);
    wchar_t appId[APPLICATION_USER_MODEL_ID_MAX_LENGTH + 1];
    UINT32 appLength = ARRAYSIZE(appId);
    return GetProcessId(process) == pid &&
        GetPackageFullName(process, &packageLength, fullName) == ERROR_SUCCESS && equals(fullName, package) &&
        QueryFullProcessImageNameW(process, 0, image, &imageLength) && samePath(image, exe) &&
        GetApplicationUserModelId(process, &appLength, appId) == ERROR_SUCCESS && equals(appId, aumid) &&
        sameUser(process, sid);
}

bool windowClass(HWND window, const wchar_t* expected) {
    wchar_t name[32]{};
    return GetClassNameW(window, name, ARRAYSIZE(name)) && equals(name, expected);
}

bool isDialog(HWND dialog, DWORD pid) {
    DWORD ownerPid = 0;
    wchar_t title[64]{};
    return dialog && GetWindowThreadProcessId(dialog, &ownerPid) && ownerPid == pid &&
        windowClass(dialog, L"#32770") && GetWindowTextW(dialog, title, ARRAYSIZE(title)) &&
        equals(title, dialogTitle);
}

bool isOwnedVisibleDialog(HWND dialog, DWORD pid) {
    return isDialog(dialog, pid) && GetAncestor(dialog, GA_ROOT) == dialog &&
        !GetWindow(dialog, GW_OWNER) && IsWindowVisible(dialog) && IsWindowEnabled(dialog);
}

struct FixtureWindows {
    DWORD pid;
    unsigned matched = 0;
    unsigned visible = 0;
    HWND visibleDialog = nullptr;
};

BOOL CALLBACK countFixtureWindows(HWND window, LPARAM context) {
    auto& windows = *reinterpret_cast<FixtureWindows*>(context);
    if (!isDialog(window, windows.pid)) return TRUE;
    if (windows.matched < 2) ++windows.matched;
    if (IsWindowVisible(window)) {
        if (windows.visible < 2) ++windows.visible;
        windows.visibleDialog = windows.visible == 1 ? window : nullptr;
    }
    return TRUE;
}

bool validButton(HWND button, HWND dialog, DWORD pid, int id) {
    DWORD buttonPid = 0;
    const DWORD thread = GetWindowThreadProcessId(button, &buttonPid);
    return thread && buttonPid == pid && thread == GetWindowThreadProcessId(dialog, nullptr) &&
        GetParent(button) == dialog && GetDlgCtrlID(button) == id &&
        windowClass(button, L"Button") && IsWindowVisible(button) && IsWindowEnabled(button);
}

int exercise(HANDLE process, DWORD pid, int buttonId, const wchar_t* package,
             const wchar_t* exe, PSID sid, const wchar_t* aumid) {
    const auto verifiedIdentity = [&] {
        DWORD fixtureSession = 0;
        DWORD callerSession = 0;
        return ProcessIdToSessionId(pid, &fixtureSession) &&
            ProcessIdToSessionId(GetCurrentProcessId(), &callerSession) &&
            fixtureSession == callerSession && verifyProcess(process, pid, package, exe, sid, aumid);
    };
    FixtureWindows windows{pid};
    bool foregroundAttempted = false;
    bool foregroundAccepted = false;
    const ULONGLONG start = GetTickCount64();
    while (GetTickCount64() - start < 10000) {
        if (!interactiveDefaultDesktop()) return fail(L"foreground input desktop is unavailable or changed");
        if (WaitForSingleObject(process, 0) != WAIT_TIMEOUT) return fail(L"fixture stopped before the click");
        windows = FixtureWindows{pid};
        if (!EnumWindows(countFixtureWindows, reinterpret_cast<LPARAM>(&windows))) return fail(L"fixture window enumeration failed");
        const HWND dialog = windows.visible == 1 ? windows.visibleDialog : nullptr;
        if (dialog && !foregroundAttempted && GetForegroundWindow() != dialog) {
            if (!verifiedIdentity() || !interactiveDefaultDesktop() ||
                WaitForSingleObject(process, 0) != WAIT_TIMEOUT || !isOwnedVisibleDialog(dialog, pid)) {
                return fail(L"fixture identity, desktop, or dialog changed before foreground request");
            }
            if (GetTickCount64() - start >= 10000) break;
            if (GetForegroundWindow() != dialog) {
                foregroundAttempted = true;
                foregroundAccepted = SetForegroundWindow(dialog) != FALSE;
            }
        }
        if (dialog && GetForegroundWindow() == dialog) {
            const HWND button = GetDlgItem(dialog, buttonId);
            if (!isOwnedVisibleDialog(dialog, pid) || !button ||
                !validButton(button, dialog, pid, buttonId)) {
                return fail(L"fixture dialog or button ownership, visibility, or enabled state mismatch");
            }
            if (!verifiedIdentity() || !interactiveDefaultDesktop() ||
                WaitForSingleObject(process, 0) != WAIT_TIMEOUT || !isOwnedVisibleDialog(dialog, pid) ||
                GetDlgItem(dialog, buttonId) != button || !validButton(button, dialog, pid, buttonId) ||
                GetForegroundWindow() != dialog) {
                return fail(L"fixture dialog changed before the click");
            }
            if (GetTickCount64() - start >= 10000) break;
            DWORD_PTR ignored = 0;
            if (!SendMessageTimeoutW(button, BM_CLICK, 0, 0, SMTO_ABORTIFHUNG | SMTO_BLOCK, 1000, &ignored)) {
                return fail(L"fixture button click failed or timed out");
            }
            DWORD code = 0;
            if (WaitForSingleObject(process, 3000) != WAIT_OBJECT_0 || !GetExitCodeProcess(process, &code)) {
                return fail(L"fixture exit was not observed");
            }
            std::wprintf(L"MSIX_OWNER_CONSENT_EXIT pid=%lu exit=%lu\n", pid, code);
            const DWORD expected = buttonId == IDOK ? 0 : 19;
            return code == expected ? static_cast<int>(code) : fail(L"unexpected fixture exit status");
        }
        Sleep(25);
    }
    std::fwprintf(stderr,
        L"Owner consent CI: fixture windows (counts capped at 2) matched=%u visible=%u focus_attempted=%d focus_returned_true=%d\n",
        windows.matched, windows.visible, foregroundAttempted, foregroundAccepted);
    if (!windows.matched) return fail(L"no verified fixture dialog present at deadline");
    if (!windows.visible) return fail(L"verified fixture dialog was hidden at deadline");
    if (windows.visible > 1) return fail(L"multiple verified fixture dialogs were visible at deadline");
    if (GetForegroundWindow() != windows.visibleDialog) {
        return fail(L"verified fixture dialog was visible without foreground at deadline");
    }
    return fail(L"deadline expired before the verified foreground fixture could be clicked");
}

int activate(const wchar_t* package, const wchar_t* exe, PSID sid, int buttonId) {
    constexpr wchar_t prefix[] = L"Xpotato.HubRunner.Runtime_";
    constexpr wchar_t fullNamePrefix[] = L"Xpotato.HubRunner.Runtime_1.0.0.0_x64__";
    if (std::wcsncmp(package, fullNamePrefix, ARRAYSIZE(fullNamePrefix) - 1) != 0 ||
        std::wcslen(package) != ARRAYSIZE(fullNamePrefix) - 1 + 13) return fail(L"fixture package name mismatch");
    wchar_t family[PACKAGE_FAMILY_NAME_MAX_LENGTH + 1];
    UINT32 length = ARRAYSIZE(family);
    if (PackageFamilyNameFromFullName(package, &length, family) != ERROR_SUCCESS ||
        std::wcsncmp(family, prefix, ARRAYSIZE(prefix) - 1) != 0) return fail(L"fixture package family mismatch");
    const std::wstring aumid = std::wstring(family) + L"!OwnerConsent";
    if (!fixtureManifest(package, exe, aumid)) return fail(L"installed fixture manifest or path mismatch");
    ComPtr<IApplicationActivationManager> manager;
    if (FAILED(CoCreateInstance(CLSID_ApplicationActivationManager, nullptr, CLSCTX_LOCAL_SERVER,
            IID_PPV_ARGS(manager.GetAddressOf())))) return fail(L"activation manager unavailable");
    if (!interactiveDefaultDesktop()) return fail(L"foreground input desktop is unavailable or changed");
    DWORD pid = 0;
    const HRESULT result = manager->ActivateApplication(aumid.c_str(), nullptr, AO_NOERRORUI, &pid);
    if (result != S_OK || !pid) return fail(L"fixture activation failed");
    const Handle process(OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid), CloseHandle);
    if (!process || !verifyProcess(process.get(), pid, package, exe, sid, aumid.c_str())) {
        return fail(L"activated fixture PID, package, image, application ID, or user SID mismatch");
    }
    std::wprintf(L"MSIX_OWNER_CONSENT_VERIFIED_PID=%lu\n", pid);
    std::fflush(stdout);
    return exercise(process.get(), pid, buttonId, package, exe, sid, aumid.c_str());
}

struct Activation {
    const wchar_t* package;
    const wchar_t* image;
    PSID sid;
    int buttonId;
};

DWORD WINAPI runActivation(void* context) {
    const auto& input = *static_cast<const Activation*>(context);
    if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) return fail(L"COM initialization failed");
    const int result = activate(input.package, input.image, input.sid, input.buttonId);
    CoUninitialize();
    return static_cast<DWORD>(result);
}
}

int wmain(int argc, wchar_t** argv) {
    // --hosted-owner-consent-ci <package-full-name> <installed-HubBoot-path> <user-SID> <ok|cancel>
    if (argc != 6 || !equals(argv[1], L"--hosted-owner-consent-ci") ||
        !envIs(L"GITHUB_ACTIONS", L"true") || !envIs(L"RUNNER_ENVIRONMENT", L"github-hosted") ||
        !envIs(L"GITHUB_EVENT_NAME", L"pull_request") || !envIs(L"RUNNER_OS", L"Windows")) {
        return fail(L"guarded GitHub-hosted CI caller required");
    }
    if (!equals(argv[5], L"ok") && !equals(argv[5], L"cancel")) return fail(L"expected ok or cancel");
    if (!interactiveDefaultDesktop()) return fail(L"foreground interactive Default desktop required");
    PSID rawSid = nullptr;
    if (!ConvertStringSidToSidW(argv[4], &rawSid)) return fail(L"invalid expected user SID");
    const std::unique_ptr<void, decltype(&LocalFree)> sid(rawSid, LocalFree);
    if (!sameUser(GetCurrentProcess(), sid.get())) return fail(L"caller user SID mismatch");
    Activation input{argv[2], argv[3], sid.get(), equals(argv[5], L"ok") ? IDOK : IDCANCEL};
    const Handle worker(CreateThread(nullptr, 0, runActivation, &input, 0, nullptr), CloseHandle);
    if (!worker) return fail(L"activation worker could not start");
    if (WaitForSingleObject(worker.get(), 20000) != WAIT_OBJECT_0) {
        ExitProcess(static_cast<UINT>(fail(L"activation helper exceeded its deadline or wait failed")));
    }
    DWORD result = 1;
    return GetExitCodeThread(worker.get(), &result) ? static_cast<int>(result) : fail(L"worker exit unavailable");
}
