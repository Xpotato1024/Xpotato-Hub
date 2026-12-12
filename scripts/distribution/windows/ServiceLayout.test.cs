using System;
using XpotatoHub.Distribution.Windows;

internal static class ServiceLayoutTest
{
    private static int checks;
    private static void Check(bool value) { checks++; if (!value) throw new Exception("check " + checks); }
    private static void Main()
    {
        foreach (ServiceLayout.DirectoryRole role in Enum.GetValues(typeof(ServiceLayout.DirectoryRole)))
        {
            string good = ServiceLayout.Build(role);
            Check(ServiceLayout.Matches(role, good));
            Check(!ServiceLayout.Matches(role, good.Replace("O:SY", "O:S-1-5-21-100-200-300-1001")));
            Check(!ServiceLayout.Matches(role, good.Replace("D:P", "D:")));
            Check(!ServiceLayout.Matches(role, good + "(A;OICI;FA;;;WD)"));
            Check(!ServiceLayout.Matches(role, good + "(A;OICI;FA;;;BU)"));
            Check(!ServiceLayout.Matches(role, good + "(A;OICI;FA;;;AU)"));
            Check(!ServiceLayout.Matches(role, good + "(A;OICI;FA;;;S-1-5-21-100-200-300-1001)"));
            Check(!ServiceLayout.Matches(role, good.Replace("(A;OICI;FA;;;BA)", "(A;OICIID;FA;;;BA)")));
            Check(!ServiceLayout.Matches(role, null));
            Check(!ServiceLayout.Matches(role, "invalid"));
        }
        Check(!ServiceLayout.Matches(ServiceLayout.DirectoryRole.Release, ServiceLayout.Build(ServiceLayout.DirectoryRole.State)));
        Check(!ServiceLayout.Matches(ServiceLayout.DirectoryRole.State, ServiceLayout.Build(ServiceLayout.DirectoryRole.Release)));
        Check(!ServiceLayout.Matches((ServiceLayout.DirectoryRole)123, ServiceLayout.Build(ServiceLayout.DirectoryRole.Release)));
        Console.WriteLine("{0} checks passed", checks);
    }
}
