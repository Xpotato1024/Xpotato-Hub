# パスキー検証ライブラリのビルド

`apps/local-hub/passkey-verifier-source.mjs` は、固定した `@simplewebauthn/server` の登録・認証オプション生成と検証の計4関数を公開する。ビルドには `package-lock.json` と事前に用意した npm キャッシュを使い、`npm ci --offline --ignore-scripts --include=dev --include=optional --no-audit --no-fund` で依存を展開する。

ビルダーに、チェックアウト外の既存の絶対ディレクトリを指定する。配下の `passkey-verifier/` に CommonJS、ESM、ライセンス一覧、上流の通知原文を出力する。空の出力先を2つ使用し、4ファイルの SHA-256 を個別に照合する。

fixture は `NODE_PATH` と `NODE_OPTIONS` を外し、`node --no-global-search-paths` で実行する。バンドルの出力先とその祖先に `node_modules` がないことを確認する。ソース、CommonJS、ESM の各形式で、架空の RP とメモリ内で生成した P-256 鍵を使い、認証署名の受理とチャレンジ不一致の拒否を確認する。
