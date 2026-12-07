import { activity, review } from "../domain/activity.mjs";
import { syntheticCI } from "./synthetic-ci.mjs";

const DEMO_START = Date.parse("2026-12-05T09:00:00+09:00");
const MAX_ELAPSED_SECONDS = 365 * 24 * 60 * 60;

export const owners = [
  {id:"fixture-org", name:"デモ組織", kind:"organization"},
  {id:"fixture-person", name:"デモ研究者", kind:"person"},
];

export const projects = [
  { id: "hub", ownerId:"fixture-org", name: "Xpotato Hub", origin: {kind: "github-project-v2", nodeId: "fixture-project-v2-hub"} },
  { id: "viewer", ownerId:"fixture-person", name: "実験レポート", origin: {kind: "hub"} },
];

export const repositories = [
  { id: "repo-hub", ownerId:"fixture-org", name: "project-overview", projectId: "hub" },
  { id: "repo-viewer", ownerId:"fixture-person", name: "record-viewer", projectId: "viewer" },
  { id: "repo:viewer:sim", ownerId:"fixture-person", name: "Sim", projectId: "viewer" },
  { id: "repo:viewer:device", ownerId:"fixture-org", name: "Device", projectId: "viewer" },
  { id: "repo:viewer:paper", ownerId:"fixture-person", name: "Paper", projectId: "viewer" },
];

export const tasks = [
  { id: "HUB-021", hubTaskId:"HUB-021", code: "HUB-021", title: "依存整理", projectId: "hub", repositoryId: "repo-hub", planned: false, edgesKnown: true, gitBranch: "demo/hub-dependency-cleanup" },
  { id: "HUB-024", hubTaskId:"HUB-024", code: "HUB-024", title: "進行パネル", projectId: "hub", repositoryId: "repo-hub", planned: true, edgesKnown: true, gitBranch: "demo/hub-progress-panel" },
  { id: "HUB-025", hubTaskId:"HUB-025", code: "HUB-025", title: "表示調整", projectId: "hub", repositoryId: "repo-hub", planned: true, edgesKnown: true, gitBranch: "demo/hub-display" },
  { id: "HUB-026", hubTaskId:"HUB-026", code: "HUB-026", title: "同期確認", projectId: "hub", repositoryId: "repo-hub", planned: true, edgesKnown: true, gitBranch: "demo/hub-sync-check" },
  { id: "HUB-027", hubTaskId:"HUB-027", code: "HUB-027", title: "レビュー待ち", projectId: "hub", repositoryId: "repo-hub", planned: false, edgesKnown: true, gitBranch: "demo/hub-review" },
  { id: "HUB-028", hubTaskId:"HUB-028", code: "HUB-028", title: "情報未取得", projectId: "hub", repositoryId: "repo-hub", planned: false, edgesKnown: false },
  { id: "VIEW-012", hubTaskId:"VIEW-012", code: "VIEW-012", title: "再生確認", projectId: "viewer", repositoryId: "repo-viewer", planned: true, edgesKnown: true, gitBranch: "demo/record-playback" },
  { id: "task:viewer:sim:pr:122", hubTaskId:"VIEW-013", code: "#122", title: "Codex作業の引継ぎ", projectId: "viewer", repositoryId: "repo:viewer:sim", planned: false, edgesKnown: true, gitBranch: "demo/sim-handoff" },
  { id: "task:viewer:device:pr:122", hubTaskId:"VIEW-014", code: "#122", title: "別環境の実行を確認", projectId: "viewer", repositoryId: "repo:viewer:device", planned: false, edgesKnown: true, gitBranch: "demo/device-run" },
  { id: "task:viewer:paper:pr:126", hubTaskId:"VIEW-015", code: "#126", title: "Simの結果を反映", projectId: "viewer", repositoryId: "repo:viewer:paper", planned: true, edgesKnown: true, gitBranch: "demo/paper-measurement" },
];

// Explicit human decisions are independent of PR and CI observations.
export const decisions = new Map([
  ["HUB-027", {kind:"review", status:"pending", question:"レビュー結果を受け入れて次の作業へ進めるか",
    nextAction:"タスクの経緯を確認し、追加確認が必要か判断する。"}],
  ["task:viewer:sim:pr:122", {kind:"handoff", status:"pending", question:"Sim の検証結果を後続タスクへ引き継げるか",
    nextAction:"模擬レビューで差分と CI を確認する。", review:{repositoryId:"repo:viewer:sim", pr:"#122"}}],
]);

export const edges = [
  { id: "edge-hub-021-024", from: "HUB-021", to: "HUB-024", kind: "prerequisite", certainty: "confirmed", source: "issue", satisfied: true },
  { id: "edge-hub-021-026", from: "HUB-021", to: "HUB-026", kind: "prerequisite", certainty: "confirmed", source: "issue", reason: "依存整理から同期確認へ進める。", satisfied: true },
  { id: "edge-hub-024-025", from: "HUB-024", to: "HUB-025", kind: "prerequisite", certainty: "confirmed", source: "issue", satisfied: false },
  { id: "edge-hub-026-025", from: "HUB-026", to: "HUB-025", kind: "prerequisite", certainty: "confirmed", source: "issue", reason: "同期確認を経て表示調整を完了する。", satisfied: true },
  { id: "edge-unmapped-hub-028", from: null, to: "HUB-028", kind: "prerequisite", certainty: "unknown", source: "import", reason: "参照元のタスクIDが特定されていない。", satisfied: null },
  { id: "edge:viewer:sim122:paper126", from: "task:viewer:sim:pr:122", to: "task:viewer:paper:pr:126", kind: "prerequisite", certainty: "confirmed", source: "Sim · PR #122 → Paper #126", reason: "Sim の検証結果が確定してから Paper の測定条件を更新する。", satisfied: false },
  { id: "edge:viewer:sim122:device122", from: "task:viewer:sim:pr:122", to: "task:viewer:device:pr:122", kind: "prerequisite", certainty: "confirmed", source: "Sim · PR #122 → Device #122", reason: "Sim の手順を別環境でも再現する。", satisfied: true },
  { id: "edge:viewer:device122:paper126", from: "task:viewer:device:pr:122", to: "task:viewer:paper:pr:126", kind: "prerequisite", certainty: "candidate", source: "demo branch fixture", reason: "Device の再現結果も Paper の測定条件に必要か確認中。", satisfied: null },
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
  { id: "gh-actions-hub-024", taskId: "HUB-024", repositoryId: "repo-hub", source: "GitHub Actions", checkName: "overview-tests", status: "running", observedAt: DEMO_START - 30_000 },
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

const PROVIDER_FOR_RUN = new Map([
  ["run-hub024-llm-01", { provider: "codex", tool: "Codex CLI", alias: "Codex" }],
  ["run-hub024-ws-01", { provider: "claude", tool: "Claude Code", alias: "Claude" }],
  ["run-hub024-cloud-01", { provider: "gemini", tool: "Gemini CLI", alias: "Gemini" }],
  ["run-hub026-ws-01", { provider: "gemini", tool: "Gemini CLI", alias: "Gemini" }],
  ["run-view012-llm-01", { provider: "local", tool: "ローカル LLM（合成）", alias: "ローカル" }],
  ["run-viewer-sim-llm-01", { provider: "codex", tool: "Codex CLI", alias: "Codex" }],
  ["run-viewer-device-cloud-01", { provider: "gemini", tool: "Gemini CLI", alias: "Gemini" }],
  ["run-hub027-ws-last", { provider: "claude", tool: "Claude Code", alias: "Claude" }],
]);

// Synthetic card records. Checkpoints are observed milestones, independent of the replay clock.
const AGENT_CARD_FIXTURES = new Map([
  ["run-hub024-llm-01", {
    vendor: "OpenAI", model: "GPT-6.2 sol", role: "実装",
    checkpoints: [
      { label: "変更点を整理", state: "done" },
      { label: "差分を作成", state: "current", started: true },
      { label: "回帰確認", state: "pending" },
    ],
  }],
  ["run-hub024-ws-01", {
    vendor: "Anthropic", model: "Claude Sonnet 4.6", role: "テスト",
    checkpoints: [
      { label: "ケースを作成", state: "done" },
      { label: "テスト実行", state: "current" },
    ],
  }],
  ["run-hub024-cloud-01", { vendor: "Google", model: "Gemini 3 Pro", role: "同期検証" }],
  ["run-view012-llm-01", { vendor: "ローカル", model: "Qwen4-35b-a3b", role: "テスト" }],
  ["run-hub026-ws-01", {
    vendor: "Google", model: "Gemini 3 Pro", role: "調査",
    checkpoints: [
      { label: "同期ログを採取", state: "done" },
      { label: "不一致を照合", state: "current" },
      { label: "結果を記録", state: "pending" },
    ],
  }],
]);

function legacyRunIdentity(run) {
  return [run.taskId, run.runId, run.runnerId].join("\u0000");
}

function registeredAgentFixture(runs, heartbeats, connections) {
  const registrations = [];
  const byLegacyRun = new Map();
  for (const run of runs) {
    const provider = PROVIDER_FOR_RUN.get(run.runId);
    const task = tasks.find(item => item.id === run.taskId);
    if (!provider || !task) continue;
    const sessionId = `session:${task.id}:${provider.provider}`;
    const binding = {
      taskId: task.id,
      projectId: task.projectId,
      provider: provider.provider,
      tool: provider.tool,
      alias: provider.alias,
      sessionId,
      runKey: `run:${task.id}:${provider.provider}:${sessionId}:${run.runId}`,
      runId: run.runId,
      registrationKey: `reg:${task.id}:${provider.provider}:${sessionId}:${run.runId}`,
      locationId: run.runnerId,
      startedAt: run.startedAt,
    };
    registrations.push(binding);
    byLegacyRun.set(legacyRunIdentity(run), binding);
  }

  const hubCodex = byLegacyRun.get(legacyRunIdentity({
    taskId: "HUB-024", runId: "run-hub024-llm-01", runnerId: "llm-01",
  }));
  const hubClaude = byLegacyRun.get(legacyRunIdentity({
    taskId: "HUB-024", runId: "run-hub024-ws-01", runnerId: "ws-01",
  }));
  if (hubCodex && hubClaude) hubClaude.parentRunKey = hubCodex.runKey;

  const events = [];
  for (const event of heartbeats) {
    const binding = byLegacyRun.get(legacyRunIdentity(event));
    if (!binding) continue;
    const status = event.status === "active" && event.taskId === "HUB-024" && binding.provider === "claude"
      ? "waiting-approval" : event.status;
    events.push({
      id: event.id,
      taskId: binding.taskId,
      provider: binding.provider,
      sessionId: binding.sessionId,
      runKey: binding.runKey,
      status,
      phase: event.phase,
      observedAt: event.observedAt,
    });
  }

  const registeredConnections = [];
  for (const binding of registrations) {
    const locationConnections = connections.filter(connection => connection.runnerId === binding.locationId &&
      (connection.status === "connected" || connection.status === "disconnected"))
      .sort((a, b) => a.observedAt - b.observedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const byTime = new Map();
    for (const connection of locationConnections) {
      const previous = byTime.get(connection.observedAt);
      if (!previous || previous.status !== "disconnected" && connection.status === "disconnected") {
        byTime.set(connection.observedAt, connection);
      }
    }
    const initial = [...byTime.values()].filter(connection => connection.observedAt < binding.startedAt).at(-1);
    if (initial) {
      registeredConnections.push({
        id: `location-start:${initial.id}:${binding.registrationKey}`,
        taskId: binding.taskId,
        provider: binding.provider,
        sessionId: binding.sessionId,
        runKey: binding.runKey,
        status: initial.status,
        observedAt: binding.startedAt,
      });
    }
    for (const connection of byTime.values()) {
      if (connection.observedAt < binding.startedAt) continue;
      registeredConnections.push({
        id: `${connection.id}:${binding.registrationKey}`,
        taskId: binding.taskId,
        provider: binding.provider,
        sessionId: binding.sessionId,
        runKey: binding.runKey,
        status: connection.status,
        observedAt: connection.observedAt,
      });
    }
  }

  return {
    locations: [
      { id: "llm-01", label: "LLM-01" },
      { id: "ws-01", label: "WS-01" },
      { id: "cloud", label: "クラウド" },
    ],
    registrations,
    events,
    connections: registeredConnections,
  };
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

  const agentRegistry = registeredAgentFixture(runs, heartbeats, connections);
  const agentCardEvidence = new Map();
  for (const {runId, runKey} of agentRegistry.registrations) {
    const evidence = AGENT_CARD_FIXTURES.get(runId);
    if (evidence) agentCardEvidence.set(runKey, structuredClone(evidence));
  }
  return {
    now,
    agentCardEvidence,
    state: {
      now,
      plans,
      harness: {
        runs,
        heartbeats,
        connections,
      },
      agentRegistry,
      githubReviews,
      githubActions: frameGithubActions,
      ciEvidence: syntheticCI(DEMO_START, now),
    },
  };
}

export { activity, review };
