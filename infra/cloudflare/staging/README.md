# Cloudflare ステージング構成

この OpenTofu ルートは、既存のステージング専用レビュー Worker 1 件に対する Cloudflare Access と、任意のステージング D1 を定義します。既定ではすべて無効です。Worker 全体のレビュー用 Access は指定した IdP 1 件と所有者のメールアドレス 1 件に限定し、セッションを 1 時間とします。`staging_worker_id` には Cloudflare が割り当てた Worker ID を指定します。この構成が管理する Cloudflare リソースは Access アプリケーションと D1 のみです。ローカル Hub は従来どおり DNS 設定なしで利用できます。[Access の固定スキーマ](https://github.com/cloudflare/terraform-provider-cloudflare/blob/v5.30.0/docs/resources/zero_trust_access_application.md)・[D1 の固定スキーマ](https://github.com/cloudflare/terraform-provider-cloudflare/blob/v5.30.0/docs/resources/d1_database.md)

Runner 用 Access は別のアプリケーションとして定義し、同じ Worker の専用ステージングホスト上で `/runner/v1` と `/runner/v1/*` だけを保護します。Service Auth で、明示承認済みの既存ステージング Runner サービストークン 1 件を許可します。

## ローカルでの検証

CI と同じ OpenTofu 1.10.7 を使い、このディレクトリで実行します。Cloudflare 資格情報と実環境の変数は不要です。

```sh
tofu fmt -check
tofu init -backend=false -lockfile=readonly -input=false
tofu validate
tofu test -no-color
tofu test -no-color -var-file=staging.tfvars.example
```

初回の `init` では固定版 Cloudflare provider を取得します。構成テストは `staging.tftest.hcl` の `mock_provider` と `command = plan` に限定します。Cloudflare API に接続せず、既定のリソース件数がゼロであること、所有者限定 Access と D1 の構成、Runner 用 Access の対象パスと単一トークン、必須値の欠落や不正な入力の拒否を検査します。ホスト名と Worker の対応や、実環境での認証とパスの適用範囲は別途確認します。いずれかのコマンドが失敗した場合、またはテスト結果が成功 11 件、失敗 0 件、スキップ 0 件と一致しない場合は中止します。実環境に対する plan と apply は未実施です。Git 管理下の `.terraform.lock.hcl` を Linux と Windows の amd64 向けに再生成するには、同じディレクトリで次を実行します。

```sh
tofu providers lock -platform=linux_amd64 -platform=windows_amd64
```

CI ではルートの既定値とローカル用の `staging.tfvars.example` の両方で同じテストを実行し、どちらも既定でリソースを作成しないことを確認します。

[OpenTofu のテスト仕様](https://opentofu.org/docs/v1.10/cli/commands/test/)

## 別途承認後のステージング作業

1. ローカル検証を完了し、専用ステージングアカウントと、そのアカウント専用に分離した state の保管場所を確認します。この構成にはリモートバックエンド、秘密管理 provider、state 移行の定義を含めません。
2. 指定アカウントに対象 Worker が存在し、ステージング専用で、プレビュー URL とエイリアスが無効であることを確認します。#39 のローカル用 Wrangler 設定は `workers_dev = false` と `preview_urls = false` です。Worker のデプロイ、D1 バインディングとマイグレーションは別途 Wrangler で管理します。[レビュー Worker の PR #39](https://github.com/Xpotato1024/Xpotato-Hub/pull/39)
3. `staging.tfvars.example` を元に Git 管理外の入力を用意します。Access を有効にする場合はアカウント ID、Worker ID、所有者メール、IdP ID を入力し、前項の確認後に `staging_worker_verified` と `enable_staging_access` を有効にします。D1 が必要な場合だけ `create_staging_d1` を有効にします。Access または D1 の作成後に対応する有効化フラグを `false` にすると、リソースブロックに `prevent_destroy` がある間は削除計画が拒否されます。実 plan と apply は別途承認された作業でのみ行い、そのときに限り、対象アカウントに限定した API トークンを `CLOUDFLARE_API_TOKEN` で渡します。実入力、state、保存した plan、トークンは Git 管理外に保管します。保存する plan のファイル名には `.tfplan` を使います。
4. 将来 Access を適用した後、`staging_access_audience` 出力を `ACCESS_AUDIENCE` に設定します。`REVIEW_ORIGIN` と `ACCESS_ISSUER` は末尾スラッシュのない正規の HTTPS オリジン、`ACCESS_SUBJECT` は所有者の JWT の `sub` と完全一致する値を設定します。issuer と subject は運用担当者が確認し、OpenTofu による探索は行いません。Worker が JWT の署名、有効期間、発行元、audience、subject を検証する前提です。任意の D1 を作成した場合は `staging_d1_database_id` を別途承認された Wrangler のバインディングに使います。[Worker 設定テンプレート](../../../config/review-worker.example.env)

## Runner 用 Access の有効化条件

オフラインのモックテストでは、フィクスチャ内で架空の値を使って `enable_staging_runner_access` を `true` にできます。Runner と Worker の連携は未提供です。今回の変更範囲では apply とサービストークンの発行を行いません。

1. 実 plan の準備では、隔離された専用ステージングアカウント内の対象 Worker と、同じ Worker にすでに割り当てられている専用ホストの対応を確認します。レビュー用 Access と Runner 用 Access の対象経路、および Worker 側で両者の JWT audience を区別する認証境界をレビューします。
2. 対応と認証境界のレビューが済み、実 plan が別途承認されたら、隔離ステージング専用の入力で `enable_staging_access` と `enable_staging_runner_access` を `true` にできます。小文字の専用ホストを `staging_runner_host` に指定し、確認済みの対応を `staging_runner_host_verified = true` で明示します。`staging_runner_token_id` には、Runner 用として明示承認を受けた既存のステージングサービストークン 1 件の ID を小文字 UUID で指定します。トークンのクライアント ID やシークレットを IaC に入力しないでください。
3. 保存した実 plan で、対象アカウント、ホスト、2 つのパス、Service Auth の単一トークン ID を照合し、差分が Runner 用 Access に限られることを確認します。宛先の `public` はホスト名を指定する Access の保護対象種別です。apply は、適用対象となるその plan のレビューを完了し、apply 自体の承認を別途得た場合に限ります。[Cloudflare Workers の Access 設定](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
4. 承認済みの隔離ステージングで apply した後、経路を開放して製品トラフィックを流す前に、承認済み Runner が認証され、匿名リクエストと未承認トークンが拒否されることを実環境で確認します。`/runner/v1` とその配下の両方に Service Auth が適用され、`/runner/v10` などの範囲外はレビュー用 Access のままであることを確認します。レビュー用 audience の JWT は Runner 側で、Runner 用 audience の JWT はレビュー側で拒否されることも確認します。

## ステージング Access の撤去

1. Access と `prevent_destroy` を残した状態で、ステージング Worker に到達できるすべての経路を無効化します。
2. 匿名リクエストが拒否されることと、固定の所有者に発行された認証情報および既存の Access セッションが失効済みであることを確認します。Runner 用 Access を有効にしていた場合は、承認済みトークンと発行済みの Runner 用認証情報の失効も確認します。
3. 両方を確認した後に限り、別途承認を受け、Access の `prevent_destroy` を外すための変更を独立して行います。その後、削除の実 plan を確認し、承認を受けて apply します。リソースブロックを削除すると `prevent_destroy` も構成から消えるため、ブロックの削除でも保護を外せます。

このディレクトリをステージングの Access と D1 の構成の正本とし、同じリソースを別の IaC 定義に重複登録しません。公開経路や認証境界の設計判断は ADR に記録し、この手順から参照します。[ADR 一覧](../../../docs/decisions/README.md)
