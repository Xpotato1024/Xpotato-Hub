# 第三者コンポーネントのライセンス

Windows 版の `xpotato-hub.exe` には Node.js ランタイム、Hub の画面で使用するデジタル庁デザインシステム由来の CSS と Primer Octicons のアイコンが含まれます。Hub 本体の Apache-2.0 ライセンスはルートの `LICENSE` を参照してください。

| コンポーネント | インストール先での表示 |
| --- | --- |
| Node.js | SEA のビルドに使った公式 Windows x64 配布物の `LICENSE` 全文を `licenses/Node-LICENSE.txt` に収録します。Node.js および同梱コンポーネントの著作権表示とライセンス条件はこのファイルに記載されています。 |
| デジタル庁デザインシステム（DADS） | ボタンとテキスト入力の CSS は MIT ライセンスです。上流のライセンス全文を `licenses/DADS-LICENSE.txt` に、取得元・コミット・対象ファイル・ハッシュを `licenses/DADS-SOURCE.json` に収録します。リポジトリ内の原本は [`third_party/dads/`](third_party/dads/) にあります。 |
| Primer Octicons | [mark-github 16](https://primer.style/octicons/icon/mark-github-16/) のパスを使用します。上流のコミットと MIT ライセンス全文は、配布物にも入る [表示モジュール](project-overview/ui/project-label.mjs) に収録しています。 |
| XDG Core | Apache-2.0。固定配布物の LICENSE・NOTICE・PROVENANCE.json と取得元を、ソースでは [third_party/xdg-core](third_party/xdg-core/)、Windows インストール先では `licenses/xdg-core/` に同梱します。 |
