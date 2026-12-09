# パスキー検証ライブラリのビルド

パッケージを固定して、配布に組み込む前にソース、CommonJS、ESM の各入口を検証する。
ソース起動側の注入元は `apps/local-hub/passkey-verifier-source.mjs` とし、登録・認証のオプション生成と検証の計4関数を公開する。

`package.json` を変更したら、リポジトリのルートで以下を実行し、生成した `package-lock.json` を同じ変更に含める。
ビルドには、確定したロックファイルから `npm ci --ignore-scripts` で用意した依存関係を使う。
esbuild の環境別オプション依存も必要になる。

```sh
npm install --package-lock-only --ignore-scripts --no-audit --no-fund
```

作業用に承認済みの、チェックアウト外にある既存の絶対ディレクトリを指定する。
`passkey-verifier/` に2形式のバンドルとライセンスの一覧、原文の通知を出力する。
同じロックファイルから別々の出力先にビルドし、4ファイルの SHA-256 が一致することを確認する。

```sh
node scripts/distribution/build-passkey-verifier.mjs "<絶対ビルドディレクトリ>"
node --no-global-search-paths scripts/distribution/check-passkey-verifier.mjs "<絶対ビルドディレクトリ>/passkey-verifier"
```

検証用ディレクトリには `node_modules` のない場所を使う。その親ディレクトリも同様に確認し、`NODE_PATH` と `NODE_OPTIONS` は外す。
検証は架空の RP とメモリ内で生成した鍵を使い、認証署名の受け入れとチャレンジ不一致の拒否を確認する。

## SEA と MSIX に組み込む段階

- 両形式で `apps/local-hub/vendor/passkey-verifier.mjs` を配布時の注入元とする。通常の Hub 用モジュールと同じ相対パスに展開し、配布用の起動処理から読み込む。
- SEA はビルド作業ディレクトリで作った ESM を SEA の生成アセットに追加する。ランチャーが展開するキーの一覧も合わせる。CJS は SEA メイン内で直接読み込む構成を検証する場合に使う。
- MSIX は指定コミットのソースとロックファイルから専用ディレクトリで生成する。配布対象の生成アセット3点のパスと SHA-256 を同じコミットに記録する。`--inspect` は記録を Git blob から読み、ステージングでは生成したバイトを照合してから、ESM を静的 import 検査に、3点ともペイロードマニフェストに加える。
- 配布物には `licenses/passkey-verifier-licenses.json` と `licenses/passkey-verifier-NOTICES.txt` を収録する。バンドル中の法的コメントと、既存の LICENSE、NOTICE、第三者通知も収録する。配布前に一覧と上流配布物を照合し、ルート外の追加通知やライセンス条件がある場合は収録内容に反映する。
- Node 26 Windows x64 で、作業ツリーや npm パッケージを参照できない状態の SEA と MSIX から読み込めることを確認する。既存の機械検証と配布検証を通し、テレメトリーと認可の経路も確認する。
