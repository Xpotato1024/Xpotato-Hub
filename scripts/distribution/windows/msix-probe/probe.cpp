#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <appmodel.h>
#include <string>

#ifdef HUB_PROBE
int wmain(int argc, wchar_t** argv) {
    // CI holds this event until it can wait on the PID returned by activation.
    if (argc != 1) {
        if (argc != 2 || std::wstring(argv[1]).find(L"Local\\XpotatoMsixProbe-") != 0) {
            return 15;
        }
        const HANDLE ready = OpenEventW(SYNCHRONIZE, FALSE, argv[1]);
        if (!ready) {
            return 15;
        }
        const DWORD wait = WaitForSingleObject(ready, 30000);
        CloseHandle(ready);
        if (wait != WAIT_OBJECT_0) {
            return 15;
        }
    }
#else
int wmain() {
#endif
    wchar_t fullName[PACKAGE_FULL_NAME_MAX_LENGTH + 1];
    UINT32 fullNameSize = ARRAYSIZE(fullName);
    if (GetCurrentPackageFullName(&fullNameSize, fullName) != ERROR_SUCCESS ||
        std::wstring(fullName).find(L"Xpotato.HubRunner.ExecutionProbe_") != 0) {
        return 10;
    }

    wchar_t packagePath[32768];
    UINT32 packagePathSize = ARRAYSIZE(packagePath);
    if (GetCurrentPackagePath(&packagePathSize, packagePath) != ERROR_SUCCESS) {
        return 11;
    }
    const std::wstring root = std::wstring(packagePath) + L"\\";
#ifdef HUB_PROBE
    const std::wstring expectedModule = root + L"HubProbe.exe";
#else
    const std::wstring expectedModule = root + L"RunnerProbe.exe";
#endif
    wchar_t modulePath[32768];
    const DWORD moduleLength = GetModuleFileNameW(nullptr, modulePath, ARRAYSIZE(modulePath));
    if (moduleLength == 0 || moduleLength >= ARRAYSIZE(modulePath) ||
        CompareStringOrdinal(modulePath, -1, expectedModule.c_str(), -1, TRUE) != CSTR_EQUAL) {
        return 12;
    }

#ifdef HUB_PROBE
    const std::wstring runner = root + L"RunnerProbe.exe";
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(runner.c_str(), nullptr, nullptr, nullptr, FALSE, 0, nullptr,
                        packagePath, &startup, &process)) {
        return 13;
    }
    CloseHandle(process.hThread);
    const DWORD wait = WaitForSingleObject(process.hProcess, 15000);
    DWORD runnerExit = 0;
    const BOOL gotExit = wait == WAIT_OBJECT_0 && GetExitCodeProcess(process.hProcess, &runnerExit);
    if (wait != WAIT_OBJECT_0 && TerminateProcess(process.hProcess, 14)) {
        WaitForSingleObject(process.hProcess, 1000);
    }
    CloseHandle(process.hProcess);
    if (!gotExit) {
        return 14;
    }
    return runnerExit;
#else
    return 0;
#endif
}
