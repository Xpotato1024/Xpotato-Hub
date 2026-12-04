// 固定した架空のスナップショット。各 project は単一 repo なので project + number で参照できる。
// 実データで PR を識別するには repo ID + PR番号が必要。
export const projects = [
  { id: 'komorebi', name: '木もれび文庫', code: 'KOMOREBI' },
  { id: 'nagi', name: '凪の観測室', code: 'NAGI' },
];

function pr(number, title, summary, inspect, details = {}) {
  const head = 'demo-' + number + '-b';
  // base はブランチ名ではなく、評価した時点のベースコミットを表す。
  const base = 'demo-' + (details.project ?? 'komorebi') + '-base-b';
  return {
    project: 'komorebi', number, title, summary, inspect, head, base,
    ciHead: head, ciBase: base, ciProvider: 'github', ciSource: 'check-run', ciStatus: 'success',
    reviewedHead: null, reviewedBase: null, connected: true, merged: false, parents: [], date: null,
    ...details,
  };
}

export const items = [
  pr(128, '本棚の並び順を記憶する',
    '本棚を開き直したとき、最後に選んだ並び順を復元します。',
    '現行のベースで親PRの設定項目を取り込み直せているか検証し、本棚に戻って並び順を確認する。',
    { date: '2026-12-07', parents: [{
      number: 119, kind: 'confirmed',
      integration: { status: 'verified', parentHead: 'demo-119-b', head: 'demo-128-b', base: 'demo-komorebi-base-a' },
    }] }),
  pr(126, '読書メモにしおりを追加',
    '長いメモから、しおりを付けた段落に戻れるようにします。',
    '親PRの段落IDが取り込まれたあと、しおりの復帰位置を確認する。',
    { date: '2026-12-09', parents: [{ number: 122, kind: 'confirmed' }] }),
  pr(125, '貸出期限の通知文を整える',
    '期限前日と当日の案内を読み分けられる文面に変更します。',
    '更新された文面を最新の変更で読み直す。',
    { reviewedHead: 'demo-125-a', date: '2026-12-07' }),
  pr(124, '蔵書検索に読みがなを加える',
    'かな表記でも本が見つかるよう、索引を拡張します。',
    '索引の正規化を先に取り込む必要があるか確認する。',
    { parents: [{ number: 122, kind: 'candidate' }] }),
  pr(123, '表紙の代替テキストを表示',
    '表紙画像に説明文を付けます。依存情報は記録されていません。',
    '依存する変更と検証結果を特定する。', { parents: null, ciHead: null, ciBase: null, ciStatus: 'unknown' }),
  pr(122, '段落と索引に共通IDを付ける',
    'メモと索引が同じ段落を参照できる識別子を導入します。',
    '同名の章が複数ある本でも識別子が重ならないか確認する。',
    { date: '2026-12-07' }),
  pr(121, '巻ごとの目次をまとめる',
    '巻をまたぐ目次をまとめます。章リンクの変更と相互に依存しています。',
    '章リンク側と取り込み順を見直し、循環を解く。',
    { parents: [{ number: 120, kind: 'confirmed' }], date: '2026-12-11' }),
  pr(120, '章リンクに巻番号を含める',
    '複数巻で重複する章リンクを区別します。',
    '目次の変更との相互依存を見直す。',
    { parents: [{ number: 121, kind: 'confirmed' }] }),
  pr(119, '本棚の設定項目を追加',
    '本棚ごとの表示設定を保持する領域を追加しました。',
    'この設定を使う子PRの確認に進む。',
    { merged: true, reviewedHead: 'demo-119-b', reviewedBase: 'demo-komorebi-base-b', date: '2026-12-04' }),
  pr(117, '引用の出典を折りたたむ',
    '出典を開閉できるようにします。最後の記録以降は未接続です。',
    '接続が戻ったあと、最新の状態を取得して確認する。',
    { connected: false, ciHead: null, ciBase: null, ciStatus: 'unknown', parents: null }),
  pr(128, '観測一覧に風向きを追加',
    '風向きを方角と短い説明で表示します。',
    '狭い画面で方角と時刻を読み分けられるか確認する。',
    { project: 'nagi', date: '2026-12-08' }),
  pr(114, '観測メモの余白を整える',
    '長い観測メモを小さな画面で読みやすくします。',
    '現在の変更に対応した検証結果を確認する。',
    { project: 'nagi', ciHead: 'demo-114-a' }),
];
