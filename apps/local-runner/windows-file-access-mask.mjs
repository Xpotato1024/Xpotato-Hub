export const windowsFileAllAccess = 0x001f01ff;
export const windowsFileGenericRights = Object.freeze({
  0x80000000: 0x00120089, // GENERIC_READ -> FILE_GENERIC_READ
  0x40000000: 0x00120116, // GENERIC_WRITE -> FILE_GENERIC_WRITE
  0x20000000: 0x001200a0, // GENERIC_EXECUTE -> FILE_GENERIC_EXECUTE
  0x10000000: windowsFileAllAccess, // GENERIC_ALL -> FILE_ALL_ACCESS
});
export const windowsFileSupportedAccess = (0xf0000000 | windowsFileAllAccess) >>> 0;
const genericRights = Object.entries(windowsFileGenericRights);

// Windows SDK winnt.h uses the same bit mappings for files and directories.
// Native CommonAce.AccessMask is Int32; the same DWORD may be supplied unsigned.
// This maps bits only. ACE applicability and trust must be evaluated separately.
export function normalizeWindowsFileAccessMask(mask) {
  if (!Number.isInteger(mask) || mask < -0x80000000 || mask > 0xffffffff) return null;
  const bits = mask >>> 0;
  if (bits === 0 || (bits & ~windowsFileSupportedAccess) !== 0) return null;

  let concrete = bits & windowsFileAllAccess;
  for (const [generic, mapped] of genericRights) {
    if ((bits & generic) !== 0) concrete |= mapped;
  }
  return concrete;
}
