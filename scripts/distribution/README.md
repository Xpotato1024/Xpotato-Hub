# Local Windows x64 executable

Build from this checkout on Windows x64 with an official Node.js 26 build that supports `node --build-sea`. Pass the absolute path to an existing directory outside the checkout. The build creates `xpotato-hub.exe` and refuses to replace an existing file. This is an unsigned local build. The app's `npm test` workflow still runs on Node.js 24.

```powershell
node scripts/distribution/build.mjs C:\local-builds\hub
& C:\local-builds\hub\xpotato-hub.exe --data C:\hub-work\tasks.json --port 4317
```

The executable embeds the same server and web assets used by the source app. It runs without an installed Node.js runtime. Supply an existing, valid Hub JSON file explicitly. UI updates use that file and the app's normal backup behavior. The listener binds to `127.0.0.1`. Read the URL from stdout when using `--port 0`. Press Ctrl+C to stop and remove the unpacked application files.

To exercise the actual output from a test runner, set `HUB_SEA_TEST_EXE` to the absolute executable path and optionally set `HUB_SEA_TEST_DATA` to a valid test JSON file for the read-only HTTP smoke test. The smoke test uses an isolated temporary directory because Windows child-process termination is abrupt.

```powershell
node --test scripts/distribution/sea.test.mjs
```
