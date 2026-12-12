# @xpotato/xdg-core

[English](README.md) | [日本語](README.ja.md)

アプリケーションから渡された実行記録、レビューの証拠、作業の割り当て候補を評価するNode.jsライブラリです。
すでにそれらの記録を持つツールがあり、XDGの実行ホストを起動せずに記録を確認したい場合に使います。
通常のPython CLI利用では、このパッケージは必要ありません。

実行時の依存パッケージやネットワーク通信はなく、タスクの保存・実行も行いません。
Node.js 24以降が必要です。製品全体については[XDGのREADME](../../README.ja.md)から確認してください。

## パッケージを作成して使う

内容を確認したリポジトリのチェックアウトで実行します。

```sh
cd packages/xdg-core
npm pack
```

生成されたtarballを、利用するアプリケーションのディレクトリで
`npm install /absolute/path/to/xpotato-xdg-core-0.1.0.tgz`としてインストールします。
npmレジストリには公開していません。`private: true`は誤ったレジストリ公開を防ぐ設定です。

例えば、不完全な実行計画を渡すと、実行成功として扱わずに拒否します。

```js
import { classifyDelegatedExecutionEvidence } from '@xpotato/xdg-core'

const result = classifyDelegatedExecutionEvidence(null, [], Date.now())
console.log(result)
// { status: 'blocked', code: 'INVALID_PLAN' }
```

## 評価する関数を選ぶ

| 関数 | 渡すもの | 結果の意味 |
| --- | --- | --- |
| `classifyDelegatedExecutionEvidence(plan, receipts, now)` | 承認済みの実行計画、観測したコマンド・ファイルのハッシュ・時刻、呼び出し側の現在時刻 | 記録が計画に合い、レビューに進める状態か |
| `evaluateReviewEvidence(snapshot, expected, ownerId)` | CI・レビュー・依存関係の観測、対象リビジョンと所有者 | その状態をレビューできるか。`permissionGranted`は常にfalse |
| `adviseAssignments(snapshot)` | 計画済みのタスク、依存関係、エージェント、権限、空き容量、時刻 | 作業の割り当て候補。容量の予約や実行は行わない |

完全な入力例は、
[公開APIのテスト](https://github.com/Xpotato1024/xpotato-dev-governance/blob/main/packages/xdg-core/test/public-api.test.mjs)と
[割り当てのテスト](https://github.com/Xpotato1024/xpotato-dev-governance/blob/main/packages/xdg-core/test/assignment-advisor.test.mjs)を参照してください。
入力形式を固定した互換APIであり、汎用のモデル選択サービスや承認サービスではありません。

## 組み込む前に互換条件を確認する

`adviseAssignments`は、次の入力条件を維持しています。

- `requestedBy.kind`は`dot`または`orchestrator`です。これは通信上のラベルであり、特定のエージェント製品の導入を求めるものではありません。
- 割り当ての役割は`implement`、`review`、`research`、`test`です。
- エージェントの生存確認時刻が60秒より古ければ、古い情報として扱います。
- 容量は0以上32以下の整数です。

利用側が自分の記録をこの形式に変換する必要があります。
これらの制限は、この互換パッケージの仕様であり、すべてのXDGプロジェクトの初期値ではありません。
開発上の由来と固定リビジョンは、別の[コード出典資料](../../docs/ja/maintainers/code-origins.md)にまとめています。

観測の真正性、独立したレビュアーの識別、時刻の管理、操作の認可、作業の保存と実行は、利用側が担当します。
関数がレビュー可能と判断しても、リリースやマージの権限は付与されません。
内部のトランザクション用アダプターは配布パッケージに含めません。

## パッケージへの変更を検証する

リポジトリのルートで実行します。

```sh
npm --prefix packages/xdg-core test
npm --prefix packages/xdg-core run test:pack
```

2つ目のコマンドは、実際に梱包した成果物を別の利用環境にインストールし、公開APIを確認します。

## ライセンスと帰属表示

[Apache License 2.0](LICENSE)が適用されます。
[NOTICE](NOTICE)、[PROVENANCE.json](PROVENANCE.json)、元の
[ライセンス](licenses/hub/LICENSE)と[NOTICE](licenses/hub/NOTICE)に、上流の帰属と変更履歴を保持しています。
ライセンスの条件は英語の原文に定めています。
