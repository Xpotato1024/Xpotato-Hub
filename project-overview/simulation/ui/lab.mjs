import { createSession } from "../session.mjs";
import {
  decideJoinContributors,
  decidePublishContributor,
  joinContributors,
  prepareOutputs,
  publishContributor,
} from "../application.mjs";
import { CI_TTL, MAX_TIME, allowsNoCI, ciSatisfiesReview, decide, workflow } from "../domain.mjs";
import {
  ciLabel, describeEvent, exercises, fixedReviewHistory, fixedReviewNotice, reason, reviewLabel,
  sameReviewTarget, sameReviewTask, sampleOwner,
} from "./labels.mjs";

const NOTE_LIMIT = 2000;
let nextLabInstance = 0;

/** Mount an isolated lab or attach a caller-owned synthetic session. */
export function mountReviewLab(host, { session = createSession(), taskId, fixedTask = false, taskTitle } = {}) {
  if (fixedTask && (!exercises.has(taskId) || !session.frame().state.tasks[taskId])) {
    throw new TypeError("fixedTask requires a known taskId");
  }
  const instanceId = `review-lab-${++nextLabInstance}`;
  const fixedTaskId = fixedTask ? taskId : null;
  const doc = host.ownerDocument;
  const titleTag = fixedTask || host.tagName === "MAIN" ? "h1" : "h2";
  const sectionTag = titleTag === "h1" ? "h2" : "h3";
  function node(tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  }
  const root = node("section", "review-lab");
  root.lang = "ja";
  root.setAttribute("aria-label", "合成デモのレビュー演習");
  const content = node("div");
  const notice = node("p", "lab-notice");
  notice.setAttribute("role", "status");
  notice.setAttribute("aria-live", "polite");
  notice.setAttribute("aria-atomic", "true");
  root.append(content, notice);
  host.append(root);

  let selected = null;
  let pinned = null;
  let mounted = true;
  let generation = 0;
  let composing = false;
  let refreshAfterComposition = false;
  let lastAttempt = null;
  let returnDraftKey = null;
  let actions = new Map();
  let panels = new Map();
  const drafts = new Map();

  function selectTask(id) {
    if (!mounted || !exercises.has(id) || (fixedTask && id !== fixedTaskId)) return false;
    selected = id;
    pinned = session.frame().state.tasks[id].target;
    lastAttempt = null;
    returnDraftKey = null;
    panels.clear();
    render();
    return true;
  }

  function render(message = "", focusTarget) {
    if (!mounted) return;
    const frame = session.frame();
    const past = frame.cursor < frame.length;
    const view = ++generation;
    const oldFocus = doc.activeElement;
    const hadFocus = oldFocus && root.contains(oldFocus);
    const actionKey = oldFocus?.dataset?.action;
    const panelKey = oldFocus?.dataset?.panel;
    const open = new Map([...panels].map(([key, el]) => [key, el.open]));
    composing = refreshAfterComposition = false;
    let editorField;
    let actionStatus;
    actions = new Map();
    panels = new Map();
    const body = node("div");
    const header = node("header", "lab-header");
    const heading = node(titleTag, "", "レビュー演習");
    heading.tabIndex = -1;
    const venue = node("span", "lab-venue", "合成デモ");
    header.append(venue, heading);
    body.append(header);

    function button(key, label, click, { disabled = false, primary = false, small = false } = {}) {
      const el = node("button", (small ? "lab-small" : "lab-action") + (primary ? " is-primary" : ""));
      if (key === "approve") {
        el.dataset.sizeLabel = fixedTask ? "承認してマージを許可" : "この版を承認";
        el.append(node("span", "", label));
      } else {
        el.textContent = label;
      }
      el.type = "button";
      el.dataset.action = key;
      el.disabled = disabled;
      el.addEventListener("click", () => {
        if (mounted && generation === view && !el.disabled) click();
      });
      actions.set(key, el);
      return el;
    }
    function row(parent, title, caption, ...controls) {
      const el = node("div", "lab-row");
      const copy = node("div", "lab-copy");
      copy.append(node("strong", "", title));
      if (caption) copy.append(node("p", "", caption));
      el.append(copy);
      if (controls.length === 1) el.append(controls[0]);
      else if (controls.length) {
        const buttons = node("div", "lab-actions");
        buttons.append(...controls);
        el.append(buttons);
      }
      parent.append(el);
      return copy;
    }
    function detail(parent, key, title, initiallyOpen = false) {
      const el = node("details", "lab-detail");
      const summary = node("summary", "", title);
      summary.dataset.panel = key;
      el.append(summary);
      el.open = open.get(key) ?? initiallyOpen;
      panels.set(key, el);
      parent.append(el);
      return el;
    }
    function pill(parent, label, tone) {
      const el = node("span", "lab-state", label);
      el.dataset.tone = tone;
      parent.append(el);
    }
    function finish(result, success = "", focusTarget) {
      const outcome = result.ok
        ? success || (result.event ? (fixedTask ? fixedReviewNotice(result.event) :
          describeEvent(result.event, session.frame().state.feedback)) : "")
        : fixedTask && result.code === "STALE_TARGET" ? "修正が届きました。最新の変更を開いてください。" : reason(result.code);
      render(outcome, focusTarget);
    }
    function commandButton(key, label, command, primary = false) {
      const error = decide(frame.state, command).data.code;
      const el = button(key, label, () => {
        const result = command.type.startsWith("hub.") ? session.dispatch(command) : session.mock(command);
        finish(result, !fixedTask && result.event ? describeEvent(result.event, frame.state.feedback) : "");
      }, { disabled: past || Boolean(error), primary });
      return { el, error };
    }

    if (!selected) {
      const choices = node("section", "lab-choices");
      choices.append(node(sectionTag, "", "レビューする課題を選ぶ"));
      for (const [id, exercise] of exercises) {
        const task = frame.state.tasks[id];
        const label = `${exercise.name} #${task.target.prNumber}`;
        const choose = button("choose-" + exercise.key, "課題を開く", () => selectTask(id));
        choose.setAttribute("aria-label", `${label}「${exercise.heading}」を開く`);
        row(choices, exercise.heading, label + " · " + task.title, choose);
      }
      body.append(choices);
    } else {
      const task = frame.state.tasks[selected];
      const target = past ? task.target : pinned;
      const stale = Object.keys(target).some(key => target[key] !== task.target[key]);
      const exercise = exercises.get(selected);
      const revision = "r" + target.revision;
      const record = frame.state.feedback.filter(item => fixedTask ? sameReviewTask(item.target, target) :
        item.target.taskId === selected);
      const feedbackForTarget = state => state.feedback.findLast(item => sameReviewTarget(item.target, target));
      const note = fixedTask ? feedbackForTarget(frame.state) :
        record.findLast(item => item.target.revision === target.revision);
      const draftKey = selected + "/" + revision;
      const canReturn = !past && !stale && !task.merged && !task.approval && task.review === "inReview";
      if (fixedTask && !past && !canReturn) returnDraftKey = null;
      const returnOpen = fixedTask && canReturn && returnDraftKey === draftKey;
      const goChoose = () => { selected = pinned = lastAttempt = null; panels.clear(); render(); };
      if (!fixedTask) header.append(button("choose", "課題選択", goChoose, { small: true }));
      heading.textContent = fixedTask ? taskTitle ?? exercise.heading : exercise.heading;
      if (fixedTask) venue.textContent = `${sampleOwner}/${exercise.name} #${target.prNumber}（架空の組織・リポジトリ）`;
      let ciStep, changesStep, decisionStep;
      if (fixedTask) {
        const flow = node("ol", "lab-review-flow");
        flow.setAttribute("aria-label", "レビューの手順");
        ciStep = node("li", "lab-review-step");
        changesStep = node("li", "lab-review-step");
        decisionStep = node("li", "lab-review-step");
        flow.append(ciStep, changesStep, decisionStep);
        body.append(flow);

        const ciStatus = stale ? "staleTarget" : task.ci.status;
        const ciText = {
          pending: "CI 待機中", notRequired: "CI なし", staleTarget: "CI 未確認（旧版）",
          skipped: ciSatisfiesReview(task) ? "CI スキップ" : "CI スキップ（CI 必須）",
        }[ciStatus] ?? `CI ${ciLabel[ciStatus] ?? ciLabel.unknown}`;
        const status = node("p", "lab-ci-status");
        status.dataset.ciState = ciStatus;
        const marker = node("span", "lab-ci-marker");
        marker.setAttribute("aria-hidden", "true");
        status.append(marker, node("span", "", ciText));
        ciStep.append(node(sectionTag, "", "CI の確認"), status);
        decisionStep.append(node(sectionTag, "", "承認・差し戻し"));
        if (!past && !task.merged && !task.permission) {
          const currentStep = stale || task.review === "changesRequested" || task.review === "needsReview"
            ? changesStep : ciSatisfiesReview(task) ? decisionStep : ciStep;
          currentStep.setAttribute("aria-current", "step");
        }
      }
      const summary = node("section", "lab-summary");
      const meta = node("div", "lab-meta");
      if (!fixedTask) meta.append(node("strong", "", `${exercise.name} #${target.prNumber} · 表示 ${revision}`));
      pill(meta, stale ? (fixedTask ? "修正が届きました" : "旧版") : task.merged ? "模擬マージ済み" : reviewLabel[task.review],
        stale ? "bad" : task.approval ? "good" : "neutral");
      if (!fixedTask && !stale) {
        const { status } = task.ci;
        pill(meta, status === "notRequired" ? ciLabel[status] : "CI " + ciLabel[status],
          { pending: "warn", passed: "good", failed: "bad", stale: "bad" }[status] ?? "neutral");
      }
      const exampleIndex = Math.min(target.revision, exercise.values.length) - 1;
      if (!fixedTask) summary.append(meta);
      summary.append(node(sectionTag, "", fixedTask ? "今回の変更" : "変更内容"),
        node("p", "", fixedTask ? exercise.highlights[exampleIndex] : exercise.prompt));
      row(summary, fixedTask ? "確認用の抜粋" : "表の抜粋 · " + revision,
        exercise.field + "　" + exercise.values[exampleIndex]);
      if (fixedTask) {
        summary.append(meta);
        const entries = fixedReviewHistory(frame, target);
        const history = detail(summary, "history", `このタスクの経緯 · ${entries.length} 件`);
        if (!entries.length) {
          history.append(node("p", "", "修正やレビュー操作の記録はまだありません。"));
        } else {
          const list = node("ol", "lab-history");
          for (const { title, note } of entries) {
            const item = node("li");
            item.append(node("strong", "", title));
            if (note) item.append(node("p", "", note));
            list.append(item);
          }
          history.append(list);
        }
      }
      (changesStep ?? body).append(summary);

      const reference = node("div", "lab-reference");
      if (fixedTask) {
        const clock = node("p", "lab-clock", `演習内の模擬時計：${frame.state.now} 秒`);
        clock.dataset.simulatedClock = "true";
        reference.append(clock);
      }
      const refs = detail(reference, "target", "対象の詳細");
      refs.append(node("p", "", task.title), node("pre", "", JSON.stringify(target, null, 2)));

      const statusRefs = {};
      const approvalId = task.approval?.id;
      const permissionId = task.permission?.id;
      const mergeCommand = { type: "hub.merge", target, approvalId, permissionId };
      const permitCommand = { type: "mockPolicy.grantMerge", target, approvalId };
      const approveCommand = { type: fixedTask ? "hub.approveAndPermitMerge" : "hub.approve", target };
      const approveCode = decide(frame.state, approveCommand).data.code;
      const joinCode = decideJoinContributors(frame.state, target).data.code;
      const permitCode = approvalId ? decide(frame.state, permitCommand).data.code : "APPROVAL_REQUIRED";
      const mergeCode = permitCode || (!permissionId ? "PERMISSION_REQUIRED" : decide(frame.state, mergeCommand).data.code);
      const staleText = fixedTask ? "修正が届きました。最新の変更を開いてください。" :
        `表示中の ${revision} は旧版です。最新の r${task.target.revision} を開いてください。`;
      const currentChange = fixedTask ? "今回の変更" : `r${task.target.revision}`;
      const statusFor = (action, code) => {
        if (past) return "履歴を再生中のため操作できません。末尾へ戻るか初期化してください。";
        if (stale || code === "STALE_TARGET") return staleText;
        if (task.merged || code === "ALREADY_MERGED") return fixedTask ? "模擬マージが完了しました。" :
          `${currentChange} は模擬マージ済みです。`;
        if (action === "approve" && fixedTask && task.approval && task.permission) {
          return `承認済みです。模擬マージの許可は模擬時計 ${task.permission.expiresAt} 秒まで有効です。`;
        }
        if ((action === "return" || (action === "approve" && !fixedTask)) && task.approval) {
          return fixedTask ? "承認済みです。" : `${currentChange} の承認は記録済みです。`;
        }
        if (action === "join" && task.joined) return `${currentChange} の成果は Gemini が受領済みです。`;
        if (action === "permit" && task.permission) return `模擬許可は模擬時計 ${task.permission.expiresAt} 秒まで有効です。`;
        if (["CI_REQUIRED", "CI_UNHEALTHY"].includes(code) ||
            (["approve", "merge", "permit"].includes(action) && ["failed", "stale"].includes(task.ci.status))) {
          return fixedTask ? "承認には CI の条件を満たす必要があります。" :
            `${currentChange} の模擬 CI の条件を満たしてください。`;
        }
        switch (code) {
          case "REVIEW_REQUIRED":
            if (task.review === "changesRequested") return fixedTask ? "修正が届いたら、内容を確認してください。" :
              "修正版を作成してから再レビューしてください。";
            if (fixedTask) return "最新の変更でレビューを開始してください。";
            if (action === "return") return `${revision} を再レビューしてから差し戻してください。`;
            return `${currentChange} を再レビューしてから承認してください。`;
          case "APPROVAL_REQUIRED": return `${currentChange} の模擬レビュー承認が必要です。`;
          case "PERMISSION_REQUIRED": return fixedTask
            ? "模擬マージの許可が必要です。「承認してマージを許可」を選んでください。"
            : `${currentChange} の模擬マージには別の許可が必要です。`;
          case "JOIN_REQUIRED": return fixedTask ? "Codex と Claude の成果を Gemini に引き渡してください。" :
            `Codex と Claude の ${currentChange} の成果を Gemini に合流してください。`;
          case "OUTPUTS_REQUIRED": return fixedTask ? "Codex と Claude の成果をそれぞれ発行してください。" :
            `Codex と Claude の ${currentChange} の成果を個別に発行してください。`;
          case "READ_ONLY": return "履歴を再生中のため操作できません。";
          default:
            if (code) return reason(code);
            if (action === "approve") return fixedTask
              ? "今回の変更を承認し、模擬マージを許可できます。"
              : `${revision} を模擬承認できます。`;
            if (action === "return") return note ? "記録済みの修正意見で差し戻せます。" : "差し戻し理由を入力できます。";
            if (action === "merge") return fixedTask ? "模擬マージを実行できます。" : `${revision} を模擬マージできます。`;
            return `${currentChange} の条件は満たされています。`;
        }
      };
      const statusText = {
        approve: statusFor("approve", approveCode),
        merge: statusFor("merge", mergeCode),
        join: statusFor("join", joinCode),
        permit: statusFor("permit", permitCode),
      };
      const currentAction = !fixedTask && (past || stale || task.merged || task.approval) ? "merge" : "approve";
      actionStatus = node("section", "lab-action-status");
      actionStatus.id = `${instanceId}-action-status`;
      actionStatus.dataset.actionStatus = "true";
      actionStatus.tabIndex = 0;
      actionStatus.setAttribute("role", "region");
      if (fixedTask) {
        actionStatus.setAttribute("aria-label", "操作の条件");
      } else {
        const statusTitle = node(sectionTag, "lab-action-status-title", "この版の判定");
        statusTitle.id = `${instanceId}-action-status-title`;
        actionStatus.setAttribute("aria-labelledby", statusTitle.id);
        actionStatus.append(statusTitle);
      }
      const statusList = node("div", "lab-action-status-list");
      actionStatus.append(statusList);
      const statusDetails = detail(actionStatus, "action-status-detail", "条件の詳細");
      const statusByText = new Map();
      const addStatus = (action, text) => {
        let entry = statusByText.get(text);
        if (!entry) {
          const item = node("p", "lab-action-status-line", text);
          item.id = `${instanceId}-status-${action}`;
          entry = { item, actions: [] };
          statusByText.set(text, entry);
          if (action !== currentAction) {
            item.className += " lab-action-status-description";
            statusDetails.append(node("p", "lab-action-status-line", text));
          }
          statusList.append(item);
        }
        entry.actions.push(action);
        entry.item.dataset.statusFor = entry.actions.join(" ");
        statusRefs[action] = entry.item.id;
        return entry.item;
      };
      addStatus(currentAction, statusText[currentAction]).dataset.currentBlocker = "true";
      for (const action of ["approve", "merge", "join"]) {
        if (action !== currentAction) addStatus(action, statusText[action]);
      }
      if (!fixedTask) addStatus("permit", statusText.permit);
      if (fixedTask) addStatus("return", statusFor("return", canReturn ? undefined : "REVIEW_REQUIRED"));
      if (!fixedTask) statusDetails.append(node("p", "",
        "条件は模擬エンジンの現在の記録から判定します。表示中の版が変わると、承認とマージの条件も更新されます。"));
      (decisionStep ?? body).append(actionStatus);

      const agentWork = fixedTask ? node("section", "lab-agent-work") : null;
      if (agentWork) {
        agentWork.append(node(sectionTag, "", "今回の変更に関する成果"));
        agentWork.append(node("p", "lab-agent-help",
          "Codex と Claude の成果がそろうと、Gemini に引き渡せます。"));
        const gates = node("div", "lab-agent-gates");
        const names = { codex: "Codex", claude: "Claude" };
        const runLabels = { idle: "未開始", running: "実行中", ended: "終了", missing: "観測なし" };
        for (const agent of workflow.branchAgents) {
          const gate = node("section", "lab-agent-gate");
          gate.dataset.agentGate = agent;
          gate.dataset.revision = String(task.target.revision);
          const output = task.outputs[agent];
          const gateError = decidePublishContributor(frame.state, task, target, agent).data.code;
          const action = button(`publish-${agent}`, "成果を発行", () =>
            finish(publishContributor(session, task, target, agent)), {
            disabled: past || Boolean(gateError) || output, primary: !output,
          });
          action.setAttribute("aria-label", `${names[agent]} の成果を発行`);
          const gateCopy = row(gate, names[agent],
            `実行：${runLabels[task.runs[agent]]} · 成果：${output ? "発行済み" : "未発行"}`, action);
          const outputStatus = gateCopy.children[1];
          outputStatus.id = `${instanceId}-status-${agent}`;
          action.setAttribute("aria-describedby", past || stale || task.merged ? statusRefs.merge : outputStatus.id);
          gates.append(gate);
        }
        agentWork.append(gates);

        const joinGate = node("section", "lab-agent-gate");
        joinGate.dataset.agentGate = "gemini";
        joinGate.dataset.revision = String(task.target.revision);
        const joinError = decideJoinContributors(frame.state, target).data.code;
        const join = button("join", "Gemini に合流", () =>
          finish(joinContributors(session, target)), {
          disabled: past || task.joined || Boolean(joinError), primary: !task.joined,
        });
        join.setAttribute("aria-describedby", statusRefs.join);
        row(joinGate, "Gemini", task.joined ? "成果：受領済み" : "成果：未合流", join);
        agentWork.append(joinGate);
      }

      const work = node("section", "lab-work");
      const approvalLabel = fixedTask ? "承認してマージを許可" : "この版を承認";
      const returnComposer = returnOpen ? node("div", "lab-return-composer") : null;
      function submitReturn(text) {
        // Recheck the caller-owned session in case feedback arrived after this render.
        if (!feedbackForTarget(session.frame().state)) {
          const recorded = session.dispatch({ type: "hub.feedback", target, text });
          if (!recorded.ok) {
            finish(recorded, "", "return-composer");
            return;
          }
          lastAttempt = { id: recorded.event.data.id, kind: "sent" };
          drafts.delete(draftKey);
        }
        const requested = session.dispatch({ type: "hub.requestChanges", target });
        if (requested.ok) {
          returnDraftKey = null;
          drafts.delete(draftKey);
        }
        finish(requested, "差し戻しを記録しました。", requested.ok ? "revise" : "return-composer");
      }
      (decisionStep ?? body).append(work);
      if (past) {
        row(work, "履歴を再生中", "現在の記録を読み取り専用で表示しています。");
      } else if (stale) {
        const refresh = button("refresh", fixedTask ? "最新の変更を開く" : "新版を開く",
          () => selectTask(selected), { primary: true });
        const staleApprove = commandButton("approve", approvalLabel, approveCommand).el;
        staleApprove.setAttribute("aria-describedby", statusRefs.approve);
        if (fixedTask) {
          row(work, "修正内容を確認する", "表示中の内容への承認は停止しています。", refresh, staleApprove);
        } else {
          row(work, "表示した版が古くなりました", "新版を開くと操作を再開できます。", refresh);
          row(work, revision + " の承認を停止", "この版の承認操作は停止しています。", staleApprove);
        }
      } else if (task.merged) {
        row(work, "模擬マージ済み", fixedTask ? "レビュー演習が完了しました。" : revision + " のレビュー演習が完了しました。");
      } else {
        if (!fixedTask) work.append(node(sectionTag, "", "この版のレビュー"));
        const approve = task.approval && (!fixedTask || task.permission)
          ? {el: button("approve", "承認済み", () => {}, {disabled: true})}
          : commandButton("approve", approvalLabel, approveCommand, fixedTask || target.revision > 1);
        approve.el.setAttribute("aria-describedby", statusRefs.approve);
        if (fixedTask) {
          const startReturn = button("return", "差し戻す", () => {
            returnDraftKey = draftKey;
            render("", "return-composer");
          }, { disabled: !canReturn, primary: true });
          startReturn.setAttribute("aria-describedby", statusRefs.return);
          startReturn.setAttribute("aria-expanded", String(returnOpen));
          const pair = node("div", "lab-row lab-review-pair");
          pair.append(startReturn, approve.el);
          work.append(pair);
          if (returnComposer) work.append(returnComposer);
        } else {
          row(work, revision + " の模擬承認", "この版のレビュー内容を承認します。", approve.el);
        }
        const showReviewInputs = task.review === "inReview" || Boolean(task.approval);
        if ((fixedTask ? returnOpen : showReviewInputs) && !note) {
          const composer = fixedTask ? returnComposer :
            target.revision === 1 ? work : detail(work, "additional-note", "追加の修正意見");
          const editor = node("label", "lab-text");
          editor.append(node("strong", "", fixedTask ? "差し戻し理由" : "修正意見"));
          const field = node("textarea");
          field.dataset.field = "feedback";
          field.dataset.draft = draftKey;
          editorField = field;
          field.rows = 2;
          field.maxLength = NOTE_LIMIT;
          field.disabled = Boolean(task.approval);
          field.value = drafts.get(draftKey) ?? (fixedTask ? "" :
            target.revision === 1 ? exercise.note : exercise.followup);
          const meter = node("small");
          editor.append(field, meter);
          composer.append(editor);
          const send = button(fixedTask ? "submit-return" : "send", fixedTask ? "理由を送って差し戻す" : "意見を送る", () => {
            if (fixedTask) {
              submitReturn(field.value);
              return;
            }
            const result = session.dispatch({ type: "hub.feedback", target, text: field.value });
            if (result.ok) {
              lastAttempt = { id: result.event.data.id, kind: "sent" };
              drafts.delete(draftKey);
            }
            finish(result, "送信操作を記録しました。模擬受領待ちです。");
          }, { primary: true });
          function validateText() {
            const size = field.value.length;
            const invalid = size > NOTE_LIMIT || !field.value.trim();
            send.disabled = Boolean(task.approval) || invalid;
            meter.textContent = `${size} / ${NOTE_LIMIT}` + (invalid ? " · 本文を1〜2000字で入力" : "");
          }
          field.addEventListener("input", () => {
            if (mounted && generation === view) {
              drafts.set(draftKey, field.value);
              validateText();
            }
          });
          field.addEventListener("compositionstart", () => { composing = true; });
          field.addEventListener("compositionend", () => {
            composing = false;
            if (refreshAfterComposition) queueMicrotask(() => {
              if (mounted && generation === view) {
                drafts.set(draftKey, field.value);
                render();
              }
            });
          });
          validateText();
          if (fixedTask) composer.append(send);
          else row(composer, "修正を伝える", "例文をそのまま送れます。", send);
        }
        if (returnComposer) {
          if (note) {
            showReceipt(returnComposer, note, true);
            returnComposer.append(button("submit-return", "この理由で差し戻す", () => submitReturn(note.text),
              { primary: true }));
          }
          returnComposer.append(button("cancel-return", "閉じる", () => {
            returnDraftKey = null;
            render("", "return");
          }));
        }
        if (!fixedTask && note && showReviewInputs) {
          const changes = commandButton("changes", "修正を依頼", { type: "hub.requestChanges", target }, true).el;
          if (task.approval) changes.disabled = true;
          row(work, "レビューの判定", "記録した意見をもとに修正を依頼します。", changes);
        }
        if (task.review === "changesRequested") {
          row(work, fixedTask ? "修正を待っています" : "修正版を待っています", "模擬作成者が表の抜粋を更新します。",
            commandButton("revise", fixedTask ? "模擬の修正を作る" : "新版を作る", { type: "mockReview.authorRevision", target,
              head: `mock-${exercise.key}-review-r${target.revision + 1}`, base: target.base }, true).el);
        }
        if (task.review === "needsReview") {
          row(work, fixedTask ? "修正内容を確認する" : revision + " を再確認",
            fixedTask ? "修正内容のレビューを開始します。" : "この版で新しいレビューを開始します。",
            commandButton("review", "再レビュー", { type: "hub.requestReview", target }, true).el);
        }
      }

      function showReceipt(parent, item, latest) {
        const acked = item.delivery === "acknowledged";
        const attempt = item.id === lastAttempt?.id && !past ? lastAttempt.kind : "";
        const status = acked ? "模擬受領済み" : attempt === "silent" ? "応答なし · 未達" :
          attempt === "sent" ? "送信直後 · 未達" : "ローカル記録 · 未達";
        const label = node("div", "lab-meta");
        label.append(node("strong", "", fixedTask ? "修正意見" : "修正意見 · r" + item.target.revision));
        pill(label, status, acked ? "good" : "warn");
        parent.append(label, node("p", "lab-feedback", item.text));
        if (acked || past) return;
        const receipt = outcome => {
          const result = session.deliver(item.id, outcome);
          if (result.ok) lastAttempt = { id: item.id, kind: outcome };
          finish(result, outcome === "ack" ? "模擬受領を記録しました。" : "応答がありません。意見は未達です。");
        };
        const suffix = latest ? "" : "-" + item.id;
        row(parent, "模擬配送", "応答を選んで受領の有無を確認します。",
          button("silent" + suffix, "応答なし", () => receipt("silent")),
          button("ack" + suffix, "受領する", () => receipt("ack")));
      }
      if (note && !returnOpen) {
        const delivery = node("section", "lab-work");
        showReceipt(delivery, note, true);
        body.append(delivery);
      }
      const older = record.filter(item => item !== note);
      if (older.length) {
        const previous = detail(body, "earlier", `以前の意見 · ${older.length} 件`);
        for (const item of older) showReceipt(previous, item, false);
      }
      const canSimulate = !past && !stale && !task.merged;
      if (canSimulate) {
        const ci = detail(ciStep ?? body, "ci", fixedTask ? "模擬 CI の操作" : "模擬 CI · " + ciLabel[task.ci.status],
          task.review === "needsReview" || task.ci.status === "failed" || task.ci.status === "stale");
        const ciControls = [
          commandButton("ci-pass", "成功を記録", { type: "mockCI.report", target, status: "passed" }).el,
          commandButton("ci-fail", "失敗を記録", { type: "mockCI.report", target, status: "failed" }).el,
        ];
        if (fixedTask && allowsNoCI(target) && task.ci.id === null) {
          ciControls.push(commandButton("ci-none", "CI なしを記録", { type: "mockCI.report", target, status: "notRequired" }).el);
        }
        row(ci, fixedTask ? "CI の結果" : revision + " の CI 結果",
          fixedTask ? "" : "この版で観測する結果を選びます。", ...ciControls);
        const observation = task.ci.observedAt === null ? "観測待ち" : `最終観測 ${task.ci.observedAt} 秒`;
        row(ci, `模擬時計 ${frame.state.now} 秒 · ${observation}`,
          `最新の成功から ${CI_TTL} 秒で承認も失効します。途中で新しい観測が届くと起点が変わります。`,
          button("expire", `＋${CI_TTL} 秒`, () => finish(session.advanceTo(frame.state.now + CI_TTL)),
            { disabled: frame.state.now + CI_TTL > MAX_TIME }));
      }
      if (agentWork) body.append(agentWork);

      if (canSimulate) {
        // IDs belong to the presented frame; dispatch checks the same IDs again at click time.
        const optional = detail(body, "merge", "任意の模擬マージ");
        if (!fixedTask) {
          const prepare = button("prepare", "成果を合流", () => finish(prepareOutputs(session, task, target)), { disabled: task.joined });
          prepare.setAttribute("aria-describedby", statusRefs.join);
          row(optional, "成果の合流", "Codex と Claude の成果を Gemini に渡します。", prepare);
          const permit = button("permit", "許可を発行", () => finish(session.mock(permitCommand)), { disabled: Boolean(permitCode) });
          permit.setAttribute("aria-describedby", statusRefs.permit);
          row(optional, "模擬許可", "この版に対する期限付きの許可を発行します。", permit);
        }
        const merge = button("merge", "模擬マージ", () => finish(session.dispatch(mergeCommand)), { disabled: Boolean(mergeCode), primary: true });
        merge.setAttribute("aria-describedby", statusRefs.merge);
        row(optional, "模擬マージ", fixedTask ? "今回の変更を演習内で統合します。" : revision + " を演習内で統合します。", merge);
      }
      body.append(reference);
    }

    if (selected || frame.length) {
      if (!fixedTask) {
        const history = detail(body, "history", `操作履歴 · ${frame.cursor} 件`);
        history.append(node("p", "", `両課題の記録 · 模擬時計 ${frame.state.now} 秒`));
        const list = node("ol", "lab-history");
        for (const event of frame.events.slice().reverse()) {
          const entry = node("li");
          const details = node("details");
          details.append(node("summary", "", `${event.seq}. ${describeEvent(event, frame.state.feedback)}`),
            node("pre", "", JSON.stringify(event, null, 2)));
          entry.append(details);
          list.append(entry);
        }
        history.append(list);
      }
      const playback = node("div", "lab-play");
      playback.append(node("span", "", `再生 ${frame.cursor} / ${frame.length}`));
      for (const [key, label, cursor] of [["back", "前へ", frame.cursor - 1],
        ["forward", "次へ", frame.cursor + 1], ["latest", "末尾", frame.length]]) {
        playback.append(button(key, label, () => { lastAttempt = null; finish(session.seek(cursor)); },
          { small: true, disabled: cursor < 0 || cursor > frame.length || cursor === frame.cursor }));
      }
      playback.append(button("reset", "初期化", () => {
        session.reset();
        drafts.clear();
        returnDraftKey = null;
        panels.clear();
        selected = fixedTaskId;
        pinned = fixedTask ? session.frame().state.tasks[fixedTaskId].target : null;
        lastAttempt = null;
        render("演習を初期化しました。");
      }, { small: true }));
      body.append(playback);
    }
    content.replaceChildren(body);
    notice.textContent = message;
    if (focusTarget) {
      const next = focusTarget === "return-composer"
        ? editorField ?? actions.get("submit-return")
        : actions.get(focusTarget);
      (next && !next.disabled ? next : actionStatus ?? heading).focus({ preventScroll: true });
    } else if (hadFocus) {
      if (editorField && oldFocus.dataset?.draft === editorField.dataset.draft) {
        editorField.focus({ preventScroll: true });
        if (typeof oldFocus.selectionStart === "number") {
          editorField.setSelectionRange(oldFocus.selectionStart, oldFocus.selectionEnd, oldFocus.selectionDirection);
        }
      } else {
        const next = actions.get(actionKey);
        const fallback = oldFocus.dataset?.actionStatus ? actionStatus : panels.get(panelKey)?.firstElementChild;
        (next && !next.disabled ? next : fallback ?? heading).focus({ preventScroll: true });
      }
    }
  }
  if (fixedTask) selectTask(fixedTaskId);
  else if (!selectTask(taskId)) render();
  return {
    selectTask,
    refresh() {
      if (composing) refreshAfterComposition = true;
      else render();
    },
    unmount() {
      mounted = false;
      drafts.clear();
      panels.clear();
      actions.clear();
      root.remove();
      content.replaceChildren();
    },
  };
}
