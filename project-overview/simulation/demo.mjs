import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { DEVICE, SIM } from "./fixtures.mjs";
import { createSession } from "./session.mjs";

function accepted(result) {
  if (!result.ok) throw new Error(result.code);
  return result;
}

function denied(result, expected) {
  if (result.ok || result.event?.type !== "sim.denied" || result.code !== expected) {
    throw new Error(`期待した拒否理由は ${expected} です。`);
  }
  return result.code;
}

function runDemo({ merge, feedback }) {
  const session = createSession();
  const action = input => accepted(session.dispatch(input));
  const source = input => accepted(session.mock(input));

  console.log("Hub 模擬レビュー｜メモリー内で再生");
  const fork = accepted(session.advanceTo(1));
  const forkCursor = session.frame().cursor;
  console.log(`${fork.state.now} 秒　Sim #122 で Codex と Claude が並行作業を開始しました。`);

  const { state } = accepted(session.advanceTo(2));
  const sim = state.tasks[SIM.taskId];
  const device = state.tasks[DEVICE.taskId];
  console.log(`${state.now} 秒　Codex は終了、Claude は観測途絶。Sim #122 は${sim.merged ? "完了" : "未完了"}です。`);
  console.log(`同じ番号の Device #122 の CI は ${device.ci.status}、Sim #122 は ${sim.ci.status} です。`);
  const earlyJoin = session.mock({ type: "mockWork.join", target: SIM });
  console.log(`Gemini は両方の成果を待っています（${denied(earlyJoin, "OUTPUTS_REQUIRED")}）。`);

  action({ type: "hub.requestChanges", target: SIM });
  const note = action({ type: "hub.feedback", target: SIM, text: feedback }).event.data;
  const delivery = result => result.state.feedback.find(item => item.id === note.id).delivery;
  console.log(`第 1 版に修正依頼を記録しました。本文は ${JSON.stringify(note.text)} です。`);
  const quiet = accepted(session.deliver(note.id, "silent"));
  console.log(`模擬アダプターは応答待ちです（${delivery(quiet)}）。`);
  const receipt = accepted(session.deliver(note.id, "ack"));
  console.log(`模擬アダプターが受領しました（${delivery(receipt)}）。`);

  const revised = source({
    type: "mockReview.authorRevision", target: SIM, head: "mock-sim-pr-122-head-r2", base: SIM.base,
  });
  const target = revised.state.tasks[SIM.taskId].target;
  action({ type: "hub.requestReview", target });
  const approvalId = action({ type: "hub.approve", target }).event.data.id;
  console.log(`第 ${target.revision} 版を再レビューし、模擬承認しました。PR は開いたままです。`);

  const grant = { type: "mockPolicy.grantMerge", target, approvalId };
  console.log(`この版の CI が成功するまで模擬許可を発行できません（${denied(session.mock(grant), "CI_REQUIRED")}）。`);
  source({ type: "mockCI.report", target, status: "passed" });
  for (const agent of ["codex", "claude"]) {
    source({ type: "mockRuns.observe", target, agent, status: "running" });
  }
  for (const agent of ["codex", "claude"]) {
    source({ type: "mockWork.publish", target, agent });
  }
  source({ type: "mockWork.join", target });
  const permissionId = source(grant).event.data.id;
  console.log("現行版の CI が成功し、Gemini が両方の成果を受領しました。模擬マージ許可を発行しました。");

  const mergeCommand = { type: "hub.merge", target, approvalId, permissionId };
  const obsolete = session.dispatch({ ...mergeCommand, target: SIM });
  console.log(`第 1 版に対する模擬マージを拒否しました（${denied(obsolete, "STALE_TARGET")}）。`);
  if (merge) {
    action(mergeCommand);
    console.log(`第 ${target.revision} 版の模擬マージを記録しました。`);
  } else {
    console.log("模擬マージの直前で停止しました。マージまで試すには --merge を指定してください。");
  }

  const rewind = accepted(session.seek(forkCursor));
  const reset = accepted(session.reset());
  console.log(`並行作業の開始時点（${rewind.state.now} 秒）に巻き戻しました。`);
  console.log(`初期化後は ${reset.state.now} 秒、ログ ${reset.state.seq} 件です。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      merge: { type: "boolean", default: false },
      feedback: { type: "string", default: "表に測定単位を追記してください。" },
    } });
    runDemo(values);
  } catch (error) {
    console.error(`デモを停止しました（${error.message}）。`);
    console.error('使い方　node demo.mjs [--feedback "デモ用の意見"] [--merge]');
    process.exitCode = 1;
  }
}
