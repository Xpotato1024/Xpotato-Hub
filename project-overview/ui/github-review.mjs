import {githubReviewFilesQuery, isGitHubRepositorySlug, parseGitHubPullNumber} from "../domain/github-review.mjs";

const activeReviews = new WeakMap();

function fetchReview(fetchImpl, url) {
  return fetchImpl(url, {
    method: "GET", mode: "same-origin", credentials: "omit", cache: "no-store", redirect: "error",
    headers: {"X-Hub-Review": "1"}, signal: AbortSignal.timeout(35_000),
  });
}

const labels = {
  success: "成功", pending: "待機中・実行中", failure: "失敗", skipped: "スキップ",
  neutral: "中立", cancelled: "キャンセル", timed_out: "タイムアウト", error: "エラー",
  action_required: "対応が必要", stale: "期限切れ", startup_failure: "起動失敗",
};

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

export async function showGitHubReview(doc, params, fetchImpl = fetch) {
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
  const status = element("status");
  const number = parseGitHubPullNumber(params.get("pr"));
  if (number === null || params.get("source") !== "github" || [...params].length !== 2) {
    status.textContent = "GitHub レビューの URL を確認してください。";
    return;
  }

  status.textContent = "GitHub から取得中…";
  let data;
  try {
    const response = await fetchReview(fetchImpl, `./api/github-review?pr=${number}`);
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
  status.textContent = data.status === "no-checks" ? "取得時点で GitHub にチェック結果が見つかりませんでした。" :
    `取得したチェック結果は ${data.checks.length} 件です。各チェックが対象としたコミットは未確認です。`;
  const query = githubReviewFilesQuery(data);
  if (query !== null) enableFilePreviews(doc, element, query, isCurrent, fetchImpl);
}
