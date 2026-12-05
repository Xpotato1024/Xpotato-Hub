# GitHubのPR・CIを1件だけ読み取る

Hubの実接続に先立ち、承認した1リポジトリのPRを、運用者の端末から読み取り専用で確認する。通常の画面・承認フローは模擬データのまま変更しない。このコマンドは設定を保存せず、GitHub・Hub・Cloudflareに書き込まない。

## 接続の準備

- 対象だけにインストールした専用GitHub Appを使う。権限は Pull requests、Checks、Commit statuses の読み取りと、GitHubが必須とする Metadata のみ。初回はWebhookも付けない。
- 認証側で、対象のリポジトリIDだけに制限した短期インストールトークンを発行する。コマンドは鍵を保存したり、トークンを自動発行・更新したりしない。[GitHubの発行仕様](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app)
- 秘密値と有効期限は、運用者のシークレット管理からコマンドの子プロセスにだけ渡す。トークンをPR、チャット、ヘルプデスク、シェル履歴、共有設定や出力に貼らない。ChatGPTのGitHub連携の認証を流用しない。

| 環境変数 | 設定値 |
| --- | --- |
| `HUB_GITHUB_CANARY_ENABLED` | 明示的に検証する場合のみ `1` |
| `HUB_GITHUB_INSTALLATION_ID` | 承認したインストールの数値ID |
| `HUB_GITHUB_REPOSITORY_ID` / `HUB_GITHUB_OWNER_ID` | 承認したリポジトリと所有者の数値ID |
| `HUB_GITHUB_TOKEN_INSTALLATION_ID` | 信頼できる発行元が指定したトークンのインストールID |
| `HUB_GITHUB_INSTALLATION_TOKEN` / `HUB_GITHUB_TOKEN_EXPIRES_AT` | 短期トークンと有効期限（タイムゾーン付きISO 8601） |

## 実行と判定

設定を渡した端末で、リポジトリのルートから次を実行する。引数は確認するPR番号に置き換える。

```sh
node project-overview/github-canary.mjs --dry-ci 21
```

- `observed`：対象コミットのチェックやコミットステータスを取得した。CI合格という意味ではない。
- `no-checks`：取得は成功したが結果はなかった。「未確認」であり合格ではない。
- `uncertain` / `stale`：判定に使える観測がない。所有者・リポジトリ・PRの変更、認証期限、ページの取りこぼしを確認する。古い観測を採用しない。
- `requiredChecks` は `unknown`、`mergeAuthorized` は常に `false`。マージ候補・マージキュー・全ジョブ数・残り時間はこの検証の対象外。

`observed` と `no-checks` は終了コード0、未確認・期限切れは1、対象未設定・引数不正は2。対象外のリポジトリやフォークのPRは読み替えず、失敗として返す。GitHub Appの実インストールと専用トークンでの確認は別の作業。
