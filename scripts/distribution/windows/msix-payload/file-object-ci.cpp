#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <appmodel.h>
#include <bcrypt.h>
#include <sddl.h>
#include <cstdio>
#include <cwchar>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#ifdef XPOTATO_MSIX_FILE_OBJECT_CI
#include "authority-fixture-root.h"
#endif

namespace {
constexpr SECURITY_INFORMATION protection = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;

bool fixturePath(std::wstring_view path) {
    constexpr std::wstring_view rootPrefix = L"msix-runtime-";
    if (path.size() < 4 || path.size() >= 32768 ||
        !((path[0] >= L'A' && path[0] <= L'Z') || (path[0] >= L'a' && path[0] <= L'z')) ||
        path[1] != L':' || path[2] != L'\\' || path.find_first_of(L"/:\"<>|?*", 3) != path.npos) return false;
    for (const wchar_t ch : path) {
        if (ch < L' ' || ch == 0x7f) return false;
    }
    for (size_t start = 3; start < path.size();) {
        const auto end = path.find(L'\\', start);
        const auto component = path.substr(start, end == path.npos ? end : end - start);
        if (component.empty() || component.back() == L'.' || component.back() == L' ') return false;
        if (end == path.npos) break;
        start = end + 1;
    }
    const auto leaf = path.rfind(L'\\');
    if (path.substr(leaf + 1) != L"fixture tasks.json") return false;
    const auto parent = path.rfind(L'\\', leaf - 1);
    if (parent == std::wstring_view::npos) return false;
    const auto directory = path.substr(parent + 1, leaf - parent - 1);
    return directory.substr(0, rootPrefix.size()) == rootPrefix && directory.size() == rootPrefix.size() + 32 &&
        directory.find_first_not_of(L"0123456789abcdef", rootPrefix.size()) == std::wstring_view::npos;
}

std::wstring currentUserSid() {
    HANDLE raw = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw)) return {};
    const std::unique_ptr<void, decltype(&CloseHandle)> token(raw, CloseHandle);
    DWORD size = 0;
    if (GetTokenInformation(token.get(), TokenUser, nullptr, 0, &size) ||
        GetLastError() != ERROR_INSUFFICIENT_BUFFER || size < sizeof(TOKEN_USER)) return {};
    std::vector<BYTE> bytes(size);
    if (!GetTokenInformation(token.get(), TokenUser, bytes.data(), size, &size)) return {};
    const auto user = reinterpret_cast<const TOKEN_USER*>(bytes.data());
    LPWSTR sid = nullptr;
    if (!ConvertSidToStringSidW(user->User.Sid, &sid)) return {};
    const std::unique_ptr<wchar_t, decltype(&LocalFree)> text(sid, LocalFree);
    return text.get();
}

std::wstring hexBytes(const BYTE* bytes, size_t count) {
    constexpr wchar_t hex[] = L"0123456789abcdef";
    std::wstring result;
    for (size_t i = 0; i < count; ++i) {
        result += hex[bytes[i] >> 4];
        result += hex[bytes[i] & 0x0f];
    }
    return result;
}

bool fixtureProtection(PSECURITY_DESCRIPTOR descriptor, PSID owner, PACL dacl, const std::wstring& sid) {
    SECURITY_DESCRIPTOR_CONTROL control{};
    DWORD revision = 0;
    void* rawAce = nullptr;
    if (!GetSecurityDescriptorControl(descriptor, &control, &revision) || !(control & SE_DACL_PROTECTED) ||
        dacl->AceCount != 1 || !GetAce(dacl, 0, &rawAce)) return false;
    const auto ace = static_cast<ACCESS_ALLOWED_ACE*>(rawAce);
    if (ace->Header.AceType != ACCESS_ALLOWED_ACE_TYPE || ace->Header.AceFlags != 0 ||
        ace->Mask != FILE_ALL_ACCESS || !EqualSid(owner, &ace->SidStart)) return false;
    LPWSTR text = nullptr;
    if (!ConvertSidToStringSidW(owner, &text)) return false;
    const std::unique_ptr<wchar_t, decltype(&LocalFree)> ownerText(text, LocalFree);
    return sid == ownerText.get();
}

std::wstring snapshot(HANDLE file, const std::wstring& expectedPath, const std::wstring& sid = {},
                      bool directory = false) {
    FILE_ID_INFO id{};
    FILE_ATTRIBUTE_TAG_INFO attributes{};
    FILE_STANDARD_INFO standard{};
    wchar_t path[32768];
    const DWORD length = GetFinalPathNameByHandleW(file, path, ARRAYSIZE(path), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (!length || length >= ARRAYSIZE(path) || GetFileType(file) != FILE_TYPE_DISK ||
        CompareStringOrdinal(path, static_cast<int>(length), expectedPath.c_str(),
                             static_cast<int>(expectedPath.size()), TRUE) != CSTR_EQUAL ||
        !GetFileInformationByHandleEx(file, FileIdInfo, &id, sizeof(id)) ||
        !GetFileInformationByHandleEx(file, FileAttributeTagInfo, &attributes, sizeof(attributes)) ||
        !GetFileInformationByHandleEx(file, FileStandardInfo, &standard, sizeof(standard)) ||
        (!directory && standard.NumberOfLinks != 1) || standard.DeletePending ||
        (attributes.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
        (((attributes.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) != directory)) return {};

    PSID owner = nullptr;
    PACL dacl = nullptr;
    PSECURITY_DESCRIPTOR raw = nullptr;
    const DWORD status = GetSecurityInfo(file, SE_FILE_OBJECT, protection, &owner, nullptr, &dacl, nullptr, &raw);
    const std::unique_ptr<void, decltype(&LocalFree)> descriptor(raw, LocalFree);
    LPWSTR sddl = nullptr;
    if (status != ERROR_SUCCESS || !owner || !dacl || !dacl->AceCount ||
        (!sid.empty() && !fixtureProtection(descriptor.get(), owner, dacl, sid)) ||
        !ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor.get(), SDDL_REVISION_1, protection,
                                                               &sddl, nullptr)) return {};
    const std::unique_ptr<wchar_t, decltype(&LocalFree)> protectionText(sddl, LocalFree);

    wchar_t serial[17];
    if (swprintf_s(serial, ARRAYSIZE(serial), L"%016llx", id.VolumeSerialNumber) != 16) return {};
    return std::wstring(serial) + L":" + hexBytes(id.FileId.Identifier, sizeof(id.FileId.Identifier)) +
        L":" + protectionText.get();
}

bool readFixturePayload(HANDLE file, BYTE (&bytes)[4097], DWORD& read) {
    LARGE_INTEGER size{};
    return GetFileSizeEx(file, &size) && size.QuadPart > 0 && size.QuadPart <= 4096 &&
        ReadFile(file, bytes, static_cast<DWORD>(ARRAYSIZE(bytes)), &read, nullptr) &&
        read == static_cast<DWORD>(size.QuadPart);
}
}

std::wstring readFixtureFileObject(const wchar_t* path) {
    if (!fixturePath(path)) return {};
    if (GetDriveTypeW(std::wstring(path, 3).c_str()) != DRIVE_FIXED) return {};
    const std::wstring sid = currentUserSid();
    if (sid.empty()) return {};
    const std::wstring extended = L"\\\\?\\" + std::wstring(path);
    const HANDLE raw = CreateFileW(extended.c_str(), FILE_READ_DATA | FILE_READ_ATTRIBUTES | READ_CONTROL,
        FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (raw == INVALID_HANDLE_VALUE) return {};
    const std::unique_ptr<void, decltype(&CloseHandle)> file(raw, CloseHandle);
    const std::wstring before = snapshot(file.get(), extended);
    // One extra byte ensures a larger payload cannot be accepted as a prefix.
    BYTE bytes[4097];
    BYTE digest[32];
    DWORD read = 0;
    if (before.empty() || !readFixturePayload(file.get(), bytes, read) ||
        BCryptHash(BCRYPT_SHA256_ALG_HANDLE, nullptr, 0, bytes, read, digest, sizeof(digest)) != 0 ||
        snapshot(file.get(), extended) != before) return {};
    return sid + L":" + hexBytes(digest, sizeof(digest)) + L":" + before;
}

#ifdef XPOTATO_MSIX_FILE_OBJECT_CI
std::wstring fixtureAuthorityArguments() {
    const std::wstring root = authorityFixtureRoot;
    if (!fixturePath(root + L"\\fixture tasks.json") || GetDriveTypeW(root.substr(0, 3).c_str()) != DRIVE_FIXED) return {};
    const std::wstring sid = currentUserSid();
    if (sid.empty()) return {};

    const std::wstring directory = L"\\\\?\\" + root + L"\\provider-authority";
    const std::wstring path = directory + L"\\provider-launch.json";
    const auto open = [](const std::wstring& name, DWORD flags) {
        return CreateFileW(name.c_str(), FILE_READ_DATA | FILE_READ_ATTRIBUTES | READ_CONTROL,
            FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | flags, nullptr);
    };
    const HANDLE rawDirectory = open(directory, FILE_FLAG_BACKUP_SEMANTICS);
    if (rawDirectory == INVALID_HANDLE_VALUE) return {};
    const std::unique_ptr<void, decltype(&CloseHandle)> authority(rawDirectory, CloseHandle);
    const std::wstring directoryBefore = snapshot(authority.get(), directory, sid, true);
    if (directoryBefore.empty()) return {};

    const HANDLE rawFile = open(path, 0);
    if (rawFile == INVALID_HANDLE_VALUE) return {};
    const std::unique_ptr<void, decltype(&CloseHandle)> file(rawFile, CloseHandle);
    const std::wstring before = snapshot(file.get(), path, sid);
    BYTE bytes[4097];
    DWORD read = 0;
    if (before.empty() || !readFixturePayload(file.get(), bytes, read) || snapshot(file.get(), path, sid) != before ||
        snapshot(authority.get(), directory, sid, true) != directoryBefore) return {};

    // Only synthetic, bounded bytes cross the process boundary, never a path to reopen.
    return L" --verify-authority-fixture " + sid + L" \"" + root + L"\\fixture-queue.sqlite\" " + hexBytes(bytes, read);
}
#else
int wmain(int argc, wchar_t** argv) {
    UINT32 length = 0;
    if (argc != 2 || GetCurrentPackageFullName(&length, nullptr) != APPMODEL_ERROR_NO_PACKAGE) return 1;
    const std::wstring summary = readFixtureFileObject(argv[1]);
    if (summary.empty()) return 1;
    return std::wprintf(L"%ls\n", summary.c_str()) < 0 ? 1 : 0;
}
#endif
