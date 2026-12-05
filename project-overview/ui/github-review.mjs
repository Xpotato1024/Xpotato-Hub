import {isGitHubRepositorySlug, parseGitHubPullNumber} from "../domain/github-review.mjs";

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

export async function showGitHubReview(doc, params, fetchImpl = fetch) {
  const element = suffix => doc.getElementById("github-review-" + suffix);
  doc.title = "GitHub レビュー · Xpotato Hub";
  doc.getElementById("review-lab").hidden = true;
  doc.getElementById("github-review").hidden = false;
  const status = element("status");
  const number = parseGitHubPullNumber(params.get("pr"));
  if (number === null || params.get("source") !== "github" || [...params].length !== 2) {
    status.textContent = "GitHub レビューの URL を確認してください。";
    return;
  }

  status.textContent = "GitHub から取得中…";
  let data;
  try {
    const response = await fetchImpl(`./api/github-review?pr=${number}`, {
      method: "GET", mode: "same-origin", credentials: "omit", cache: "no-store", redirect: "error",
      headers: {"X-Hub-Review": "1"}, signal: AbortSignal.timeout(35_000),
    });
    if (response.ok) data = await response.json();
  } catch {
    // A failed request and an unavailable observation share the same user-facing state.
  }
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
    row.textContent = `${check.name} · ${labels[check.status]}`;
    return row;
  }));
  element("details").hidden = false;
  status.textContent = data.status === "no-checks" ? "取得時点で GitHub にチェック結果が見つかりませんでした。" : "";
}
