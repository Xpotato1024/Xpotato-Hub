import {SIM} from "./simulation/fixtures.mjs";

const result = document.getElementById("result");
const cases = [];
const paint = win => new Promise(resolve => win.requestAnimationFrame(() => win.requestAnimationFrame(resolve)));
const rect = node => node.getBoundingClientRect();
function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitFor(predicate, label) {
  const end = performance.now() + 5000;
  while (!predicate()) {
    check(performance.now() < end, label);
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}

async function open(frame, url, percent) {
  const loaded = new Promise(resolve => frame.addEventListener("load", resolve, {once:true}));
  frame.src = url;
  await loaded;
  const win = frame.contentWindow;
  const doc = win.document;
  doc.documentElement.style.fontSize = percent + "%";
  await paint(win);
  check(parseFloat(win.getComputedStyle(doc.documentElement).fontSize) === 16 * percent / 100, "文字サイズ");
  return doc;
}

function assertPinned(doc, phase, measurements) {
  const win = doc.defaultView;
  const nav = doc.querySelector(".hub-nav");
  const bar = rect(nav);
  const root = doc.scrollingElement;
  const ancestors = [];
  for (let node = nav.parentElement; node; node = node.parentElement) {
    const style = win.getComputedStyle(node);
    ancestors.push([node.localName, style.overflowX, style.overflowY]);
  }
  measurements.push({phase, scrollRoot:root.localName, y:win.scrollY, top:bar.top, height:bar.height,
    position:win.getComputedStyle(nav).position, ancestors});
  check(root === doc.documentElement && root.scrollTop > 0 && Math.abs(root.scrollTop - win.scrollY) <= 1, phase + " 文書スクロール");
  check(win.getComputedStyle(nav).position === "sticky" && Math.abs(bar.top) <= 1, phase + " ナビの上端");
  const safeTop = parseFloat(win.getComputedStyle(nav).paddingTop);
  check(bar.height - safeTop < win.innerHeight / 2, phase + " 本文の表示領域");
  check(root.scrollWidth <= root.clientWidth + 1, phase + " 文書幅");
  const controls = [...nav.querySelectorAll("a[href], select, button")].filter(control => control.getClientRects().length);
  check(controls.length > 0, phase + " ナビの操作項目");
  for (const control of controls) {
    const box = rect(control);
    check(box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= root.clientWidth + 1 &&
      box.top >= safeTop - 1 && box.bottom <= bar.bottom + 1, phase + " 操作領域 " + control.id + control.textContent);
    const hit = doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    check(control.contains(hit), phase + " タップ位置 " + control.id + control.textContent);
  }
}

function assertFocused(doc, target, aboveContent = false) {
  const box = rect(target);
  const top = aboveContent ? 0 : rect(doc.querySelector(".hub-nav")).bottom;
  check(doc.activeElement === target && box.top >= top - 1 && box.bottom <= doc.defaultView.innerHeight + 1,
    "フォーカスの表示位置 " + (target.id || target.textContent));
}

async function checkSettings(doc) {
  const win = doc.defaultView;
  const get = id => doc.getElementById(id);
  const trigger = get("settings-toggle");
  const drawer = get("settings-drawer");
  const close = get("settings-close");
  const project = get("project");
  const history = [win.location.href, win.history.length, win.scrollY];
  const button = rect(trigger);
  const filter = get("filter-toggle");
  const filterBox = rect(filter);
  check(trigger.closest(".mast") && trigger.getAttribute("aria-label") === "設定メニュー" &&
    !trigger.textContent.trim() && trigger.querySelector("svg") && button.width >= 44 && button.height >= 44 &&
    Math.abs(button.top - filterBox.top) <= 1 && filterBox.right <= button.left &&
    button.right <= doc.documentElement.clientWidth && !project.closest(".mast"), "設定ボタンと漏斗の配置");
  check(!drawer.getClientRects().length && !drawer.querySelector('a[href="/"]') &&
    !doc.querySelector(".hub-nav").querySelector('a[href="/"]'), "旧画面へのリンクがなくドロワーは初期状態で閉じている");

  trigger.click();
  await Promise.all(drawer.getAnimations().map(animation => animation.finished));
  check(drawer.matches(":modal") && rect(drawer).right <= win.innerWidth + 1 && rect(drawer).left >= -1 &&
    drawer.scrollWidth <= drawer.clientWidth + 1 && rect(close).height >= 44, "モーダルとドロワーの寸法");
  check(doc.activeElement === close, "閉じるボタンに初期フォーカス");
  project.focus();
  check(doc.activeElement === close, "背景へフォーカスしない");
  check(get("settings-management").hidden && !get("settings-management-unavailable").hidden,
    "単体デモの端末・接続は利用不可");
  close.click();
  check(!drawer.open && doc.activeElement === trigger, "閉じるボタンでフォーカス復帰");

  trigger.click();
  // requestClose follows the native cancel path used by Escape.
  if (typeof drawer.requestClose === "function") {
    drawer.requestClose();
    check(!drawer.open && doc.activeElement === trigger, "ネイティブの閉じる操作でフォーカス復帰");
  } else close.click();

  trigger.click();
  await Promise.all(drawer.getAnimations().map(animation => animation.finished));
  if (rect(drawer).left > 1) {
    const point = {clientX:0, clientY:30, bubbles:true};
    drawer.dispatchEvent(new win.PointerEvent("pointerdown", point));
    drawer.dispatchEvent(new win.MouseEvent("click", point));
    check(!drawer.open && doc.activeElement === trigger, "背景を押すと閉じてフォーカス復帰");
  } else close.click();
  check(history.join("|") === [win.location.href, win.history.length, win.scrollY].join("|"),
    "設定メニュー操作でURL、履歴、スクロールを維持");
}

async function checkWithoutScript(frame, percent) {
  frame.setAttribute("sandbox", "allow-same-origin");
  try {
    const doc = await open(frame, "./index.html", percent);
    const toggle = doc.getElementById("settings-toggle");
    const drawer = doc.getElementById("settings-drawer");
    check(toggle.hidden && !toggle.getClientRects().length && !drawer.open && !drawer.getClientRects().length,
      "JavaScript を無効にすると設定メニューは表示されない");
  } finally {
    frame.removeAttribute("sandbox");
  }
}

async function checkMap(frame, percent, measurements) {
  const doc = await open(frame, "./index.html?project=hub&view=overview&mode=branch&task=HUB-025", percent);
  const win = doc.defaultView;
  const get = id => doc.getElementById(id);
  const nav = doc.querySelector(".hub-nav");
  const filter = get("filter-toggle");
  const selector = filter.hidden ? get("project") : filter;
  let choices = filter.hidden ? selector.options.length : 0;
  if (!filter.hidden) {
    filter.click();
    choices = get("filter-projects").querySelectorAll('input[value]:not([value=""])').length;
    get("filter-close").click();
  }
  const toggle = get("project-changes-toggle");
  const rows = get("project-changes-rows");
  const tabs = [...nav.querySelectorAll("#nav a, #secondary-nav a")];
  const menu = get("nav-page");
  const compact = rect(menu).width > 0;
  const width = Number(frame.width);
  if (width <= 390) check(compact === (width === 320 || percent === 200), "320/390 px のナビ切り替え");
  if (width === 960) check(!compact, "デスクトップの4タブ");
  check(tabs.length === 4, "上部ナビの4タブ");
  if (compact) {
    check(tabs.every(tab => !tab.getClientRects().length), "通常タブを非表示");
    check(menu.getAttribute("aria-label") && menu.value === "overview" &&
      [...menu.options].map(option => option.text).join("|") === tabs.map(tab => tab.textContent).join("|"),
      "画面選択の名前、現在地、全画面のラベル");
  } else {
    const first = rect(tabs[0]);
    for (const tab of tabs) {
      const box = rect(tab);
      const range = doc.createRange();
      range.selectNodeContents(tab.lastChild);
      const label = range.getBoundingClientRect();
      check(Math.abs(box.top - first.top) <= 1 && Math.abs(box.width - first.width) <= 1 && range.getClientRects().length === 1 &&
        label.left >= box.left && label.right <= box.right, "同じ行にラベル全体を表示 " + tab.textContent);
    }
  }
  check(choices > 1 && rect(selector).height >= 44, "プロジェクト選択");
  await checkSettings(doc);
  check(nav.querySelectorAll('a[aria-current="page"]').length === 1 &&
    nav.querySelector('[aria-current="page"]').dataset.page === "overview", "現在地");
  check(get("project-changes-body").hidden && rows.children.length === 0, "未展開の履歴");
  const plot = get("branch-plot");
  const selected = plot.querySelector('[data-branch-task="HUB-025"][aria-pressed="true"]');
  check(selected && rect(selected).width > 0, "HUB-025 の分岐カードと選択状態");
  await waitFor(() => plot.querySelectorAll('.branch-edge[data-certainty="confirmed"][d^="M"]').length >= 4, "実際の依存線");
  check(["out", "reset", "in", "fit"].every(action => rect(doc.querySelector('[data-zoom="' + action + '"]')).width > 0),
    "分岐図の倍率コントロール");
  check(win.getComputedStyle(plot).overflowY === "auto" && !plot.contains(nav), "分岐図のスクロール領域");
  const graphPan = [plot.scrollLeft, plot.scrollTop];
  const brand = doc.querySelector(".mast");
  const threshold = rect(brand).bottom;
  win.scrollTo(0, threshold + win.innerHeight / 2);
  await paint(win);
  check(win.scrollY > threshold && rect(brand).bottom < 0, "ブランドを越えるスクロール");
  check(plot.scrollLeft === graphPan[0] && plot.scrollTop === graphPan[1], "文書スクロールで図の位置が変化");
  assertPinned(doc, "未展開", measurements);

  win.scrollTo(0, 0);
  selector.focus();
  assertFocused(doc, selector, true);
  toggle.click();
  await waitFor(() => rows.children.length === 20, "履歴の最初の20件");
  const row = rows.children[14];
  row.scrollIntoView({block:"start"});
  await paint(win);
  check(win.scrollY > win.innerHeight && rect(row).top >= rect(nav).bottom &&
    rect(row).top < win.innerHeight, "15件目の先頭位置");
  assertPinned(doc, "履歴20件", measurements);

  const more = get("project-changes-more");
  more.focus();
  await paint(win);
  assertFocused(doc, more);
  const link = nav.querySelector('[data-page="progress"]');
  const trigger = compact ? get("nav-go") : link;
  if (compact) {
    menu.focus();
    assertFocused(doc, menu, true);
    menu.value = "progress";
  }
  trigger.focus();
  const y = win.scrollY;
  check(y > win.innerHeight, "履歴内からのナビ操作");
  assertFocused(doc, trigger, true);
  trigger.click();
  check(link.getAttribute("aria-current") === "page", "進捗一覧への移動");
  get("settings-toggle").click();
  check(get("settings-drawer").open, "移動先で設定メニューを開く");
  win.history.back();
  await waitFor(() => nav.querySelector('[data-page="overview"]').getAttribute("aria-current") === "page", "Back");
  await paint(win);
  check(!get("settings-drawer").open, "Back で設定メニューを閉じる");
  check(rows.children.length === 20 && Math.abs(win.scrollY - y) <= 1, "Back の履歴と位置");
  assertFocused(doc, trigger, true);
  if (compact) check(menu.value === "overview", "Back で画面選択の現在地を復元");

  win.location.hash = "branch-selection";
  await waitFor(() => doc.activeElement === get("branch-selection"), "分岐図へのフラグメント");
  assertFocused(doc, get("branch-selection"));
}

async function checkReview(frame, percent, measurements) {
  const params = new URLSearchParams({project:"viewer", view:"overview", mode:"task",
    task:SIM.taskId, repo:SIM.repositoryId, pr:SIM.prNumber});
  const doc = await open(frame, "./review.html?" + params, percent);
  const win = doc.defaultView;
  const nav = doc.querySelector(".hub-nav");
  const header = doc.querySelector(".lab-header");
  const back = doc.getElementById("back-to-map");
  check(nav.querySelectorAll("a").length === 1 && nav.contains(back), "レビューの戻るリンク");
  check(win.getComputedStyle(header).position === "static", "ラボ見出しの固定解除");
  win.scrollTo(0, rect(header).bottom + win.innerHeight);
  await paint(win);
  check(rect(header).bottom < 0 && rect(doc.getElementById("review-context")).bottom < 0, "レビュー説明のスクロール");
  assertPinned(doc, "模擬レビュー", measurements);
  back.focus();
  assertFocused(doc, back, true);
  check(new URL(back.href).hash === "#task-review", "レビューの復帰先");
}

for (const [width, height] of [[320,568], [390,664], [667,320], [768,480], [960,540]]) {
  for (const percent of [100,200]) {
    const frame = document.createElement("iframe");
    frame.width = width;
    frame.height = height;
    frame.title = "ナビゲーション計測";
    document.body.insertBefore(frame, result);
    const entry = {width, height, percent, measurements:[], failures:[]};
    try {
      for (const run of [checkWithoutScript, checkMap, checkReview]) {
        try { await run(frame, percent, entry.measurements); }
        catch (error) { entry.failures.push(run.name + " " + error.message); }
      }
    } finally {
      frame.remove();
    }
    cases.push(entry);
    result.textContent = JSON.stringify(cases, null, 2);
  }
}
const outcome = cases.some(entry => entry.failures.length) ? "FAIL" : "PASS";
result.dataset.outcome = outcome;
result.textContent = JSON.stringify({outcome, cases}, null, 2);
