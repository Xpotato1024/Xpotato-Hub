export function parseGitHubPullNumber(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && String(number) === value ? number : null;
}

export function githubReviewFilesQuery({number, baseSha, headSha, installationId, repositoryId, ownerId, pullId}) {
  if (![number, installationId, repositoryId, ownerId, pullId].every(id => Number.isSafeInteger(id) && id > 0) ||
    ![baseSha, headSha].every(sha => typeof sha === "string" && sha.length === 40 && /^[a-f0-9]{40}$/.test(sha))) {
    return null;
  }
  return new URLSearchParams({pr: number, baseSha, headSha, installationId, repositoryId, ownerId, pullId}).toString();
}

export function parseGitHubReviewFilesQuery(query) {
  const params = new URLSearchParams(query);
  const selection = {number: parseGitHubPullNumber(params.get("pr")),
    baseSha: params.get("baseSha"), headSha: params.get("headSha"),
    installationId: parseGitHubPullNumber(params.get("installationId")),
    repositoryId: parseGitHubPullNumber(params.get("repositoryId")),
    ownerId: parseGitHubPullNumber(params.get("ownerId")), pullId: parseGitHubPullNumber(params.get("pullId"))};
  return githubReviewFilesQuery(selection) === query ? selection : null;
}

export function isGitHubRepositorySlug(value) {
  if (typeof value !== "string") return false;
  const parts = value.split("/");
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  return /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(owner) &&
    repo.length >= 1 && repo.length <= 100 && !/[^a-z0-9_.-]/i.test(repo) &&
    repo !== "." && repo !== "..";
}
