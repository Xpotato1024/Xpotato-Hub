import { items, projects } from './fixtures.mjs';
import { projectRows, views } from './model.mjs';
import { detail, navigation, page } from './views.mjs';

export function mount(win, doc) {
  const main = doc.querySelector('#main');
  const dialog = doc.querySelector('#detail');
  const chooser = doc.querySelector('#project');
  const nav = doc.querySelector('#nav');
  const history = win.history;
  const initial = { project: projects[0].id, view: 'review', filter: 'actionable', column: 'review', trail: [], scroll: 0, focus: null };
  // An old "open" or individual-state list can contain PRs in either new group.
  // Keep its return target reachable when this tab reloads or goes back.
  function readState(entry) {
    const saved = entry?.reviewInboxV1;
    if (!saved) return initial;
    return ['actionable', 'held', 'all'].includes(saved.filter) ? saved : { ...saved, filter: 'all' };
  }
  let state = readState(history.state);
  let listKey = '';
  let goingBack = false;
  const entry = value => ({ reviewInboxV1: value });
  history.scrollRestoration = 'manual';
  history.replaceState(entry(state), '');

  for (const project of projects) {
    const option = doc.createElement('option');
    option.value = project.id;
    option.textContent = project.name;
    chooser.append(option);
  }

  function render(restore = false) {
    const project = projects.find(p => p.id === state.project);
    const key = [state.project, state.view, state.column, state.filter].join('/');
    if (key !== listKey) {
      listKey = key;
      chooser.value = state.project;
      nav.innerHTML = navigation(state.view);
      main.innerHTML = page(state, projectRows(state.project, items), project);
    }
    const number = state.trail.at(-1);
    const item = items.find(p => p.project === state.project && p.number === number);
    doc.title = (item ? '#' + number + ' ' + item.title : views[state.view]) + ' · Xpotato Hub Demo';
    if (item) {
      dialog.innerHTML = detail(item, items, state.trail.length > 1);
      if (!dialog.open) dialog.showModal();
      const target = restore && state.focus ? dialog.querySelector('[data-related="' + state.focus + '"]') : null;
      (target ?? dialog.querySelector('#detail-title')).focus({ preventScroll: true });
      dialog.scrollTop = restore ? state.scroll : 0;
    } else {
      if (dialog.open) dialog.close();
      if (restore) {
        const target = state.focus ? main.querySelector('[data-pr="' + state.focus + '"]') : null;
        target?.focus({ preventScroll: true });
        win.scrollTo(0, state.scroll);
      }
    }
  }

  function change(values) {
    state = { ...state, ...values, focus: null, scroll: 0 };
    history.replaceState(entry(state), '');
    render();
  }

  function openPR(number, focus = number) {
    const scroll = dialog.open ? dialog.scrollTop : win.scrollY;
    history.replaceState(entry({ ...state, focus, scroll }), '');
    state = { ...state, trail: [...state.trail, number], scroll: 0, focus: null };
    history.pushState(entry(state), '');
    render();
  }

  function back() {
    if (!goingBack && state.trail.length) {
      goingBack = true;
      history.back();
    }
  }

  chooser.addEventListener('change', () => change({ project: chooser.value }));
  nav.addEventListener('click', e => {
    const button = e.target.closest('[data-view]');
    if (button) {
      change({ view: button.dataset.view });
      main.querySelector('h1').focus();
      win.scrollTo(0, 0);
    }
  });
  main.addEventListener('click', e => {
    const button = e.target.closest('button');
    if (button?.dataset.filter) {
      change({ filter: button.dataset.filter });
      main.querySelector('[data-filter="' + state.filter + '"]').focus({ preventScroll: true });
    } else if (button?.dataset.column) {
      change({ column: button.dataset.column });
      main.querySelector('[data-column="' + state.column + '"]').focus({ preventScroll: true });
    } else if (button?.dataset.pr) {
      openPR(Number(button.dataset.pr));
    }
  });
  dialog.addEventListener('click', e => {
    const button = e.target.closest('button');
    if (button?.hasAttribute('data-back')) back();
    else if (button?.dataset.related) openPR(Number(button.dataset.pr), button.dataset.related);
  });
  dialog.addEventListener('cancel', e => {
    e.preventDefault();
    back();
  });
  win.addEventListener('popstate', e => {
    goingBack = false;
    state = readState(e.state);
    render(true);
  });
  render(true);
}

if (typeof document !== 'undefined') mount(window, document);
