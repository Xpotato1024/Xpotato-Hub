export function parseGitHubPullNumber(value) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && String(number) === value ? number : null;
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
