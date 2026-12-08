#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <aclapi.h>
#include <appmodel.h>
#include <sddl.h>
#include <cstdio>
#include <cwchar>
#include <memory>
#include <string>
#include <string_view>

namespace {
constexpr SECURITY_INFORMATION protection = OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION;

bool fixturePath(std::wstring_view path) {
    constexpr std::wstring_view rootPrefix = L"msix-runtime-";
    const auto leaf = path.rfind(L'\\');
    if (path.size() < 4 || path[1] != L':' || path[2] != L'\\' || leaf == std::wstring_view::npos ||
        path.substr(leaf + 1) != L"fixture tasks.json") return false;
    const auto parent = path.rfind(L'\\', leaf - 1);
    if (parent == std::wstring_view::npos) return false;
    const auto directory = path.substr(parent + 1, leaf - parent - 1);
    return directory.substr(0, rootPrefix.size()) == rootPrefix && directory.size() == rootPrefix.size() + 32 &&
        directory.find_first_not_of(L"0123456789abcdef", rootPrefix.size()) == std::wstring_view::npos;
}

std::wstring snapshot(HANDLE file, const std::wstring& expectedPath) {
    FILE_ID_INFO id{};
    FILE_ATTRIBUTE_TAG_INFO attributes{};
    wchar_t path[32768];
    const DWORD length = GetFinalPathNameByHandleW(file, path, ARRAYSIZE(path), FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (!length || length >= ARRAYSIZE(path) || GetFileType(file) != FILE_TYPE_DISK ||
        CompareStringOrdinal(path, static_cast<int>(length), expectedPath.c_str(),
                             static_cast<int>(expectedPath.size()), TRUE) != CSTR_EQUAL ||
        !GetFileInformationByHandleEx(file, FileIdInfo, &id, sizeof(id)) ||
        !GetFileInformationByHandleEx(file, FileAttributeTagInfo, &attributes, sizeof(attributes)) ||
        (attributes.FileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT))) return {};

    PSID owner = nullptr;
    PACL dacl = nullptr;
    PSECURITY_DESCRIPTOR raw = nullptr;
    const DWORD status = GetSecurityInfo(file, SE_FILE_OBJECT, protection, &owner, nullptr, &dacl, nullptr, &raw);
    const std::unique_ptr<void, decltype(&LocalFree)> descriptor(raw, LocalFree);
    LPWSTR sddl = nullptr;
    if (status != ERROR_SUCCESS || !owner || !dacl || !dacl->AceCount ||
        !ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor.get(), SDDL_REVISION_1, protection,
                                                               &sddl, nullptr)) return {};
    const std::unique_ptr<wchar_t, decltype(&LocalFree)> protectionText(sddl, LocalFree);

    wchar_t serial[17];
    if (swprintf_s(serial, ARRAYSIZE(serial), L"%016llx", id.VolumeSerialNumber) != 16) return {};
    std::wstring result = std::wstring(serial) + L":";
    constexpr wchar_t hex[] = L"0123456789abcdef";
    for (const BYTE value : id.FileId.Identifier) {
        result += hex[value >> 4];
        result += hex[value & 0x0f];
    }
    return result + L":" + protectionText.get();
}
}

std::wstring readFixtureFileObject(const wchar_t* path) {
    if (!fixturePath(path)) return {};
    const std::wstring extended = L"\\\\?\\" + std::wstring(path);
    const HANDLE raw = CreateFileW(path, FILE_READ_DATA | FILE_READ_ATTRIBUTES | READ_CONTROL,
        FILE_SHARE_READ, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (raw == INVALID_HANDLE_VALUE) return {};
    const std::unique_ptr<void, decltype(&CloseHandle)> file(raw, CloseHandle);
    const std::wstring before = snapshot(file.get(), extended);
    char bytes[4096];
    LARGE_INTEGER size{};
    DWORD read = 0;
    if (before.empty() || !GetFileSizeEx(file.get(), &size) || size.QuadPart < 1 ||
        size.QuadPart > static_cast<LONGLONG>(ARRAYSIZE(bytes))) return {};
    const auto expectedBytes = static_cast<DWORD>(size.QuadPart);
    if (!ReadFile(file.get(), bytes, expectedBytes, &read, nullptr) || read != expectedBytes ||
        snapshot(file.get(), extended) != before) return {};
    return before;
}

#ifndef XPOTATO_MSIX_FILE_OBJECT_CI
int wmain(int argc, wchar_t** argv) {
    UINT32 length = 0;
    if (argc != 2 || GetCurrentPackageFullName(&length, nullptr) != APPMODEL_ERROR_NO_PACKAGE) return 1;
    const std::wstring summary = readFixtureFileObject(argv[1]);
    if (summary.empty()) return 1;
    return std::wprintf(L"%ls\n", summary.c_str()) < 0 ? 1 : 0;
}
#endif
