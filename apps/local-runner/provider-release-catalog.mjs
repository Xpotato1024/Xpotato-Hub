// Windows x64 向けの検証済みリリースを固定する。更新時は配布元のメタデータと再照合する。
export const PROVIDER_RELEASE_CATALOG = Object.freeze([
  // https://api.github.com/repos/openai/codex/releases/tags/rust-v0.172.0
  Object.freeze({
    provider: 'codex',
    version: '0.172.0',
    platform: 'win32',
    arch: 'x64',
    format: 'raw-exe',
    origin: 'https://github.com',
    url: 'https://github.com/openai/codex/releases/download/rust-v0.172.0/codex-x86_64-pc-windows-msvc.exe',
    size: 416707888,
    algorithm: 'sha256',
    digest: '3f42b12274b353ecb3ec555e6c8d0a43f6c6cb29c3a546179bc12dee4855deb6',
  }),
  // https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json
  Object.freeze({
    provider: 'google-antigravity',
    version: '1.5.25',
    platform: 'win32',
    arch: 'x64',
    format: 'raw-exe',
    origin: 'https://storage.googleapis.com',
    url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.25-4542227695927296/windows-x64/cli_windows_x64.exe',
    size: 281153824,
    algorithm: 'sha512',
    digest: 'e1fed5a7e87a1235822a3714f898481bffa0597be98fa72bc6b1fce7e31930daf1b0d47c1d6ba949202d8853862551b3c9ab382d7c935a7af0e1d0bbc646f2e5',
  }),
  // https://claude.ai/install.ps1
  // https://downloads.claude.ai/claude-code-releases/2.1.332/manifest.json
  Object.freeze({
    provider: 'anthropic',
    version: '2.1.332',
    platform: 'win32',
    arch: 'x64',
    format: 'raw-exe',
    origin: 'https://downloads.claude.ai',
    url: 'https://downloads.claude.ai/claude-code-releases/2.1.332/win32-x64/claude.exe',
    size: 403083424,
    algorithm: 'sha256',
    digest: 'e6652f9170a07df45f1db3e0520f1df0f7b385181ff74f70f49398a67b5fd320',
  }),
]);
