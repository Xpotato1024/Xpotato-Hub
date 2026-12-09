# Xpotato Hub レビュー用 Worker フィクスチャ

`GET /` はレビュー画面、`GET /api/reviews` は同じレビューの JSON を返します。どちらも架空の `example/fixture-repo` 1 件のみを表示します。`HEAD` は同じ認証とステータス判定を行い、本文を返しません。クエリ付き URL、別オリジン、未定義のパスは `404`、対象パスのその他のメソッドは `405` です。全応答に `Cache-Control: no-store` と CSP を設定します。レビューの読み込み元は Worker 内の固定データです。

## ローカルスモークと CI

リポジトリルートで Node.js 22 以上を使い、次を実行します。CI も同じコマンドを使えます。

```sh
node --test apps/review-worker/worker.test.mjs
```

テストは Worker の `fetch` を直接呼び出します。一時 RSA 鍵を Node.js 標準機能でメモリ上に生成し、時刻と JWKS 取得を注入します。正しく署名された `type: 'app'` の JWT で HTML と JSON の `200` を確認します。JWT の欠落・偽造、`type: 'org'` または `type` の欠落、発行元・対象アプリ・主体の不一致、有効期間の違反、別オリジン・未定義ルートへのリクエストも検証します。この手順はネットワーク、トンネル、Cloudflare アカウント、実 JWT、認証情報を使いません。

Wrangler が手元にある場合は、同じモジュールをローカルの Workers ランタイムで起動できます。

```sh
wrangler dev --config apps/review-worker/wrangler.toml --local --ip 127.0.0.1 --local-protocol https
```

ローカル開発用証明書を信頼したクライアントで、Wrangler が表示する HTTPS URL の `/` と `/api/reviews` にアクセスします。設定値を与えない既定状態では、両方の `GET` と `HEAD` が `503` と `Cache-Control: no-store` を返し、`HEAD` の本文は空です。認証成功の確認には上記の Node テストを使います。端末上の Wrangler スモークと Cloudflare Access の設定確認は、実行結果をここでは記録していません。

## Worker の認証契約

| 実行時の値 | 内容 |
| --- | --- |
| `REVIEW_ORIGIN` | 受け付ける正規 HTTPS オリジン。末尾スラッシュ、パス、クエリを含めない。 |
| `ACCESS_ISSUER` | 信頼する Access JWT の `iss` と完全一致する正規 HTTPS オリジン。末尾スラッシュを含めない。 |
| `ACCESS_AUDIENCE` | 許可するアプリケーションの audience。JWT の `aud` に完全一致する値が必要。 |
| `ACCESS_SUBJECT` | 許可する JWT の `sub`。完全一致が必要。 |

いずれかの設定が欠落または不正な場合は `503` です。Worker は `CF-Access-Jwt-Assertion` ヘッダーの JWT に対し、署名方式 `RS256`、発行元、対象アプリ、主体、`exp`・`nbf`・`iat` を検証します。JWT の `type` はアプリケーショントークンを示す `app` と完全に一致する必要があり、`org` や `type` の欠落は `403` になります。[Cloudflare Access のアプリケーショントークン仕様](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)時刻は整数の Unix 秒で、許容する時計ずれは 0 秒です。JWKS は設定された発行元の `/cdn-cgi/access/certs` から取得します。取得は 1 回、リダイレクト不可、ヘッダーと本文を合わせた取得時間は最大 2 秒、本文は最大 64 KiB、鍵は最大 32 件です。JWT または鍵の検証に失敗すると一律に `403` を返します。

同梱の Wrangler 設定はローカル起動用です。`workers.dev` とプレビュー URL は無効で、ルート、バインディング、認証情報は定義していません。
