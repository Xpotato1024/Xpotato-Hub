using System;
using System.Security.AccessControl;
using XpotatoHub.Distribution.Windows;

internal static class ServiceLayoutAuthorityTest
{
    private static int checks;
    private static string currentCheck = "test setup";

    private static void Check(Func<bool> assertion, string description)
    {
        currentCheck = description;
        checks++;
        if (!assertion()) throw new InvalidOperationException();
    }

    private static int Main()
    {
        try
        {
            RunChecks();
            Console.WriteLine("{0} checks passed", checks);
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("Check {0} failed ({1}): {2}", checks, error.GetType().Name, currentCheck);
            return 1;
        }
    }

    private static void RunChecks()
    {
        const string personal = "S-1-5-21-100-200-300-1001";
        foreach (ServiceLayout.DirectoryRole role in Enum.GetValues(typeof(ServiceLayout.DirectoryRole)))
        {
            string system = ServiceLayout.Build(role);
            string administrators = system.Replace("O:SY", "O:BA");
            Check(() => system.StartsWith("O:SY", StringComparison.Ordinal), role + " builder owner");
            Check(() => ServiceLayout.Matches(role, system), role + " SYSTEM owner");
            Check(() => ServiceLayout.Matches(role, administrators), role + " Administrators owner");
            Check(() => !ServiceLayout.Matches(role, system.Replace("O:SY", "O:" + personal)), role + " personal owner");
            Check(() => !ServiceLayout.Matches(role, system.Replace("O:SY", "O:" + ServiceLayout.ServiceSid)), role + " service owner");
            Check(() => !ServiceLayout.Matches(role, system.Replace("O:SY", "")), role + " missing owner");
            Check(() => !ServiceLayout.Matches(role, administrators.Replace("G:SY", "G:BA")), role + " changed group");
            Check(() => !ServiceLayout.Matches(role, administrators.Replace("D:P", "D:")), role + " unprotected DACL");
            Check(() => !ServiceLayout.Matches(role, administrators + "(A;OICI;FA;;;" + personal + ")"), role + " personal grant");
            Check(() => !ServiceLayout.Matches(role, administrators + "(A;OICI;FA;;;WD)"), role + " Everyone grant");
            Check(() => !ServiceLayout.Matches(role, administrators.Replace("D:P", "D:P(D;OICI;FA;;;WD)")), role + " added deny");
            Check(() => !ServiceLayout.Matches(role, administrators.Replace("(A;OICI;FA;;;BA)", "(D;OICI;FA;;;BA)")), role + " deny in place of grant");
            int serviceAce = administrators.LastIndexOf("(A;", StringComparison.Ordinal);
            Check(() => !ServiceLayout.Matches(role, administrators.Substring(0, serviceAce)), role + " missing service grant");
            Check(() => !ServiceLayout.Matches(role, administrators.Substring(0, serviceAce) +
                "(A;OICI;FA;;;" + ServiceLayout.ServiceSid + ")"), role + " elevated service grant");
            Check(() => !ServiceLayout.Matches(role, null), role + " missing descriptor");
            Check(() => !ServiceLayout.Matches(role, administrators + "("), role + " malformed descriptor");
            Check(() => !ServiceLayout.Matches(role, administrators + "(A;OICI;FA;;;invalid)"), role + " malformed ACE SID");
            Check(() => !ServiceLayout.Matches(role, administrators + "\0(A;OICI;FA;;;WD)"), role + " embedded NUL");

            RawSecurityDescriptor auto = new RawSecurityDescriptor(administrators);
            auto.SetFlags(auto.ControlFlags | ControlFlags.DiscretionaryAclAutoInherited |
                ControlFlags.DiscretionaryAclAutoInheritRequired);
            Check(() => ServiceLayout.MatchesDescriptor(role, auto), role + " protected auto metadata");
            Check(() => (auto.ControlFlags & ControlFlags.DiscretionaryAclAutoInherited) != 0, role + " input unchanged");
            RawSecurityDescriptor unprotected = new RawSecurityDescriptor(administrators);
            unprotected.SetFlags((unprotected.ControlFlags | ControlFlags.DiscretionaryAclAutoInherited) &
                ~ControlFlags.DiscretionaryAclProtected);
            Check(() => !ServiceLayout.MatchesDescriptor(role, unprotected), role + " auto unprotected");
            RawSecurityDescriptor inherited = new RawSecurityDescriptor(administrators.Replace("(A;OICI;FA;;;BA)", "(A;OICIID;FA;;;BA)"));
            inherited.SetFlags(inherited.ControlFlags | ControlFlags.DiscretionaryAclAutoInherited);
            Check(() => !ServiceLayout.MatchesDescriptor(role, inherited), role + " auto inherited ACE");
            RawSecurityDescriptor foreign = new RawSecurityDescriptor(administrators + "(A;OICI;FA;;;WD)");
            foreign.SetFlags(foreign.ControlFlags | ControlFlags.DiscretionaryAclAutoInherited);
            Check(() => !ServiceLayout.MatchesDescriptor(role, foreign), role + " auto foreign ACE");
            RawSecurityDescriptor wrongGroup = new RawSecurityDescriptor(administrators.Replace("G:SY", "G:BA"));
            wrongGroup.SetFlags(wrongGroup.ControlFlags | ControlFlags.DiscretionaryAclAutoInherited);
            Check(() => !ServiceLayout.MatchesDescriptor(role, wrongGroup), role + " auto changed group");
            RawSecurityDescriptor wrongOwner = new RawSecurityDescriptor(system.Replace("O:SY", "O:" + personal));
            wrongOwner.SetFlags(wrongOwner.ControlFlags | ControlFlags.DiscretionaryAclAutoInherited);
            Check(() => !ServiceLayout.MatchesDescriptor(role, wrongOwner), role + " auto changed owner");
            RawSecurityDescriptor wrongRights = new RawSecurityDescriptor(administrators.Replace("(A;OICI;FA;;;BA)", "(A;OICI;FR;;;BA)"));
            wrongRights.SetFlags(wrongRights.ControlFlags | ControlFlags.DiscretionaryAclAutoInherited);
            Check(() => !ServiceLayout.MatchesDescriptor(role, wrongRights), role + " auto changed rights");
            RawSecurityDescriptor nullAcl = new RawSecurityDescriptor(administrators);
            nullAcl.DiscretionaryAcl = null;
            Check(() => !ServiceLayout.MatchesDescriptor(role, nullAcl), role + " null DACL");
            RawSecurityDescriptor otherFlag = new RawSecurityDescriptor(administrators);
            otherFlag.SetFlags(otherFlag.ControlFlags | ControlFlags.OwnerDefaulted);
            Check(() => !ServiceLayout.MatchesDescriptor(role, otherFlag), role + " changed control flag");
        }
    }
}
