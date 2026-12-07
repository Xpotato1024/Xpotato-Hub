# R1B スマホレビューのステージング受入・運用手順（DRAFT）

未マージの #18 を踏まえた提案。リモート設定・デプロイ・実機検証は未実施。

## 公開経路と閲覧範囲

- iPhone のブラウザー UI → Cloudflare Access → 専用 Worker の読み取り専用 fixture プレビュー。初回はカスタム DNS を使わず、テスト専用の `workers.dev` URL を 1 本使う。既存 Node のループバック入口は転送しない。
- `workers.dev` は Access に対応する。対象 Worker で Worker 単位の Access を利用できる場合は有効にする。この経路で保護を確認できない場合は公開を見送る。許可ポリシーは明示した本人 1 名に限定し、不要なプレビュー URL とエイリアスは設定で明示的に無効化する。
- Worker は HTML と API の全経路で Access JWT の署名、audience、issuer、有効期限、本人の識別子を検証し、要求が許可された閲覧範囲内か確認する。検証不能・範囲外は本文を返さず拒否する。
- 検証データとセッションは短命にし、応答には `Cache-Control: no-store` を付ける。ログや Access 通知には PR 本文、差分、fixture の内容、トークンを含めない。
- fixture 受入後、別承認を得た場合のみ、既存の読み取り権限内で指定した 1 リポジトリに限定して実データ閲覧を試す。対象 ID を固定し、権限スコープを追加しない。

## 適用前の確認（別承認後）

1. 対応する設定は OpenTofu で管理し、plan で対象 Worker、許可ポリシーと変更範囲を確認する。適用後に設定を読み戻し、許可対象と公開経路が計画どおりか照合する。IaC 非対応項目は承認対象と読み戻し方法を記録する。
2. Wrangler でのデプロイは別途承認を得てから行う。パイプラインのシークレットをコードに置かない。検証前に対象 URL、許可対象、停止操作を記録する。

## 受入条件

- **実機マイルストーン**。本人が実機 iPhone の Safari で Access にサインインし、fixture の画面と API が同じリポジトリ ID の PR を表示することを手動確認する。実データ段階でも承認済みの 1 リポジトリと一致することを確認する。
- 認証情報なし、偽造、別人、誤った issuer・audience、期限切れを HTML と API の双方で拒否する。対象外リポジトリと別ルートへの直接アクセス（プレビュー URL・エイリアスを含む）でも保護対象の内容を取得できないことを確認する。
- 本人の許可を外し、新規サインインと既存 Safari セッションから HTML・API に再アクセスする。最後に取得できた時刻と拒否を確認した時刻を記録する。既存セッションの即時拒否は実測で証明できた場合にのみ確認済みとする。
- 実機検証と並行して、オフライン fixture で通常表示、別リポジトリ・別 PR・別 SHA の混入拒否、取得中の版更新、打ち切り、パッチ欠落を検証する。

## 停止・巻き戻し（別承認後）

1. 認証迂回、対象外データの露出、失効後の拒否を確認できない場合、または検証終了時は、専用 Worker の `workers.dev` 公開を無効化する。プレビュー URL・エイリアスも無効であることを読み戻す。Access の保護は公開停止を確認するまで維持する。
2. 本人の許可を取り消し、既存の Access セッションを失効させる。実データ段階では専用 Worker のリポジトリ接続も解除する。
3. 未認証とサインイン済み Safari の両方で、正規 URL と別ルートから HTML・API の内容を取得できないことを確認する。停止を確認できない間は再開しない。巻き戻しは公開を無効にした状態で承認済みの設定・Worker 版へ戻し、再公開は別承認後に受入条件を再確認する。

## 一次資料

- [Cloudflare Workers の Access 設定](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
- [Cloudflare Access JWT の検証](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
