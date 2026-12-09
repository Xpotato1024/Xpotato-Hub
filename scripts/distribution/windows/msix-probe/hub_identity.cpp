#ifndef HUB_HOSTED_CI_FIXTURE
#error This fixture is for the trusted hosted CI job.
#endif

#include <windows.h>
#include <rpc.h>
#include <authz.h>
#include <sddl.h>

#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>

#include "hub_identity.h"

extern "C" void* __RPC_USER midl_user_allocate(size_t size)
{
    return std::malloc(size);
}

extern "C" void __RPC_USER midl_user_free(void* memory)
{
    std::free(memory);
}

static constexpr wchar_t kPrefix[] = L"HubRpcProof-";
static constexpr size_t kSuffixLength = 32;
static wchar_t protocol[] = L"ncalrpc";

static bool MakeEndpoint(const wchar_t* suffix, wchar_t* endpoint)
{
    if (std::wcslen(suffix) != kSuffixLength) {
        return false;
    }

    for (size_t index = 0; index < kSuffixLength; ++index) {
        const wchar_t character = suffix[index];
        if (!((character >= L'0' && character <= L'9') ||
              (character >= L'a' && character <= L'f') ||
              (character >= L'A' && character <= L'F'))) {
            return false;
        }
    }

    constexpr size_t prefixLength = _countof(kPrefix) - 1;
    std::wmemcpy(endpoint, kPrefix, prefixLength);
    std::wmemcpy(endpoint + prefixLength, suffix, kSuffixLength + 1);
    return true;
}

#ifdef HUB_FIXTURE_SERVER

template <size_t N>
static bool EnvironmentEquals(const wchar_t* name, const wchar_t (&expected)[N])
{
    wchar_t value[N]{};
    const DWORD length = GetEnvironmentVariableW(name, value, static_cast<DWORD>(N));
    return length == N - 1 && std::wcscmp(value, expected) == 0;
}

static bool IsHostedWindowsJob()
{
    return EnvironmentEquals(L"GITHUB_ACTIONS", L"true") &&
           EnvironmentEquals(L"RUNNER_ENVIRONMENT", L"github-hosted") &&
           EnvironmentEquals(L"RUNNER_OS", L"Windows");
}

static PSID expectedCaller;
static HANDLE accepted;

struct CallerUserBuffer {
    TOKEN_USER user;
    alignas(SID) BYTE sidStorage[SECURITY_MAX_SID_SIZE];
};

static bool MatchesExpectedCaller(AUTHZ_CLIENT_CONTEXT_HANDLE context)
{
    CallerUserBuffer result{};
    DWORD bytes = 0;
    if (!AuthzGetInformationFromContext(context, AuthzContextInfoUserSid,
                                        static_cast<DWORD>(sizeof(result)),
                                        &bytes, &result) ||
        bytes < sizeof(TOKEN_USER) || bytes > sizeof(result)) {
        return false;
    }

    const PSID sid = result.user.User.Sid;
    if (!sid) {
        return false;
    }

    const auto address = reinterpret_cast<std::uintptr_t>(sid);
    const auto base = reinterpret_cast<std::uintptr_t>(&result);
    constexpr size_t sidStart = offsetof(CallerUserBuffer, sidStorage);
    constexpr size_t sidHeaderSize = offsetof(SID, SubAuthority);

    if (address < base || address % alignof(SID) != 0) {
        return false;
    }

    const auto offset = address - base;
    if (offset < sidStart || offset > bytes || offset - sidStart >= SECURITY_MAX_SID_SIZE) {
        return false;
    }

    const size_t returnedBytes = bytes - offset;
    const size_t storageBytes = SECURITY_MAX_SID_SIZE - (offset - sidStart);
    if (returnedBytes < sidHeaderSize || storageBytes < sidHeaderSize) {
        return false;
    }

    const BYTE subAuthorityCount =
        reinterpret_cast<const BYTE*>(sid)[offsetof(SID, SubAuthorityCount)];
    if (subAuthorityCount > SID_MAX_SUB_AUTHORITIES) {
        return false;
    }

    const DWORD sidBytes = GetSidLengthRequired(subAuthorityCount);
    return sidBytes <= returnedBytes && sidBytes <= storageBytes &&
           IsValidSid(sid) && EqualSid(sid, expectedCaller);
}

static bool VerifyCaller(RPC_BINDING_HANDLE binding)
{
    unsigned long level = 0;
    unsigned long service = 0;
    if (RpcBindingInqAuthClientExW(binding, nullptr, nullptr, &level,
                                  &service, nullptr, 0) != RPC_S_OK ||
        level != RPC_C_AUTHN_LEVEL_PKT_PRIVACY ||
        service != RPC_C_AUTHN_WINNT) {
        return false;
    }

    void* context = nullptr;
    const RPC_STATUS status = RpcGetAuthorizationContextForClient(
        binding, FALSE, nullptr, nullptr, LUID{}, 0, nullptr, &context);
    if (status != RPC_S_OK || !context) {
        return false;
    }
    const bool matches = MatchesExpectedCaller(static_cast<AUTHZ_CLIENT_CONTEXT_HANDLE>(context));
    if (RpcFreeAuthorizationContext(&context) != RPC_S_OK) {
        return false;
    }
    return matches;
}

extern "C" void Prove(handle_t binding)
{
    if (!VerifyCaller(binding)) {
        RpcRaiseException(RPC_S_ACCESS_DENIED);
        return;
    }
    if (!SetEvent(accepted)) {
        RpcRaiseException(RPC_S_CALL_FAILED);
    }
}

static bool Run(wchar_t* endpoint, PSID expectedSid)
{
    if (!IsHostedWindowsJob()) {
        return false;
    }

    accepted = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!accepted) {
        return false;
    }
    expectedCaller = expectedSid;

    bool succeeded = false;
    if (RpcServerRegisterAuthInfoW(nullptr, RPC_C_AUTHN_WINNT,
                                   nullptr, nullptr) == RPC_S_OK &&
        RpcServerUseProtseqEpW(reinterpret_cast<RPC_WSTR>(protocol),
                               RPC_C_PROTSEQ_MAX_REQS_DEFAULT,
                               reinterpret_cast<RPC_WSTR>(endpoint),
                               nullptr) == RPC_S_OK &&
        RpcServerRegisterIfEx(HubIdentity_v1_0_s_ifspec, nullptr, nullptr,
                              RPC_IF_ALLOW_LOCAL_ONLY | RPC_IF_ALLOW_SECURE_ONLY,
                              RPC_C_LISTEN_MAX_CALLS_DEFAULT, nullptr) == RPC_S_OK) {
        if (RpcServerListen(1, RPC_C_LISTEN_MAX_CALLS_DEFAULT, TRUE) == RPC_S_OK) {
            const bool ready = std::puts("READY") >= 0 && std::fflush(stdout) == 0;
            const bool proved = ready &&
                WaitForSingleObject(accepted, INFINITE) == WAIT_OBJECT_0;
            const RPC_STATUS stopped = RpcMgmtStopServerListening(nullptr);
            const RPC_STATUS drained = stopped == RPC_S_OK
                ? RpcMgmtWaitServerListen()
                : stopped;
            succeeded = proved && stopped == RPC_S_OK && drained == RPC_S_OK;
        }

        if (RpcServerUnregisterIf(HubIdentity_v1_0_s_ifspec, nullptr, TRUE) != RPC_S_OK) {
            // RPC may still reference the event and expected SID. Exit with both live.
            std::puts("FAIL");
            std::fflush(stdout);
            ExitProcess(1);
        }
    }

    expectedCaller = nullptr;
    const BOOL closed = CloseHandle(accepted);
    accepted = nullptr;
    return succeeded && closed;
}

#else

static bool CallProof(RPC_BINDING_HANDLE binding)
{
    bool succeeded = false;
    RpcTryExcept {
        Prove(binding);
        succeeded = true;
    }
    RpcExcept(1) {
        succeeded = false;
    }
    RpcEndExcept
    return succeeded;
}

static bool Run(wchar_t* endpoint, PSID expectedSid)
{
    RPC_WSTR stringBinding = nullptr;
    RPC_BINDING_HANDLE binding = nullptr;

    const RPC_STATUS composed = RpcStringBindingComposeW(
        nullptr, reinterpret_cast<RPC_WSTR>(protocol), nullptr,
        reinterpret_cast<RPC_WSTR>(endpoint), nullptr, &stringBinding);
    const RPC_STATUS bound = composed == RPC_S_OK
        ? RpcBindingFromStringBindingW(stringBinding, &binding)
        : composed;
    const bool stringReleased = !stringBinding || RpcStringFreeW(&stringBinding) == RPC_S_OK;

    bool succeeded = false;
    if (bound == RPC_S_OK && stringReleased) {
        RPC_SECURITY_QOS_V3_W qos{};
        qos.Version = RPC_C_SECURITY_QOS_VERSION_3;
        qos.Capabilities = RPC_C_QOS_CAPABILITIES_MUTUAL_AUTH;
        qos.IdentityTracking = RPC_C_QOS_IDENTITY_STATIC;
        qos.ImpersonationType = RPC_C_IMP_LEVEL_IDENTIFY;
        qos.Sid = expectedSid;

        succeeded = RpcBindingSetAuthInfoExW(
                        binding, nullptr, RPC_C_AUTHN_LEVEL_PKT_PRIVACY,
                        RPC_C_AUTHN_WINNT, nullptr, RPC_C_AUTHZ_NONE,
                        reinterpret_cast<RPC_SECURITY_QOS*>(&qos)) == RPC_S_OK &&
                    CallProof(binding);
    }

    const bool bindingReleased = !binding || RpcBindingFree(&binding) == RPC_S_OK;
    return succeeded && bindingReleased;
}

#endif

int wmain(int argc, wchar_t** argv)
{
    wchar_t endpoint[_countof(kPrefix) + kSuffixLength]{};
    PSID expectedSid = nullptr;
    bool succeeded = false;

    if (argc == 3 && MakeEndpoint(argv[1], endpoint) &&
        ConvertStringSidToSidW(argv[2], &expectedSid)) {
        succeeded = Run(endpoint, expectedSid);
        LocalFree(expectedSid);
    }

    std::puts(succeeded ? "PASS" : "FAIL");
    return succeeded ? 0 : 1;
}
