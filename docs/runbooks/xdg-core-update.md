# Hub に同梱する XDG Core の更新

Hub は `third_party/xdg-core/` の固定版を読みます。Hub の起動・Windows
実行ファイルのビルドに、XDG CLI、npm レジストリや GitHub への接続は不要です。
同梱するのは判定関数であり、作業開始やマージの権限を付与するものではありません。

更新時は XDG のコミットを固定し、そのコミットの `packages/xdg-core` で
`npm pack --offline --ignore-scripts` を実行します。別の場所に展開し、配布内容を
レビューしてから既存のパック内容を置き換えます。パックと展開ファイルの
SHA-256、およびコミットを `SOURCE.json` に記録します。上流の
`PROVENANCE.json`・`LICENSE`・`NOTICE` と原出典のライセンスを保持します。
Hub 側で関数本体を複製・修正せず、互換性の問題は上流の更新で解決します。

`npm test` で既存評価の挙動と同梱ファイルの一致を確認し、Windows 配布の
ビルドでアセットと表示用ライセンスを確認します。
