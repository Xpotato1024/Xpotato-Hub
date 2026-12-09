import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createManifest } from './build.mjs';

const source = readFileSync(new URL('boot.cpp', import.meta.url), 'utf8');
const appx = readFileSync(new URL('AppxManifest.xml', import.meta.url), 'utf8');

function between(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}

test('owner consent exits before argument routing or Node, and only OK succeeds', () => {
  const fixture = between('#ifdef XPOTATO_MSIX_OWNER_CONSENT_FIXTURE\n', '#endif');
  assert.match(fixture, /constexpr bool matchesOwnerConsentAumid\(std::wstring_view aumid\)/u);
  assert.match(fixture, /static_assert\(matchesOwnerConsentAumid\(/u);
  const entry = between('    if (root.empty()) return 11;',
    '#ifdef XPOTATO_MSIX_FILE_OBJECT_CI\n    if (argc >= 2');
  assert.equal(entry, String.raw`    if (root.empty()) return 11;
#if defined(XPOTATO_MSIX_OWNER_CONSENT_FIXTURE) && defined(XPOTATO_MSIX_HUB)
    wchar_t aumid[APPLICATION_USER_MODEL_ID_MAX_LENGTH + 1];
    UINT32 length = ARRAYSIZE(aumid);
    if (GetCurrentApplicationUserModelId(&length, aumid) != ERROR_SUCCESS ||
        length <= 1 || length > ARRAYSIZE(aumid) || aumid[length - 1] != L'\0') {
        return 18;
    }
    if (!matchesOwnerConsentAumid(std::wstring_view(aumid, length - 1))) return 18;
    {
        if (argc != 1) return 18;
        const int result = MessageBoxW(nullptr,
            L"Select OK to confirm owner setup for this fixture run.",
            L"Xpotato Hub Owner Setup", MB_OKCANCEL | MB_DEFBUTTON2 | MB_SETFOREGROUND);
        return result == IDOK ? 0 : 19;
    }
#endif
`);
  const launchers = source.replace(fixture, '').replace(entry, '');
  assert.doesNotMatch(launchers, /\b(?:matchesOwnerConsentAumid|GetCurrentApplicationUserModelId|MessageBoxW)\b/u);
  assert.doesNotMatch(appx, /<Application\s+Id="OwnerConsent"/u);
});

test('both manifest apps select fixed launchers and the builder’s real runtime layout', () => {
  const layout = createManifest('source-test', new Map());
  const windowsPath = path => path.replaceAll('/', '\\');
  assert.match(appx, /<Identity Name="Xpotato\.HubRunner\.Runtime" Publisher="@PUBLISHER@"/u);
  assert.match(appx, /<Application Id="Hub" Executable="HubBoot\.exe"/u);
  assert.match(appx, /<Application Id="Runner" Executable="RunnerBoot\.exe"/u);
  for (const [name, launcher] of [['hub', 'HubBoot.exe'], ['runner', 'RunnerBoot.exe']]) {
    assert.ok(source.includes('launcherName[] = L' + JSON.stringify(launcher)));
    assert.ok(source.includes('entryPath[] = L' + JSON.stringify(windowsPath(layout.entrypoints[name]))));
  }
  assert.ok(source.includes('node = root + L' + JSON.stringify('\\' + windowsPath(layout.executable))));
});

test('unpackaged and wrong-family launch attempts return before resolving files or starting Node', () => {
  const identity = between('bool expectedPackage()', 'std::wstring installedRoot()');
  assert.match(source, /packageFamily\[\] = L"Xpotato\.HubRunner\.Runtime_" WIDE_TOKEN\(XPOTATO_MSIX_PUBLISHER_ID\)/u);
  assert.match(source, /#ifndef XPOTATO_MSIX_PUBLISHER_ID\n#error/u);
  assert.match(identity, /GetCurrentPackageFamilyName\(&length, family\) == ERROR_SUCCESS &&\s+std::wstring_view\(family\) == packageFamily/u);
  assert.match(source, /int wmain\(int argc, wchar_t\*\* argv\) \{\n    if \(!expectedPackage\(\)\) return 10;\n    const std::wstring root = installedRoot\(\);\n    if \(root.empty\(\)\) return 11;/u);
  assert.equal([...source.matchAll(/\bCreateProcessW\(/gu)].length, 1);
});

test('Node, its entrypoint and its current directory come from the canonical OS package root', () => {
  const installedRoot = between('std::wstring installedRoot()', 'bool externalJson(');
  assert.match(installedRoot, /GetCurrentPackagePath\(&length, root\) != ERROR_SUCCESS \|\| !isCanonical\(root, true\)/u);
  assert.match(installedRoot, /GetModuleFileNameW\(nullptr, module, ARRAYSIZE\(module\)\)/u);
  assert.match(installedRoot, /!samePath\(std::wstring_view\(module, moduleLength\), expectedModule\) \|\|\s+!isCanonical\(expectedModule\)/u);
  assert.match(source, /path\[1\] == L':' && path\[2\] == L'\\\\'/u);
  assert.match(source, /GetFinalPathNameByHandleW\(file, finalPath, ARRAYSIZE\(finalPath\),\s+FILE_NAME_NORMALIZED \| VOLUME_NAME_DOS\)/u);
  assert.match(source, /samePath\(extended, std::wstring_view\(finalPath, length\)\)/u);
  assert.match(source, /entry = root \+ L"\\\\" \+ entryPath;\n    if \(!isCanonical\(node\) \|\| !isCanonical\(entry\)\) return 13;/u);
  assert.match(source, /CreateProcessW\(node\.c_str\(\), command\.data\(\), nullptr, nullptr, FALSE,\s+CREATE_UNICODE_ENVIRONMENT \| EXTENDED_STARTUPINFO_PRESENT, environment\.data\(\),\s+root\.c_str\(\)/u);
});

test('child environment has no inherited Node options, module paths, coverage or cache settings', () => {
  const environment = between('std::wstring childEnvironment()', '// Keep the child');
  assert.match(environment, /GetSystemWindowsDirectoryW\(windows, ARRAYSIZE\(windows\)\)/u);
  assert.deepEqual([...environment.matchAll(/block (?:\+=|=) L"([^"]+)"/gu)].map(([, item]) => item),
    ['NODE_DISABLE_COMPILE_CACHE=1', 'SystemRoot=', 'WINDIR=']);
  assert.deepEqual([...environment.matchAll(/block \+= (\w+);/gu)].map(([, item]) => item), ['windows', 'windows']);
  assert.equal([...environment.matchAll(/block \+= L'\\0';/gu)].length, 3);
  assert.doesNotMatch(source, /\b(?:GetEnvironment\w*|getenv|_wgetenv|_environ|_wenviron)\b/u);
  assert.match(source, /quote\(node\) \+ L" --no-global-search-paths -- " \+ quote\(entry\) \+ args/u);
});

test('mutable fixture inputs have fixed positions and Runner allows only read-only smoke commands', () => {
  const fixture = between('bool externalJson(', '// Each quoted value');
  const argumentsSource = between('std::wstring smokeArguments(', 'std::wstring childEnvironment()');
  assert.match(fixture, /L"\.json"/u);
  assert.match(fixture, /!samePath\(path.substr\(0, inside.size\(\)\), inside\) && isCanonical\(path\)/u);
  assert.match(argumentsSource, /argc == 3 && std::wstring_view\(argv\[1\]\) == L"--data" && externalJson\(argv\[2\], root\)/u);
  assert.match(argumentsSource, /return L" --data " \+ quote\(argv\[2\]\) \+ L" --port 0"/u);
  assert.match(argumentsSource, /argc == 1 \|\| \(argc == 2 && std::wstring_view\(argv\[1\]\) == L"--help"\)/u);
  assert.match(argumentsSource, /argc == 3 && std::wstring_view\(argv\[2\]\) == L"fingerprint" && externalJson\(argv\[1\], root\)/u);
  assert.match(argumentsSource, /return L" " \+ quote\(argv\[1\]\) \+ L" fingerprint"/u);
  assert.match(source, /if \(args\.empty\(\) && !installedHub\) \{[\s\S]*?return 12;\n    \}/u);
});

test('only the product Hub launcher can forward zero arguments', () => {
  const main = source.slice(source.indexOf('int wmain('));
  assert.match(main, /#if defined\(XPOTATO_MSIX_HUB\) && !defined\(XPOTATO_MSIX_FILE_OBJECT_CI\)\n    const bool installedHub = argc == 1;\n#else\n    constexpr bool installedHub = false;\n#endif\n    if \(args\.empty\(\) && !installedHub\)/u);
  const hub = between('std::wstring smokeArguments(', '    if (argc == 1 ||');
  assert.match(hub, /return L" --data " \+ quote\(argv\[2\]\) \+ L" --port 0"/u);
  assert.equal([...hub.matchAll(/\breturn L"/gu)].length, 1);
});

test('Runner observation requires exactly a command and a supported selector and forwards fixed literals', () => {
  const smoke = between('std::wstring smokeArguments(', 'std::wstring childEnvironment()');
  const runner = smoke.slice(smoke.indexOf('#else'));
  const observation = runner.match(/    if \([^\n]+L"provider-observe"[^\n]*\n[\s\S]*?\n    \}/u)?.[0];
  assert.deepEqual(observation?.split('\n').map(line => line.trim()), [
    'if (argc == 3 && std::wstring_view(argv[1]) == L"provider-observe") {',
    'const std::wstring_view provider = argv[2];',
    'if (provider == L"google-antigravity") return L" provider-observe google-antigravity";',
    'if (provider == L"anthropic") return L" provider-observe anthropic";',
    'return {};',
    '}',
  ]);
  assert.equal([...smoke.matchAll(/" ?provider-observe\b/gu)].length, 3);
});

test('the file-object comparison argument is confined to the CI Hub launcher', () => {
  const smoke = between('std::wstring smokeArguments(', 'std::wstring childEnvironment()');
  assert.match(smoke, /#ifdef XPOTATO_MSIX_HUB\n#ifdef XPOTATO_MSIX_FILE_OBJECT_CI\n    if \(argc != 4\) return \{\};\n    --argc;[^\n]*\n#endif/u);
  const main = source.slice(source.indexOf('int wmain('));
  assert.match(main, /return 13;\n#ifdef XPOTATO_MSIX_FILE_OBJECT_CI\n    if \(!verifyAuthority\) \{\n        const std::wstring summary = readFixtureFileObject\(argv\[2\]\);\n        if \(summary\.empty\(\) \|\| summary != argv\[3\]\) \{[\s\S]*?return 17;\n        \}\n    \}\n#endif/u);
});

test('authority fixture activation has no caller-supplied path or provider selector', () => {
  const main = source.slice(source.indexOf('int wmain('));
  assert.match(main, /#ifdef XPOTATO_MSIX_FILE_OBJECT_CI\n    if \(argc >= 2[^\n]+authorityGate\)/u);
  assert.match(main, /argc < 3 \|\| std::wstring_view\(argv\[2\]\) != L"--verify-authority-fixture" \|\|\n\s+!waitForAuthorityRelease/u);
  assert.match(main, /const bool verifyAuthority = argc == 2 && std::wstring_view\(argv\[1\]\) == L"--verify-authority-fixture";/u);
  assert.match(main, /verifyAuthority \? fixtureAuthorityArguments\(\) : smokeArguments\(argc, argv, root\);\n    if \(verifyAuthority && args\.empty\(\)\) return 17;\n#else\n    const std::wstring args = smokeArguments\(argc, argv, root\);\n#endif/u);
});
