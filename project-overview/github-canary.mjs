import path from "node:path";
import {fileURLToPath} from "node:url";
import {probeGitHubCI} from "./adapters/github-readonly.mjs";

const numericId = value => /^[1-9]\d*$/.test(value ?? "") && Number.isSafeInteger(Number(value))
  ? Number(value) : null;

export function githubCanaryOptions(env) {
  const binding = {enabled: env.HUB_GITHUB_CANARY_ENABLED === "1",
    installationId: numericId(env.HUB_GITHUB_INSTALLATION_ID),
    repositoryId: numericId(env.HUB_GITHUB_REPOSITORY_ID),
    ownerId: numericId(env.HUB_GITHUB_OWNER_ID)};
  const credential = {
    installationId: numericId(env.HUB_GITHUB_TOKEN_INSTALLATION_ID),
    token: env.HUB_GITHUB_INSTALLATION_TOKEN,
    expiresAt: Date.parse(env.HUB_GITHUB_TOKEN_EXPIRES_AT),
  };
  return {binding, getInstallationToken: async () => credential};
}

export async function runGitHubCanary(args, {env = process.env, fetchImpl, now,
  stdout = process.stdout, stderr = process.stderr} = {}) {
  const pr = numericId(args[1]);
  if (args.length !== 2 || args[0] !== "--dry-ci" || pr === null) {
    stderr.write("Usage: node project-overview/github-canary.mjs --dry-ci <positive PR number>\n");
    return 2;
  }
  const result = await probeGitHubCI({...githubCanaryOptions(env), pr, fetchImpl, now});
  stdout.write(JSON.stringify(result, null, 2) + "\n");
  if (result.reason === "binding-required") return 2;
  return result.status === "observed" || result.status === "no-checks" ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runGitHubCanary(process.argv.slice(2));
}
