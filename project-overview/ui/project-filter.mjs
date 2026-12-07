import {filterSummary} from "../application/filters.mjs";
import {esc, projectNameHTML} from "./project-label.mjs";

export function mountHubHeader(doc, {apply}) {
  const get = id => doc.getElementById(id);
  const controller = new AbortController();
  const {signal} = controller;
  const on = (element, type, handler) => element.addEventListener(type, handler, {signal});
  const filter = get("project-filter");
  const filterToggle = get("filter-toggle");
  const settings = get("settings-drawer");
  let config;
  let draft;
  const fields = get("filter-fields");

  function setFilters(groups, filters) {
    config = {groups, filters};
    filterToggle.disabled = groups.scope.length + groups.local.length === 0;
    const count = [...groups.scope, ...groups.local].filter(({id}) => filters[id] !== undefined).length;
    filterToggle.setAttribute("aria-label", "絞り込む（適用中の条件 " + count + " 件）");
  }

  function buildFields() {
    fields.replaceChildren();
    fields.scrollTop = 0;
    const summary = doc.createElement("p");
    summary.textContent = "適用中の条件　" + filterSummary(config.groups, config.filters);
    fields.append(summary);
    for (const [title, group] of [["対象範囲", config.groups.scope], ["この画面の条件", config.groups.local]]) {
      if (!group.length) continue;
      const heading = doc.createElement("h3");
      heading.textContent = title;
      fields.append(heading);
      for (const {id, label, options} of group) {
        const section = doc.createElement("fieldset");
        if (id === "project") section.id = "filter-projects";
        const legend = doc.createElement("legend");
        legend.textContent = label;
        section.append(legend);
        fields.append(section);
        const listed = [...options];
        for (const value of draft[id] ?? []) {
          if (!listed.some(option => option.id === value)) listed.push({id:value, name:"利用できない選択 (" + value + ")"});
        }
        function checkbox(name, value, checked, project, prefix) {
          const caption = doc.createElement("span");
          if (project) caption.innerHTML = esc(prefix) + projectNameHTML(project);
          else caption.textContent = name;
          const input = doc.createElement("input");
          input.type = "checkbox";
          input.dataset.filterField = id;
          input.value = value;
          input.checked = checked;
          const row = doc.createElement("label");
          row.append(input, caption);
          section.append(row);
          return input;
        }
        const unrestricted = checkbox("すべて（制限なし）", "", draft[id] === undefined);
        if (id === "project") unrestricted.id = "filter-all";
        const inputs = listed.map(({id:value, name, project, prefix}) =>
          checkbox(name, value, draft[id]?.includes(value) ?? false, project, prefix));
        const description = doc.createElement("p");
        description.className = "filter-selection";
        const sync = () => {
          const selected = inputs.filter(input => input.checked).map(input => input.value);
          if (unrestricted.checked) delete draft[id];
          else draft[id] = selected;
          description.textContent = unrestricted.checked ? "すべて" : selected.length ? "選択 " + selected.length + " 件" : "選択なし";
        };
        unrestricted.addEventListener("change", () => {
          inputs.forEach(input => { input.checked = false; });
          sync();
        });
        for (const input of inputs) input.addEventListener("change", () => {
          unrestricted.checked = false;
          sync();
        });
        sync();
        section.append(description);
      }
    }
    if (config.groups.note) {
      const note = doc.createElement("p");
      note.textContent = config.groups.note;
      fields.append(note);
    }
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

  on(get("filter-apply"), "click", () => {
    close(filter);
    apply(draft);
  });
  bindDialog(filter, filterToggle, get("filter-close"), () => {
    draft = {...config.filters};
    buildFields();
  });
  if (fields) {
    on(get("filter-reset"), "click", () => { draft = {}; buildFields(); });
    on(filter, "keydown", event => {
      if (event.key === "Enter" && event.target.matches("input[type=checkbox]")) {
        event.preventDefault();
        get("filter-apply").click();
      }
      if (event.key !== "Tab") return;
      const items = [...filter.querySelectorAll("button, input")].filter(item => !item.disabled && item.getClientRects().length);
      const end = event.shiftKey ? items[0] : items.at(-1);
      if (doc.activeElement !== end) return;
      event.preventDefault();
      (event.shiftKey ? items.at(-1) : items[0])?.focus();
    });
  }
  bindDialog(settings, get("settings-toggle"), get("settings-close"));

  function dismiss() { close(filter); close(settings); }
  return {setFilters, dismiss, signal, dispose() { controller.abort(); dismiss(); }};
}
