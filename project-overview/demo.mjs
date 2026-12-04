import { activity, review } from "./model.mjs";

const DEMO_START = Date.parse("2026-12-05T09:00:00+09:00");
const MAX_ELAPSED_SECONDS = 365 * 24 * 60 * 60;

export const projects = [
  { id: "hub", name: "Xpotato Hub" },
  { id: "viewer", name: "実験レポート" },
];

export const repositories = [
  { id: "repo-hub", name: "project-overview", projectId: "hub" },
  { id: "repo-viewer", name: "record-viewer", projectId: "viewer" },
  { id: "repo:viewer:sim", name: "Sim", projectId: "viewer" },
  { id: "repo:viewer:device", name: "Device", projectId: "viewer" },
  { id: "repo:viewer:paper", name: "Paper", projectId: "viewer" },
];

export const tasks = [
  { id: "HUB-021", code: "HUB-021", title: "依存整理", projectId: "hub", repositoryId: "repo-hub", planned: false, edgesKnown: true },
  { id: "HUB-024", code: "HUB-024", title: "進行パネル", projectId: "hub", repositoryId: "repo-hub", planned: true, edgesKnown: true },
  { id: "HUB-025", code: "HUB-025", title: "表示調整", projectId: "hub", repositoryId: "repo-hub", planned: true, edgesKnown: true },
  { id: "HUB-026", code: "HUB-026", title: "同期確認", projectId: "hub", repositoryId: "repo-hub", planned: true, edgesKnown: true },
  { id: "HUB-027", code: "HUB-027", title: "レビュー待ち", projectId: "hub", repositoryId: "repo-hub", planned: false, edgesKnown: true },
  { id: "HUB-028", code: "HUB-028", title: "情報未取得", projectId: "hub", repositoryId: "repo-hub", planned: false, edgesKnown: false },
  { id: "VIEW-012", code: "VIEW-012", title: "再生確認", projectId: "viewer", repositoryId: "repo-viewer", planned: true, edgesKnown: true },
  { id: "task:viewer:sim:pr:122", code: "#122", title: "Codex作業の引継ぎ", projectId: "viewer", repositoryId: "repo:viewer:sim", planned: false, edgesKnown: true },
  { id: "task:viewer:device:pr:122", code: "#122", title: "別環境の実行を確認", projectId: "viewer", repositoryId: "repo:viewer:device", planned: false, edgesKnown: true },
  { id: "task:viewer:paper:pr:126", code: "#126", title: "Simの結果を反映", projectId: "viewer", repositoryId: "repo:viewer:paper", planned: true, edgesKnown: true },
];

export const edges = [
  { id: "edge-hub-021-024", from: "HUB-021", to: "HUB-024", source: "issue", satisfied: true },
  { id: "edge-hub-024-025", from: "HUB-024", to: "HUB-025", source: "issue", satisfied: false },
  { id: "edge-unmapped-hub-028", from: null, to: "HUB-028", source: "import", satisfied: null },
  { id: "edge:viewer:sim122:paper126", from: "task:viewer:sim:pr:122", to: "task:viewer:paper:pr:126", source: "Sim · PR #122 → Paper #126", reason: "Sim の検証結果が確定してから Paper の測定条件を更新する。", satisfied: false },
];

const githubReviews = [
  { id: "gh-review-hub-021", taskId: "HUB-021", repositoryId: "repo-hub", pr: "#21", ciStatus: "success", observedAt: DEMO_START - 10 * 60_000 },
  { id: "gh-review-hub-024", taskId: "HUB-024", repositoryId: "repo-hub", pr: "#24", ciStatus: "running", observedAt: DEMO_START - 75_000 },
  { id: "gh-review-hub-025-122", taskId: "HUB-025", repositoryId: "repo-hub", pr: "#122", ciStatus: "queued", observedAt: DEMO_START - 45_000 },
  { id: "gh-review-view-012-122", taskId: "VIEW-012", repositoryId: "repo-viewer", pr: "#122", ciStatus: "success", observedAt: DEMO_START - 40_000 },
  { id: "gh-review-viewer-sim-122", taskId: "task:viewer:sim:pr:122", repositoryId: "repo:viewer:sim", pr: "#122", ciStatus: "unknown", observedAt: DEMO_START - 30_000 },
  { id: "gh-review-viewer-device-122", taskId: "task:viewer:device:pr:122", repositoryId: "repo:viewer:device", pr: "#122", ciStatus: "success", observedAt: DEMO_START - 20_000 },
  { id: "gh-review-viewer-paper-126", taskId: "task:viewer:paper:pr:126", repositoryId: "repo:viewer:paper", pr: "#126", ciStatus: "queued", observedAt: DEMO_START - 10_000 },
];

const githubActions = [
  { id: "gh-actions-hub-024", taskId: "HUB-024", repositoryId: "repo-hub", status: "running", observedAt: DEMO_START - 30_000 },
  { id: "gh-actions-hub-025-122", taskId: "HUB-025", repositoryId: "repo-hub", pr: "#122", status: "queued", observedAt: DEMO_START - 45_000 },
  { id: "gh-actions-view-012-122", taskId: "VIEW-012", repositoryId: "repo-viewer", pr: "#122", status: "success", observedAt: DEMO_START - 40_000 },
  { id: "gh-actions-hub-028", taskId: "HUB-028", repositoryId: "repo-hub", status: "running", observedAt: DEMO_START - 3 * 60_000 },
  { id: "gh-actions-viewer-device-122", taskId: "task:viewer:device:pr:122", repositoryId: "repo:viewer:device", pr: "#122", status: "success", observedAt: DEMO_START - 20_000 },
  { id: "gh-actions-viewer-paper-126", taskId: "task:viewer:paper:pr:126", repositoryId: "repo:viewer:paper", pr: "#126", status: "queued", observedAt: DEMO_START - 10_000 },
];

function boundedElapsed(elapsedSeconds) {
  if (typeof elapsedSeconds !== "number" || !Number.isFinite(elapsedSeconds)) return 0;
  return Math.min(Math.max(elapsedSeconds, 0), MAX_ELAPSED_SECONDS);
}

function addRun(runs, taskId, runId, runnerId, startedAt) {
  runs.push({ taskId, runId, runnerId, startedAt });
}

function addPulse(heartbeats, taskId, runId, runnerId, phase, observedAt) {
  heartbeats.push({
    id: `pulse-${runId}-${observedAt}`,
    taskId,
    runId,
    runnerId,
    status: "active",
    phase,
    observedAt,
  });
}

/** Create a deterministic, bounded replay frame at elapsed seconds after the fixed JST start. */
export function demoFrame(elapsedSeconds) {
  const elapsed = boundedElapsed(elapsedSeconds);
  const now = DEMO_START + Math.trunc(elapsed * 1000);
  const elapsedMs = now - DEMO_START;
  const runs = [];
  const heartbeats = [];
  const connections = [];
  const frameGithubActions = [...githubActions];
  const plans = [
    { id: "plan-hub-025-dependency", taskId: "HUB-025", status: "waiting", phase: "依存タスク待ち", observedAt: DEMO_START - 30_000 },
    { id: "plan:viewer:paper:126:sim-122", taskId: "task:viewer:paper:pr:126", status: "waiting", phase: "Sim PR #122 待ち", observedAt: DEMO_START - 2_000 },
  ];

  const llmPulseAt = DEMO_START + Math.floor(elapsedMs / 15_000) * 15_000;
  addRun(runs, "HUB-024", "run-hub024-llm-01", "llm-01", DEMO_START);
  addPulse(heartbeats, "HUB-024", "run-hub024-llm-01", "llm-01",
    "実装中", llmPulseAt);
  connections.push({ id: "conn-llm-01", runnerId: "llm-01", status: "connected", observedAt: DEMO_START });

  const wsCycle = Math.floor(elapsedMs / 120_000);
  const wsCycleStart = DEMO_START + wsCycle * 120_000;
  const wsPulseAt = wsCycleStart + (elapsedMs - wsCycle * 120_000 >= 15_000 ? 15_000 : 0);
  addRun(runs, "HUB-024", "run-hub024-ws-01", "ws-01", DEMO_START);
  addPulse(heartbeats, "HUB-024", "run-hub024-ws-01", "ws-01", "テスト中", wsPulseAt);

  // Keep the last disconnect beside the later reconnect so the transition is explicit.
  if (elapsedMs >= 30_000) {
    const disconnectCycle = Math.floor((elapsedMs - 30_000) / 120_000);
    const disconnectedAt = DEMO_START + 30_000 + disconnectCycle * 120_000;
    connections.push({ id: `conn-ws-disconnected-${disconnectedAt}`, runnerId: "ws-01", status: "disconnected", observedAt: disconnectedAt });
  }
  const reconnectCycle = Math.floor((elapsedMs - 110_000) / 120_000);
  if (reconnectCycle >= 0) {
    const connectedAt = DEMO_START + reconnectCycle * 120_000 + 110_000;
    connections.push({ id: `conn-ws-connected-${connectedAt}`, runnerId: "ws-01", status: "connected", observedAt: connectedAt });
  } else {
    connections.push({ id: "conn-ws-01", runnerId: "ws-01", status: "connected", observedAt: DEMO_START - 20 * 60_000 });
  }

  if (elapsedMs >= 60_000) {
    const cloudStartedAt = DEMO_START + 60_000;
    const cloudPulseAt = cloudStartedAt + Math.floor((elapsedMs - 60_000) / 15_000) * 15_000;
    addRun(runs, "HUB-024", "run-hub024-cloud-01", "cloud", cloudStartedAt);
    addPulse(heartbeats, "HUB-024", "run-hub024-cloud-01", "cloud", "クラウド同期", cloudPulseAt);
    connections.push({ id: "conn-cloud-01", runnerId: "cloud", status: "connected", observedAt: cloudStartedAt });
  }

  const cycle = Math.floor(elapsed / 120);
  const cycleSeconds = elapsed - cycle * 120;
  const hub026StartedAt = DEMO_START + cycle * 120_000;
  addRun(runs, "HUB-026", "run-hub026-ws-01", "ws-01", DEMO_START);
  addPulse(heartbeats, "HUB-026", "run-hub026-ws-01", "ws-01", "同期確認", hub026StartedAt);
  if (cycleSeconds >= 45 && cycleSeconds < 75) {
    const planObservedAt = DEMO_START + cycle * 120_000 + 45_000;
    plans.push({
      id: `plan-hub-026-${cycle}`,
      taskId: "HUB-026",
      status: "waiting",
      phase: "入力待ち",
      observedAt: planObservedAt,
    });
  }

  addRun(runs, "VIEW-012", "run-view012-llm-01", "llm-01", DEMO_START);
  const viewerPulseAt = DEMO_START + Math.floor(elapsedMs / 15_000) * 15_000;
  addPulse(heartbeats, "VIEW-012", "run-view012-llm-01", "llm-01", "再生確認", viewerPulseAt);

  const simTaskId = "task:viewer:sim:pr:122";
  addRun(runs, simTaskId, "run-viewer-sim-llm-01", "llm-01", DEMO_START);
  addPulse(heartbeats, simTaskId, "run-viewer-sim-llm-01", "llm-01", "Codexで実装中", DEMO_START);
  if (elapsedMs >= 20_000) {
    heartbeats.push({
      id: "pulse-run-viewer-sim-llm-01-completed",
      taskId: simTaskId,
      runId: "run-viewer-sim-llm-01",
      runnerId: "llm-01",
      status: "completed",
      phase: null,
      observedAt: DEMO_START + 20_000,
    });
    plans.push({
      id: "plan:viewer:sim:122:ci-handoff",
      taskId: simTaskId,
      status: "waiting",
      phase: "CI 引継ぎ待ち",
      observedAt: DEMO_START + 20_000,
    });
    frameGithubActions.push({
      id: "gh-actions-viewer-sim-122-queued",
      taskId: simTaskId,
      repositoryId: "repo:viewer:sim",
      pr: "#122",
      status: "queued",
      observedAt: DEMO_START + 20_000,
    });
  }
  if (elapsedMs >= 40_000) {
    frameGithubActions.push({
      id: "gh-actions-viewer-sim-122-running",
      taskId: simTaskId,
      repositoryId: "repo:viewer:sim",
      pr: "#122",
      status: "running",
      observedAt: DEMO_START + 40_000,
    });
  }

  const deviceTaskId = "task:viewer:device:pr:122";
  addRun(runs, deviceTaskId, "run-viewer-device-cloud-01", "cloud", DEMO_START);
  connections.push({ id: "conn-cloud-device-01", runnerId: "cloud", status: "connected", observedAt: DEMO_START });
  const devicePulseAt = DEMO_START + Math.floor(elapsedMs / 45_000) * 45_000;
  addPulse(heartbeats, deviceTaskId, "run-viewer-device-cloud-01", "cloud", "別環境で実行中", devicePulseAt);

  const hub027StartedAt = DEMO_START - 12 * 60_000;
  const hub027LastSeenAt = DEMO_START - 10 * 60_000;
  addRun(runs, "HUB-027", "run-hub027-ws-last", "ws-01", hub027StartedAt);
  addPulse(heartbeats, "HUB-027", "run-hub027-ws-last", "ws-01", "レビュー待ち", hub027LastSeenAt);

  addRun(runs, "HUB-028", "run-hub028-unverified", "runner-unverified", DEMO_START - 3 * 60_000);

  return {
    now,
    state: {
      now,
      plans,
      harness: {
        runs,
        heartbeats,
        connections,
      },
      githubReviews,
      githubActions: frameGithubActions,
    },
  };
}

export { activity, review };
