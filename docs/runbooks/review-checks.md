# レビュー前の機械検証

CI と同じ Node.js 24.14.0 を使い、リポジトリのルートで次を実行します。各コマンドは Bash と Windows PowerShell の両方で実行できます。失敗したコマンドと対象の版を記録し、修正した版で再確認します。

```sh
npm ci --include=dev --ignore-scripts --no-audit --no-fund
npm --prefix project-overview ci --include=dev --ignore-scripts --no-audit --no-fund
npm run lint
npm run typecheck
npm run check:css-tokens
npm --prefix project-overview run check:css
node scripts/check-text.mjs
npm test
```

| コマンド | 対象 |
| --- | --- |
| `lint` | `server.mjs`、`tailnet-view.mjs`、`apps/local-hub/` の本番用 `.mjs`、色の検査器。未定義名、到達不能コード、重複キーや分岐、読み取り専用の束縛への代入などをエラーにします。 |
| `typecheck` | `packages/hub-contracts/work-claim.ts` とその参照先を TypeScript の strict モードで検査します。JavaScript、契約のテスト、SQLite fixture は対象外です。 |
| `check:css-tokens` | `project-overview/tailwind.css` と `project-overview/ui/` 直下の自作 CSS の宣言値を検査します。対象の色形式と既存例外は [Project Overview の README](../../project-overview/README.md#検証とスタイル) を参照してください。 |
| `check:css` | 固定版 Tailwind で `tailwind.css` をコンパイルし、出力を管理済みの `styles.css` と比較します。差分があれば `npm --prefix project-overview run build:css` で再生成し、生成差分を確認します。 |
| `node scripts/check-text.mjs` | 対象のソース・文書を UTF-8・LF・BOM なしで確認します。 |
| `npm test` | ルートの `node --test` で、Hub、Runner、共有契約、Project Overview、配布関連、色の検査器のテスト全件を実行します。 |

[CI ワークフロー](../../.github/workflows/test.yml) は `main` 宛ての PR の作成、更新、再開、レビュー可能化、編集で実行します。編集イベントにはベースを `main` に変更した場合も含みます。CI の既存チェック名は `npm test` で、個々の結果はステップ名で確認できます。ワークフローはリポジトリの読み取り権限で実行し、公開やデプロイは別の手順で扱います。

機械検証の後は [AGENTS.md](../../AGENTS.md) と対象の設計文書を参照し、変更の意図、契約や権限への影響、トークンの意味、レイアウトや操作性をレビューします。

CI が成功した版だけをレビューに回します。現在の main では必須チェックによるマージ制限を設定していないため、マージ担当者は対象 head の CI 成功を別途確認します。
