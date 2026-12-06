import { statuses, stale, overdue, filterTasks, sortTasks, projectSummaries, localReviewHref, evidenceReviewExpired } from './model.mjs';
history.scrollRestoration = 'manual';
const $ = s => document.querySelector(s);
function element(tag, attrs = {}, text = '') {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text) node.textContent = text;
  if (tag === 'button') { node.type = attrs.type || 'button'; node.classList.add('dads-button'); node.dataset.type = node.classList.contains('primary') ? 'solid-fill' : node.classList.contains('text-button') ? 'text' : 'outline'; node.dataset.size = 'md'; }
  return node;
}
const append = (node, ...children) => { node.append(...children.filter(Boolean)); return node; };
const text = (value, className = '') => element('span', { class: className }, value);
const button = (label, action, attrs = {}) => { const b = element('button', attrs, label); b.onclick = action; return b; };
const format = (value, full = false) => value ? new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: full ? 'numeric' : undefined, month: '2-digit', day: '2-digit', ...(full ? { hour: '2-digit', minute: '2-digit' } : {}) }).format(new Date(value)) : '未確認';
const statusClass = { '作業中':'working', '本人待ち':'owner', '判断待ち':'decision', '準備済':'ready', '未確認':'unknown', '完了':'done', '保留':'hold', '稼働中':'working' };
const state = { data:null, readOnly:false, reviewRepo:null, loadedAt:null, failed:false, homeStatus:'本人待ち', filters:new Map(), positions:new Map(), route:null, editing:null, revision:null, editorOpener:null, saving:false };
function filtersFor(scope) { if (!state.filters.has(scope)) state.filters.set(scope, { q:'', status:'', sort:'priority', completed:false, stale:false, overdue:false }); return state.filters.get(scope); }
function parseRoute() {
  const hash = location.hash || '#focus';
  if (hash.startsWith('#task/')) return { type:'task', id:decodeURIComponent(hash.slice(6)), key:hash };
  if (hash.startsWith('#project/')) return { type:'project', project:decodeURIComponent(hash.slice(9)), key:hash };
  return { type:hash === '#board' ? 'board' : hash === '#projects' ? 'projects' : hash === '#all' ? 'all' : 'focus', key:hash };
}
function rememberPosition() { if (state.route) state.positions.set(state.route.key, { y:scrollY, focus:document.activeElement.id }); }
function rerenderInPlace(focusId = null) { rememberPosition(); if (focusId) state.positions.get(state.route.key).focus = focusId; renderScreen(true); }
function navigate(hash) {
  if (hash === (location.hash || '#focus')) return;
  rememberPosition(); const from = state.route?.key || '#focus';
  history.pushState({ hub:true, from }, '', hash); renderScreen(false);
}
function routeLink(label, hash, attrs = {}) { const a = element('a', { href:hash, ...attrs }, label); a.onclick = event => { if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return; event.preventDefault(); navigate(hash); }; return a; }
function back() { if (history.state?.hub && history.state.from) history.back(); else navigate('#focus'); }
function badge(t) { return text(t.status, `status status-${statusClass[t.status] || 'unknown'}`); }
function deadline(t, includeLabel = false) {
  const node = element('span', { class:'deadline' });
  if (!t.deadline) return append(node, text('期限未設定', 'muted'));
  const d = t.deadline;
  node.title = d.label;
  append(node, text(d.date ? d.date.replaceAll('-', '/') : '日付未確定'), text(d.kind, `deadline-kind ${d.kind === '正式' ? 'formal' : ''}`));
  if (overdue(t)) node.append(text('期限超過', 'overdue-badge'));
  if (includeLabel) node.append(text(d.label, 'deadline-label'));
  return node;
}
function taskRow(t) {
  const row = element('article', { class:'task', 'data-task':t.id, role:'listitem' });
  const context = append(element('div', { class:'task-context' }), text(t.project, 'project-label'));
  const open = button('', () => navigate(`#task/${encodeURIComponent(t.id)}`), { class:'task-open text-button', id:`open-${t.id}`, 'aria-label':`${t.project}、${t.title}。${t.nextAction}。詳細を開く` });
  append(open, text(t.nextAction, 'next-action'), text(t.title, 'task-title'));
  const metadata = append(element('div', { class:'task-meta' }), text(`担当：${t.owner}`, 'owner'), badge(t), deadline(t), text(`確認 ${format(t.verifiedAt)}`, 'verified'));
  if (stale(t)) metadata.append(text(t.verifiedAt ? '古い情報' : '確認日時なし', 'stale-badge'));
  return append(row, open, context, metadata);
}
function taskList(tasks) { const list = element('div', { class:'task-list', role:'list', 'aria-label':'残件と次の行動' }); list.append(...tasks.map(taskRow)); return list; }
function empty(message, onReset = null) { const panel = append(element('div', { class:'empty', role:'status' }), element('h2', {}, '該当するタスクはありません'), element('p', {}, message)); if (onReset) panel.append(button('条件をリセット', onReset, { class:'quiet' })); return panel; }
function pageHeading(title, subtitle, allowAdd = false) {
  const node = element('header', { class:'page-heading' });
  append(node, append(element('div'), element('h1', {}, title), subtitle ? element('p', { class:'page-description' }, subtitle) : null));
  if (allowAdd && !state.readOnly) { const add = button('タスク追加', () => editTask(), { id:'add', class:'primary' }); node.append(add); }
  return node;
}
function stateCounts(tasks) { const node = element('div', { class:'state-counts' }); for (const status of statuses) { const count=tasks.filter(t=>t.status===status).length; if (count) node.append(text(`${status} ${count}`, `status status-${statusClass[status]}`)); } return node; }
function homeScreen() {
  const root = element('div', { class:'home-screen' });
  const open = state.data.tasks.filter(t=>t.status!=='完了');
  append(root, pageHeading('あなたの対応', `残件 ${open.length}件`, true));
  const tabs = element('div', { class:'action-tabs', role:'group', 'aria-label':'表示する状態' });
  for (const [index,status] of ['本人待ち','判断待ち','未確認'].entries()) tabs.append(button(`${status} ${open.filter(t=>t.status===status).length}`, () => { state.homeStatus=status; rerenderInPlace(`home-status-${index}`); }, { id:`home-status-${index}`, 'data-home-status':status, 'aria-pressed':String(state.homeStatus===status), class:state.homeStatus===status?'selected':'quiet' }));
  root.append(tabs);
  const content=element('div',{class:'home-columns'}), primary=element('section',{'aria-labelledby':'action-heading'});
  append(primary, element('h2',{id:'action-heading',class:'sr-only'},`${state.homeStatus}の次の行動`));
  const tasks = sortTasks(open.filter(t=>t.status===state.homeStatus),'deadline');
  primary.append(tasks.length ? taskList(tasks) : empty('この状態の残件はありません。別の状態、または全タスクを確認できます。'));
  primary.append(routeLink('ほかの残件を全タスクで確認', '#all', { class:'section-link' }));
  const aside=element('aside',{class:'date-rail','aria-labelledby':'dates-heading'});
  append(aside, element('h2',{id:'dates-heading'},'日付のある残件'));
  const dated=sortTasks(open.filter(t=>t.deadline?.date),'deadline');
  for (const t of dated.slice(0,5)) { const item=element('div',{class:'dated-item'}); append(item, deadline(t), routeLink(`${t.project} / ${t.title}`,`#task/${encodeURIComponent(t.id)}`)); aside.append(item); }
  if (!dated.length) aside.append(element('p',{},'日付が確定した残件はありません。'));
  const candidates=open.filter(t=>t.deadline && !t.deadline.date);
  if(candidates.length){ const details=append(element('details',{class:'candidate-dates'}),element('summary',{},`日付未確定の候補 ${candidates.length}件`)); for(const t of candidates) details.append(append(element('p'),routeLink(t.title,`#task/${encodeURIComponent(t.id)}`),text(` · ${t.deadline.label}`)));aside.append(details); }
  aside.append(routeLink('プロジェクトごとの状況を見る','#projects',{class:'section-link'}));
  append(content,primary,aside);root.append(content);return root;
}
function projectScreen() {
  const root=element('div');append(root,pageHeading('プロジェクトの状況',''));
  const summaries=projectSummaries(state.data.tasks), list=element('div',{class:'project-list',role:'list','aria-label':'プロジェクト一覧'});
  for (const p of summaries) {
    const row=element('article',{class:'project-row',role:'listitem','data-project':p.project});
    const identity=append(element('div',{class:'project-identity'}),routeLink(p.project,`#project/${encodeURIComponent(p.project)}`,{class:'project-name',id:`project-open-${encodeURIComponent(p.project)}`}),text(`残件 ${p.open} / 全 ${p.total}件`,'muted'));
    const context=append(element('div',{class:'project-states'}),stateCounts(state.data.tasks.filter(t=>t.project===p.project)));
    const action=append(element('div',{class:'project-preview'}),element('p',{},p.nextAction || '残件なし。完了の根拠は詳細で確認できます。'));
    append(row,identity,context,action);list.append(row);
  }
  root.append(list);return root;
}
function filterControls(scope, project) {
  const f=filtersFor(scope), controls=element('div',{class:'filters'});
  function control(label,node) { return append(element('label'),text(label),node); }
  const search=element('input',{id:'search',type:'search',class:'dads-input-text__input','data-size':'md',placeholder:'残件・次の行動・担当など'});search.value=f.q;
  search.oninput=()=>{f.q=search.value;updateTaskResults(scope,project)};
  const status=element('select',{id:'status'});status.append(element('option',{value:''},'すべての状態'));for(const s of statuses)status.append(element('option',{value:s},s));status.value=f.status;
  status.onchange=()=>{f.status=status.value;if(f.status==='完了')f.completed=true;updateTaskResults(scope,project)};
  const sort=element('select',{id:'sort'});for(const [v,label] of [['priority','状態別'],['deadline','期限日順'],['project','プロジェクト順'],['updated','更新順']])sort.append(element('option',{value:v},label));sort.value=f.sort;sort.onchange=()=>{f.sort=sort.value;updateTaskResults(scope,project)};
  append(controls,control('この一覧を検索',search),control('状態',status),control('並び順',sort));
  const toggles=element('div',{class:'filter-toggles'});
  for(const [key,label] of [['completed','完了も含める'],['stale','古い情報のみ'],['overdue','期限超過のみ']]) { const checkbox=element('input',{id:key,type:'checkbox'});checkbox.checked=f[key];checkbox.onchange=()=>{f[key]=checkbox.checked;updateTaskResults(scope,project)};toggles.append(append(element('label'),checkbox,text(label))); }
  toggles.append(button('リセット',()=>{state.filters.delete(scope);rerenderInPlace('search')},{class:'text-button',id:'reset'}));
  return append(element('section',{class:'filter-panel','aria-label':'検索と絞り込み'}),controls,toggles);
}
function updateTaskResults(scope,project) {
  const f=filtersFor(scope), tasks=sortTasks(filterTasks(state.data.tasks,{...f,project}),f.sort);
  const total=state.data.tasks.filter(t=>!project||t.project===project).length;
  $('#result-count').textContent=`表示 ${tasks.length} / 全 ${total}件`;
  const current=[];if(f.q)current.push(`検索「${f.q}」`);if(f.status)current.push(`状態：${f.status}`);if(f.completed)current.push('完了を含む');if(f.stale)current.push('古い情報');if(f.overdue)current.push('期限超過');
  $('#filter-description').textContent=current.length?`現在の条件：${current.join(' · ')}`:'完了を除く残件を表示';
  $('#completed').checked=f.completed;
  $('#task-results').replaceChildren(tasks.length?taskList(tasks):empty('検索語や状態を変えるか、条件をリセットしてください。',()=>{state.filters.delete(scope);rerenderInPlace('search')}));
}
function listScreen(project = '') {
  const scope=project?`project:${project}`:'all', root=element('div');
  if(project)root.append(routeLink('プロジェクト一覧へ','#projects',{class:'breadcrumb'}));
  append(root,pageHeading(project || '全タスク','',true));
  if(project){const tasks=state.data.tasks.filter(t=>t.project===project);root.append(stateCounts(tasks));}
  append(root,filterControls(scope,project),append(element('div',{class:'results-heading'}),element('h2',{class:'section-heading'},'残件と次の行動'),element('span',{id:'result-count','aria-live':'polite'})),element('p',{id:'filter-description',class:'filter-description'}),element('div',{id:'task-results'}));
  return root;
}
function externalLink(label,url) { return element('a',{href:url,target:'_blank',rel:'noopener noreferrer'},label); }
function taskScreen(id, now) {
  const t=state.data.tasks.find(t=>t.id===id),root=element('div',{class:'task-screen'});
  root.append(button('前の画面へ戻る',back,{class:'text-button',id:'back'}));
  if(!t){append(root,pageHeading('タスクが見つかりません','IDが変更されたか、原本に存在しないタスクです。'),routeLink('全タスクへ','#all'));return root;}
  root.append(routeLink(t.project,`#project/${encodeURIComponent(t.project)}`,{class:'breadcrumb',id:'task-project'}));
  append(root,pageHeading(t.title,''),append(element('div',{class:'task-status-line'}),badge(t),stale(t)?text(t.verifiedAt?'古い情報':'確認日時なし','stale-badge'):null));
  append(root,append(element('section',{class:'action-detail','aria-labelledby':'next-heading'}),element('h2',{id:'next-heading'},'次の行動'),element('p',{class:'next-action'},t.nextAction)));
  const grid=element('div',{class:'detail-columns'}), info=element('section',{'aria-labelledby':'evidence-heading'}),side=element('aside',{class:'detail-facts'});
  append(info,element('h2',{id:'evidence-heading'},'根拠と進捗'));
  const links=element('div',{class:'evidence-links'});
  for(const [label,url] of [['根拠URL',t.sourceUrl],['進捗thread',t.progressThread]]) { const box=element('div');box.append(element('h3',{},label));if(url)box.append(externalLink('リンクを開く（新しいタブ）',url),append(element('details'),element('summary',{},'URLを確認'),element('p',{class:'source-url'},url)));else box.append(element('p',{class:'muted'},'リンク未取得'));links.append(box); }
  const reviewHref=localReviewHref(t,state.reviewRepo);
  if(reviewHref)links.append(element('a',{href:reviewHref},'このタスクの PR レビューを開く'));
  info.append(links);
  if(t.notes)append(info,element('h2',{},'補足・残っている条件'),element('p',{class:'notes'},t.notes));
  if(t.completionNote)append(info,element('h2',{},'完了の根拠'),element('p',{class:'notes'},t.completionNote));
  if(t.progressRef){const p=t.progressRef;info.append(append(element('details',{class:'reference-ids'}),element('summary',{},'参照ID（permalink未取得）'),element('p',{class:'ref-id'},`Codex ${p.taskLabel}：${p.taskId}\nSlack：${p.slackWorkspace} / ${p.slackChannel}\nroot：${p.slackRoot}`)));}
  const facts=element('dl');for(const [label,value] of [['担当',t.owner],['期限',null],['最終確認',`${format(t.verifiedAt,true)}${t.verifiedAt?' JST':''}`],['更新',`${format(t.updatedAt,true)} JST`]])append(facts,element('dt',{},label),value?element('dd',{},value):append(element('dd'),deadline(t,true)));
  append(side,element('h2',{},'担当と期限'),facts);
  const edit=button(state.readOnly?'閲覧専用':'明示更新',()=>editTask(t),{class:'primary',id:'edit-task'});edit.disabled=state.readOnly;side.append(edit);
  if(state.readOnly)side.append(element('p',{class:'muted read-only-help'},'更新はlocalhostの編集入口で行ってください。'));
  append(grid,side,info);root.append(grid);
  const projectTasks=state.data.tasks.filter(x=>x.project===t.project),context=element('section',{class:'related-project'});
  append(context,element('h2',{},`${t.project} の状況`),stateCounts(projectTasks),routeLink('プロジェクトの全残件を確認',`#project/${encodeURIComponent(t.project)}`,{id:'project-detail',class:'section-link'}));root.append(context,executionDetails(t,now));return root;
}
function renderScreen(restore = false) {
  if(!state.data)return;
  const firstScreen = !state.route;
  if($('#editor').open)closeEditor(false);if($('#execution-editor').open)closeExecution();
  state.route=parseRoute();const r=state.route,now=Date.now();
  let page=r.type==='board'?boardScreen():r.type==='focus'?homeScreen():r.type==='projects'?projectScreen():r.type==='task'?taskScreen(r.id,now):listScreen(r.project || '');
  $('#main-content').replaceChildren(page);if(r.type==='board')updateBoard(now);else rememberExecutionStages(now);
  if(r.type==='all'||r.type==='project')updateTaskResults(r.project?`project:${r.project}`:'all',r.project || '');
  const active=r.type==='task'?(history.state?.from?.startsWith('#all')?'#all':history.state?.from?.startsWith('#focus')?'#focus':history.state?.from?.startsWith('#board')?'#board':'#projects'):r.type==='project'?'#projects':`#${r.type}`;
  for(const a of document.querySelectorAll('.main-nav a')){if(a.hash===active)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');}
  document.title=`${$('#main-content h1')?.textContent || 'タスク'} · Xpotato-Hub`;
  requestAnimationFrame(()=>{
    const position=restore?state.positions.get(r.key):null;
    if(position){scrollTo(0,position.y);if(position.focus)document.getElementById(position.focus)?.focus({preventScroll:true});}
    else if(!restore){scrollTo(0,0);if(!firstScreen){$('#main-content h1')?.setAttribute('tabindex','-1');$('#main-content h1')?.focus({preventScroll:true});}}
  });
}
function updateDataInfo() {
  const d=state.data;
  $('#project-options').replaceChildren(...[...new Set(d.tasks.map(t=>t.project))].map(project=>element('option',{value:project})));
  $('#access').textContent=state.readOnly?'閲覧専用':'localhost 編集';$('#access').classList.toggle('read-only',state.readOnly);
  $('#snapshot').textContent=`原本 r${d.revision} · 最終更新 ${format(d.updatedAt)} JST`;
  $('#revision').textContent=`r${d.revision}`;$('#history-count').textContent=`${d.history.length}件`;
  $('#data-note').textContent=`原本棚卸し ${format(d.seededAt,true)} JST。画面への読込 ${format(state.loadedAt,true)} JST は各項目の最終確認日時とは別です。${state.readOnly?'この入口はGET/HEADのみの閲覧専用です。更新はlocalhostで行ってください。':''}`;
  $('#source-note').textContent=d.sourceNote;
  $('#history').replaceChildren(...[...d.history].reverse().slice(0,50).map(h=>append(element('div',{class:'history-entry'}),element('small',{},`r${h.revision} · ${format(h.at,true)} JST`),element('p',{},h.executionAfter?`${h.after.title}：実行 ${h.operation} (${h.executionBefore?.state || '未登録'} → ${h.executionAfter.state})`:`${h.after?.title || h.before?.title || '原本'}：${h.before?.status || '新規'} → ${h.after?.status || 'なし'}`),element('p',{},h.reason))));
  $('#export').disabled=false;
}
async function load() {
  $('#reload').disabled=true;
  try { const response=await fetch('/api/tasks');if(!response.ok)throw Error((await response.json()).error);rememberPosition();state.readOnly=response.headers.get('x-task-desk-access')==='read-only';state.data=await response.json();state.reviewRepo=response.headers.get('X-Hub-Local-Review-Repo');state.loadedAt=new Date().toISOString();state.failed=false;$('#notice').hidden=true;updateDataInfo();renderScreen(!!state.route); }
  catch(error){state.failed=true;$('#notice').textContent=`読込失敗：${error.message}。${state.data?'前回の表示を残しています。最新情報として扱わず、再読込してください。':'再読込してください。'}`;$('#notice').hidden=false;}
  finally{$('#reload').disabled=false;}
}
function closeEditor(restore = true) { $('#editor').close();state.editing=null;if(restore && state.editorOpener)document.getElementById(state.editorOpener)?.focus({preventScroll:true}); }
function editTask(t = null) {
  if(state.readOnly||!state.data)return;
  state.taskPending=null;state.editorOpener=document.activeElement.id;state.editing=t?structuredClone(t):null;state.revision=state.data.revision;
  const f=$('#edit-form');f.reset();$('#form-error').textContent='';
  const blank={id:`task-${Date.now().toString(36)}`,project:state.route?.project || '',title:'',status:'未確認',nextAction:'',owner:'未確認',notes:'',completionNote:'',sourceUrl:'',progressThread:''};
  for(const key of Object.keys(blank))f.elements.namedItem(key).value=t?.[key] || blank[key];
  f.elements.id.readOnly=!!t;f.elements.deadlineKind.value=t?.deadline?.kind || '';f.elements.deadlineDate.value=t?.deadline?.date || '';f.elements.deadlineLabel.value=t?.deadline?.label || '';
  f.elements.completionNote.required=f.elements.status.value==='完了';
  $('#editor-title').textContent=t?'タスクを明示更新':'タスクを追加';
  $('#previous-check').textContent=t?`前回確認：${format(t.verifiedAt,true)}。チェックしない場合は確認日時を維持します。`:'未確認の新規項目は、確認日時も未確認のまま保存します。';
  $('#editor').showModal();f.elements.namedItem(t?'title':'project').focus();
}
$('#edit-form').addEventListener('submit',async event=>{
  event.preventDefault();if(state.readOnly||state.saving)return;const f=event.currentTarget,value=name=>f.elements.namedItem(name).value.trim();
  const creating = !state.editing;
  if(!value('deadlineKind')&&(value('deadlineDate')||value('deadlineLabel'))){$('#form-error').textContent='期限日・説明を保存するには期限の種類を選んでください。';return;}
  const now=new Date().toISOString(),task={id:value('id'),project:value('project'),title:value('title'),status:value('status'),nextAction:value('nextAction'),owner:value('owner'),deadline:value('deadlineKind')?{kind:value('deadlineKind'),date:value('deadlineDate')||null,label:value('deadlineLabel')}:null,updatedAt:now,verifiedAt:f.elements.confirm.checked?now:state.editing?.verifiedAt||null,sourceUrl:value('sourceUrl')||null,progressThread:value('progressThread')||null,progressRef:state.editing?.progressRef||null,notes:value('notes'),completionNote:value('completionNote')};
  const taskBody={revision:state.revision,task,create:creating,confirm:f.elements.confirm.checked,reason:value('reason')};const identity=structuredClone(taskBody);delete identity.task.updatedAt;delete identity.task.verifiedAt;const taskKey=JSON.stringify(identity);if(state.taskPending?.key!==taskKey)state.taskPending={key:taskKey,id:crypto.randomUUID()};taskBody.commandId=state.taskPending.id;
  state.saving=true;$('#save').disabled=true;$('#form-error').textContent='';
  try{const response=await fetch('/api/tasks',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify(taskBody)});const data=await response.json();if(!response.ok)throw Error(data.error);state.data=data;state.loadedAt=new Date().toISOString();closeEditor();rememberPosition();updateDataInfo();if(creating)navigate(`#task/${encodeURIComponent(task.id)}`);else renderScreen(true);$('#notice').textContent='原本を保存しました。変更前後の履歴とバックアップを記録しました。';$('#notice').hidden=false;}
  catch(error){$('#form-error').textContent=error.message;}
  finally{state.saving=false;$('#save').disabled=false;}
});
$('#edit-form [name=status]').addEventListener('change',event=>{$('#edit-form [name=completionNote]').required=event.target.value==='完了';});
$('#close').onclick=$('#cancel').onclick=()=>closeEditor();
$('#editor').addEventListener('cancel',event=>{event.preventDefault();closeEditor();});
function containDialogTab(event) { if(event.key!=='Tab')return;const controls=[...event.currentTarget.querySelectorAll('button,input,select,textarea,a[href]')].filter(e=>!e.disabled&&e.getClientRects().length);if(event.shiftKey&&document.activeElement===controls[0]){event.preventDefault();controls.at(-1).focus();}else if(!event.shiftKey&&document.activeElement===controls.at(-1)){event.preventDefault();controls[0].focus();} }
for(const dialog of document.querySelectorAll('dialog'))dialog.addEventListener('keydown',containDialogTab);
// 旧HTMLとの短い混在期間も共通検索を利用できるようにする。
const legacySearch=$('#quick-search');
if(legacySearch)legacySearch.onsubmit=event=>{event.preventDefault();filtersFor('all').q=$('#global-search').value;if(location.hash==='#all')rerenderInPlace('search');else {navigate('#all');requestAnimationFrame(()=>$('#search')?.focus());}};
$('.skip-link').onclick=event=>{event.preventDefault();$('#main-content').focus();$('#main-content').scrollIntoView();};
$('#reload').onclick=load;
$('#export').onclick=()=>{if(!state.data)return;const url=URL.createObjectURL(new Blob([JSON.stringify(state.data,null,2)+'\n'],{type:'application/json'}));const link=element('a',{href:url,download:`xpotato-hub-r${state.data.revision}.json`});link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
for(const a of document.querySelectorAll('.brand,.main-nav a'))a.onclick=event=>{if(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;event.preventDefault();navigate(a.hash);};
window.addEventListener('popstate',()=>{rememberPosition();renderScreen(true);});
window.addEventListener('hashchange',()=>{if(parseRoute().key!==state.route?.key){rememberPosition();renderScreen(true);}});
for(const e of document.querySelectorAll('button')){e.classList.add('dads-button');e.dataset.type=e.classList.contains('primary')?'solid-fill':e.classList.contains('text-button')?'text':'outline';e.dataset.size='md';}
for(const e of document.querySelectorAll('input:not([type=checkbox])')){e.classList.add('dads-input-text__input');e.dataset.size='md';}
for(const e of document.querySelectorAll('#edit-form [required]')){const label=e.closest('label');if(label)label.insertBefore(element('small',{class:'required-note'},'※必須'),e);}
for(const status of statuses)$('#edit-form [name=status]').append(element('option',{value:status},status));
$('#export').disabled=true;
const executionLabels = { unregistered:'未登録', ready:'実行準備', claimed:'claim済', running:'実行中', waiting:'待ち', verification:'結果確認待ち', 'evidence-pending':'観測証拠待ち', 'evidence-review':'証拠照合済み・本人確認待ち', 'evidence-expired':'証拠の受入期限切れ', failed:'失敗・中止', recovery:'回復確認', accepted:'結果確認済' };
const evidenceExpiryNote = '証拠計画または実行 lease の期限が切れました。本人が回復確認してください。';
const waitLabels = { approval:'承認待ち', connection:'接続待ち', verification:'検証待ち', other:'その他の待ち' };
const renderedExecutionStages=new Map();
let boardFilters = { q:'', project:'', state:'' }, pendingCommand = null, executionEditing = null;
function executionItem(id) { return state.data.workflow?.items.find(i=>i.taskId===id) || null; }
function executionStage(item, now = Date.now()) {
  if(!item)return 'unregistered';const run=item.runs.at(-1);
  if(item.state==='evidence-review' && evidenceReviewExpired(run,now))return 'evidence-expired';
  return run && !run.result && !run.reconciledAt && Date.parse(run.leaseUntil)<=now?'recovery':item.state;
}
function executionCard(t, now) {
  const item=executionItem(t.id),run=item?.runs.at(-1),stage=executionStage(item,now),card=element('article',{class:'execution-card','data-execution-task':t.id});
  append(card,append(element('div',{class:'execution-card-heading'}),text(t.project,'project-label'),badge(t),text(executionLabels[stage],'execution-badge')),
    routeLink(item?.nextAction || t.nextAction,`#task/${encodeURIComponent(t.id)}`,{class:'execution-action',id:`execution-open-${t.id}`}),element('p',{class:'task-title'},t.title));
  const facts=element('dl',{class:'execution-card-facts'});
  for(const [key,value] of [['担当',run?`${run.actor.id} (${run.actor.kind})`:t.owner],['期限',null],['最終確認',`${format(t.verifiedAt)}${stale(t)?' · 古い情報':''}`]])append(facts,element('dt',{},key),value?element('dd',{},value):append(element('dd'),deadline(t)));
  card.append(facts);
  if(stage==='evidence-expired'||stage==='recovery'||item?.waiting)card.append(element('p',{class:'waiting-note'},stage==='evidence-expired'?evidenceExpiryNote:stage==='recovery'?'lease期限切れ。旧sessionの状態を本人が確認するまで再claim禁止':`${waitLabels[item.waiting.kind]}：${item.waiting.reason}`));
  if(item){const technical=append(element('details',{class:'execution-card-technical'}),element('summary',{},'実行環境・session・台帳更新'));const more=element('dl',{class:'execution-card-facts'});for(const [key,value]of [['実行環境',item.environment],['session',run?.sessionRef?.id || '未取得'],['台帳更新',`${format(item.updatedAt,true)} JST`]])append(more,element('dt',{},key),element('dd',{},value));technical.append(more);card.append(technical);}
  return card;
}
function boardScreen() {
  const root=element('div',{class:'board-screen'});
  append(root,pageHeading('カンバン・実行台帳',''),element('p',{class:'integration-note'},'外部通知・委譲は未接続。登録・claimは台帳の記録です。'));
  root.append(append(element('details',{class:'board-help'}),element('summary',{},'実行台帳の見方'),element('p',{class:'static-note'},'手入力の台帳です。業務状態と実行状態は別に管理し、通知・claim・session終了だけでは業務完了にしません。未登録の実行履歴は業務状態から推測しません。')));
  const controls=element('div',{class:'board-filters'});
  const q=element('input',{id:'board-search',type:'search',class:'dads-input-text__input','data-size':'md',placeholder:'次の行動・担当・sessionを検索'});q.value=boardFilters.q;
  const project=element('select',{id:'board-project'});project.append(element('option',{value:''},'すべて'));for(const p of new Set(state.data.tasks.map(t=>t.project)))project.append(element('option',{value:p},p));project.value=boardFilters.project;
  const stage=element('select',{id:'board-state'});stage.append(element('option',{value:''},'すべて'));for(const [s,label]of Object.entries(executionLabels))stage.append(element('option',{value:s},label));stage.value=boardFilters.state;
  for(const [label,input]of [['検索',q],['プロジェクト',project],['実行状態',stage]])controls.append(append(element('label'),text(label),input));
  q.oninput=()=>{boardFilters.q=q.value;updateBoard()};project.onchange=()=>{boardFilters.project=project.value;updateBoard()};stage.onchange=()=>{boardFilters.state=stage.value;updateBoard()};
  append(root,controls,element('p',{id:'board-count','aria-live':'polite'}),element('div',{id:'board-results'}));return root;
}
function updateBoard(now = Date.now()) {
  const q=boardFilters.q.normalize('NFKC').toLowerCase(),tasks=state.data.tasks.filter(t=>{
    const i=executionItem(t.id),r=i?.runs.at(-1);return(!boardFilters.project||t.project===boardFilters.project)&&(!boardFilters.state||executionStage(i,now)===boardFilters.state)&&`${t.title} ${t.nextAction} ${t.project} ${t.owner} ${i?.nextAction || ''} ${r?.actor.id || ''} ${r?.sessionRef?.id || ''}`.normalize('NFKC').toLowerCase().includes(q);
  });
  $('#board-count').textContent=`表示 ${tasks.length} / 全 ${state.data.tasks.length}件 · 実行登録 ${state.data.workflow?.items.length || 0}件`;
  const host=$('#board-results');host.replaceChildren();if(!tasks.length){host.append(empty('検索語・プロジェクト・実行状態を確認してください。',()=>{boardFilters={q:'',project:'',state:''};rerenderInPlace('board-search')}));return;}
  const registered=tasks.some(t=>executionItem(t.id));if(!registered)host.append(element('p',{class:'muted'},'実行登録はありません。未登録一覧からタスク詳細を開き、確認した範囲を明示登録できます。'));
  const grid=element('div',{class:'kanban-grid'});
  for(const [label,stages]of [['実行準備',['ready']],['実行中',['claimed','running']],['待ち',['waiting','evidence-pending']],['結果確認待ち',['verification','evidence-review']],['回復・失敗',['recovery','evidence-expired','failed']],['結果確認済',['accepted']]]){
    if(!registered)break;const rows=tasks.filter(t=>stages.includes(executionStage(executionItem(t.id),now))),lane=element('section',{class:'kanban-lane','aria-label':label});append(lane,element('h2',{},`${label} ${rows.length}`));for(const t of rows)lane.append(executionCard(t,now));if(!rows.length)lane.append(element('p',{class:'muted'},'該当なし'));grid.append(lane);
  }
  host.append(grid);
   const legacy=tasks.filter(t=>!executionItem(t.id));if(legacy.length){const details=append(element('details',{class:'unregistered-lane'}),element('summary',{},`実行台帳に未登録 ${legacy.length}件（業務状態は原本どおり）`));details.append(taskList(legacy));host.append(details);}
  rememberExecutionStages(now);
}
function executionDetails(t, now) {
  const item=executionItem(t.id),run=item?.runs.at(-1),stage=executionStage(item,now),section=element('section',{class:'execution-detail','aria-labelledby':'execution-heading'});
  append(section,element('h2',{id:'execution-heading'},'実行台帳'),element('p',{},`実行状態：${executionLabels[stage]} · 業務状態：${t.status}`));
  const facts=element('dl',{class:'execution-facts'});
  for(const [label,value]of [['実行環境',item?.environment || '未設定'],['担当',run?`${run.actor.id} (${run.actor.kind})`:t.owner],['次action',item?.nextAction || t.nextAction],['待ち理由',stage==='evidence-expired'?evidenceExpiryNote:stage==='recovery'?'lease期限切れ。旧sessionの停止を本人が確認するまで再実行しません':item?.waiting?`${waitLabels[item.waiting.kind]}：${item.waiting.reason}`:'未登録または待ち理由なし'],['許可範囲',item?.scope || '未登録'],['許可根拠',item?.approvalRef || '未確認'],['実行許可',item?.executionApproved?'本人が台帳に記録済み。外部接続権限は別途確認。':'未確認']])append(facts,element('dt',{},label),element('dd',{},value));
  section.append(facts);if(run?.sessionRef?.url)section.append(externalLink('session参照（新しいタブ）',run.sessionRef.url));
  const actions=element('div',{class:'execution-actions'});
  if(!state.readOnly){
    const add=(op,label)=>actions.append(button(label,()=>openExecution(t,op),{id:`execution-${op}`,class:op==='register'?'primary':'quiet'}));
    if(!item)add('register','実行台帳へ明示登録');
    else{
      if(['ready','waiting'].includes(stage)&&(!run||run.result||run.reconciledAt))add('plan','実行計画を更新');
      if(stage==='ready'&&item.authorizedKinds.includes('human'))add('claim','本人としてclaim');
      if(run&&!run.result&&!run.reconciledAt&&stage!=='recovery'&&run.actor.id==='local-owner'&&run.actor.kind==='human'){add('progress','進捗・sessionを記録');add('result','結果を提出');}
      if(['recovery','evidence-expired','failed','claimed','running','waiting','verification','evidence-pending','evidence-review'].includes(stage))add('reconcile','回復・再試行を本人確認');
      if(['verification','evidence-review'].includes(stage))add('accept','提出結果を本人確認');
    }
  }
  append(section,actions,element('p',{class:'muted'},state.readOnly?'閲覧専用。登録・実行更新はlocalhostで行ってください。':'登録・claimは台帳操作です。session起動・任意コード実行・通知送信は行いません。'));
  const technical=append(element('details'),element('summary',{},'参照ID・lease・台帳更新'));const refs=element('dl',{class:'execution-facts'});for(const [label,value]of [['task ID',t.id],['run',run?.id || '未取得'],['session',run?.sessionRef?.id || '未取得'],['lease',run?`${format(run.leaseUntil,true)} JST`:'未取得'],['更新',item?`${format(item.updatedAt,true)} JST`:'実行履歴未登録']])append(refs,element('dt',{},label),element('dd',{},value));technical.append(refs);section.append(technical);
  if(item){
    const history=append(element('details'),element('summary',{},`run履歴 ${item.runs.length}件`));
    for(const r of [...item.runs].reverse()){
      const record=append(element('div',{class:'run-record'}),element('h3',{},`${r.id} · fence ${r.fence}`),element('p',{},`${r.actor.id} · ${format(r.startedAt,true)} JST`));
      for(const p of r.progress)record.append(element('p',{},`${format(p.at,true)} JST：${p.summary}`));
      if(r.result){record.append(element('p',{},`${r.result.outcome}：${r.result.summary}`));for(const url of r.result.evidenceUrls)record.append(externalLink(url,url));}
      if(r.evidenceApproval?.verification){
        const { plan, verification }=r.evidenceApproval;
        record.append(element('p',{},`照合済み ref: ${plan.binding.ref}`),element('p',{},`パッチ SHA-256: ${plan.reviewedPatchDigest}`),element('p',{},`観測 SHA-256: ${verification.digest}`));
      }
      if(r.reconciliation)record.append(element('p',{},`本人回復確認：${r.reconciliation.proof} · 再試行${r.reconciliation.retry?'許可':'保留'}`));if(r.review)record.append(element('p',{},`本人結果確認：${r.review.proof}`));history.append(record);
    }section.append(history);
  }
  const events=(state.data.workflow?.events || []).filter(e=>e.data.taskId===t.id),log=append(element('details'),element('summary',{},`event log ${events.length}件`));for(const e of [...events].reverse())log.append(element('p',{class:'event-record'},`${format(e.timestamp,true)} JST · r${e.data.revision} · ${e.data.operation} · ${e.data.actorId} · ${e.eventId}`));section.append(log);return section;
}
function openExecution(task, operation) {
  if(operation==='accept' && executionStage(executionItem(task.id))==='evidence-expired'){renderScreen(true);return;}
  const labels={register:'実行台帳へ登録',plan:'実行計画を更新',claim:'本人としてclaim',progress:'進捗を記録',result:'結果を提出',reconcile:'回復・再試行を本人確認',accept:'提出結果を本人確認'};
  const item=executionItem(task.id),form=$('#execution-form'),fields=$('#execution-fields');fields.replaceChildren();pendingCommand=null;
  executionEditing={task,operation,revision:state.data.revision,opener:document.activeElement.id};$('#execution-title').textContent=labels[operation];$('#execution-error').textContent='';$('#execution-save').disabled=false;
  function field(name,label,value='',type='text',required=true,options=null){
    let control;if(options){control=element('select',{name});for(const [v,l]of options)control.append(element('option',{value:v},l));control.value=value;}else{control=element(type==='textarea'?'textarea':'input',{name,...(type==='textarea'?{rows:'3'}:{type}),maxlength:'2000'});if(type==='checkbox')control.checked=value;else control.value=value;}
    if(control.tagName==='INPUT'&&type!=='checkbox'){control.classList.add('dads-input-text__input');control.dataset.size='md';}
    control.required=required;fields.append(append(element('label'),text(label),control));return control;
  }
  if(['register','plan'].includes(operation)){
    field('environment','実行環境',item?.environment || 'LLM-01','text',true,['LLM-01','cloud-existing','local-future'].map(v=>[v,v==='local-future'?'ローカル（MCP）':v]));
    field('actorKind','実行する担当種別',item?.authorizedKinds[0] || 'human','text',true,[['human','本人'],['dot','dot（接続未受入）'],['agent','ローカルMCPエージェント']]);
    field('scope','許可する範囲（登録は権限を新設しません）',item?.scope || '','textarea');field('nextAction','次action',item?.nextAction || task.nextAction,'textarea');field('approvalRef','既存の実行許可の根拠',item?.approvalRef || '','text',false);field('executionApproved','許可範囲と接続先の承認を確認した',item?.executionApproved || false,'checkbox',false);
  }
  if(['plan','progress'].includes(operation)){
    field('waitKind','待ちの種類',item?.waiting?.kind || '','text',false,[['','待ちなし'],...Object.entries(waitLabels)]);field('waitReason','待ち理由（待ちありの場合は必須）',item?.waiting?.reason || '','textarea',false);
  }
  if(operation==='progress'){field('summary','進捗','', 'textarea');field('sessionId','session参照ID',item?.runs.at(-1)?.sessionRef?.id || '','text',false);field('sessionUrl','確認済みsession URL',item?.runs.at(-1)?.sessionRef?.url || '','url',false);}
  if(operation==='result'){field('outcome','結果','success','text',true,[['success','結果提出（本人確認待ち）'],['failed','失敗'],['cancelled','中止']]);field('summary','結果と残る条件','','textarea');field('evidenceUrls','根拠URL（1行1URL、未取得は空欄）','','textarea',false);field('nextAction','次action',item.nextAction,'textarea');}
  if(operation==='reconcile'){field('proof','旧session停止・結果確認の根拠（未確認なら操作しない）','','textarea');field('retry','次のclaimを明示許可（処理を自動起動しません）',false,'checkbox',false);field('nextAction','次action',item.nextAction,'textarea');}
  if(operation==='accept')field('proof','結果を検証した根拠（業務完了は別途更新）','','textarea');
  field('reason','今回の更新理由','','textarea');
  $('#execution-note').textContent=operation==='claim'?'台帳の所有権を5分間claimします。コードやcloud taskは実行しません。':['register','plan'].includes(operation)
    ?'タスクの実行許可を記録します。この操作で処理は起動しません。ローカルMCPでの実行を許可する場合は、実行環境で「ローカル（MCP）」を選んでください。秘密値・メール本文・内部memoryは入力しないでください。'
    :'許可済みの事実だけ記録。秘密値・メール本文・内部memoryは入力しないでください。';
  $('#execution-editor').showModal();fields.querySelector('input:not([type=checkbox]),select,textarea')?.focus();
}
function closeExecution(){const opener=executionEditing?.opener;$('#execution-editor').close();executionEditing=null;pendingCommand=null;document.getElementById(opener)?.focus({preventScroll:true});}
$('#execution-close').onclick=$('#execution-cancel').onclick=closeExecution;
$('#execution-editor').addEventListener('cancel',event=>{event.preventDefault();closeExecution();});
function expireOpenAcceptance() {
  if(executionEditing?.operation!=='accept' || executionStage(executionItem(executionEditing.task.id))!=='evidence-expired')return false;
  $('#execution-save').disabled=true;
  $('#execution-error').textContent=evidenceExpiryNote;
  return true;
}
$('#execution-form').addEventListener('submit',async event=>{
  event.preventDefault();if(state.readOnly||state.saving||!executionEditing||expireOpenAcceptance())return;
  const f=event.currentTarget,v=name=>f.elements.namedItem(name)?.value.trim() || '',checked=name=>f.elements.namedItem(name)?.checked || false;
  const {task,operation,revision}=executionEditing,run=executionItem(task.id)?.runs.at(-1),body={taskId:task.id,operation,revision,reason:v('reason')};
  if(['register','plan'].includes(operation))Object.assign(body,{environment:v('environment'),authorizedKinds:[v('actorKind')],scope:v('scope'),approvalRef:v('approvalRef')||null,executionApproved:checked('executionApproved'),nextAction:v('nextAction')});
  if(['plan','progress'].includes(operation))body.waiting=v('waitKind')?{kind:v('waitKind'),reason:v('waitReason')}:null;
  if(operation==='progress'){Object.assign(body,{runId:run.id,fence:run.fence,summary:v('summary')});if(v('sessionId'))body.sessionRef={id:v('sessionId'),url:v('sessionUrl')||null};else if(v('sessionUrl')){$('#execution-error').textContent='URLとともにsession参照IDを入力してください';return;}}
  if(operation==='result')Object.assign(body,{runId:run.id,fence:run.fence,outcome:v('outcome'),summary:v('summary'),evidenceUrls:v('evidenceUrls')?v('evidenceUrls').split('\n').map(s=>s.trim()).filter(Boolean):[],nextAction:v('nextAction')});
  if(['reconcile','accept'].includes(operation))body.proof=v('proof');if(operation==='reconcile')Object.assign(body,{retry:checked('retry'),nextAction:v('nextAction')});
  const key=JSON.stringify(body);if(pendingCommand?.key!==key)pendingCommand={key,id:crypto.randomUUID()};body.commandId=pendingCommand.id;
  state.saving=true;$('#execution-save').disabled=true;$('#execution-error').textContent='';
  try{const response=await fetch('/api/execution',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});const result=await response.json();if(!response.ok)throw Error(result.error);state.data=result.data;state.loadedAt=new Date().toISOString();closeExecution();updateDataInfo();renderScreen(true);$('#notice').textContent=result.replay?'同じcommandの記録済み結果を返しました。重複更新はありません。':'実行台帳・履歴・eventを原本へ保存しました。業務状態は別の明示更新で確認します。';$('#notice').hidden=false;}
  catch(error){$('#execution-error').textContent=`${error.message}。通信切断時は同じ入力で再送できます。競合は再読込後に内容を確認してください。`;}
  finally{state.saving=false;$('#execution-save').disabled=expireOpenAcceptance();}
});

function rememberExecutionStages(now){for(const item of state.data?.workflow?.items || [])renderedExecutionStages.set(item.taskId,executionStage(item,now));}
setInterval(()=>{
  if(!state.data)return;const now=Date.now(),changed=(state.data.workflow?.items || []).filter(item=>renderedExecutionStages.get(item.taskId)!==executionStage(item,now));if(!changed.length)return;
  if($('#execution-editor').open || $('#editor').open){
    if(expireOpenAcceptance())return;
    $('#notice').textContent=changed.some(i=>executionStage(i,now)==='evidence-expired')?evidenceExpiryNote:'lease期限が変わりました。入力は保持しています。期限切れrunは保存・再実行せず本人が回復確認してください。';$('#notice').hidden=false;return;
  }
  if(state.route?.type==='board')updateBoard(now);else if(state.route?.type==='task'&&changed.some(i=>i.taskId===state.route.id))renderScreen(true);else rememberExecutionStages(now);
},1000);
load();
