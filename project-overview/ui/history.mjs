import {createHistorySession} from "../application/history.mjs";

const displayTime = new Intl.DateTimeFormat("ja-JP", {
  timeZone:"Asia/Tokyo", year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit",
});
const labels = {approval:"承認", change:"変更", dependency:"依存関係", handoff:"引き継ぎ", review:"レビュー"};

export function historyPanel(doc, hostId, options) {
  const element = suffix => doc.getElementById(hostId + "-" + suffix);
  const toggle = element("toggle"), body = element("body"), status = element("status");
  const rows = element("rows"), more = element("more"), ack = element("ack"), reload = element("reload");
  const sessions = new Map();
  const listeners = new AbortController();
  const listenerOptions = {signal:listeners.signal};
  let active;
  let activeTaskId;
  let shownPage;

  function item(event) {
    const line = doc.createElement("li");
    line.dataset.eventSeq = String(event.seq);
    const meta = doc.createElement("small"), time = doc.createElement("time");
    time.dateTime = new Date(event.at).toISOString();
    time.textContent = displayTime.format(event.at);
    meta.append(time);
    const kind = doc.createElement("span");
    kind.textContent = labels[event.kind];
    meta.append(kind);
    const title = doc.createElement("strong");
    title.textContent = event.title;
    line.append(meta, title);
    if (event.taskIds.length) {
      const tasks = doc.createElement("span");
      tasks.textContent = event.taskIds.map(options.taskLabel).join(" · ");
      line.append(tasks);
    }
    if (event.target) {
      const details = doc.createElement("details");
      const summary = doc.createElement("summary");
      const refs = doc.createElement("code");
      const {repositoryId, prNumber, revision:number, head, base} = event.target;
      summary.textContent = options.repoLabel(repositoryId) + " #" + prNumber + " · rev " + number;
      refs.textContent = "head " + head + " · base " + base;
      details.append(summary, refs);
      line.append(details);
    }
    return line;
  }

  function paint() {
    const state = active?.state;
    toggle.hidden = !active;
    const hint = element("hint");
    if (hint) hint.hidden = !!active;
    toggle.setAttribute("aria-expanded", String(!!state?.open));
    body.hidden = !state?.open;
    if (!state?.open) return;
    if (shownPage !== state.page) {
      rows.replaceChildren(...(state.page?.events ?? []).map(item));
      shownPage = state.page;
    }
    more.hidden = !state.page?.hasMore || state.error;
    more.disabled = state.loading;
    reload.hidden = state.loading;
    reload.textContent = state.error ? "再試行" : "新しい変更を確認";
    if (ack) ack.hidden = !active.canAcknowledge();
    const count = state.page?.events.length;
    status.textContent = state.loading ? "読み込み中…" : state.error ? "履歴を読み込めませんでした。" :
      state.notice || (count ? "履歴 · " + count + " 件" : "この範囲に履歴はありません。");
  }

  toggle.addEventListener("click", () => active?.toggle(), listenerOptions);
  more.addEventListener("click", () => {
    if (doc.activeElement === more) status.focus();
    active?.more();
  }, listenerOptions);
  reload.addEventListener("click", () => active?.reload(), listenerOptions);
  ack?.addEventListener("click", () => {
    active?.acknowledge();
    status.focus();
  }, listenerOptions);

  return {
    select(projectId, taskId = null) {
      const key = projectId && JSON.stringify([projectId, taskId]);
      if (key && !sessions.has(key)) {
        const session = createHistorySession({projectId, taskId}, {...options,
          changed:() => { if (active === session) paint(); },
        });
        sessions.set(key, session);
      }
      const next = sessions.get(key);
      if (active === next && key) return;
      active = next;
      activeTaskId = next ? taskId : undefined;
      rows.replaceChildren();
      shownPage = undefined;
      paint();
    },
    refreshAfterTaskWrite(taskId) {
      if (activeTaskId === taskId) return active?.refreshAfterTaskWrite();
    },
    dispose() {
      active = undefined;
      sessions.clear();
      listeners.abort();
    },
  };
}
