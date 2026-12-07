const result = document.getElementById("result");
const failures = [];
const cases = [];
const measurements = [];
const targets = [
  { task: "task:viewer:sim:pr:122", repository: "repo:viewer:sim", label: "Sim", title: "Codex作業の引継ぎ", example: "所要時間　12" },
  { task: "task:viewer:device:pr:122", repository: "repo:viewer:device", label: "Device", title: "別環境の実行を確認", example: "温度　24 ℃" },
  { task: "VIEW-012", repository: "repo-viewer", label: "record-viewer" },
];
const stressTitle = "Synthetic long review title for browser layout coverage · ".repeat(8).trim();
const paint = win => new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
const record = (ok, message, messages = failures) => { if (!ok) messages.push(message); };
const visible = element => Boolean(element && !element.hidden && element.getClientRects().length);
function selectByTask(doc, id) {
  const group = doc.querySelector('#agent-map [data-task-id="' + CSS.escape(id) + '"]');
  if (!group) return null;
  group.open = true;
  return group.querySelector(".agent-task-focus");
}

function externalResources(win) {
  const origin = win.location.origin;
  return win.performance.getEntriesByType("resource")
    .map(entry => entry.name)
    .filter(name => {
      if (name.startsWith("data:")) return false;
      try { return new URL(name, win.location.href).origin !== origin; }
      catch { return true; }
    });
}

function checkNoExternalResources(win, label, messages) {
  for (const resource of externalResources(win)) messages.push(`${label}: external browser resource ${resource}`);
}

async function waitFor(test, label, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try { if (test()) return; } catch { /* navigation may replace the document */ }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function navigateByClick(iframe, element, label, messages) {
  const expected = new URL(element.href, iframe.contentWindow.location.href);
  const previousDocument = iframe.contentDocument;
  const previousURL = new URL(iframe.contentWindow.location.href);
  const targetMarker = expected.pathname.endsWith("/review.html") ? "#review-context" : "#main";
  const returnFocusId = expected.pathname.endsWith("/index.html") ? expected.hash.slice(1) : "";
  const sameRoute = () => {
    const actual = new URL(iframe.contentWindow.location.href);
    return actual.origin === expected.origin && actual.pathname === expected.pathname && actual.search === expected.search &&
      (!previousURL.pathname.endsWith("/review.html") || !expected.pathname.endsWith("/index.html") ||
        iframe.contentDocument !== previousDocument);
  };
  const loaded = new Promise(resolve => iframe.addEventListener("load", resolve, { once: true }));
  element.click();
  return Promise.race([
    loaded,
    waitFor(() => sameRoute() && iframe.contentDocument?.querySelector(targetMarker), label),
  ]).then(() => waitFor(() => {
    const doc = iframe.contentDocument;
    const current = new URL(iframe.contentWindow.location.href);
    const mounted = !expected.pathname.endsWith("/index.html") ||
      (visible(doc.querySelector("#task-detail")) &&
        doc.querySelector('#nav [aria-current="page"]')?.dataset.page === "overview" &&
        current.searchParams.get("mode") === "task");
    const focusedReturn = !returnFocusId || doc.activeElement?.id === returnFocusId;
    return doc?.readyState === "complete" && current.origin === expected.origin &&
      current.pathname === expected.pathname && current.search === expected.search && doc.querySelector(targetMarker) &&
      mounted && focusedReturn;
  }, `${label} exact route and document`)).then(() => {
    checkNoExternalResources(iframe.contentWindow, label, messages);
    return expected;
  });
}

function setTextScale(iframe, scale) {
  const doc = iframe.contentDocument;
  if (doc?.documentElement) {
    doc.documentElement.style.scrollbarWidth = "none";
    doc.documentElement.style.fontSize = `${16 * scale / 100}px`;
  }
}

async function openMap(iframe, width, scale, messages) {
  const url = new URL("./index.html", location.href);
  // Preserve the review workflow's original task-list entry point while the
  // application now defaults to the overview branch route.
  url.searchParams.set("view", "progress");
  const loaded = new Promise((resolve, reject) => {
    iframe.addEventListener("load", resolve, { once: true });
    iframe.addEventListener("error", reject, { once: true });
  });
  iframe.src = url.href;
  await loaded;
  setTextScale(iframe, scale);
  await paint(iframe.contentWindow);
  checkNoExternalResources(iframe.contentWindow, `${width}/${scale} map`, messages);
  const doc = iframe.contentDocument;
  record(doc.documentElement.clientWidth === width, `map viewport expected ${width}px`, messages);
  const project = doc.querySelector("#project");
  record(Boolean(project), "map project selector is missing", messages);
  if (project) {
    project.value = "viewer";
    project.dispatchEvent(new iframe.contentWindow.Event("change", { bubbles: true }));
    await paint(iframe.contentWindow);
  }
  record(doc.querySelector("#project")?.value === "viewer", "map project selector did not select viewer", messages);
  return doc;
}

async function checkMapRoute(iframe, width, scale, target, messages) {
  let doc = iframe.contentDocument;
  const progressTab = doc.querySelector('#nav [data-page="progress"]');
  if (progressTab?.getAttribute("aria-current") !== "page") {
    record(Boolean(progressTab && visible(progressTab)), `${target.label}: progress tab is not visible`, messages);
    if (progressTab && visible(progressTab)) {
      progressTab.click();
      await paint(iframe.contentWindow);
      doc = iframe.contentDocument;
    }
  }
  const row = selectByTask(doc, target.task);
  record(Boolean(row), `${target.label}: selected map task was not found`, messages);
  if (!row) return;
  row.click();
  await paint(iframe.contentWindow);
  doc = iframe.contentDocument;
  const reviewLink = doc.querySelector("#task-review");
  record(visible(reviewLink), `${target.label}: selected task has no visible review route`, messages);
  if (!visible(reviewLink)) return;

  const route = new URL(reviewLink.href, iframe.contentWindow.location.href);
  record(route.pathname.endsWith("/review.html"), `${target.label}: map did not use review.html`, messages);
  record(route.searchParams.get("repo") === target.repository, `${target.label}: repository identity was lost`, messages);
  record(route.searchParams.get("pr") === "122", `${target.label}: PR number was lost`, messages);
  record(route.searchParams.get("task") === target.task, `${target.label}: task selection was lost`, messages);
  record(route.searchParams.get("project") === "viewer", `${target.label}: project selection was lost`, messages);
  record(route.searchParams.get("view") === "overview" && route.searchParams.get("mode") === "task",
    `${target.label}: task detail was not preserved`, messages);

  await navigateByClick(iframe, reviewLink, `${target.label} review navigation`, messages);
  setTextScale(iframe, scale);
  await paint(iframe.contentWindow);
  doc = iframe.contentDocument;
  record(doc.documentElement.clientWidth === width && doc.documentElement.scrollWidth <= width + 1,
    `${target.label}: review page overflows at ${width}px`, messages);
  const context = doc.querySelector("#review-context");
  record(Boolean(context), `${target.label}: review context is missing`, messages);
  if (context) {
    record(context.textContent.includes("#122"), `${target.label}: review context omits PR #122`, messages);
    record(context.textContent.includes(target.label), `${target.label}: review context omits repository scope`, messages);
  }
  const review = lab(doc);
  record(review?.querySelector(".lab-header h1")?.textContent === target.title,
    `${target.label}: review heading does not match the selected map task`, messages);
  record(review?.querySelector(".lab-venue")?.textContent.includes(`xpotato-demo/${target.label} #122（架空`),
    `${target.label}: review does not identify the fictional owner and repository`, messages);
  record(review?.querySelector(".lab-summary h2")?.textContent === "今回の変更" &&
    review.querySelector(".lab-summary .lab-copy p")?.textContent === target.example,
    `${target.label}: review does not show its own change and example`, messages);
  record(Boolean(review && !/\br\d+\b|mock-|\b[0-9a-f]{7,40}\b/i.test(review.innerText)),
    `${target.label}: technical target identifiers are visible by default`, messages);
  record(new URL(iframe.contentWindow.location.href).searchParams.get("repo") === target.repository,
    `${target.label}: loaded review route used the wrong repository`, messages);
  record(new URL(iframe.contentWindow.location.href).searchParams.get("pr") === "122",
    `${target.label}: loaded review route used the wrong PR`, messages);

  if (target === targets[1]) {
    await clickAction(iframe, "reset", messages);
    await clickAction(iframe, "approve", messages, { expectDisabled: true });
    checkCIProgress(doc, "pending", "CI 待機中", messages);
    await openPanel(iframe, "ci", messages);
    await clickAction(iframe, "ci-none", messages);
    checkCIProgress(doc, "notRequired", "CI なし", messages);
    record(action(doc, "approve")?.disabled === false,
      "Device: explicit no-CI did not enable approval", messages);
    await clickAction(iframe, "approve", messages);
    await openPanel(iframe, "merge", messages);
    const merge = await clickAction(iframe, "merge", messages, { expectDisabled: true });
    record(/Gemini/.test(blockingReason(doc, merge)), "Device: no-CI approval bypassed the join gate", messages);
  }

  const back = doc.querySelector("#back-to-map");
  record(Boolean(back && visible(back)), `${target.label}: review has no visible return-to-map link`, messages);
  if (!back) return;
  await navigateByClick(iframe, back, `${target.label} map return`, messages);
  setTextScale(iframe, scale);
  await paint(iframe.contentWindow);
  doc = iframe.contentDocument;
  const restored = new URL(iframe.contentWindow.location.href);
  record(restored.pathname.endsWith("/index.html"), `${target.label}: return did not restore map page`, messages);
  record(restored.searchParams.get("task") === target.task, `${target.label}: return lost selected task`, messages);
  record(restored.searchParams.get("project") === "viewer", `${target.label}: return lost selected project`, messages);
  record(restored.searchParams.get("view") === route.searchParams.get("view"), `${target.label}: return lost map view`, messages);
  record(visible(doc.querySelector("#task-detail")) && doc.querySelector("#task-context").textContent.includes(target.label),
    `${target.label}: return did not restore the detail for this repository`, messages);
  record(doc.activeElement?.id === "task-review", `${target.label}: return did not focus the review link`, messages);
}

async function checkFallback(iframe, width, scale, messages) {
  const doc = iframe.contentDocument;
  const row = selectByTask(doc, "VIEW-012");
  record(Boolean(row), "fallback: VIEW-012 fixture is missing", messages);
  if (!row) return;
  row.click();
  await paint(iframe.contentWindow);
  const current = iframe.contentDocument;
  const reviewLink = current.querySelector("#task-review");
  record(visible(reviewLink), "fallback: unmatched PR has no visible review route", messages);
  if (!visible(reviewLink)) return;
  const route = new URL(reviewLink.href, iframe.contentWindow.location.href);
  record(route.searchParams.get("repo") === "repo-viewer" && route.searchParams.get("pr") === "122",
    "fallback: unmatched PR identity is not scoped to record-viewer #122", messages);
  record(route.searchParams.get("task") === "VIEW-012", "fallback: selected VIEW-012 task was lost", messages);
  await navigateByClick(iframe, reviewLink, "fallback review navigation", messages);
  setTextScale(iframe, scale);
  await paint(iframe.contentWindow);
  const fallbackDoc = iframe.contentDocument;
  record(fallbackDoc.documentElement.clientWidth === width && fallbackDoc.documentElement.scrollWidth <= width + 1,
    `fallback: review page overflows at ${width}px`, messages);
  const context = fallbackDoc.querySelector("#review-context");
  const sampleLink = fallbackDoc.querySelector("#sample-link");
  record(Boolean(context), "fallback: review context is missing", messages);
  if (context) {
    const copy = context.textContent.toLowerCase();
    record(copy.includes("#122") && copy.includes("record-viewer"),
      "fallback: context does not name PR and repository scope", messages);
    record(/simulation|simulat|synthetic|合成|模擬|架空/i.test(context.textContent),
      "fallback: context does not clearly identify simulation-only data", messages);
  }
  record(Boolean(fallbackDoc.querySelector("#review-fallback") && !fallbackDoc.querySelector("#review-fallback").hidden),
    "fallback: unmatched PR did not show the simulation-only guidance page", messages);
  record(!fallbackDoc.querySelector("#review-lab .lab-summary"),
    "fallback: unmatched PR mounted a synthetic review as though it matched", messages);
  record(Boolean(sampleLink && visible(sampleLink)), "fallback: local synthetic sample link is missing", messages);
  if (!sampleLink) return;
  const sample = new URL(sampleLink.href, iframe.contentWindow.location.href);
  const fallbackUrl = new URL(iframe.contentWindow.location.href);
  record(sample.origin === iframe.contentWindow.location.origin, "fallback: sample link leaves the local origin", messages);
  record(sample.pathname.endsWith("/review.html") && sample.searchParams.get("sample") === "sim",
    "fallback: sample link does not name the independent Sim sample", messages);
  record(!sample.searchParams.has("repo") && !sample.searchParams.has("pr"),
    "fallback: independent sample link reuses the unmatched PR identity", messages);
  record(sample.searchParams.get("task") === "VIEW-012" && sample.searchParams.get("project") === "viewer",
    "fallback: sample link did not retain its source map selection", messages);
  record(sampleLink.textContent.includes("Sim #122"), "fallback: independent sample is not named as Sim #122", messages);
  await navigateByClick(iframe, sampleLink, "fallback independent sample navigation", messages);
  setTextScale(iframe, scale);
  await paint(iframe.contentWindow);
  const sampleDoc = iframe.contentDocument;
  const sampleContext = sampleDoc.querySelector("#review-context");
  record(Boolean(sampleContext?.textContent.includes("独立した公開サンプル") && sampleContext.textContent.includes("Sim · PR #122") &&
    sampleContext.textContent.includes("マップの観測には反映されません")),
    "fallback: sample destination does not identify the independent Sim #122 example", messages);
  record(sampleDoc.querySelector("#review-lab .lab-header h1")?.textContent === "Codex作業の引継ぎ" &&
    sampleDoc.querySelector("#review-lab .lab-venue")?.textContent.includes("xpotato-demo/Sim #122"),
    "fallback: sample destination did not use the independent Sim task identity", messages);
  record(Boolean(sampleDoc.querySelector('#review-lab [data-simulated-clock="true"]')),
    "fallback: independent example does not label its simulated clock", messages);
  const sampleLoaded = new URL(iframe.contentWindow.location.href);
  record(sampleLoaded.searchParams.get("sample") === "sim" &&
    !sampleLoaded.searchParams.has("repo") && !sampleLoaded.searchParams.has("pr"),
  "fallback: loaded example became an alias for the unmatched PR", messages);
  const sampleBack = sampleDoc.querySelector("#back-to-map");
  record(Boolean(sampleBack && visible(sampleBack)), "fallback: independent sample has no return-to-map link", messages);
  if (sampleBack) {
    await navigateByClick(iframe, sampleBack, "fallback sample return to map", messages);
    setTextScale(iframe, scale);
    await paint(iframe.contentWindow);
    const restored = new URL(iframe.contentWindow.location.href);
    record(restored.pathname.endsWith("/index.html") && restored.searchParams.get("task") === "VIEW-012" &&
      restored.searchParams.get("project") === "viewer" && restored.searchParams.get("view") === fallbackUrl.searchParams.get("view"),
    "fallback: independent sample return did not restore the original VIEW-012 map selection", messages);
    record(visible(iframe.contentDocument.querySelector("#task-detail")) &&
      iframe.contentDocument.querySelector("#task-code").textContent === "VIEW-012",
      "fallback: return did not show the VIEW-012 detail", messages);
  }
}

function lab(doc) {
  return doc.querySelector("#review-lab");
}

function action(doc, key) {
  return lab(doc)?.querySelector(`[data-action="${key}"]`);
}

function actionRow(button) {
  return button?.closest(".lab-row");
}

function blockingReason(doc, button) {
  const ids = button?.getAttribute("aria-describedby")?.trim().split(/\s+/) ?? [];
  return ids.map(id => doc.getElementById(id)).filter(visible)
    .map(element => element.textContent.trim()).join(" ");
}

function checkCIProgress(doc, state, text, messages) {
  const status = lab(doc)?.querySelector(".lab-ci-status");
  const marker = status?.querySelector(".lab-ci-marker");
  record(visible(status) && status.dataset.ciState === state && status.textContent === text,
    `workflow: ${state} CI has no matching visible status`, messages);
  record(visible(marker) && marker.getAttribute("aria-hidden") === "true",
    `workflow: ${state} CI has no decorative status marker`, messages);
  if (!marker) return;
  const win = doc.defaultView;
  const animated = state === "pending" && !win.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const style = win.getComputedStyle(marker);
  record(style.animationName === (animated ? "lab-ci-spin" : "none") &&
    (!animated || style.animationIterationCount === "infinite"),
    `workflow: ${state} CI animation does not match status and motion preference`, messages);
  if (state === "passed") {
    record(style.borderRightWidth === "2px" && style.borderBottomWidth === "2px" &&
      style.borderTopWidth === "0px" && style.borderLeftWidth === "0px" && style.transform !== "none",
    "workflow: passed CI marker is missing its check shape", messages);
  }
}

function approvalLayout(doc) {
  const button = action(doc, "approve");
  const row = actionRow(button);
  const work = row?.closest(".lab-work");
  const ci = lab(doc)?.querySelector('[data-panel="ci"]')?.parentElement;
  const ciStep = ci?.closest(".lab-review-step");
  if (!button || !row || !work || !ciStep) return null;
  const buttonBox = button.getBoundingClientRect();
  const rowBox = row.getBoundingClientRect();
  const workBox = work.getBoundingClientRect();
  const ciBox = ci.getBoundingClientRect();
  return {
    label: button.textContent.trim(),
    button: {
      width: buttonBox.width,
      height: buttonBox.height,
      clientWidth: button.clientWidth,
      scrollWidth: button.scrollWidth,
      clientHeight: button.clientHeight,
      scrollHeight: button.scrollHeight,
      labelClipped: button.scrollWidth > button.clientWidth + 1 || button.scrollHeight > button.clientHeight + 1,
    },
    approvalRow: {
      width: rowBox.width,
      height: rowBox.height,
      topFromWorkTop: rowBox.top - workBox.top,
      bottomFromWorkTop: rowBox.bottom - workBox.top,
    },
    ciDisclosureTopFromStepTop: ciBox.top - ciStep.getBoundingClientRect().top,
  };
}

async function openPanel(iframe, key, messages) {
  let summary = lab(iframe.contentDocument)?.querySelector(`[data-panel="${key}"]`);
  record(Boolean(summary && visible(summary)), `workflow: ${key} disclosure is missing or hidden`, messages);
  if (!summary) return;
  if (!summary.parentElement.open) {
    summary.focus();
    summary.click();
    await paint(iframe.contentWindow);
    summary = lab(iframe.contentDocument)?.querySelector(`[data-panel="${key}"]`);
  }
  record(Boolean(summary?.parentElement.open), `workflow: ${key} disclosure did not open`, messages);
}

async function clickAction(iframe, key, messages, { expectDisabled = false } = {}) {
  const button = action(iframe.contentDocument, key);
  record(Boolean(button && visible(button)), `workflow: ${key} action is missing or hidden`, messages);
  if (!button) return null;
  record(button.tagName === "BUTTON", `workflow: ${key} action is not a button`, messages);
  if (expectDisabled) {
    record(button.disabled, `workflow: ${key} should be disabled`, messages);
    record(Boolean(blockingReason(iframe.contentDocument, button)),
      `workflow: ${key} disabled gate has no visible associated reason`, messages);
    return button;
  }
  record(!button.disabled, `workflow: ${key} action is unexpectedly disabled`, messages);
  if (button.disabled) return button;
  button.scrollIntoView({ block: "center", inline: "nearest" });
  const box = button.getBoundingClientRect();
  const hit = iframe.contentDocument.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  record(button.contains(hit), `workflow: ${key} touch target is covered`, messages);
  record(button.tabIndex >= 0, `workflow: ${key} is missing from keyboard navigation`, messages);
  button.focus({ preventScroll: true });
  record(iframe.contentDocument.activeElement === button, `workflow: ${key} cannot receive keyboard focus`, messages);
  button.click();
  await paint(iframe.contentWindow);
  const focused = iframe.contentDocument.activeElement;
  record(Boolean(focused?.isConnected && focused !== iframe.contentDocument.body),
    `workflow: ${key} update left focus on a detached or noninteractive page target`, messages);
  record(!focused?.closest(".lab-notice"), `workflow: ${key} moved focus to the outcome announcement`, messages);
  const doc = iframe.contentDocument;
  record(doc.documentElement.scrollWidth <= doc.documentElement.clientWidth + 1,
    `workflow: ${key} update caused horizontal overflow`, messages);
  return button;
}

function checkActionSizes(doc, width, scale, messages) {
  const keys = ["return", "submit-return", "cancel-return", "ack", "revise", "refresh", "review", "ci-pass", "ci-none", "approve", "merge",
    "publish-codex", "publish-claude", "join"];
  for (const key of keys) {
    const button = action(doc, key);
    if (!visible(button)) continue;
    const box = button.getBoundingClientRect();
    record(box.width >= 44 && box.height >= 44,
      `workflow: ${width}/${scale} ${key} target is smaller than 44 CSS px`, messages);
  }
}

async function exerciseReviewWorkflow(iframe, width, scale, messages) {
  await openMap(iframe, width, scale, messages);
  let doc = iframe.contentDocument;
  const row = selectByTask(doc, targets[0].task);
  record(Boolean(row && visible(row)), "workflow: Sim #122 map task is not visible", messages);
  if (!row) return;
  row.click();
  await paint(iframe.contentWindow);
  doc = iframe.contentDocument;
  const selectedLink = doc.querySelector("#task-review");
  record(visible(selectedLink), "workflow: selected Sim #122 has no visible review link", messages);
  if (!visible(selectedLink)) return;
  await navigateByClick(iframe, selectedLink, "workflow review navigation", messages);
  setTextScale(iframe, scale);
  await paint(iframe.contentWindow);
  doc = iframe.contentDocument;
  checkNoExternalResources(iframe.contentWindow, `workflow ${width}/${scale} review`, messages);
  record(doc.documentElement.clientWidth === width && doc.documentElement.scrollWidth <= width + 1,
    `workflow: review page overflows at ${width}px`, messages);
  const context = doc.querySelector("#review-context");
  record(Boolean(context && context.textContent.includes("Sim") && context.textContent.includes("#122")),
    "workflow: review page does not identify Sim #122", messages);
  let root = lab(doc);
  record(Boolean(root), "workflow: #review-lab host is missing", messages);
  if (!root) return;
  const statusBox = () => root.querySelector("[data-action-status]");
  const initialStatusHeight = statusBox()?.getBoundingClientRect().height;
  function checkStatusArea(phase) {
    const area = statusBox();
    const current = area?.querySelector("[data-current-blocker]");
    record(visible(area) && visible(current) && Boolean(current.textContent.trim()),
      `workflow: ${phase} has no visible current action status`, messages);
    record(area && Math.abs(area.getBoundingClientRect().height - initialStatusHeight) <= 1,
      `workflow: ${phase} changed the reserved status height`, messages);
  }

  const stressHeading = root.querySelector(".lab-header h1");
  record(Boolean(stressHeading), "workflow: selected-task summary heading is missing", messages);
  if (stressHeading) {
    stressHeading.textContent = stressTitle;
    await paint(iframe.contentWindow);
    record(stressHeading.textContent === stressTitle, "workflow: synthetic stress title was truncated", messages);
    record(doc.documentElement.scrollWidth <= width + 1, `workflow: long title overflows at ${width}px`, messages);
    record(stressHeading.getBoundingClientRect().width <= width, `workflow: long title exceeds the viewport at ${width}px`, messages);
    record(stressHeading.scrollWidth <= stressHeading.clientWidth + 1,
      `workflow: long title text overflows its heading at ${width}px`, messages);
  }
  checkActionSizes(doc, width, scale, messages);
  record(!root.textContent.includes("この版の判定"), "workflow: redundant review status heading is visible", messages);
  const returnAction = action(doc, "return");
  const pendingApproval = action(doc, "approve");
  const returnBox = returnAction?.getBoundingClientRect();
  const approvalBox = pendingApproval?.getBoundingClientRect();
  record(visible(returnAction) && visible(pendingApproval) &&
    returnAction.textContent === "差し戻す" && pendingApproval.textContent === "承認してマージを許可" &&
    returnAction.nextElementSibling === pendingApproval &&
    Math.abs(returnBox.top - approvalBox.top) <= 1 && returnBox.right <= approvalBox.left &&
    Math.abs(returnBox.width - approvalBox.width) <= 1 && Math.abs(returnBox.height - approvalBox.height) <= 1,
  `workflow: ${width}/${scale} review actions are not an adjacent equal-sized pair`, messages);
  record(Boolean(pendingApproval?.disabled && /CI の条件/.test(blockingReason(doc, pendingApproval))),
    "workflow: pending CI does not block human approval", messages);
  const flow = root.querySelector("ol.lab-review-flow");
  const [ciStep, changesStep, decisionStep] = flow?.children ?? [];
  const steps = [ciStep, changesStep, decisionStep];
  record(flow?.children.length === 3 && steps.every(visible) &&
    ciStep.querySelector(".lab-ci-status") && changesStep.querySelector(".lab-summary") &&
    decisionStep.contains(returnAction) && decisionStep.contains(pendingApproval) &&
    ciStep.getBoundingClientRect().bottom <= changesStep.getBoundingClientRect().top &&
    changesStep.getBoundingClientRect().bottom <= decisionStep.getBoundingClientRect().top,
    "workflow: CI, changes and decision are not in vertical review order", messages);
  checkCIProgress(doc, "pending", "CI 待機中", messages);
  record(visible(root.querySelector(".lab-summary .lab-copy p")) && returnAction?.disabled === false,
    "workflow: pending CI blocked inspection or return", messages);
  await openPanel(iframe, "history", messages);

  await openPanel(iframe, "ci", messages);
  await clickAction(iframe, "ci-fail", messages);
  checkCIProgress(doc, "failed", "CI 失敗", messages);
  checkStatusArea("failed CI");
  const ciBlocker = blockingReason(doc, action(doc, "approve"));
  record(Boolean(action(doc, "approve")?.disabled && /CI の条件/.test(ciBlocker)),
    "workflow: failed CI is not explained before touching the disabled approval", messages);
  record(!root.querySelector('[data-field="feedback"]'), "workflow: return composer appeared before choosing return", messages);
  await clickAction(iframe, "return", messages);
  const feedback = root.querySelector('[data-field="feedback"]');
  record(Boolean(feedback && visible(feedback)), "workflow: return reason field is missing", messages);
  if (!feedback) return;
  record(doc.activeElement === feedback, "workflow: choosing return did not focus the reason field", messages);
  record(Boolean(action(doc, "submit-return")?.disabled), "workflow: an empty return reason can be submitted", messages);
  feedback.value = "Browser integration fixture: retain this synthetic review note.";
  feedback.dispatchEvent(new iframe.contentWindow.Event("input", { bubbles: true }));
  await paint(iframe.contentWindow);
  checkActionSizes(doc, width, scale, messages);
  await clickAction(iframe, "submit-return", messages);
  checkStatusArea("return with failed CI");
  record(Boolean(action(doc, "approve")?.disabled && blockingReason(doc, action(doc, "approve")) === ciBlocker),
    "workflow: returning the revision displaced or bypassed the failed CI guard", messages);
  record(visible(action(doc, "revise")), "workflow: return submission did not enter the changes-requested state", messages);
  const outcome = root.querySelector(".lab-notice[role='status']");
  record(Boolean(outcome?.textContent.includes("差し戻しを記録しました") && !statusBox()?.contains(outcome)),
    "workflow: immediate return outcome is missing or shares the blocker region", messages);
  record(Boolean(root.querySelector('[data-field="feedback"]') === null),
    "workflow: submitted note remains in the active composer", messages);
  const note = root.querySelector(".lab-feedback");
  record(note?.textContent === "Browser integration fixture: retain this synthetic review note.",
    "workflow: submitted note was not displayed in the receipt section", messages);
  await clickAction(iframe, "ack", messages);
  record(Boolean(root.querySelector('.lab-meta .lab-state[data-tone="good"]')),
    "workflow: explicit mock transport receipt was not shown", messages);
  record(!action(doc, "ack"), "workflow: acknowledged feedback still offers an acknowledgement action", messages);

  await clickAction(iframe, "revise", messages);
  let approve = action(doc, "approve");
  checkStatusArea("stale approval");
  record(Boolean(approve && approve.disabled), "workflow: stale approval is not disabled", messages);
  const staleReason = blockingReason(doc, approve);
  const example = () => root.querySelector(".lab-summary .lab-copy p")?.textContent;
  record(/修正が届きました.*最新の変更を開いて/.test(staleReason) &&
    action(doc, "refresh")?.textContent === "最新の変更を開く",
    "workflow: stale approval does not explain how to open the returned change", messages);
  record(example() === "所要時間　12", "workflow: stale view lost its original example", messages);

  await clickAction(iframe, "refresh", messages);
  record(example() === "所要時間　12 秒" && root.querySelector(".lab-summary > p")?.textContent.includes("秒単位"),
    "workflow: opening the returned change did not update the outcome and example", messages);
  await openPanel(iframe, "history", messages);
  const returnedHistory = root.querySelector(".lab-summary .lab-history")?.innerText ?? "";
  record(/修正が届きました/.test(returnedHistory) && /修正を依頼しました/.test(returnedHistory) &&
    returnedHistory.includes("Browser integration fixture: retain this synthetic review note.") &&
    !/Device|CI|模擬時計|\br\d+\b|mock-/.test(returnedHistory),
    "workflow: task history does not show the recorded revision and return reason in scope", messages);
  await clickAction(iframe, "review", messages);
  await clickAction(iframe, "approve", messages, { expectDisabled: true });
  record(/CI の条件/.test(blockingReason(doc, action(doc, "approve"))),
    "workflow: r2 review bypassed the requirement for current CI", messages);
  checkCIProgress(doc, "pending", "CI 待機中", messages);
  await openPanel(iframe, "ci", messages);
  await clickAction(iframe, "ci-pass", messages);
  checkCIProgress(doc, "passed", "CI 成功", messages);
  approve = action(doc, "approve");
  record(Boolean(approve && !approve.disabled), "workflow: current CI did not enable human approval", messages);
  const approvalBefore = approvalLayout(doc);
  record(approvalBefore?.label === "承認してマージを許可", "workflow: enabled approval caption is unexpected", messages);
  await clickAction(iframe, "approve", messages);
  const approvalAfter = approvalLayout(doc);
  checkStatusArea("current approval");
  measurements.push({
    width,
    textPercent: scale,
    action: "approve",
    transition: "承認してマージを許可 → 承認済み",
    toleranceCssPixels: 1,
    before: approvalBefore,
    after: approvalAfter,
  });
  record(approvalAfter?.label === "承認済み", "workflow: approved action caption did not change to 承認済み", messages);
  record(Boolean(approvalBefore && approvalAfter &&
    Math.abs(approvalBefore.button.width - approvalAfter.button.width) <= 1 &&
    Math.abs(approvalBefore.button.height - approvalAfter.button.height) <= 1),
  `workflow: ${width}/${scale} approval button dimensions changed across its caption`, messages);
  record(Boolean(approvalBefore && approvalAfter && !approvalBefore.button.labelClipped && !approvalAfter.button.labelClipped),
    `workflow: ${width}/${scale} approval button label is clipped`, messages);
  record(Boolean(approvalBefore && approvalAfter &&
    Math.abs(approvalBefore.approvalRow.height - approvalAfter.approvalRow.height) <= 1 &&
    Math.abs(approvalBefore.approvalRow.topFromWorkTop - approvalAfter.approvalRow.topFromWorkTop) <= 1 &&
    Math.abs(approvalBefore.approvalRow.bottomFromWorkTop - approvalAfter.approvalRow.bottomFromWorkTop) <= 1),
  `workflow: ${width}/${scale} approval row geometry changed across its caption`, messages);
  record(Boolean(approvalBefore && approvalAfter &&
    Math.abs(approvalBefore.ciDisclosureTopFromStepTop - approvalAfter.ciDisclosureTopFromStepTop) <= 1),
  `workflow: ${width}/${scale} CI disclosure shifted inside its own step`, messages);
  record(Boolean(root.querySelector(".lab-summary .lab-state[data-tone='good']")),
    "workflow: current revision human approval was not displayed", messages);

  record(root.querySelector('[data-panel="merge"]')?.closest("details")?.open === false,
    "workflow: human approval opened the optional simulated merge controls", messages);
  record(!doc.querySelector('[data-action="permit"]'),
    "workflow: integrated review exposes a separate permit action after approval", messages);
  record(!root.querySelector(".lab-summary .lab-meta .lab-state")?.textContent.includes("模擬マージ済み"),
    "workflow: human approval completed a mock merge before an explicit merge action", messages);
  await openPanel(iframe, "merge", messages);
  record(!doc.querySelector('[data-action="permit"]'),
    "workflow: opening the merge disclosure exposed a separate permit action", messages);
  let merge = await clickAction(iframe, "merge", messages, { expectDisabled: true });
  const mergeBlocker = blockingReason(doc, merge);
  record(/Gemini|合流|成果/.test(mergeBlocker) && !/許可/.test(mergeBlocker),
    "workflow: merge gate does not identify the missing join as the blocker after approval", messages);
  let join = action(doc, "join");
  let codexGate = root.querySelector('[data-agent-gate="codex"]');
  let claudeGate = root.querySelector('[data-agent-gate="claude"]');
  const geminiGate = root.querySelector('[data-agent-gate="gemini"]');
  record(Boolean(codexGate && claudeGate && codexGate.textContent.trim() && claudeGate.textContent.trim()),
    "workflow: the two real Codex and Claude gates are not visible", messages);
  record(Boolean(geminiGate && geminiGate.textContent.trim()), "workflow: the Gemini join gate is not visible", messages);
  await clickAction(iframe, "join", messages, { expectDisabled: true });
  const codexBefore = codexGate?.textContent;
  const claudeBefore = claudeGate?.textContent;
  const geminiBefore = geminiGate?.textContent;
  const joinBefore = action(doc, "join")?.getBoundingClientRect();
  await clickAction(iframe, "publish-codex", messages);
  root = lab(doc);
  codexGate = root.querySelector('[data-agent-gate="codex"]');
  claudeGate = root.querySelector('[data-agent-gate="claude"]');
  const joinAfterCodex = action(doc, "join")?.getBoundingClientRect();
  measurements.push({
    width,
    textPercent: scale,
    action: "join",
    before: joinBefore && { width: joinBefore.width, height: joinBefore.height },
    afterCodex: joinAfterCodex && { width: joinAfterCodex.width, height: joinAfterCodex.height },
    toleranceCssPixels: 1,
  });
  record(Boolean(joinBefore && joinAfterCodex && Math.abs(joinBefore.width - joinAfterCodex.width) <= 1 &&
    Math.abs(joinBefore.height - joinAfterCodex.height) <= 1),
  `workflow: ${width}/${scale} join action size changed after Codex submission`, messages);
  record(codexGate?.textContent !== codexBefore, "workflow: Codex publish did not pass the first gate", messages);
  record(claudeGate?.textContent === claudeBefore, "workflow: Claude gate changed before its own result was published", messages);
  await clickAction(iframe, "join", messages, { expectDisabled: true });
  await clickAction(iframe, "publish-claude", messages);
  root = lab(doc);
  codexGate = root.querySelector('[data-agent-gate="codex"]');
  claudeGate = root.querySelector('[data-agent-gate="claude"]');
  record(claudeGate?.textContent !== claudeBefore, "workflow: Claude publish did not pass the second gate", messages);
  join = action(doc, "join");
  record(Boolean(join && !join.disabled), "workflow: Gemini join did not wait for both contributor gates", messages);
  await clickAction(iframe, "join", messages);
  record(root.querySelector('[data-agent-gate="gemini"]')?.textContent !== geminiBefore,
    "workflow: Gemini gate did not change after receiving both contributor outputs", messages);
  merge = action(doc, "merge");
  record(Boolean(merge && !merge.disabled), "workflow: mock merge did not unlock after join and permission", messages);
  checkActionSizes(doc, width, scale, messages);
  await clickAction(iframe, "merge", messages);
  record(Boolean(root.querySelector(".lab-summary .lab-meta .lab-state")?.textContent.includes("模擬マージ済み")),
    "workflow: completed action is not identified as a mock merge", messages);
  await openPanel(iframe, "history", messages);
  record(Boolean(root.querySelector(".lab-history")?.textContent.includes("模擬マージ")),
    "workflow: history does not record the mock merge", messages);

  const playback = action(doc, "back");
  record(Boolean(playback && visible(playback) && !playback.disabled), "workflow: rewind control is not available", messages);
  await clickAction(iframe, "back", messages);
  record(!root.querySelector(".lab-summary .lab-meta .lab-state")?.textContent.includes("模擬マージ済み"),
    "workflow: rewind did not restore the pre-merge state", messages);
  await clickAction(iframe, "forward", messages);
  record(Boolean(root.querySelector(".lab-summary .lab-meta .lab-state")?.textContent.includes("模擬マージ済み")),
    "workflow: playback did not restore the mock merge", messages);
  await clickAction(iframe, "reset", messages);
  root = lab(doc);
  record(root?.querySelector(".lab-venue")?.textContent.includes("xpotato-demo/Sim #122") &&
    root.querySelector(".lab-header h1")?.textContent === "Codex作業の引継ぎ",
    "workflow: reset did not keep the selected Sim #122 task", messages);
  record(example() === "所要時間　12" && root?.querySelector('[data-panel="history"]')?.textContent.includes("0 件"),
    "workflow: reset did not restore the original example and empty history", messages);
  record(!action(doc, "choose"), "workflow: locked selected task still exposes a choose action", messages);
  record(Boolean(action(doc, "reset")), "workflow: reset action disappeared after resetting", messages);
  checkNoExternalResources(iframe.contentWindow, `workflow ${width}/${scale} final review`, messages);

  const backToMap = doc.querySelector("#back-to-map");
  record(Boolean(backToMap && visible(backToMap)), "workflow: reset review has no return-to-map link", messages);
  if (backToMap) {
    await navigateByClick(iframe, backToMap, "workflow map return", messages);
    setTextScale(iframe, scale);
    await paint(iframe.contentWindow);
    const restored = new URL(iframe.contentWindow.location.href);
    record(restored.searchParams.get("task") === targets[0].task && restored.searchParams.get("project") === "viewer",
      "workflow: return lost the selected Sim #122 map task", messages);
    record(iframe.contentDocument.documentElement.scrollWidth <= width + 1,
      `workflow: returned map overflows at ${width}px`, messages);
  }
}

async function runCase(width, scale) {
  const messages = [];
  const iframe = document.createElement("iframe");
  iframe.title = `Hub integration ${width}px ${scale}% text`;
  iframe.style.cssText = `border:0;height:920px;width:${width}px;vertical-align:top`;
  document.body.append(iframe);
  try {
    await openMap(iframe, width, scale, messages);
    record(iframe.contentDocument.documentElement.scrollWidth <= width + 1,
      `${width}/${scale}: map overflows horizontally`, messages);
    for (const target of targets.slice(0, 2)) await checkMapRoute(iframe, width, scale, target, messages);
    await openMap(iframe, width, scale, messages);
    await checkFallback(iframe, width, scale, messages);
    await exerciseReviewWorkflow(iframe, width, scale, messages);
    checkNoExternalResources(iframe.contentWindow, `${width}/${scale} final map`, messages);
    record(iframe.contentDocument.documentElement.scrollWidth <= width + 1,
      `${width}/${scale}: restored map overflows horizontally`, messages);
  } catch (error) {
    messages.push(`${width}/${scale}: ${error?.stack || error}`);
  } finally {
    iframe.remove();
  }
  cases.push({ width, textPercent: scale, outcome: messages.length ? "FAIL" : "PASS", failures: messages });
  failures.push(...messages);
  result.textContent = JSON.stringify({outcome:"RUNNING", cases, failures}, null, 2);
}

for (const width of [320, 390, 960]) {
  for (const scale of [100, 200]) await runCase(width, scale);
}

result.dataset.outcome = failures.length ? "FAIL" : "PASS";
result.className = failures.length ? "fail" : "pass";
result.textContent = JSON.stringify({
  outcome: result.dataset.outcome,
  source: "local map and review pages only",
  cases,
  measurements,
  failures,
}, null, 2);
