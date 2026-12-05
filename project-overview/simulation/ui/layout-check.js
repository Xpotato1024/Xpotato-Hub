const input = document.getElementById("app-file");
const picker = document.getElementById("app-picker");
const modeCopy = document.getElementById("mode-copy");
const output = document.getElementById("result");
const frames = document.getElementById("frames");
const fileMode = location.protocol === "file:";
const httpMode = location.protocol === "http:" || location.protocol === "https:";

const pause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const near = (left, right) => Math.abs(left - right) <= 1;
const box = element => {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
};
function approvalLayout(root, button) {
  const row = button?.closest(".lab-row");
  const work = row?.closest(".lab-work");
  const ciDisclosure = root.querySelector('[data-panel="ci"]')?.parentElement;
  if (!button || !row || !work || !ciDisclosure) return null;
  const rowBox = row.getBoundingClientRect();
  const workBox = work.getBoundingClientRect();
  const ciBox = ciDisclosure.getBoundingClientRect();
  return {
    label: button.textContent.trim(),
    button: {
      ...box(button),
      clientWidth: button.clientWidth,
      scrollWidth: button.scrollWidth,
      clientHeight: button.clientHeight,
      scrollHeight: button.scrollHeight,
      labelClipped: button.scrollWidth > button.clientWidth + 1 || button.scrollHeight > button.clientHeight + 1,
    },
    approvalRow: {
      ...box(row),
      topFromWorkTop: rowBox.top - workBox.top,
      bottomFromWorkTop: rowBox.bottom - workBox.top,
    },
    ciDisclosureTopFromApprovalRowTop: ciBox.top - rowBox.top,
  };
}

async function waitForLab(doc) {
  const deadline = Date.now() + 6000;
  while (!doc.querySelector(".review-lab .lab-header")) {
    if (Date.now() >= deadline) throw new Error("standalone page did not mount the review lab");
    await pause(25);
  }
}

async function runCase(source, width, scale, useSrcdoc) {
  const failures = [];
  const record = (ok, message) => { if (!ok) failures.push(message); };
  const iframe = document.createElement("iframe");
  iframe.title = `Review Lab ${width}px at ${scale}% text`;
  iframe.style.cssText = `width:${width}px;height:900px`;
  const loaded = new Promise((resolve, reject) => {
    iframe.addEventListener("load", resolve, { once: true });
    iframe.addEventListener("error", reject, { once: true });
  });
  if (useSrcdoc) iframe.srcdoc = source;
  else iframe.src = "./index.html";
  frames.append(iframe);

  try {
    await loaded;
    const doc = iframe.contentDocument;
    const win = iframe.contentWindow;
    await waitForLab(doc);
    doc.documentElement.style.scrollbarWidth = "none";
    doc.documentElement.style.fontSize = `${16 * scale / 100}px`;

    const root = doc.querySelector(".review-lab");
    const one = selector => root.querySelector(selector);
    const all = selector => [...root.querySelectorAll(selector)];
    const viewport = win.innerWidth;
    record(viewport === width, `${width}/${scale}: iframe viewport measured ${viewport}px`);
    record(Boolean(root), `${width}/${scale}: review lab root is missing`);
    if (!root) return { width, textPercent: scale, failures };

    const header = one(".lab-header");
    record(header && win.getComputedStyle(header).position === "sticky",
      `${width}/${scale}: review header is not sticky`);
    record(one(".lab-venue")?.textContent === "合成デモ",
      `${width}/${scale}: synthetic demo venue is missing`);
    record(doc.documentElement.scrollWidth <= doc.documentElement.clientWidth + 1,
      `${width}/${scale}: initial page overflows horizontally`);

    const choose = one('button[data-action="choose-sim"]');
    record(Boolean(choose), `${width}/${scale}: Sim choice is missing`);
    choose?.click();

    const summary = one(".lab-summary");
    record(Boolean(summary?.querySelector(":is(h2,h3)")) && Boolean(summary?.querySelector("p")) &&
      Boolean(summary?.querySelector(".lab-meta")), `${width}/${scale}: review summary parts are missing`);
    const targetDetails = all(".lab-detail").find(details => details.querySelector("pre"));
    if (targetDetails) targetDetails.open = true;
    const targetPre = targetDetails?.querySelector("pre");
    record(Boolean(targetPre && win.getComputedStyle(targetPre).whiteSpace === "pre-wrap"),
      `${width}/${scale}: target JSON does not preserve and wrap whitespace`);
    if (targetPre) record(targetPre.scrollWidth <= targetPre.clientWidth + 1,
      `${width}/${scale}: target JSON overflows horizontally`);

    const field = one('textarea[data-field="feedback"]');
    const send = one('button[data-action="send"]');
    record(Boolean(field && send), `${width}/${scale}: feedback editor or send action is missing`);
    let sendWidth;
    if (field && send) {
      sendWidth = box(send).width;
      field.value = "";
      field.dispatchEvent(new win.Event("input", { bubbles: true }));
      record(send.disabled, `${width}/${scale}: empty feedback can be sent`);
      record(near(box(send).width, sendWidth), `${width}/${scale}: disabled send button changed width`);

      const longText = ("確認対象: revision 1 / head mock-sim-pr-122-head-r1  \n" +
        "表示した内容に沿って、レビュー所見を記録します。  ").repeat(15);
      field.value = longText;
      field.dispatchEvent(new win.Event("input", { bubbles: true }));
      record(!send.disabled, `${width}/${scale}: valid long feedback remains disabled`);
      record(near(box(send).width, sendWidth), `${width}/${scale}: enabled send button changed width`);
      record(field.scrollWidth <= field.clientWidth + 1, `${width}/${scale}: feedback textarea overflows horizontally`);
      send.click();

      const feedback = one(".lab-feedback");
      record(feedback?.textContent === longText, `${width}/${scale}: submitted feedback text changed`);
      record(Boolean(feedback && win.getComputedStyle(feedback).whiteSpace === "pre-wrap"),
        `${width}/${scale}: feedback does not preserve and wrap whitespace`);
      if (feedback) record(feedback.scrollWidth <= feedback.clientWidth + 1,
        `${width}/${scale}: rendered feedback overflows horizontally`);

      const ack = one('button[data-action="ack"]');
      record(Boolean(ack), `${width}/${scale}: simulated receipt action is missing`);
      ack?.click();
      record(all('.lab-state[data-tone="good"]').some(state => /受領/.test(state.textContent)),
        `${width}/${scale}: simulated receipt state did not render`);
    }

    let approve = one('[data-action="approve"]');
    record(Boolean(approve), `${width}/${scale}: approval action is missing`);
    if (!approve) return { width, textPercent: scale, failures };
    if (approve.disabled) {
      const ciToggle = one('summary[data-panel="ci"]');
      if (ciToggle) ciToggle.parentElement.open = true;
      const ciPass = one('[data-action="ci-pass"]');
      record(Boolean(ciPass && !ciPass.disabled), `${width}/${scale}: current CI cannot be reported as passing`);
      ciPass?.click();
      approve = one('[data-action="approve"]');
    }
    record(Boolean(approve && !approve.disabled), `${width}/${scale}: current CI did not enable approval`);
    if (!approve) return { width, textPercent: scale, failures };
    const beforeApproval = box(approve);
    const beforeApprovalLayout = approvalLayout(root, approve);
    approve?.click();
    const approved = one('[data-action="approve"]');
    record(Boolean(approved && approved.disabled && approved.textContent === "承認済み"),
      `${width}/${scale}: approval state did not render`);
    const afterApprovalLayout = approvalLayout(root, approved);
    record(Boolean(approved && near(beforeApproval.width, box(approved).width) && near(beforeApproval.height, box(approved).height)),
      `${width}/${scale}: changed approval label shifted button geometry`);
    const ciRelativeShift = beforeApprovalLayout && afterApprovalLayout
      ? afterApprovalLayout.ciDisclosureTopFromApprovalRowTop - beforeApprovalLayout.ciDisclosureTopFromApprovalRowTop
      : null;
    record(Boolean(beforeApprovalLayout && afterApprovalLayout &&
      !beforeApprovalLayout.button.labelClipped && !afterApprovalLayout.button.labelClipped),
    `${width}/${scale}: approval label is clipped before or after its state change`);
    record(Boolean(beforeApprovalLayout && afterApprovalLayout &&
      near(beforeApprovalLayout.approvalRow.height, afterApprovalLayout.approvalRow.height) &&
      near(beforeApprovalLayout.approvalRow.bottomFromWorkTop, afterApprovalLayout.approvalRow.bottomFromWorkTop)),
    `${width}/${scale}: approval row geometry changed with its caption`);
    record(Boolean(ciRelativeShift !== null && near(ciRelativeShift, 0)),
    `${width}/${scale}: following CI disclosure shifted relative to the approval row`);
    const approvalTransition = {
      from: "この版を承認",
      to: "承認済み",
      toleranceCssPixels: 1,
      before: beforeApprovalLayout,
      after: afterApprovalLayout,
      buttonDelta: beforeApprovalLayout && afterApprovalLayout ? {
        width: afterApprovalLayout.button.width - beforeApprovalLayout.button.width,
        height: afterApprovalLayout.button.height - beforeApprovalLayout.button.height,
      } : null,
      approvalRowHeightDelta: beforeApprovalLayout && afterApprovalLayout
        ? afterApprovalLayout.approvalRow.height - beforeApprovalLayout.approvalRow.height : null,
      ciDisclosureRelativeShiftPixels: ciRelativeShift,
    };
    const actionButtons = all(".lab-action").filter(button => box(button).width > 0);
    const smallButtons = all(".lab-play .lab-small").filter(button => box(button).width > 0);
    for (const button of [...actionButtons, ...smallButtons]) {
      record(box(button).height >= 44 && button.scrollWidth <= button.clientWidth + 1,
        `${width}/${scale}: action target too short or label clipped`);
    }
    const playback = one(".lab-play");
    if (playback) record(playback.scrollWidth <= playback.clientWidth + 1,
      `${width}/${scale}: playback controls overflow horizontally`);
    record(doc.documentElement.scrollWidth <= doc.documentElement.clientWidth + 1,
      `${width}/${scale}: updated page overflows horizontally`);

    return {
      width,
      textPercent: scale,
      reviewHeader: box(one(".lab-header")),
      feedbackButtonWidth: sendWidth ?? null,
      approvalTransition,
      actionButtonWidths: actionButtons.map(button => box(button).width),
      playbackButtonWidths: smallButtons.map(button => box(button).width),
      pageWidth: doc.documentElement.clientWidth,
      failures,
    };
  } catch (error) {
    failures.push(error?.stack || String(error));
    return { width, textPercent: scale, failures };
  } finally {
    iframe.remove();
  }
}

async function runSuite({ source, sourceLabel, useSrcdoc }) {
  const failures = [];
  const measurements = [];
  try {
    for (const width of [320, 390]) {
      for (const scale of [100, 200]) {
        output.textContent = `実行中: ${width}px / 文字 ${scale}%`;
        const result = await runCase(source, width, scale, useSrcdoc);
        failures.push(...result.failures);
        measurements.push(result);
      }
    }
    output.dataset.outcome = failures.length ? "FAIL" : "PASS";
    output.textContent = JSON.stringify({
      outcome: output.dataset.outcome,
      source: sourceLabel,
      cases: "320px and 390px at 100% and 200% text size",
      interactions: ["choose-sim", "empty feedback rejected", "long feedback sent", "simulated receipt acknowledged", "current CI and mock approval"],
      approvalGeometryAt390px200Percent: measurements.find(item => item.width === 390 && item.textPercent === 200)?.approvalTransition ?? null,
      measurements,
      failures,
    }, null, 2);
  } catch (error) {
    failures.push(error?.stack || String(error));
    output.dataset.outcome = "FAIL";
    output.textContent = JSON.stringify({ outcome: "FAIL", source: sourceLabel, measurements, failures }, null, 2);
  }
}

if (httpMode) {
  picker.hidden = true;
  modeCopy.textContent = "HTTP(S)では同じフォルダーの index.html を直接 iframe に読み込みます。320px と 390px、通常文字と 200% の文字サイズで確認します。file:// のときだけ手動選択を使います。外部通信は使いません。";
  void runSuite({ source: null, sourceLabel: "./index.html (same-origin)", useSrcdoc: false });
} else if (fileMode) {
  picker.hidden = false;
  modeCopy.textContent = "file:// では隣にある simulation/ui/index.html を選択し、その内容を iframe の srcdoc に読み込みます。4つの表示条件と実際の操作を確認します。外部通信は使いません。";
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    output.textContent = "実行中: 選択した standalone ページを読み込みます…";
    input.disabled = true;
    try {
      const failures = [];
      if (file.name !== "index.html") failures.push(`Expected simulation/ui/index.html, received ${file.name}`);
      const source = await file.text();
      if (!source.includes("review-lab") || !source.includes("mountReviewLab")) {
        failures.push("Selected file does not appear to be the standalone review lab index.html");
      }
      if (failures.length) {
        output.dataset.outcome = "FAIL";
        output.textContent = JSON.stringify({ outcome: "FAIL", source: file.name, failures }, null, 2);
      } else {
        await runSuite({ source, sourceLabel: file.name, useSrcdoc: true });
      }
    } catch (error) {
      output.dataset.outcome = "FAIL";
      output.textContent = JSON.stringify({ outcome: "FAIL", source: file.name, failures: [error?.stack || String(error)] }, null, 2);
    } finally {
      input.disabled = false;
    }
  });
} else {
  picker.hidden = true;
  output.dataset.outcome = "FAIL";
  output.textContent = "このページは HTTP(S) または file:// で開いてください。";
}
