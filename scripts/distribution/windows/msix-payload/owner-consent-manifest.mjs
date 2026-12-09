// Offline fixture. Keep Identity Name aligned with boot.cpp.
// Generate a fresh crypto.randomUUID() per fixture and use the same subject with the existing MSIX publisher-ID tool.
const publisherPattern = /^CN=Xpotato Owner Consent CI-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/;
const desktopVersion = '10.0.19041.0';
const args = process.argv.slice(2);

if (args.length !== 1 || !publisherPattern.test(args[0])) {
  process.stderr.write('Expected one publisher subject: CN=Xpotato Owner Consent CI-<fresh lowercase UUIDv4>\n');
  process.exitCode = 1;
} else {
  process.stdout.write(`<?xml version="1.0" encoding="utf-8"?>
<Package xmlns="http://schemas.microsoft.com/appx/manifest/foundation/windows10"
         xmlns:uap="http://schemas.microsoft.com/appx/manifest/uap/windows10"
         xmlns:uap10="http://schemas.microsoft.com/appx/manifest/uap/windows10/10"
         xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"
         IgnorableNamespaces="uap uap10 rescap">
  <Identity Name="Xpotato.HubRunner.Runtime" Publisher="${args[0]}"
            Version="1.0.0.0" ProcessorArchitecture="x64" />
  <Properties>
    <DisplayName>Xpotato Owner Consent CI</DisplayName>
    <PublisherDisplayName>Xpotato Owner Consent CI</PublisherDisplayName>
    <Logo>StoreLogo.png</Logo>
  </Properties>
  <Resources><Resource Language="en-us" /></Resources>
  <Dependencies>
    <TargetDeviceFamily Name="Windows.Desktop" MinVersion="${desktopVersion}"
                        MaxVersionTested="${desktopVersion}" />
  </Dependencies>
  <Applications>
    <Application Id="OwnerConsent" Executable="HubBoot.exe"
                 uap10:RuntimeBehavior="packagedClassicApp" uap10:TrustLevel="mediumIL">
      <uap:VisualElements DisplayName="Xpotato Owner Consent CI"
                          Description="Displays the isolated first-owner consent test."
                          Square44x44Logo="Square44x44Logo.png"
                          Square150x150Logo="Square150x150Logo.png" BackgroundColor="transparent" />
    </Application>
  </Applications>
  <Capabilities><rescap:Capability Name="runFullTrust" /></Capabilities>
</Package>
`);
}
