import {projectIds, projectValue} from "../application/project-selection.mjs";
import {projectNameHTML} from "./project-label.mjs";

export function mountHubHeader(doc, {apply}) {
  const get = id => doc.getElementById(id);
  const controller = new AbortController();
  const {signal} = controller;
  const on = (element, type, handler) => element.addEventListener(type, handler, {signal});
  const all = get("filter-all");
  const filter = get("project-filter");
  const filterToggle = get("filter-toggle");
  const settings = get("settings-drawer");
  let projects = [];
  let value = "";
  let choices = [];

  function syncAll() {
    const count = choices.filter(input => input.checked).length;
    all.checked = count > 0 && count === choices.length;
    all.indeterminate = count > 0 && count < choices.length;
  }

  function setProjects(next, selection) {
    if (next !== projects) {
      projects = next;
      const container = get("filter-projects");
      container.replaceChildren();
      choices = projects.map(project => {
        const input = doc.createElement("input");
        input.type = "checkbox";
        input.value = project.id;
        const label = doc.createElement("label");
        const text = doc.createElement("span");
        text.innerHTML = projectNameHTML(project);
        label.append(input, text);
        container.append(label);
        on(input, "change", syncAll);
        return input;
      });
    }
    value = selection;
    filterToggle.disabled = !choices.length;
    filterToggle.setAttribute("aria-label", "プロジェクトを絞り込む" +
      (value === "*" ? "（すべて）" : "（" + projectIds(value, projects).length + "件選択）"));
  }

  function close(dialog) {
    if (dialog.open) dialog.close();
  }

  function bindDialog(dialog, trigger, closeButton, prepare) {
    if (typeof dialog.showModal !== "function") return;
    let pressedBackdrop = false;
    const outside = event => {
      if (event.target !== dialog) return false;
      const {left, right, top, bottom} = dialog.getBoundingClientRect();
      return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom;
    };
    on(trigger, "click", () => {
      pressedBackdrop = false;
      prepare?.();
      trigger.focus({preventScroll:true});
      dialog.showModal();
    });
    on(closeButton, "click", () => close(dialog));
    on(dialog, "pointerdown", event => { pressedBackdrop = outside(event); });
    on(dialog, "click", event => {
      if (pressedBackdrop && outside(event)) close(dialog);
      pressedBackdrop = false;
    });
    trigger.hidden = false;
  }

  on(all, "change", () => {
    for (const input of choices) input.checked = all.checked;
    syncAll();
  });
  on(get("filter-apply"), "click", () => {
    const ids = choices.filter(input => input.checked).map(input => input.value);
    close(filter);
    apply(projectValue(ids, projects));
  });
  bindDialog(filter, filterToggle, get("filter-close"), () => {
    const selected = projectIds(value, projects);
    for (const input of choices) input.checked = selected.includes(input.value);
    syncAll();
  });
  bindDialog(settings, get("settings-toggle"), get("settings-close"));

  function dismiss() { close(filter); close(settings); }
  return {setProjects, dismiss, signal, dispose() { controller.abort(); dismiss(); }};
}
