# ADR-004: Hubを共同作業の制御・記録に限定する

状態: Accepted（設計方針）、実装/外部接続は未実施。日付: 2026-10-08。

## 背景

ChatGPTの対話、Dots、Hermesから同じ作業を扱いたい。一方、Hub内に別のエージェント基盤を作ると、推論・権限・実行の責務が重複する。

## 決定

Hubはtask/plan/grant/run/result/監査の正本と決定的workerを持つ。AIは交換可能な利用者/実行先。UI/MCP/workerは同じApplication Serviceを利用する。AIの下書き/提案を許し、本人の承認と受入を分ける。管理型runtimeと購読型delegateは別portで扱い、未確認の能力を共通APIへ捏造しない。

## 代替

Hub内LLM orchestrationは重複と管理範囲が増えるため不採用。全クライアントを一律run-start/stopへ抽象化する案は実在能力と一致しないため不採用。単なる手入力台帳への限定は提案/実行要求を扱えず不採用。

## 帰結

新providerは実adapterと適合試験だけを追加する。RAG/汎用chat/スマートホーム/公開SaaSはV1対象外。詳細は[要件](../spec-v2/requirements.md)と[構成](../spec-v2/architecture.md)。
