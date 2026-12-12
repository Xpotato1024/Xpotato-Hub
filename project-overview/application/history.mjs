import {compareHistoryKeys, FIRST_VISIT_MS, HISTORY_PAGE_SIZE, historyCursor, historyRequest, normalizeHistoryEvent} from "../domain/history.mjs";

// Snapshot the checked rows so a changing source cannot expand the page during normalization.
export function checkedHistoryPage({events, hasMore, next}) {
  const length = Array.isArray(events) ? events.length : -1;
  if (!Number.isInteger(length) || length < 0 || length > HISTORY_PAGE_SIZE || typeof hasMore !== "boolean" ||
      (hasMore ? length !== HISTORY_PAGE_SIZE : next !== null)) throw new Error("Invalid history page");
  return {events:Array.from({length}, (_, i) => events[i]), hasMore, next};
}

// A session holds one visible page. The newest key survives paging so an
// acknowledgment covers exactly the completed window, even if new events arrive.
export function createHistorySession(scope, {read, now, storage, changed}) {
  const project = scope.taskId === null;
  const storageKey = "hub.demo.history.v1." + scope.projectId;
  let acknowledged = null;
  let window;
  let newest = null;
  let retry;
  let pageIsNewest = true;
  let loadingNewest = false;
  let refreshPending = false;
  const state = {open:false, loading:false, page:null, error:false, notice:""};

  function readAcknowledgment() {
    try {
      const value = JSON.parse(storage()?.getItem(storageKey) ?? "null");
      const {since} = historyRequest({...scope, since:value});
      if (since && (!acknowledged || compareHistoryKeys(since, acknowledged) > 0)) acknowledged = since;
    } catch { /* Keep the tab's last valid cursor if storage is unavailable. */ }
    return acknowledged;
  }

  function firstRequest() {
    const since = project ? readAcknowledgment() : null;
    const from = project && !since ? Math.max(0, now() - FIRST_VISIT_MS) : 0;
    return historyRequest({...scope, from, since});
  }

  async function load(request) {
    if (state.loading) return;
    state.loading = true;
    loadingNewest = !request.before;
    state.error = false;
    state.notice = "";
    changed();
    try {
      const page = checkedHistoryPage(await read(request));
      const events = page.events.map(normalizeHistoryEvent);
      let previous = request.before;
      for (const event of events) {
        const key = historyCursor(scope, event);
        if (event.projectId !== scope.projectId || (!project && !event.taskIds.includes(scope.taskId)) ||
            event.at < request.from || (request.since && compareHistoryKeys(key, request.since) <= 0) ||
            (previous && compareHistoryKeys(key, previous) >= 0)) throw new Error("Event outside history window");
        previous = key;
      }
      if (page.hasMore) {
        historyRequest({...scope, before:page.next});
        if (!page.next || compareHistoryKeys(page.next, previous) !== 0) throw new Error("Invalid next cursor");
      }
      if (!request.before) {
        window = request;
        newest = events.length ? historyCursor(scope, events[0]) : null;
      }
      pageIsNewest = !request.before;
      state.page = {events, hasMore:page.hasMore, next:page.next};
      retry = null;
    } catch {
      state.error = true;
      retry = request;
    } finally {
      state.loading = false;
      loadingNewest = false;
      changed();
    }
    if (refreshPending) {
      refreshPending = false;
      if (state.open) return load(firstRequest());
    }
  }

  function canAcknowledge() {
    return project && !!newest && !!state.page && !state.page.hasMore && !state.error && !state.loading;
  }

  return {
    state, canAcknowledge,
    toggle() {
      state.open = !state.open;
      if (state.open && !state.loading && !state.page && !state.error) return load(firstRequest());
      changed();
    },
    more() {
      if (state.open && !state.error && state.page?.hasMore) return load({...window, before:state.page.next});
    },
    reload() {
      if (state.open) return load(retry ?? firstRequest());
    },
    refreshAfterTaskWrite() {
      // Keep an older page in place while it is being read.
      if (project || !state.open) return;
      if (state.loading) {
        refreshPending ||= loadingNewest;
        return;
      }
      if (pageIsNewest) return load(firstRequest());
    },
    acknowledge() {
      if (!state.open || !canAcknowledge()) return;
      const stored = readAcknowledgment();
      if (!stored || compareHistoryKeys(newest, stored) > 0) acknowledged = newest;
      state.notice = "ここまで確認しました。";
      try {
        storage().setItem(storageKey, JSON.stringify(acknowledged));
      } catch {
        state.notice = "このタブで確認しました。端末には保存できませんでした。";
      }
      state.page = null;
      newest = null;
      changed();
    },
  };
}
