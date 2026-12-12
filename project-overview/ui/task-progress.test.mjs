import test from "node:test";
import assert from "node:assert/strict";
import {readTask} from "../application/progress.mjs";
import {demoFrame, tasks} from "../demo.mjs";
import {esc} from "./project-label.mjs";
import {demoCatalog} from "../application/demo-catalog.mjs";
import {taskLabelHTML} from "./task-label.mjs";
import {taskProgressHTML} from "./task-progress.mjs";

test("progress links from the title row independently of native task and agent disclosures", () => {
  const task = tasks.find(item => item.id === "HUB-024");
  const frame = demoFrame(0);
  const html = taskProgressHTML([task], {
    now: frame.now,
    renderTaskLabel: item => taskLabelHTML(item, demoCatalog),
    runsForTask: item => readTask(frame, item).activity.runs.map(run =>
      ({run, evidence:frame.agentCardEvidence.get(run.runKey)})),
    taskDetailHref: () => './index.html?task=HUB-024&view=overview&mode=task',
  });

  assert.match(html, /aria-label="進捗"/);
  const [, link, summary, body] = html.match(/<div class="task-progress-item">(<a[^]*?<\/a>)<details class="agent-task-group" data-task-id="HUB-024" data-detail-key="task-progress:HUB-024"><summary class="task-progress-summary" data-focus-key="task-progress:HUB-024:summary">([^]*?)<\/summary>([^]+)/);
  assert.match(link, /href="\.\/index\.html\?task=HUB-024&amp;view=overview&amp;mode=task" data-focus-key="task-progress:HUB-024:link"/);
  assert.match(link, /aria-label="タスク詳細を開く: 進行パネル"><svg class="icon" aria-hidden="true"/);
  assert.match(summary, /^<svg[^]*?<\/svg><span class="agent-task-heading">/);
  assert.match(summary, /hub-task-title">進行パネル <span class="hub-task-id">HUB-024<\/span><\/strong><span class="hub-task-scope">[\s\S]+GitHub Projects<\/span>/);
  assert.equal(summary.split(task.title).length - 1, 1);
  assert.match(summary, /role="img" aria-label="実行 2件。試行順に 実行中、承認待ち"/);
  assert.match(summary, /data-trial-shape="play"[^]*data-trial-shape="pause"/);
  assert.match(summary, /class="task-compact-checkpoints"[^]*class="agent-checkpoints"/);
  assert.match(summary, /class="agent-progress" aria-hidden="true"/);
  assert.doesNotMatch(summary, /<(?:div|ol|li)\b|class="sr-only"|aria-current/);
  assert.doesNotMatch(summary, />実行 2件/);
  assert.doesNotMatch(summary, /<(a|button|input|details)\b/);
  assert.doesNotMatch(html, /\b(onkeydown|tabindex|aria-expanded|role="button")\b/);
  assert.doesNotMatch(body, /agent-task-focus/);
  assert.equal((body.match(/class="agent-entry agent-row"/g) ?? []).length, 2);
  assert.match(body, /OpenAI\/GPT-6\.2 sol @ LLM-01/);
  assert.match(body, /Anthropic\/Claude Sonnet 4\.6 @ WS-01/);
  assert.match(body, /<dt>役割<\/dt><dd>テスト<\/dd>/);
  assert.match(body, /class="agent-checkpoint-line"[^>]+data-interval="underway"/);
  const disclosures = [...body.matchAll(/<details data-detail-key="([^"]+)"><summary class="agent-disclosure" data-focus-key="\1:summary" aria-label="実行の詳細: [^"]+"><strong class="agent-identity">[^<]+<\/strong><svg[^]*?<\/svg><\/summary><dl class="agent-expanded">[^]*?<\/dl><\/details>\s*<dl class="agent-facts">[^]*?<\/dl>(?=\s*<div class="agent-progress")/g)];
  const innerKeys = disclosures.map(match => match[1]);
  assert.equal(new Set(innerKeys).size, 2);
  assert.doesNotMatch(html, /HUB-026/);
});

test("the canonical task identity groups repeat inputs and keeps separate no-run tasks with the same label", () => {
  const first = {key:'repo/a:"123"', title:"<タスク>"};
  const second = {key:"repo/b:123", title:"<タスク>"};
  const projected = [];
  const html = taskProgressHTML([first, second, {...first}], {
    taskIdentity: task => task.key,
    renderTaskLabel: task => "<strong>" + esc(task.title) + "</strong>",
    runsForTask: task => {
      projected.push(task.key);
      return task === first ? [] : undefined;
    },
  });

  assert.deepEqual(projected, [first.key, second.key]);
  assert.equal((html.match(/role="img" aria-label="実行の記録はありません"/g) ?? []).length, 2);
  assert.equal((html.match(/class="trial-marker trial-marker-empty"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /data-trial-shape=/);
  assert.equal((html.match(/>実行の記録はありません。</g) ?? []).length, 2);
  assert.equal((html.match(/>&lt;タスク&gt;</g) ?? []).length, 2);
  assert.match(html, /data-detail-key="task-progress:repo\/a:&quot;123&quot;"/);
  assert.match(html, /data-detail-key="task-progress:repo\/b:123"/);
  assert.doesNotMatch(html, /agent-row|agent-task-focus/);
  assert.doesNotMatch(html, /task-compact-checkpoints/);
});

test("an empty task scope has its own empty state", () => {
  const unexpected = () => assert.fail("empty scopes have no task projections");
  assert.equal(taskProgressHTML([], {renderTaskLabel: unexpected, runsForTask: unexpected}),
    '<section class="agent-map task-progress" aria-label="進捗"><p class="agent-empty">この範囲にタスクはありません。</p></section>');
});

test("unconnected run and CI capabilities do not claim measured zero records", () => {
  const html = taskProgressHTML([{id:"local-1", ledgerStatus:"作業中"}], {
    now:Date.now(), capabilities:{runs:false, ci:false},
    renderTaskLabel:() => "<strong>タスク</strong>", runsForTask:() => [], ciForTask:() => [],
  });
  assert.match(html, /台帳上の状態　作業中/);
  assert.match(html, /aria-label="実行状況は未確認"/);
  assert.match(html, /実行の記録は未接続/);
  assert.match(html, /PR・CI の評価記録は未接続/);
  assert.doesNotMatch(html, /実行の記録はありません|完了 0\//);
});
