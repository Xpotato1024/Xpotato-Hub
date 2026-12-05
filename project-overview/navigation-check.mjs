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
  const links = [...nav.querySelectorAll("a[href]")];
  check(links.length > 0, phase + " ナビリンク");
  for (const link of links) {
    const box = rect(link);
    check(box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= root.clientWidth + 1 &&
      box.top >= safeTop - 1 && box.bottom <= bar.bottom + 1, phase + " 操作領域 " + link.textContent);
    const hit = doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    check(link.contains(hit), phase + " タップ位置 " + link.textContent);
  }
}

function assertFocused(doc, target, aboveContent = false) {
  const box = rect(target);
  const top = aboveContent ? 0 : rect(doc.querySelector(".hub-nav")).bottom;
  check(doc.activeElement === target && box.top >= top - 1 && box.bottom <= doc.defaultView.innerHeight + 1,
    "フォーカスの表示位置 " + (target.id || target.textContent));
}

async function checkMap(frame, percent, measurements) {
  const doc = await open(frame, "./index.html?project=hub", percent);
  const win = doc.defaultView;
  const get = id => doc.getElementById(id);
  const nav = doc.querySelector(".hub-nav");
  const selector = get("project");
  const toggle = get("project-changes-toggle");
  const rows = get("project-changes-rows");
  const tabs = [...nav.querySelectorAll("#nav a, #secondary-nav a")];
  check(tabs.length === 4, "上部ナビの4タブ");
  const first = rect(tabs[0]);
  for (const tab of tabs) {
    const box = rect(tab);
    check(Math.abs(box.top - first.top) <= 1 && Math.abs(box.width - first.width) <= 1,
      "同じ行に等幅で表示 " + tab.textContent);
    check(tab.scrollWidth <= tab.clientWidth + 1 && tab.scrollHeight <= tab.clientHeight + 1,
      "タブ内にラベルを表示 " + tab.textContent);
  }
  check(selector.options.length > 1 && rect(selector).height >= 44, "プロジェクト選択");
  check(nav.querySelectorAll('a[aria-current="page"]').length === 1 &&
    nav.querySelector('[aria-current="page"]').dataset.page === "overview", "現在地");
  check(get("project-changes-body").hidden && rows.children.length === 0, "未展開の履歴");
  const plot = get("branch-plot");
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
  link.focus();
  const y = win.scrollY;
  check(y > win.innerHeight, "履歴内からのナビ操作");
  assertFocused(doc, link, true);
  link.click();
  check(link.getAttribute("aria-current") === "page", "進捗一覧への移動");
  win.history.back();
  await waitFor(() => nav.querySelector('[data-page="overview"]').getAttribute("aria-current") === "page", "Back");
  await paint(win);
  check(rows.children.length === 20 && Math.abs(win.scrollY - y) <= 1, "Back の履歴と位置");
  assertFocused(doc, link, true);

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
      for (const run of [checkMap, checkReview]) {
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
