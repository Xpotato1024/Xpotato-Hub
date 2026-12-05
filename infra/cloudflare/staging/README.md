# Cloudflare ステージング構成

この OpenTofu ルートは、既存のステージング専用レビュー Worker 1 件に対する Cloudflare Access と、任意のステージング D1 を定義します。既定では両方とも無効です。Access は指定した IdP 1 件と所有者のメールアドレス 1 件に限定し、セッションを 1 時間とします。`staging_worker_id` には Cloudflare が割り当てた Worker ID を指定します。この構成が管理する Cloudflare リソースは Access アプリケーションと D1 のみです。ローカル Hub は従来どおり DNS 設定なしで利用できます。[Access の固定スキーマ](https://github.com/cloudflare/terraform-provider-cloudflare/blob/v5.30.0/docs/resources/zero_trust_access_application.md)・[D1 の固定スキーマ](https://github.com/cloudflare/terraform-provider-cloudflare/blob/v5.30.0/docs/resources/d1_database.md)

## ローカルでの検証

OpenTofu 1.10 以上 2.0 未満を使い、このディレクトリで実行します。Cloudflare 資格情報と実環境の変数は不要です。

```sh
tofu fmt -check
tofu init -backend=false
tofu validate
tofu test -filter=staging.tftest.hcl
```

初回の `init` では固定版 Cloudflare provider を取得します。取得後のテストは `mock_provider` と `command = plan` を使い、Cloudflare API に接続せず、既定のリソース件数がゼロであること、単一 Worker に対する所有者限定 Access と D1 の構成、本人用の値を省略した場合の拒否を検査します。手動検証では OpenTofu 1.13.11 と Cloudflare provider 5.30.0 を使用し、`tofu init -backend=false`、`tofu validate`、mock plan テスト全 3 件が成功しました。Linux と Windows の両方で使える `.terraform.lock.hcl` も生成済みです。実環境に対する plan と apply は未実施です。`.terraform.lock.hcl` は Git 管理の対象です。Linux と Windows の amd64 向けの lock を再生成するには、同じディレクトリで次を実行します。

```sh
tofu providers lock -platform=linux_amd64 -platform=windows_amd64
```

[OpenTofu のテスト仕様](https://opentofu.org/docs/v1.10/cli/commands/test/)

## 別途承認後のステージング作業

1. ローカル検証を完了し、専用ステージングアカウントと、そのアカウント専用に分離した state の保管場所を確認します。この構成にはリモートバックエンド、秘密管理 provider、state 移行の定義を含めません。
2. 指定アカウントに対象 Worker が存在し、ステージング専用で、プレビュー URL とエイリアスが無効であることを確認します。#39 のローカル用 Wrangler 設定は `workers_dev = false` と `preview_urls = false` です。Worker のデプロイ、D1 バインディングとマイグレーションは別途 Wrangler で管理します。[レビュー Worker の PR #39](https://github.com/Xpotato1024/Xpotato-Hub/pull/39)
3. `staging.tfvars.example` を元に Git 管理外の入力を用意します。Access を有効にする場合はアカウント ID、Worker ID、所有者メール、IdP ID を入力し、前項の確認後に `staging_worker_verified` と `enable_staging_access` を有効にします。D1 が必要な場合だけ `create_staging_d1` を有効にします。Access または D1 の作成後に対応する有効化フラグを `false` にすると、リソースブロックに `prevent_destroy` がある間は削除計画が拒否されます。実 plan と apply は別途承認された作業でのみ行い、そのときに限り、対象アカウントに限定した API トークンを `CLOUDFLARE_API_TOKEN` で渡します。実入力、state、保存した plan、トークンは Git 管理外に保管します。保存する plan のファイル名には `.tfplan` を使います。
4. 将来 Access を適用した後、`staging_access_audience` 出力を `ACCESS_AUDIENCE` に設定します。`REVIEW_ORIGIN` と `ACCESS_ISSUER` は末尾スラッシュのない正規の HTTPS オリジン、`ACCESS_SUBJECT` は所有者の JWT の `sub` と完全一致する値を設定します。issuer と subject は運用担当者が確認し、OpenTofu による探索は行いません。Worker が JWT の署名、有効期間、発行元、audience、subject を検証する前提です。任意の D1 を作成した場合は `staging_d1_database_id` を別途承認された Wrangler のバインディングに使います。[Worker 設定テンプレート](../../../config/review-worker.example.env)

## ステージング Access の撤去

1. Access と `prevent_destroy` を残した状態で、ステージング Worker に到達できるすべての経路を無効化します。
2. 匿名リクエストが拒否されることと、固定の所有者に発行された認証情報および既存の Access セッションが失効済みであることを確認します。
3. 両方を確認した後に限り、別途承認を受け、Access の `prevent_destroy` を外すための変更を独立して行います。その後、削除の実 plan を確認し、承認を受けて apply します。リソースブロックを削除すると `prevent_destroy` も構成から消えるため、ブロックの削除でも保護を外せます。

このディレクトリをステージングの Access と D1 の構成の正本とし、同じリソースを別の IaC 定義に重複登録しません。公開経路や認証境界の設計判断は ADR に記録し、この手順から参照します。[ADR 一覧](../../../docs/decisions/README.md)
