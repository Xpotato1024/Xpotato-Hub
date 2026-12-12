using System;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

namespace XpotatoHub.Distribution.Windows
{
    // この値は記述子の比較に限る。配置やアクセス権の実効性を証明しない。
    internal static class ServiceLayout
    {
        internal const string ServiceSid = "S-1-5-80-2146242313-32785250-2370872929-4137914554-311044455";
        private const string Prefix = "O:SYG:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
        private const string Read = "(A;OICI;0x001200a9;;;" + ServiceSid + ")";
        // MODIFY には WRITE_DAC と WRITE_OWNER を含めない。
        private const string Modify = "(A;OICI;0x001301bf;;;" + ServiceSid + ")";
        private static readonly SecurityIdentifier Administrators =
            new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);

        [DllImport("advapi32.dll", EntryPoint = "ConvertStringSecurityDescriptorToSecurityDescriptorW",
            CharSet = CharSet.Unicode, ExactSpelling = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool ConvertDescriptor(string sddl, uint revision, out IntPtr descriptor, out int size);

        [DllImport("kernel32.dll", ExactSpelling = true)]
        private static extern IntPtr LocalFree(IntPtr memory);

        internal enum DirectoryRole { ProtectedParent, Release, State }

        internal static string Build(DirectoryRole role)
        {
            switch (role)
            {
                case DirectoryRole.ProtectedParent:
                case DirectoryRole.Release: return Prefix + Read;
                case DirectoryRole.State: return Prefix + Modify;
                default: throw new ArgumentOutOfRangeException("role");
            }
        }

        // 私有ディレクトリの所有者には SY と BA を許容する。DACL は完全一致を
        // 要求するため、拒否 ACE の追加や許可 ACE との置換も受け入れない。
        // 親の置換権、全祖先、reparse point、hard link、
        // 別名と保持中の OS ハンドルは呼び出し側で別途検証する必要がある。
        internal static bool Matches(DirectoryRole role, string sddl)
        {
            // 埋め込み NUL があると Win32 には途中までしか渡らない。
            if (String.IsNullOrEmpty(sddl) || sddl.IndexOf('\0') >= 0) return false;
            int depth = 0;
            foreach (char character in sddl)
            {
                if (character == '(') depth++;
                if (character == ')' && --depth < 0) return false;
            }
            if (depth != 0) return false;

            try
            {
                // Win32 の変換失敗は戻り値で判定する。
                IntPtr descriptor;
                int size;
                if (!ConvertDescriptor(sddl, 1, out descriptor, out size)) return false;
                RawSecurityDescriptor actual;
                try
                {
                    byte[] bytes = new byte[size];
                    Marshal.Copy(descriptor, bytes, 0, size);
                    actual = new RawSecurityDescriptor(bytes, 0);
                }
                finally { LocalFree(descriptor); }

                return MatchesDescriptor(role, actual);
            }
            catch (ArgumentException) { return false; }
            catch (OverflowException) { return false; }
        }

        // NTFS が付加する DACL の自動継承メタデータだけを正規化する。
        // 入力は変更せず、保護・ACE・所有者・グループは厳密に比較する。
        internal static bool MatchesDescriptor(DirectoryRole role, RawSecurityDescriptor descriptor)
        {
            if (descriptor == null) return false;
            try
            {
                RawSecurityDescriptor expected = new RawSecurityDescriptor(Build(role));
                if (descriptor.DiscretionaryAcl == null ||
                    (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) == 0) return false;
                byte[] original = new byte[descriptor.BinaryLength];
                descriptor.GetBinaryForm(original, 0);
                RawSecurityDescriptor actual = new RawSecurityDescriptor(original, 0);
                actual.SetFlags(actual.ControlFlags & ~(ControlFlags.DiscretionaryAclAutoInherited |
                    ControlFlags.DiscretionaryAclAutoInheritRequired));
                if (Administrators.Equals(actual.Owner)) expected.Owner = Administrators;
                else if (!expected.Owner.Equals(actual.Owner)) return false;
                byte[] a = new byte[expected.BinaryLength];
                byte[] b = new byte[actual.BinaryLength];
                expected.GetBinaryForm(a, 0);
                actual.GetBinaryForm(b, 0);
                if (a.Length != b.Length) return false;
                for (int i = 0; i < a.Length; i++) if (a[i] != b[i]) return false;
                return true;
            }
            catch (ArgumentException) { return false; }
            catch (OverflowException) { return false; }
        }
    }
}
