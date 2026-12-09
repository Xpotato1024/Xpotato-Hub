param([Parameter(Mandatory)][string]$GuiBuildRoot)

$ErrorActionPreference = 'Stop'

function Assert-FileHash {
    param([string]$Path, [string]$Expected)

    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Expected) {
        throw "SHA256 mismatch for $Path"
    }
}

function Assert-NoHubInstallation {
    param([string[]]$Paths)

    foreach ($path in $Paths) {
        if (Test-Path -LiteralPath $path) {
            throw "Unexpected installation or data path: $path"
        }
    }
}

if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or
    [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP) -or
    -not [IO.Path]::IsPathFullyQualified($env:RUNNER_TEMP)) {
    throw 'Run this smoke test on the Windows GitHub Actions runner with an absolute RUNNER_TEMP.'
}

    if ($env:HUB_GUI_CONSENT_RUNNER -cne 'github-hosted' -or -not $env:GITHUB_STEP_SUMMARY) {
        throw 'GUI consent verification requires the disposable GitHub-hosted Windows workflow step.'
    }
    if (-not [IO.Path]::IsPathFullyQualified($GuiBuildRoot)) {
        throw 'The GUI build root must be an absolute path from the installer smoke step.'
    }
    $buildRoot = Get-Item -LiteralPath $GuiBuildRoot
    if (-not $buildRoot.PSIsContainer -or ($buildRoot.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        $buildRoot.Name -cnotmatch '^hub-installer-[a-f0-9]{32}$' -or
        $buildRoot.Parent.FullName -ine [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')) {
        throw 'The GUI build root must be the installer smoke directory directly under RUNNER_TEMP.'
    }

    $guiWork = Join-Path $buildRoot.FullName "gui-consent-$([guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Path $guiWork | Out-Null
    $previousTemp = $env:TEMP
    $previousTmp = $env:TMP
    try {
        try {
            $env:TEMP = $guiWork
            $env:TMP = $guiWork
            Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class HubConsentWindows
{
    private const uint GetText = 0x000D;     // WM_GETTEXT
    private const uint GetCheck = 0x00F0;    // BM_GETCHECK
    private const uint ClickButton = 0x00F5; // BM_CLICK
    private const uint AbortIfHung = 0x0002;
    private delegate bool WindowCallback(IntPtr window, IntPtr data);

    [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] private static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint thread);
    [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder value, uint size, out uint needed);
    [DllImport("user32.dll")] private static extern bool EnumThreadWindows(uint thread, WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, WindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsChild(IntPtr parent, IntPtr window);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int GetClassNameW(IntPtr window, StringBuilder value, int capacity);
    [DllImport("user32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, UIntPtr parameter, StringBuilder text, uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll", ExactSpelling = true)]
    private static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message, UIntPtr parameter, IntPtr data, uint flags, uint timeout, out UIntPtr result);
    [DllImport("user32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool PostMessageW(IntPtr window, uint message, UIntPtr parameter, IntPtr data);

    private static string ObjectName(IntPtr handle)
    {
        var name = new StringBuilder(256);
        return handle != IntPtr.Zero && GetUserObjectInformationW(handle, 2, name, (uint)name.Capacity * 2, out _)
            ? name.ToString() : "";
    }

    public static string DesktopBlocker()
    {
        using (var process = Process.GetCurrentProcess())
        {
            if (process.SessionId == 0 || !Environment.UserInteractive || ObjectName(GetProcessWindowStation()) != "WinSta0")
                return "the runner process has no interactive WinSta0 session";
        }

        // Require the runner thread and the current input desktop to be on WinSta0\Default.
        // https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-openinputdesktop
        var input = OpenInputDesktop(0, false, 0x0001); // DESKTOP_READOBJECTS
        if (input == IntPtr.Zero)
            return "the runner cannot open the input desktop";
        try
        {
            return ObjectName(input) == "Default" && ObjectName(GetThreadDesktop(GetCurrentThreadId())) == "Default"
                ? "" : "the active input desktop and runner thread are not both on WinSta0\\Default";
        }
        finally { CloseDesktop(input); }
    }

    private static bool Owns(Process process, IntPtr window)
    {
        return window != IntPtr.Zero && !process.HasExited &&
            GetWindowThreadProcessId(window, out uint pid) != 0 && pid == (uint)process.Id;
    }

    private static string WindowClass(IntPtr window)
    {
        var name = new StringBuilder(128);
        return GetClassNameW(window, name, name.Capacity) != 0 ? name.ToString() : "";
    }

    private static bool IsWizardButtonClass(string windowClass)
    {
        return windowClass == "TNewButton" || windowClass == "Button";
    }

    private static string ReadCaption(IntPtr window)
    {
        var text = new StringBuilder(256);
        if (SendMessageTimeoutW(window, GetText, (UIntPtr)text.Capacity, text, AbortIfHung, 250, out var length) == IntPtr.Zero ||
            length.ToUInt64() >= (ulong)(text.Capacity - 1))
            return null;
        return System.Text.RegularExpressions.Regex.Replace(text.ToString().Replace("&", ""), @"\s+", " ").Trim();
    }

    private static bool IsNextCaption(string caption)
    {
        return caption == "Next" || caption == "Next >" || caption == "Next>";
    }

    private static bool Matches(Process process, IntPtr window, string windowClass, string caption)
    {
        if (!Owns(process, window) || !IsWindowVisible(window))
            return false;
        var actualClass = WindowClass(window);
        if (windowClass == "TNewButton" ? !IsWizardButtonClass(actualClass) : actualClass != windowClass)
            return false;
        var actualCaption = ReadCaption(window);
        return windowClass == "TNewButton" && caption == "Next >"
            ? IsNextCaption(actualCaption) : actualCaption == caption;
    }

    private static string WizardButtonDiagnostic(Process process, IntPtr wizard)
    {
        if (!Owns(process, wizard) || !IsWindowVisible(wizard) || WindowClass(wizard) != "TWizardForm")
            return "";

        var buttons = new List<string>();
        EnumChildWindows(wizard, (window, unused) =>
        {
            if (!Owns(process, window) || !IsWindowVisible(window) || !IsChild(wizard, window))
                return true;
            var windowClass = WindowClass(window);
            if (!IsWizardButtonClass(windowClass))
                return true;

            // Emit only fixed pilot labels. Unexpected window text stays out of the CI log.
            var caption = ReadCaption(window);
            if (!IsNextCaption(caption) && caption != "< Back" && caption != "Cancel" &&
                caption != "Install" && caption != "Finish")
                caption = "<unrecognized>";
            buttons.Add(windowClass + " '" + caption + "' enabled=" + IsWindowEnabled(window));
            return buttons.Count < 12;
        }, IntPtr.Zero);
        return buttons.Count == 0 ? " Visible wizard buttons: none." :
            " Visible wizard buttons (up to 12): " + string.Join("; ", buttons) + ".";
    }

    public static IntPtr WaitFor(Process process, IntPtr parent, string windowClass, string caption, int seconds)
    {
        var elapsed = Stopwatch.StartNew();
        while (elapsed.Elapsed.TotalSeconds < seconds)
        {
            if (process.HasExited)
                throw new InvalidOperationException("Setup exited before showing " + caption + " (exit " + process.ExitCode + ").");
            var matches = new List<IntPtr>();
            WindowCallback collect = (window, unused) =>
            {
                if ((parent == IntPtr.Zero || IsChild(parent, window)) && Matches(process, window, windowClass, caption))
                    matches.Add(window);
                return true;
            };
            if (parent == IntPtr.Zero)
            {
                foreach (ProcessThread thread in process.Threads)
                    EnumThreadWindows((uint)thread.Id, collect, IntPtr.Zero);
            }
            else if (Owns(process, parent))
            {
                EnumChildWindows(parent, collect, IntPtr.Zero);
            }
            if (matches.Count == 1)
                return matches[0];
            if (matches.Count > 1)
                throw new InvalidOperationException("Ambiguous installer control: " + caption + WizardButtonDiagnostic(process, parent));
            Thread.Sleep(100);
        }
        throw new TimeoutException("Timed out waiting for the installer control: " + caption + WizardButtonDiagnostic(process, parent));
    }

    private static bool RadioHasState(Process process, IntPtr wizard, IntPtr radio, string caption, uint expected)
    {
        return IsChild(wizard, radio) && Matches(process, radio, "TNewRadioButton", caption) &&
            SendMessageTimeoutW(radio, GetCheck, UIntPtr.Zero, IntPtr.Zero, AbortIfHung, 250, out var result) != IntPtr.Zero &&
            result.ToUInt32() == expected;
    }

    public static void AssertLicenseSelection(Process process, IntPtr wizard, string acceptCaption, string refuseCaption, bool accepted)
    {
        var accept = WaitFor(process, wizard, "TNewRadioButton", acceptCaption, 10);
        var refuse = WaitFor(process, wizard, "TNewRadioButton", refuseCaption, 10);
        var next = WaitFor(process, wizard, "TNewButton", "Next >", 10);
        var elapsed = Stopwatch.StartNew();
        while (elapsed.Elapsed.TotalSeconds < 10)
        {
            if (!Owns(process, wizard))
                break;
            if (RadioHasState(process, wizard, accept, acceptCaption, accepted ? 1u : 0u) &&
                RadioHasState(process, wizard, refuse, refuseCaption, accepted ? 0u : 1u) &&
                IsChild(wizard, next) && Matches(process, next, "TNewButton", "Next >") &&
                IsWindowEnabled(next) == accepted)
                return;
            Thread.Sleep(100);
        }
        throw new TimeoutException("License radios and Next did not reach the expected state for accepted=" + accepted + "." +
            WizardButtonDiagnostic(process, wizard));
    }

    public static void Click(Process process, IntPtr parent, string windowClass, string caption, int seconds)
    {
        var control = WaitFor(process, parent, windowClass, caption, seconds);
        if (!Owns(process, parent) || !Matches(process, control, windowClass, caption) || !IsChild(parent, control) ||
            !IsWindowEnabled(parent) || !IsWindowEnabled(control) ||
            !PostMessageW(control, ClickButton, UIntPtr.Zero, IntPtr.Zero))
            throw new InvalidOperationException("Could not click the enabled installer control: " + caption);
    }
}
'@
            $desktopBlocker = [HubConsentWindows]::DesktopBlocker()
            if ($desktopBlocker) {
                $message = "GUI consent verification: SKIPPED because $desktopBlocker. No GUI consent assertions ran."
                Write-Host "::notice::$message"
                Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value $message
                return
            }
            Write-Host 'Interactive desktop verified for the runner process.'

            $output = Join-Path $buildRoot.FullName 'setup output'
            $hubExe = Join-Path $output 'xpotato-hub.exe'
            $verifierDir = Join-Path $output 'passkey-verifier'
            $hubLicense = Join-Path $output 'LICENSE'
            $nodeLicense = Join-Path $buildRoot.FullName 'node-v26.14.0-win-x64\LICENSE'
            $iscc = Join-Path $buildRoot.FullName 'inno\ISCC.exe'
            Assert-FileHash $hubLicense 'CFC7749B96F63BD31C3C42B5C471BF756814053E847C10F3EB003417BC523D30'
            $defines = @("/DHubExePath=$hubExe", "/DNodeLicensePath=$nodeLicense", "/DHubLicensePath=$hubLicense",
                "/DPasskeyVerifierDir=$verifierDir", "/DHubOutputDir=$guiWork", "/DPilotDataRoot=$guiWork", '/DGuiConsentPilot=1')
            & $iscc @defines (Join-Path $PSScriptRoot 'hub.iss')
            if ($LASTEXITCODE -ne 0) { throw "GUI pilot compilation exited with code $LASTEXITCODE." }

            $setup = Join-Path $guiWork 'xpotato-hub-gui-pilot-setup-x64.exe'
            $program = Join-Path $guiWork 'program'
            $data = Join-Path $guiWork 'data'
            $tasksPath = Join-Path $data 'tasks.json'
            $uninstaller = Join-Path $program 'unins000.exe'
            $pilotPaths = @($program, $data)
            $accept = 'I accept the agreement'
            $refuse = 'I do not accept the agreement'
            # en-US captions from the pinned compiler. Win32 captions carry accelerator markers.
            # https://raw.githubusercontent.com/jrsoftware/issrc/is-6_7_4/Files/Default.isl
            function Assert-GuiLicenseSelection($Process, $Wizard, [bool]$Accepted) {
                [HubConsentWindows]::AssertLicenseSelection($Process, $Wizard, $accept, $refuse, $Accepted)
            }

            function Stop-OwnedProcess([Diagnostics.Process]$Process) {
                try {
                    if (-not $Process.HasExited) {
                        $Process.Kill($true)
                        if (-not $Process.WaitForExit(5000)) {
                            throw "Owned GUI pilot process $($Process.Id) did not exit after termination."
                        }
                    }
                } finally {
                    $Process.Dispose()
                }
            }

            try {
                foreach ($scenario in @('refuse', 'accept')) {
                    Assert-NoHubInstallation $pilotPaths
                    $log = Join-Path $guiWork "$scenario.log"
                    $process = Start-Process -FilePath $setup -WorkingDirectory $guiWork -PassThru `
                        -ArgumentList "/NOSTYLE /NORESTART /LOG=`"$log`""
                    try {
                        $wizard = [HubConsentWindows]::WaitFor($process, [IntPtr]::Zero, 'TWizardForm', 'Setup - Xpotato Hub (GUI Pilot)', 15)
                        $null = [HubConsentWindows]::WaitFor($process, $wizard, 'TNewStaticText', 'License Agreement', 10)
                        Assert-GuiLicenseSelection $process $wizard $false
                        Assert-NoHubInstallation $pilotPaths
                        $expectedExit = 2
                        if ($scenario -eq 'refuse') {
                            [HubConsentWindows]::Click($process, $wizard, 'TNewRadioButton', $refuse, 10)
                            Assert-GuiLicenseSelection $process $wizard $false
                            [HubConsentWindows]::Click($process, $wizard, 'TNewButton', 'Cancel', 10)
                            $dialog = [HubConsentWindows]::WaitFor($process, [IntPtr]::Zero, '#32770', 'Exit Setup', 10)
                            [HubConsentWindows]::Click($process, $dialog, 'Button', 'Yes', 10)
                        } else {
                            [HubConsentWindows]::Click($process, $wizard, 'TNewRadioButton', $accept, 10)
                            Assert-GuiLicenseSelection $process $wizard $true
                            Assert-NoHubInstallation $pilotPaths
                            [HubConsentWindows]::Click($process, $wizard, 'TNewButton', 'Next >', 10)
                            $null = [HubConsentWindows]::WaitFor($process, $wizard, 'TNewButton', 'Install', 10)
                            Assert-NoHubInstallation $pilotPaths
                            [HubConsentWindows]::Click($process, $wizard, 'TNewButton', 'Install', 10)
                            [HubConsentWindows]::Click($process, $wizard, 'TNewButton', 'Finish', 45)
                            $expectedExit = 0
                        }
                        if (-not $process.WaitForExit(10000)) { throw "The GUI $scenario setup did not exit." }
                        if ($process.ExitCode -ne $expectedExit) {
                            throw "The GUI $scenario setup exited with code $($process.ExitCode), expected $expectedExit."
                        }
                    } finally {
                        Stop-OwnedProcess $process
                    }
                    if ($scenario -eq 'refuse') { Assert-NoHubInstallation $pilotPaths }
                }

                Assert-FileHash (Join-Path $program 'xpotato-hub.exe') (Get-FileHash -LiteralPath $hubExe -Algorithm SHA256).Hash
                Assert-FileHash (Join-Path $program 'LICENSE') (Get-FileHash -LiteralPath $hubLicense -Algorithm SHA256).Hash
                $initialData = ConvertFrom-Json -InputObject (Get-Content -LiteralPath $tasksPath -Raw) -AsHashtable -NoEnumerate
                $tasks = $initialData
                if ($initialData -is [System.Collections.IDictionary]) { $tasks = $initialData['tasks'] }
                if ($tasks -isnot [array] -or $tasks.Count -ne 0) { throw 'GUI pilot did not initialize an empty task collection.' }
                $tasksHash = (Get-FileHash -LiteralPath $tasksPath -Algorithm SHA256).Hash
                if (-not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'GUI pilot uninstaller is missing.' }
            } finally {
                if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
                    $log = Join-Path $guiWork 'uninstall.log'
                    $process = Start-Process -FilePath $uninstaller -WorkingDirectory $guiWork -PassThru -WindowStyle Hidden `
                        -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG=`"$log`""
                    try {
                        if (-not $process.WaitForExit(30000)) { throw 'GUI pilot uninstall timed out.' }
                        if ($process.ExitCode -ne 0) { throw "GUI pilot uninstall exited with code $($process.ExitCode)." }
                        # Inno's temporary second phase removes the program directory after the launcher exits.
                        $wait = [Diagnostics.Stopwatch]::StartNew()
                        while ((Test-Path -LiteralPath $program) -and $wait.Elapsed.TotalSeconds -lt 10) {
                            Start-Sleep -Milliseconds 100
                        }
                        Assert-NoHubInstallation @($program)
                    } finally {
                        Stop-OwnedProcess $process
                    }
                }
            }
            Assert-FileHash $tasksPath $tasksHash
        } finally {
            $env:TEMP = $previousTemp
            $env:TMP = $previousTmp
            # The disposable hosted runner removes its temporary workspace after the job.
        }
        Write-Host 'GUI consent verification: PASS. Refusal left no state; explicit acceptance installed; uninstall preserved the ledger.'
        Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value 'GUI consent verification: PASS. Refusal and cancellation left no pilot installation or data. Explicit acceptance enabled Next, Install created the pilot and its data, and uninstall removed the pilot while preserving its data.'
    } catch {
        Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value 'GUI consent verification: FAILED. See the GUI consent step log. The installer smoke result is reported independently.'
        throw
    }
