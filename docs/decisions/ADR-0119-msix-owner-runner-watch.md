# MSIX 版 Hub の所有者認可と Runner の前景待機

> 文書管理番号 ADR-0119

- 日付：2026-12-08
- 状態：提案
- 適用範囲：[Draft #103](https://github.com/Xpotato1024/Xpotato-Hub/pull/103) の `74ff04a` で共通化した登録レビューの起動・停止を前提とする、同一端末・同一 Windows ユーザーの x64 MSIX。今回の実装は既存 v1 起動レコードのデータ検証。

## 不変条件

Hub と Runner は、承認済みの同じパッケージファミリー・Windows ユーザー SID と、同じローカルの登録キュー・証明書指紋・Runner／端末／論理プロファイルの組に固定する。ネイティブ入口は既存の `expectedPackage()` と `installedRoot()` を先に通す。`GetCurrentPackageFamilyName` が返すファミリー名を発行元まで照合し、`GetCurrentPackagePath` が返すルートに入口自身と固定の Node・スクリプトがあることを確認する。引数、環境変数、JSON はパッケージ ID の根拠に使わない。[既存ガード](../../scripts/distribution/windows/msix-payload/boot.cpp) · [Windows API](https://learn.microsoft.com/en-us/windows/win32/api/appmodel/nf-appmodel-getcurrentpackagefamilyname)

パッケージに入れるのは固定のコードとアセット。v1 起動レコードの `grantOwnerId` は付与者の照合値で、操作許可は外部の承認原本で判断する。所有者要求ごとに既存の所有者検証と同一 Origin 条件を通し、現行の `provider-setup` と `provider-account-consent`、登録の期限・失効状態、同じ mTLS 指紋と稼働中キューの `queueId` を確認する。Runner は対象の受領時と子プロセス開始前に mTLS 経由で承認を再確認し、端末側で実行 SID・プロファイル、固定 CLI の実体・版を検証する。照合不能や失効時は該当操作を閉じる。[登録リスナー](../../apps/local-hub/registered-review-listener.mjs) · [所有者側の要求](../../apps/local-hub/provider-codex-login.mjs) · [承認原本](../../apps/local-runner/provider-setup-grants.mjs)

## 起動とデータの経路

| 対象 | 承認後に接続する固定経路 |
| --- | --- |
| Hub | 登録済みアプリ ID `<PFN>!Hub` を所有者が明示起動 → `HubBoot.exe` → パッケージ内 `bin\node.exe` と `hub-entry.mjs`。正規の台帳と既存の起動設定を検証後、SEA と同じ `createRegisteredReviewLifecycle` で既存のループバック登録リスナー、Web、再照合を起動し、停止時に閉じる。 |
| Runner | 登録済みアプリ ID `<PFN>!Runner` を所有者が明示起動 → `RunnerBoot.exe` → パッケージ内 `bin\node.exe` と `apps\local-runner\cli.mjs`。配備時に固定した単一の外部 Runner 設定と固定操作 `watch` で前景待機し、既存の mTLS リスナーだけに接続する。停止時は子プロセスと待機を終了する。 |
| 外部の台帳と選択 | 非パッケージ側の通常インストーラーが Windows の既知フォルダーから解決した `LocalApplicationData` を `L` とする。通常版と同じ `L\Xpotato\data\hub\tasks.json` と `L\Xpotato\hub\provider-owner-binding.json` を候補とする。`L\Xpotato\hub\provider-authority\` の固定名 `provider-launch.json`、`provider-setup-grants.json` と `codex-home\` を既存の保護ポリシーで扱う。 |
| 登録キューと Runner 設定 | キューは Hub の既存ローカル配備設定が固定する絶対パス、Runner 設定は配備元が対象 SID と組にして固定する既存 `runner.json` の絶対パス。起動レコード中の `queuePath` は Hub 側の固定値と完全一致させ、`queueId` はリスナーが開いた同じ DB と照合する。選択ファイル、アプリ起動引数、HTTP 要求から新しいパスを受け取らない。 |

将来の実起動は引数なしの固定経路を提案する。任意引数、シェル中継、リモート実行の入口を設けない。現行 MSIX の合成 Hub `--data` と Runner `--help`／`fingerprint` は現状の試験経路。通常版の台帳・選択ファイルの配置照合を再利用し、MSIX 入口のコード実体は OS 管理ルートで検証する。現行の通常版設定は Inno の exe パスと環境変数を使うため、実起動には信頼済み配備元から固定値を渡す専用の接続が必要。既存のループバック待受・ポート・信頼設定を使う。[マニフェスト](../../scripts/distribution/windows/msix-payload/AppxManifest.xml) · [既存の配置照合](../../apps/local-runner/provider-owner-binding-windows.mjs) · [共通ライフサイクル](../../apps/local-hub/registered-review-lifecycle.mjs)

## 受入条件

`LocalApplicationData` の文字列一致から共有を推定しない。標準ユーザーの承認済み隔離試験で、非パッケージの配備元・Hub・Runner が参照する対象について、ハンドルから解決したパス、ボリュームとファイル ID、所有者、DACL を照合する。台帳や SQLite のジャーナル、Runner 状態を含め、作成・再オープン後も意図した外部の実体に到達することを確認する。リダイレクト、別実体、既存 ACL 条件の不適合、固定の配備設定を解決できない場合は実経路を有効にしない。[Windows のファイルシステム動作](https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-behind-the-scenes)

既存 v1 レコードの単体検証では、4,096 バイト以下の UTF-8 の完全なフィールド集合、独立に得た照合値との一致、重複・追加項目の拒否を確認する。`queueId` と `grantOwnerId` の実効性は稼働中のキュー・承認原本で判定する。[純粋データテスト](../../test/provider-launch-record-data.test.mjs)

## ホスト CI での合成ファイル検証

GitHub ホストの Windows CI では、既存の署名済み Hub スモークが使う外部の合成タスク JSON 1 件を対象にする。非パッケージの診断と、パッケージ ID・配置を照合した CI 専用 HubBoot が、それぞれ同じハンドルで読取りの前後に正規パス、ボリュームシリアルと 128 ビットのファイル ID、所有者と DACL の SDDL を確認する。HubBoot は非パッケージ側の結果と一致してから Node を起動する。既存の HTTP 照合と停止を終えた後、非パッケージ側が開き直して同じ結果を得た場合に `MSIX_RUNTIME_FILE_OBJECT=PASS caller=HOSTED_ELEVATED` を記録する。[診断](../../scripts/distribution/windows/msix-payload/file-object-ci.cpp) · [インストール検証](../../scripts/distribution/windows/msix-payload/install-ci.ps1)

この結果の適用範囲は、昇格済みのホスト CI 呼び出し元と、CI の一時ルートにある合成 JSON に限る。標準ユーザーによる対話起動での外部ファイル共有は未検証であり、通常版の配置先、Runner、SQLite ジャーナルの作成・再オープンも引き続き受入条件に残る。

照合には各プロセスの Windows トークンから取得したユーザー SID と、同じファイルハンドルで読んだバイト列の SHA-256 も含める。署名やインストールの前に、非パッケージ診断で合成ファイルの欠落、内容変更による照合値の変化、パスの別表記、空ファイル、サイズ上限超過を検査する。照合結果の用途は合成ファイルの読取り検証に限る。実起動に必要な配備元と登録の期限・失効の照合は未接続のままとする。
