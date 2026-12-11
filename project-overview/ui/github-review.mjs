import {githubReviewFilesQuery, isGitHubRepositorySlug, parseGitHubPullNumber} from "../domain/github-review.mjs";

const activeReviews = new WeakMap();

function fetchReview(fetchImpl, url, detail) {
  return fetchImpl(url, {
    method: "GET", mode: "same-origin", credentials: "omit", cache: "no-store", redirect: "error",
    headers: {"X-Hub-Review": "1", ...(detail ? {"X-Hub-Review-Detail": detail} : {})},
    signal: AbortSignal.timeout(35_000),
  });
}

const labels = {
  success: "成功", pending: "待機中・実行中", failure: "失敗", skipped: "スキップ",
  neutral: "中立", cancelled: "キャンセル", timed_out: "タイムアウト", error: "エラー",
  action_required: "対応が必要", stale: "期限切れ", startup_failure: "起動失敗",
};

const isDisplayId = value => typeof value === "string" && value.length <= 20 &&
  /^[1-9]/.test(value) && !/[^0-9]/.test(value);

function isObservation(data, number) {
  if (!data || data.number !== number || typeof data.title !== "string" || !data.title.trim() ||
    !Number.isSafeInteger(data.observedAt) || !Number.isFinite(new Date(data.observedAt).getTime()) ||
    ![data.baseRef, data.headRef].every(ref => typeof ref === "string" && ref.length > 0) ||
    ![data.baseSha, data.headSha].every(sha => typeof sha === "string" && /^[a-f0-9]{40}$/.test(sha)) ||
    !Array.isArray(data.checks)) return false;
  if (data.status === "no-checks") return data.checks.length === 0;
  return data.status === "observed" && data.checks.length > 0 && data.checks.every(row =>
    row && typeof row.name === "string" && row.name.length > 0 &&
    typeof row.status === "string" && Object.hasOwn(labels, row.status));
}

function isFilesObservation(data, query) {
  return data?.status === "observed" && githubReviewFilesQuery(data) === query &&
    Number.isSafeInteger(data.changedFiles) && data.changedFiles >= 0 && typeof data.partial === "boolean" &&
    Array.isArray(data.files) && data.files.length <= Math.min(30, data.changedFiles) &&
    (data.partial || data.files.length === data.changedFiles) && data.files.every(file =>
      file && typeof file.filename === "string" && file.filename.length > 0 &&
      (["missing", "redacted"].includes(file.patchStatus) ? file.patch === undefined :
        ["preview", "truncated"].includes(file.patchStatus) && typeof file.patch === "string"));
}

function renderFile(doc, file) {
  const details = doc.createElement("details");
  details.className = "lab-detail";
  const name = doc.createElement("summary");
  name.textContent = file.filename;
  const notices = {
    missing: "GitHub の応答にパッチがありません。",
    redacted: "このパッチの表示は省略しました。",
    truncated: "表示上限に達したため、パッチの一部を省略しました。",
  };
  const children = [name];
  if (Object.hasOwn(notices, file.patchStatus)) {
    const notice = doc.createElement("p");
    notice.textContent = notices[file.patchStatus];
    children.push(notice);
  }
  if (file.patch) {
    const pre = doc.createElement("pre");
    pre.tabIndex = 0;
    pre.textContent = file.patch;
    children.push(pre);
  }
  details.replaceChildren(...children);
  return details;
}

function enableFilePreviews(doc, element, query, isCurrent, fetchImpl) {
  const button = element("files-button");
  const status = element("files-status");
  const list = element("files-list");
  element("files-controls").hidden = false;
  button.disabled = false;
  button.onclick = async () => {
    if (!isCurrent() || button.disabled) return;
    button.disabled = true;
    status.textContent = "変更ファイルを取得中…";
    let data;
    let mismatch = false;
    try {
      const response = await fetchReview(fetchImpl, `./api/github-review-files?${query}`);
      if (response.ok || response.status === 409) {
        const body = await response.json();
        if (response.ok) data = body;
        else mismatch = body?.status === "bounds-mismatch";
      }
    } catch {
      // The status below covers network and response decoding failures.
    }
    if (!isCurrent()) return;
    if (mismatch) {
      status.textContent = "表示中の PR と取得時の情報が一致しません。レビューを開き直してください。";
      return;
    }
    if (!isFilesObservation(data, query)) {
      status.textContent = "GitHub の変更ファイルを取得できませんでした。";
      button.disabled = false;
      return;
    }
    const coverage = data.partial ? `先頭ページの ${data.files.length} 件を表示（PR の変更ファイル数は ${data.changedFiles} 件）。` :
      `変更ファイル ${data.changedFiles} 件。`;
    status.textContent = coverage + (data.files.length ?
      " パッチは GitHub の応答から表示しています。差分全体と一致するかは確認できません。" : "");
    list.replaceChildren(...data.files.map(file => renderFile(doc, file)));
  };
}

function clearIntakeView(element) {
  const original = element("intake-original");
  original.hidden = true;
  original.textContent = "";
  element("intake-form").hidden = true;
  const fallback = element("intake-fallback");
  fallback.hidden = true;
  fallback.open = false;
}

async function enableReviewIntake(element, taskId, data, isCurrent, fetchImpl) {
  const section = element("intake");
  if (!section || !taskId || data.pullState !== "open") return;
  const suffix = name => element("intake-" + name);
  const form = suffix("form");
  const input = suffix("text");
  const status = suffix("status");
  const fallback = suffix("fallback");
  const refresh = suffix("refresh");
  const direct = suffix("direct");
  const save = form.querySelector("button");
  const original = suffix("original");
  const {baseSha, headSha} = data;
  let scopeId;
  const staleReview = "対象版が変わりました。レビューを開き直してください。";

  async function request(operation, fields = {}) {
    if (!isCurrent()) return;
    save.disabled = direct.disabled = refresh.disabled = true;
    try {
      const response = await fetchImpl("./api/intake", {
        method: "POST", mode: "same-origin", credentials: "omit", cache: "no-store", redirect: "error",
        headers: {"X-Hub-Review": "1", "Content-Type": "application/json"},
        signal: AbortSignal.timeout(35_000), body: JSON.stringify({operation, taskId, baseSha, headSha, ...fields}),
      });
      if (!isCurrent() || (response.status === 404 && section.hidden)) return;
      if (!response.ok) {
        if (response.status === 409 && operation !== "inspect") return await request("inspect");
        throw new Error(response.status === 409 ? staleReview :
          "受付の状態を取得できませんでした。もう一度お試しください。");
      }
      const result = await response.json();
      if (!isCurrent()) return;
      const scope = result.scope;
      if (scope?.taskId !== taskId || scope.repository !== data.repository || scope.number !== data.number ||
          scope.prId !== String(data.pullId) || scope.repositoryId !== String(data.repositoryId) ||
          scope.ownerId !== String(data.ownerId) || scope.installationId !== String(data.installationId) ||
          scope.baseSha !== baseSha || scope.headSha !== headSha) {
        throw new Error(staleReview);
      }
      scopeId = scope.scopeId;
      const correctionStatus = {
        queued: "送出済み · ローカル修正の開始待ち",
        running: "ローカル修正を確認中",
        completed: "ローカル修正の差分を確認済み",
        blocked: "ローカル修正を保留しました",
        abandoned: "運用者がローカル修正を終了しました",
        "pending-verification": "ローカル修正済み · 運用者による完了の再確認待ち",
        "needs-reconciliation": "ローカル修正の状態を運用者が確認する必要があります",
      };
      const dispatchOutcomes = {
        verified: "試行終了 · 検証済み",
        "verification-failed": "試行終了 · 検証に失敗",
        "expired-unstarted": "試行終了 · 未開始で期限切れ",
        "expired-unissued": "試行終了 · 未送出で期限切れ",
        reconciled: "試行終了 · 状態を照合済み",
      };
      const attempt = result.attempt;
      const dispatchStatus = attempt?.profile === "operator-text-correction-v1" ? {
        "dispatch-pending": "Runner の受付確認待ち",
        dispatched: "Runner 受付済み · 結果待ち",
        "dispatch-terminal": Object.hasOwn(dispatchOutcomes, attempt.dispatch?.outcome)
          ? dispatchOutcomes[attempt.dispatch.outcome] : "試行終了 · 記録を確認",
      }[attempt.status] : undefined;
      const hasCorrectionStatus = ["local-verification-text-v1", "operator-text-correction-v1"]
        .includes(attempt?.profile) && Object.hasOwn(correctionStatus, attempt.status);
      status.textContent = dispatchStatus ?? (hasCorrectionStatus ? correctionStatus[attempt.status] : {
        empty: "この版にメモを保存します。",
        awaiting_intake: "保存済み · 文脈確認待ち",
        released: "送出済み · 試行の実行待ち",
        acknowledged: "送出済み · 試験実行完了",
      }[result.state]);
      form.hidden = result.state !== "empty";
      original.hidden = result.original === null;
      original.textContent = result.original ?? "";
      fallback.hidden = result.state !== "awaiting_intake";
      if (fallback.hidden) fallback.open = false;
      refresh.hidden = false;
      section.hidden = false;
    } catch (error) {
      if (!isCurrent()) return;
      if (error.message === staleReview) {
        scopeId = undefined;
        clearIntakeView(element);
      }
      status.textContent = error.message === staleReview
        ? staleReview : "受付の状態を確認できませんでした。再試行してください。";
      if (!scopeId) form.hidden = true;
      refresh.hidden = false;
      section.hidden = false;
    } finally {
      if (isCurrent()) save.disabled = direct.disabled = refresh.disabled = false;
    }
  }

  form.onsubmit = event => {
    event.preventDefault();
    if (!save.disabled && input.value.trim()) void request("submit", {scopeId, feedback: input.value});
  };
  direct.onclick = () => { if (!direct.disabled) void request("direct", {scopeId}); };
  refresh.onclick = () => { if (!refresh.disabled) void request("inspect"); };
  await request("inspect");
}

export async function showGitHubReview(doc, params, fetchImpl = fetch, localTaskId) {
  const element = suffix => doc.getElementById("github-review-" + suffix);
  const selection = {};
  activeReviews.set(doc, selection);
  const review = doc.getElementById("github-review");
  const isCurrent = () => activeReviews.get(doc) === selection && !review.hidden;
  doc.title = "GitHub レビュー · Xpotato Hub";
  doc.getElementById("review-lab").hidden = true;
  review.hidden = false;
  element("title").textContent = "GitHub レビュー";
  element("repository").textContent = "";
  element("link").hidden = true;
  element("details").hidden = true;
  element("checks").replaceChildren();
  element("files-controls").hidden = true;
  element("files-button").onclick = null;
  element("files-button").disabled = true;
  element("files-status").textContent = "";
  element("files-list").replaceChildren();
  const intake = element("intake");
  if (intake) {
    intake.hidden = true;
    clearIntakeView(element);
    element("intake-text").value = "";
  }
  const status = element("status");
  const number = parseGitHubPullNumber(params.get("pr"));
  if (number === null || params.get("source") !== "github" || [...params].length !== 2) {
    status.textContent = "GitHub レビューの URL を確認してください。";
    return;
  }

  status.textContent = "GitHub から取得中…";
  let data;
  try {
    const response = await fetchReview(fetchImpl, `./api/github-review?pr=${number}`,
      localTaskId ? undefined : "failed-job");
    if (response.ok) data = await response.json();
  } catch {
    // A failed request and an unavailable observation share the same user-facing state.
  }
  if (!isCurrent()) return;
  if (!isObservation(data, number)) {
    status.textContent = "GitHub のレビュー情報を取得できませんでした。";
    return;
  }

  element("title").textContent = `PR #${number} ${data.title}`;
  if (isGitHubRepositorySlug(data.repository)) {
    element("repository").textContent = data.repository;
    const link = element("link");
    link.href = `https://github.com/${data.repository}/pull/${number}`;
    link.hidden = false;
  }
  const base = element("base");
  base.textContent = `${data.baseRef} (${data.baseSha.slice(0, 8)})`;
  base.title = data.baseSha;
  const head = element("head");
  head.textContent = `${data.headRef} (${data.headSha.slice(0, 8)})`;
  head.title = data.headSha;
  element("time").textContent = new Date(data.observedAt).toLocaleString("ja-JP", {
    timeZone: "UTC", dateStyle: "medium", timeStyle: "medium",
  });
  element("checks").replaceChildren(...data.checks.map(check => {
    const row = doc.createElement("li");
    row.className = `github-review-check github-review-check--${check.status}`;
    row.textContent = `${check.name} · ${labels[check.status]}`;
    return row;
  }));
  element("details").hidden = false;
  const now = Date.now();
  const confirmedHead = data.ciTarget === "pr-head" && Number.isSafeInteger(data.expiresAt) &&
    data.observedAt <= now && now < data.expiresAt;
  const job = data.failedJob;
  if (confirmedHead && !localTaskId && data.checks.some(check => check.status === "failure") &&
      isGitHubRepositorySlug(data.repository) && isDisplayId(job?.runId) && isDisplayId(job?.jobId)) {
    const row = doc.createElement("li");
    const link = doc.createElement("a");
    link.href = `https://github.com/${data.repository}/actions/runs/${job.runId}/job/${job.jobId}`;
    link.rel = "noreferrer";
    link.textContent = "GitHub で失敗したジョブを開く";
    row.replaceChildren(link);
    element("checks").append(row);
  }
  const checkName = check => check.name.trim().normalize("NFC").toLowerCase();
  const nameCounts = new Map();
  for (const check of data.checks) {
    const name = checkName(check);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }
  const repairCandidate = confirmedHead && data.checks.some(check =>
    check.status === "failure" && checkName(check) !== "" && nameCounts.get(checkName(check)) === 1);
  status.textContent = data.status === "no-checks" ? "取得時点で GitHub にチェック結果が見つかりませんでした。" :
    `取得したチェック結果は ${data.checks.length} 件です。` +
    (confirmedHead ? "取得時点の HEAD に対する結果です。" : "現在の HEAD に対する結果かは確認できません。") +
    (repairCandidate ? ` CI ${labels.failure} · 修正候補` : "");
  const query = githubReviewFilesQuery(data);
  if (query !== null) enableFilePreviews(doc, element, query, isCurrent, fetchImpl);
  await enableReviewIntake(element, localTaskId, data, isCurrent, fetchImpl);
}
