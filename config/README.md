# 設定ファイル

このディレクトリの例ファイルは Git で管理します。既存の tailnet 向け設定例と、実 GitHub App を使う canary / loopback review 向けの `github-readonly.example.env` があります。設定を記入したローカルコピーは Git 管理の対象外とし、コミットしないでください。

GitHub の canary と live review はどちらも既定で無効です。dotenv ファイルは自動で読み込まれません。設定方法は [GitHub live review の手順](../project-overview/github-live-review.md) を参照してください。

レビュー Worker の設定には、[Worker 設定テンプレート](./review-worker.example.env) を Git の無視対象である `config/review-worker.local.env` にコピーして使います。ステージングの Access と任意の D1 の設定手順は [OpenTofu のステージング構成](../infra/cloudflare/staging/README.md) を参照してください。

インストールトークンは資格情報ストアから対象プロセスの環境変数にのみ注入してください。平文の `.env`、起動引数、Git にトークンを記録しないでください。
