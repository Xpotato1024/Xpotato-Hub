# GitHub レビューのローカル起動

通常の `review.html` では模擬レビューを開きます。GitHub の PR を表示するには、運用者が以下の環境変数を設定して、リポジトリのルートから `node project-overview/server.mjs` を実行します。

- `HUB_GITHUB_CANARY_ENABLED=1` と `HUB_GITHUB_LIVE_REVIEW_ENABLED=1`
- `HUB_GITHUB_INSTALLATION_ID`、`HUB_GITHUB_REPOSITORY_ID`、`HUB_GITHUB_OWNER_ID` に承認済みの ID
- `HUB_GITHUB_INSTALLATION_TOKEN` に対象の 1 リポジトリに限定した読み取り専用のインストールトークン
- `HUB_GITHUB_TOKEN_INSTALLATION_ID` にトークンのインストール ID、`HUB_GITHUB_TOKEN_EXPIRES_AT` に有効期限（ISO 8601）

トークンはサーバープロセスに環境変数として渡します。更新時は新しい環境変数でサーバーを起動し直します。`http://127.0.0.1:4173/review.html?source=github&pr=<PR番号>` を開きます。`<PR番号>` は対象リポジトリの正の整数に置き換えてください。同じリポジトリ内にベースとヘッドがある PR を表示できます。

このサーバーは起動した端末で運用者本人だけが使うループバック専用です。ポート転送、トンネル、リバースプロキシなどで別の端末に転送したり、ネットワークに公開したりしないでください。ブラウザーの同一オリジン制約などの保護は、同じ端末上のプロセスがサーバーに直接リクエストを送ることを防ぎません。

サーバーは GitHub App の対象リポジトリと PR を取得前後に照合します。取得上限とタイムアウトは canary と共通です。自動再試行はありません。画面には取得時点で GitHub が返したチェック結果と、コミットに報告された実行状況を表示します。チェック結果が見つからなかった場合と、情報を取得できなかった場合は表示が異なります。どのコミットがテストされたか、マージに必要なチェックをすべて通過したかは確認していません。
