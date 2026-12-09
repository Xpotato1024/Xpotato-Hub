#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0602
#include <windows.h>
#include <sddl.h>
#include <aclapi.h>
#include <intrin.h>

#include <cstdio>
#include <cstring>
#include <cwchar>

#pragma comment(lib, "Advapi32.lib")

namespace {
constexpr int kMatch = 0;
constexpr int kMismatch = 10;
constexpr int kInvalid = 20;
constexpr BYTE kProbe = 0xA5;
constexpr DWORD kClientAccess = FILE_WRITE_DATA | SYNCHRONIZE;
constexpr wchar_t kPipePrefix[] = LR"(\\.\pipe\XpotatoHub.Identity.)";
constexpr size_t kPrefixLength = (sizeof kPipePrefix / sizeof kPipePrefix[0]) - 1;
constexpr size_t kNonceLength = 32;
using PipeName = wchar_t[kPrefixLength + kNonceLength + 1];

struct LocalSid {
    PSID value = nullptr;

    ~LocalSid() {
        if (value) {
            LocalFree(value);
        }
    }

    bool Parse(const wchar_t* text) {
        return text[0] == L'S' && text[1] == L'-' &&
               ConvertStringSidToSidW(text, &value) && IsValidSid(value);
    }
};

struct TokenUserBuffer {
    TOKEN_USER user{};
    BYTE sid[SECURITY_MAX_SID_SIZE]{};
};

bool EnvEquals(const wchar_t* name, const wchar_t* expected) {
    wchar_t value[32];
    const DWORD length =
        GetEnvironmentVariableW(name, value, (sizeof value / sizeof value[0]));
    return length != 0 && length < (sizeof value / sizeof value[0]) &&
           std::wcscmp(value, expected) == 0;
}

bool IsHostedWindows() {
    return EnvEquals(L"GITHUB_ACTIONS", L"true") &&
           EnvEquals(L"RUNNER_ENVIRONMENT", L"github-hosted") &&
           EnvEquals(L"RUNNER_OS", L"Windows");
}

bool MakePipeName(const wchar_t* nonce, PipeName& name) {
    if (std::wcslen(nonce) != kNonceLength) {
        return false;
    }
    for (size_t i = 0; i < kNonceLength; ++i) {
        const wchar_t ch = nonce[i];
        if (!((ch >= L'0' && ch <= L'9') ||
              (ch >= L'a' && ch <= L'f') ||
              (ch >= L'A' && ch <= L'F'))) {
            return false;
        }
    }
    std::wmemcpy(name, kPipePrefix, kPrefixLength);
    std::wmemcpy(name + kPrefixLength, nonce, kNonceLength + 1);
    return true;
}

bool ReadTokenUser(HANDLE token, TokenUserBuffer& buffer) {
    DWORD bytes = 0;
    return GetTokenInformation(token, TokenUser, &buffer,
                               sizeof buffer, &bytes) &&
           bytes >= sizeof(TOKEN_USER) && bytes <= sizeof buffer;
}

bool IsProcessUser(PSID expectedSid) {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
        return false;
    }
    TokenUserBuffer buffer{};
    const bool captured = ReadTokenUser(token, buffer);
    const bool closed = CloseHandle(token) != FALSE;
    return captured && closed && buffer.user.User.Sid &&
           IsValidSid(buffer.user.User.Sid) &&
           EqualSid(buffer.user.User.Sid, expectedSid);
}

bool MatchesAllowAce(const ACCESS_ALLOWED_ACE& ace, PSID sid, DWORD mask) {
    const DWORD sidBytes = GetLengthSid(sid);
    return ace.Header.AceSize == FIELD_OFFSET(ACCESS_ALLOWED_ACE, SidStart) + sidBytes &&
           ace.Mask == mask && std::memcmp(&ace.SidStart, sid, sidBytes) == 0;
}

bool VerifyPipeSecurity(HANDLE pipe, PSID serverSid, PSID clientSid) {
    PSID owner = nullptr;
    PACL dacl = nullptr;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    if (GetSecurityInfo(pipe, SE_KERNEL_OBJECT,
                        OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                        &owner, nullptr, &dacl, nullptr, &descriptor) != ERROR_SUCCESS) {
        return false;
    }

    SECURITY_DESCRIPTOR_CONTROL control{};
    DWORD revision = 0;
    bool valid = descriptor && owner && IsValidSid(owner) &&
                 EqualSid(owner, serverSid) && dacl && IsValidAcl(dacl) &&
                 GetSecurityDescriptorControl(descriptor, &control, &revision) &&
                 (control & (SE_DACL_PRESENT | SE_DACL_PROTECTED)) ==
                     (SE_DACL_PRESENT | SE_DACL_PROTECTED) &&
                 dacl->AceCount == 2;

    // Compare the grants independently of ACE order, ACL padding, and
    // descriptor control bits unrelated to DACL presence or protection.
    bool foundServer = false;
    bool foundClient = false;
    for (DWORD index = 0; valid && index < dacl->AceCount; ++index) {
        void* entry = nullptr;
        if (!GetAce(dacl, index, &entry) || !entry) {
            valid = false;
            break;
        }

        const auto* header = static_cast<const ACE_HEADER*>(entry);
        if (header->AceType != ACCESS_ALLOWED_ACE_TYPE || header->AceFlags != 0 ||
            header->AceSize < sizeof(ACCESS_ALLOWED_ACE)) {
            valid = false;
            break;
        }

        const auto* ace = static_cast<const ACCESS_ALLOWED_ACE*>(entry);
        if (!foundServer && MatchesAllowAce(*ace, serverSid, FILE_ALL_ACCESS)) {
            foundServer = true;
        } else if (!foundClient && MatchesAllowAce(*ace, clientSid, kClientAccess)) {
            foundClient = true;
        } else {
            valid = false;
        }
    }

    if (descriptor) {
        LocalFree(descriptor);
    }
    return valid && foundServer && foundClient;
}

int CheckCaller(HANDLE pipe, PSID expectedSid) {
    BYTE probe = 0;
    DWORD bytes = 0;
    if (!ReadFile(pipe, &probe, sizeof probe, &bytes, nullptr) ||
        bytes != sizeof probe || probe != kProbe) {
        return kInvalid;
    }

    HANDLE token = nullptr;
    SECURITY_IMPERSONATION_LEVEL level{};
    DWORD levelBytes = 0;
    TokenUserBuffer buffer{};

    if (!ImpersonateNamedPipeClient(pipe)) {
        return kInvalid;
    }

    // The trusted client requests identification before connecting.
    // https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-openthreadtoken
    const bool captured =
        OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, TRUE, &token) &&
        GetTokenInformation(token, TokenImpersonationLevel, &level,
                            sizeof level, &levelBytes) &&
        levelBytes == sizeof level && level == SecurityIdentification &&
        ReadTokenUser(token, buffer);

    if (!RevertToSelf()) {
        __fastfail(FAST_FAIL_FATAL_APP_EXIT);
    }

    if (token && !CloseHandle(token)) {
        return kInvalid;
    }
    if (!captured || !buffer.user.User.Sid ||
        !IsValidSid(buffer.user.User.Sid)) {
        return kInvalid;
    }
    return EqualSid(buffer.user.User.Sid, expectedSid) ? kMatch : kMismatch;
}

int Serve(const PipeName& name, const wchar_t* serverText,
          const wchar_t* clientText, const wchar_t* expectedText) {
    LocalSid server;
    LocalSid client;
    LocalSid expected;
    if (!server.Parse(serverText) || !client.Parse(clientText) ||
        !expected.Parse(expectedText) || EqualSid(server.value, client.value) ||
        !IsProcessUser(server.value)) {
        return kInvalid;
    }

    // FILE_GENERIC_WRITE would also grant FILE_CREATE_PIPE_INSTANCE.
    // https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights
    alignas(DWORD) BYTE aclStorage[sizeof(ACL) + 2 *
        (FIELD_OFFSET(ACCESS_ALLOWED_ACE, SidStart) + SECURITY_MAX_SID_SIZE)]{};
    auto* acl = reinterpret_cast<PACL>(aclStorage);
    SECURITY_DESCRIPTOR descriptor{};
    if (!InitializeAcl(acl, sizeof aclStorage, ACL_REVISION) ||
        !AddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, server.value) ||
        !AddAccessAllowedAce(acl, ACL_REVISION, kClientAccess, client.value) ||
        !InitializeSecurityDescriptor(&descriptor, SECURITY_DESCRIPTOR_REVISION) ||
        !SetSecurityDescriptorOwner(&descriptor, server.value, FALSE) ||
        !SetSecurityDescriptorDacl(&descriptor, TRUE, acl, FALSE) ||
        !SetSecurityDescriptorControl(&descriptor, SE_DACL_PROTECTED,
                                      SE_DACL_PROTECTED)) {
        return kInvalid;
    }

    SECURITY_ATTRIBUTES attributes{sizeof(SECURITY_ATTRIBUTES), &descriptor, FALSE};
    const HANDLE pipe = CreateNamedPipeW(
        name, PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
        PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_WAIT |
            PIPE_REJECT_REMOTE_CLIENTS,
        1, 0, sizeof kProbe, 0, &attributes);
    if (pipe == INVALID_HANDLE_VALUE) {
        return kInvalid;
    }

    if (!VerifyPipeSecurity(pipe, server.value, client.value)) {
        CloseHandle(pipe);
        std::fputs("PROBE_SERVER verify\n", stdout);
        std::fflush(stdout);
        return kInvalid;
    }

    int result = kInvalid;
    if (std::fputs("READY\n", stdout) != EOF && std::fflush(stdout) == 0) {
        if (ConnectNamedPipe(pipe, nullptr) ||
            GetLastError() == ERROR_PIPE_CONNECTED) {
            result = CheckCaller(pipe, expected.value);
        }
    }
    return CloseHandle(pipe) ? result : kInvalid;
}

int ClientFailure(const char* stage, DWORD status) {
    std::fprintf(stderr, "PROBE_CLIENT %s %lu\n", stage,
                 static_cast<unsigned long>(status));
    return kInvalid;
}

int SendProbe(const PipeName& name) {
    const HANDLE pipe = CreateFileW(
        name, kClientAccess, 0, nullptr, OPEN_EXISTING,
        SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr);
    if (pipe == INVALID_HANDLE_VALUE) {
        return ClientFailure("open", GetLastError());
    }

    DWORD bytes = 0;
    const BOOL written = WriteFile(pipe, &kProbe, sizeof kProbe, &bytes, nullptr);
    const DWORD writeError = written ? ERROR_SUCCESS : GetLastError();
    const BOOL closed = CloseHandle(pipe);
    const DWORD closeError = closed ? ERROR_SUCCESS : GetLastError();

    if (!written) {
        return ClientFailure("write", writeError);
    }
    if (bytes != sizeof kProbe) {
        return ClientFailure("write-short", ERROR_SUCCESS);
    }
    return closed ? kMatch : ClientFailure("close", closeError);
}
}  // namespace

int wmain(int argc, wchar_t* argv[]) {
    PipeName name{};
    if (argc >= 2 && std::wcscmp(argv[1], L"client") == 0) {
        LocalSid fixture;
        if (argc != 4 || !MakePipeName(argv[2], name) || !fixture.Parse(argv[3])) {
            return ClientFailure("argument", ERROR_INVALID_PARAMETER);
        }
        if (!IsProcessUser(fixture.value)) {
            return ClientFailure("token-user", ERROR_ACCESS_DENIED);
        }
        return SendProbe(name);
    }

    if (argc != 6 || std::wcscmp(argv[1], L"server") != 0 ||
        !IsHostedWindows() || !MakePipeName(argv[2], name)) {
        return kInvalid;
    }
    return Serve(name, argv[3], argv[4], argv[5]);
}
