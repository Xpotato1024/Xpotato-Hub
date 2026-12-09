#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <appmodel.h>
#include <cstdio>
#include <string>
#include <string_view>
#include <vector>

#if defined(XPOTATO_MSIX_OWNER_CONSENT_FIXTURE) && defined(XPOTATO_MSIX_HUB)
#pragma comment(lib, "user32.lib")
#endif

#ifndef XPOTATO_MSIX_PUBLISHER_ID
#error Define XPOTATO_MSIX_PUBLISHER_ID as the approved MSIX publisher ID.
#endif
#define WIDE_TOKEN(value) WIDE_TOKEN_IMPL(value)
#define WIDE_TOKEN_IMPL(value) L## #value

#ifdef XPOTATO_MSIX_FILE_OBJECT_CI
#ifndef XPOTATO_MSIX_HUB
#error The file-object diagnostic is for the hosted Hub fixture only.
#endif
std::wstring readFixtureFileObject(const wchar_t* path);
std::wstring fixtureAuthorityArguments();
#endif

namespace {
#ifdef XPOTATO_MSIX_FILE_OBJECT_CI
constexpr std::wstring_view authorityGate = L"--ci-authority-rendezvous=";

bool waitForAuthorityRelease(const wchar_t* name) {
    constexpr std::wstring_view pipePrefix = L"\\\\.\\pipe\\Xpotato-Hub-CI-Authority-";
    const std::wstring_view pipeName(name);
    if (pipeName.substr(0, pipePrefix.size()) != pipePrefix) return false;
    const std::wstring_view guid = pipeName.substr(pipePrefix.size());
    if (guid.size() != 38 || guid.front() != L'{' || guid.back() != L'}') return false;
    for (size_t i = 1; i < guid.size() - 1; ++i) {
        const wchar_t c = guid[i];
        if (i == 9 || i == 14 || i == 19 || i == 24) {
            if (c != L'-') return false;
        } else if (!((c >= L'0' && c <= L'9') ||
                     (c >= L'a' && c <= L'f') || (c >= L'A' && c <= L'F'))) {
            return false;
        }
    }

    HANDLE pipe = CreateFileW(name, GENERIC_READ, 0, nullptr, OPEN_EXISTING,
        FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS, nullptr);
    if (pipe == INVALID_HANDLE_VALUE) return false;
    HANDLE event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    bool released = false;
    if (event) {
        OVERLAPPED io{};
        io.hEvent = event;
        char message[2]{};
        DWORD bytes = 0;
        bool read = ReadFile(pipe, message, sizeof(message), &bytes, &io);
        if (!read && GetLastError() == ERROR_IO_PENDING) {
            read = GetOverlappedResultEx(pipe, &io, &bytes, 5000, FALSE);
            if (!read) {
                CancelIoEx(pipe, &io);
                GetOverlappedResult(pipe, &io, &bytes, TRUE);
            }
        }
        released = read && bytes == 1 && message[0] == 'R';
        CloseHandle(event);
    }
    CloseHandle(pipe);
    return released;
}
#endif

constexpr wchar_t packageFamily[] = L"Xpotato.HubRunner.Runtime_" WIDE_TOKEN(XPOTATO_MSIX_PUBLISHER_ID);
static_assert(ARRAYSIZE(packageFamily) == ARRAYSIZE(L"Xpotato.HubRunner.Runtime_") + 13);

#ifdef XPOTATO_MSIX_OWNER_CONSENT_FIXTURE
// Activation will require a fixture manifest that assigns this ID to a dedicated application.
constexpr bool matchesOwnerConsentAumid(std::wstring_view aumid) {
    constexpr std::wstring_view family = packageFamily;
    return aumid.compare(0, family.size(), family) == 0 &&
        aumid.substr(family.size()) == L"!OwnerConsent";
}

constexpr wchar_t embeddedNulAumid[] = L"Xpotato.HubRunner.Runtime_" WIDE_TOKEN(XPOTATO_MSIX_PUBLISHER_ID) L"!OwnerConsent\0extra";
static_assert(matchesOwnerConsentAumid(L"Xpotato.HubRunner.Runtime_" WIDE_TOKEN(XPOTATO_MSIX_PUBLISHER_ID) L"!OwnerConsent"));
static_assert(!matchesOwnerConsentAumid(L"Xpotato.HubRunner.Runtime_" WIDE_TOKEN(XPOTATO_MSIX_PUBLISHER_ID) L"!Hub"));
static_assert(!matchesOwnerConsentAumid(L"Xpotato.HubRunner.Runtime_" WIDE_TOKEN(XPOTATO_MSIX_PUBLISHER_ID) L"!Runner"));
static_assert(!matchesOwnerConsentAumid(L"Xpotato.HubRunner.Runtime_" WIDE_TOKEN(XPOTATO_MSIX_PUBLISHER_ID) L"!ownerConsent"));
static_assert(!matchesOwnerConsentAumid(L"Xpotato.HubRunner.Runtime_" WIDE_TOKEN(XPOTATO_MSIX_PUBLISHER_ID) L"!OwnerConsentExtra"));
static_assert(!matchesOwnerConsentAumid(L"Other.HubRunner.Runtime_" WIDE_TOKEN(XPOTATO_MSIX_PUBLISHER_ID) L"!OwnerConsent"));
static_assert(!matchesOwnerConsentAumid(std::wstring_view(embeddedNulAumid, ARRAYSIZE(embeddedNulAumid) - 1)));
#endif

constexpr DWORD pathCapacity = 32768;
#ifdef XPOTATO_MSIX_HUB
constexpr wchar_t launcherName[] = L"HubBoot.exe";
constexpr wchar_t entryPath[] = L"hub-entry.mjs";
#else
constexpr wchar_t launcherName[] = L"RunnerBoot.exe";
constexpr wchar_t entryPath[] = L"apps\\local-runner\\cli.mjs";
#endif

bool samePath(std::wstring_view first, std::wstring_view second) {
    return CompareStringOrdinal(first.data(), static_cast<int>(first.size()),
                                second.data(), static_cast<int>(second.size()), TRUE) == CSTR_EQUAL;
}

bool localAbsolute(std::wstring_view path) {
    return path.size() > 3 && path.size() < pathCapacity &&
        ((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) &&
        path[1] == L':' && path[2] == L'\\' &&
        path.find_first_of(L"/:\"<>|?*", 3) == std::wstring_view::npos &&
        path.find_first_of(L"\r\n\t") == std::wstring_view::npos;
}

// Validate the opened object and compare the resolved DOS path to reject aliases and junction escapes.
bool isCanonical(std::wstring_view path, bool directory = false) {
    if (!localAbsolute(path)) return false;
    const std::wstring extended = L"\\\\?\\" + std::wstring(path);
    const HANDLE file = CreateFileW(extended.c_str(), FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING,
        directory ? FILE_FLAG_BACKUP_SEMANTICS : FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return false;

    BY_HANDLE_FILE_INFORMATION info{};
    wchar_t finalPath[pathCapacity];
    const DWORD length = GetFinalPathNameByHandleW(file, finalPath, ARRAYSIZE(finalPath),
                                                   FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    const bool valid = GetFileType(file) == FILE_TYPE_DISK && GetFileInformationByHandle(file, &info) &&
        ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) == directory &&
        length != 0 && length < ARRAYSIZE(finalPath) &&
        samePath(extended, std::wstring_view(finalPath, length));
    CloseHandle(file);
    return valid;
}

bool expectedPackage() {
    wchar_t family[PACKAGE_FAMILY_NAME_MAX_LENGTH + 1];
    UINT32 length = ARRAYSIZE(family);
    return GetCurrentPackageFamilyName(&length, family) == ERROR_SUCCESS &&
        std::wstring_view(family) == packageFamily;
}

std::wstring installedRoot() {
    wchar_t root[pathCapacity];
    UINT32 length = ARRAYSIZE(root);
    if (GetCurrentPackagePath(&length, root) != ERROR_SUCCESS || !isCanonical(root, true)) return {};

    const std::wstring expectedModule = std::wstring(root) + L"\\" + launcherName;
    wchar_t module[pathCapacity];
    const DWORD moduleLength = GetModuleFileNameW(nullptr, module, ARRAYSIZE(module));
    if (moduleLength == 0 || moduleLength >= ARRAYSIZE(module) ||
        !samePath(std::wstring_view(module, moduleLength), expectedModule) ||
        !isCanonical(expectedModule)) return {};
    return root;
}

bool externalJson(std::wstring_view path, const std::wstring& root) {
    const std::wstring inside = root + L"\\";
    return path.size() > 5 && samePath(path.substr(path.size() - 5), L".json") &&
        !samePath(path.substr(0, inside.size()), inside) && isCanonical(path);
}

// Each quoted value is a validated absolute path, with no quotes or trailing backslash.
std::wstring quote(const std::wstring& path) {
    return L"\"" + path + L"\"";
}

std::wstring smokeArguments(int argc, wchar_t** argv, const std::wstring& root) {
#ifdef XPOTATO_MSIX_HUB
#ifdef XPOTATO_MSIX_FILE_OBJECT_CI
    if (argc != 4) return {};
    --argc; // The last argument is comparison data for the CI-only native diagnostic.
#endif
    if (argc == 3 && std::wstring_view(argv[1]) == L"--data" && externalJson(argv[2], root)) {
        return L" --data " + quote(argv[2]) + L" --port 0";
    }
#else
    if (argc == 1 || (argc == 2 && std::wstring_view(argv[1]) == L"--help")) return L" --help";
    if (argc == 3 && std::wstring_view(argv[1]) == L"provider-observe") {
        const std::wstring_view provider = argv[2];
        if (provider == L"google-antigravity") return L" provider-observe google-antigravity";
        if (provider == L"anthropic") return L" provider-observe anthropic";
        return {};
    }
    if (argc == 3 && std::wstring_view(argv[2]) == L"fingerprint" && externalJson(argv[1], root)) {
        return L" " + quote(argv[1]) + L" fingerprint";
    }
#endif
    return {};
}

std::wstring childEnvironment() {
    wchar_t windows[pathCapacity];
    const UINT length = GetSystemWindowsDirectoryW(windows, ARRAYSIZE(windows));
    if (!length || length >= ARRAYSIZE(windows) || !localAbsolute(windows)) return {};

    // A fresh environment block excludes inherited code-loading, cache and coverage settings.
    std::wstring block = L"NODE_DISABLE_COMPILE_CACHE=1";
    block += L'\0';
    block += L"SystemRoot=";
    block += windows;
    block += L'\0';
    block += L"WINDIR=";
    block += windows;
    block += L'\0';
    return block; // data() adds the second terminating NUL.
}

// Keep the child tied to the launcher, including when a smoke harness stops the launcher.
DWORD runNode(const std::wstring& root, const std::wstring& node, std::wstring& command,
              std::wstring& environment) {
    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (!job) return 15;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SIZE_T attributesSize = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &attributesSize);
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) ||
        !attributesSize) {
        CloseHandle(job);
        return 15;
    }

    // Assign the job at process creation so there is no separate, uncontained startup window.
    std::vector<BYTE> attributesStorage(attributesSize);
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attributesStorage.data());
    if (!InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &attributesSize)) {
        CloseHandle(job);
        return 15;
    }

    PROCESS_INFORMATION process{};
    const bool started = UpdateProcThreadAttribute(startup.lpAttributeList, 0,
        PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job), nullptr, nullptr) &&
        CreateProcessW(node.c_str(), command.data(), nullptr, nullptr, FALSE,
                       CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT, environment.data(),
                       root.c_str(), &startup.StartupInfo, &process);
    DeleteProcThreadAttributeList(startup.lpAttributeList);

    DWORD exitCode = 15;
    if (started) {
        if (WaitForSingleObject(process.hProcess, INFINITE) != WAIT_OBJECT_0 ||
            !GetExitCodeProcess(process.hProcess, &exitCode)) exitCode = 16;
        CloseHandle(process.hThread);
        CloseHandle(process.hProcess);
    }
    CloseHandle(job);
    return exitCode;
}
}

int wmain(int argc, wchar_t** argv) {
    if (!expectedPackage()) return 10;
    const std::wstring root = installedRoot();
    if (root.empty()) return 11;
#if defined(XPOTATO_MSIX_OWNER_CONSENT_FIXTURE) && defined(XPOTATO_MSIX_HUB)
    wchar_t aumid[APPLICATION_USER_MODEL_ID_MAX_LENGTH + 1];
    UINT32 length = ARRAYSIZE(aumid);
    if (GetCurrentApplicationUserModelId(&length, aumid) != ERROR_SUCCESS ||
        length <= 1 || length > ARRAYSIZE(aumid) || aumid[length - 1] != L'\0') {
        return 18;
    }
    if (!matchesOwnerConsentAumid(std::wstring_view(aumid, length - 1))) return 18;
    {
        if (argc != 1) return 18;
        const int result = MessageBoxW(nullptr,
            L"Select OK to confirm owner setup for this fixture run.",
            L"Xpotato Hub Owner Setup", MB_OKCANCEL | MB_DEFBUTTON2 | MB_SETFOREGROUND);
        return result == IDOK ? 0 : 19;
    }
#endif
#ifdef XPOTATO_MSIX_FILE_OBJECT_CI
    if (argc >= 2 && std::wstring_view(argv[1]).substr(0, authorityGate.size()) == authorityGate) {
        if (argc < 3 || std::wstring_view(argv[2]) != L"--verify-authority-fixture" ||
            !waitForAuthorityRelease(argv[1] + authorityGate.size())) {
            std::fputs("HubBoot: CI authority rendezvous failed.\n", stderr);
            return 20;
        }
        // Keep argv[0] and every original fixture argument in their original positions.
        argv[1] = argv[0];
        ++argv;
        --argc;
    }
    const bool verifyAuthority = argc == 2 && std::wstring_view(argv[1]) == L"--verify-authority-fixture";
    const std::wstring args = verifyAuthority ? fixtureAuthorityArguments() : smokeArguments(argc, argv, root);
    if (verifyAuthority && args.empty()) return 17;
#else
    const std::wstring args = smokeArguments(argc, argv, root);
#endif
#if defined(XPOTATO_MSIX_HUB) && !defined(XPOTATO_MSIX_FILE_OBJECT_CI)
    const bool installedHub = argc == 1;
#else
    constexpr bool installedHub = false;
#endif
    if (args.empty() && !installedHub) {
#ifdef XPOTATO_MSIX_HUB
#ifdef XPOTATO_MSIX_FILE_OBJECT_CI
        std::fputs("HubBoot: expected --data <absolute synthetic JSON path>.\n", stderr);
#else
        std::fputs("HubBoot: expected no arguments or --data <absolute synthetic JSON path>.\n", stderr);
#endif
#else
        std::fputs("RunnerBoot: expected --help, <absolute synthetic JSON path> fingerprint, "
                   "or provider-observe <google-antigravity|anthropic>.\n", stderr);
#endif
        return 12;
    }

    const std::wstring node = root + L"\\bin\\node.exe";
    const std::wstring entry = root + L"\\" + entryPath;
    if (!isCanonical(node) || !isCanonical(entry)) return 13;
#ifdef XPOTATO_MSIX_FILE_OBJECT_CI
    if (!verifyAuthority) {
        const std::wstring summary = readFixtureFileObject(argv[2]);
        if (summary.empty() || summary != argv[3]) {
            std::fputs("HubBoot: CI fixture file identity or protection check failed.\n", stderr);
            return 17;
        }
    }
#endif
    std::wstring environment = childEnvironment();
    if (environment.empty()) return 14;
    std::wstring command = quote(node) + L" --no-global-search-paths -- " + quote(entry) + args;
    return static_cast<int>(runNode(root, node, command, environment));
}
