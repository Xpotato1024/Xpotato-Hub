import { statuses, stale, overdue, filterTasks, sortTasks, projectSummaries } from './model.mjs';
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
const state = { data:null, readOnly:false, loadedAt:null, failed:false, homeStatus:'本人待ち', filters:new Map(), positions:new Map(), route:null, editing:null, revision:null, editorOpener:null, saving:false };
function filtersFor(scope) { if (!state.filters.has(scope)) state.filters.set(scope, { q:'', status:'', sort:'priority', completed:false, stale:false, overdue:false }); return state.filters.get(scope); }
function parseRoute() {
  const hash = location.hash || '#focus';
  if (hash.startsWith('#task/')) return { type:'task', id:decodeURIComponent(hash.slice(6)), key:hash };
  if (hash.startsWith('#project/')) return { type:'project', project:decodeURIComponent(hash.slice(9)), key:hash };
  return { type:hash === '#projects' ? 'projects' : hash === '#all' ? 'all' : 'focus', key:hash };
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
  const context = append(element('div', { class:'task-context' }), text(t.project, 'project-label'), badge(t));
  const open = button('', () => navigate(`#task/${encodeURIComponent(t.id)}`), { class:'task-open text-button', id:`open-${t.id}`, 'aria-label':`${t.project}、${t.title}。${t.nextAction}。詳細を開く` });
  append(open, text(t.nextAction, 'next-action'), text(t.title, 'task-title'), text('詳細', 'detail-cue'));
  const metadata = append(element('div', { class:'task-meta' }), deadline(t), text(`担当：${t.owner}`, 'owner'), text(`確認 ${format(t.verifiedAt)}`, 'verified'));
  if (stale(t)) metadata.append(text(t.verifiedAt ? '古い情報' : '確認日時なし', 'stale-badge'));
  return append(row, context, open, metadata);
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
  append(root, pageHeading('あなたの対応', `${open.length}件の残件。まず原本の状態から、必要な行動を確認します。`, true));
  const tabs = element('div', { class:'action-tabs', role:'group', 'aria-label':'表示する状態' });
  for (const [index,status] of ['本人待ち','判断待ち','未確認'].entries()) tabs.append(button(`${status} ${open.filter(t=>t.status===status).length}`, () => { state.homeStatus=status; rerenderInPlace(`home-status-${index}`); }, { id:`home-status-${index}`, 'data-home-status':status, 'aria-pressed':String(state.homeStatus===status), class:state.homeStatus===status?'selected':'quiet' }));
  root.append(tabs);
  const content=element('div',{class:'home-columns'}), primary=element('section',{'aria-labelledby':'action-heading'});
  const notes = { '本人待ち':'あなたの対応で次へ進める項目', '判断待ち':'方針・採用・受入の判断が必要な項目。担当は各行を確認。', '未確認':'状況が確定していない項目。完了扱いにはしません。' };
  append(primary, element('h2',{id:'action-heading',class:'section-heading'},notes[state.homeStatus]));
  const tasks = sortTasks(open.filter(t=>t.status===state.homeStatus),'deadline');
  primary.append(tasks.length ? taskList(tasks) : empty('この状態の残件はありません。別の状態、または全タスクを確認できます。'));
  primary.append(routeLink('ほかの残件を全タスクで確認', '#all', { class:'section-link' }));
  const aside=element('aside',{class:'date-rail','aria-labelledby':'dates-heading'});
  append(aside, element('h2',{id:'dates-heading'},'日付のある残件'), element('p',{class:'muted'},'正式な期限と自主目標を分けて表示。'));
  const dated=sortTasks(open.filter(t=>t.deadline?.date),'deadline');
  for (const t of dated.slice(0,5)) { const item=element('div',{class:'dated-item'}); append(item, deadline(t), routeLink(`${t.project} / ${t.title}`,`#task/${encodeURIComponent(t.id)}`)); aside.append(item); }
  if (!dated.length) aside.append(element('p',{},'日付が確定した残件はありません。'));
  const candidates=open.filter(t=>t.deadline && !t.deadline.date);
  if(candidates.length){ const details=append(element('details',{class:'candidate-dates'}),element('summary',{},`日付未確定の候補 ${candidates.length}件`)); for(const t of candidates) details.append(append(element('p'),routeLink(t.title,`#task/${encodeURIComponent(t.id)}`),text(` · ${t.deadline.label}`)));aside.append(details); }
  aside.append(routeLink('プロジェクトごとの状況を見る','#projects',{class:'section-link'}));
  append(content,primary,aside);root.append(content);return root;
}
function projectScreen() {
  const root=element('div');append(root,pageHeading('プロジェクトの状況','残件数・状態の内訳・次の行動を横断して確認します。'));
  const summaries=projectSummaries(state.data.tasks), list=element('div',{class:'project-list',role:'list','aria-label':'プロジェクト一覧'});
  for (const p of summaries) {
    const row=element('article',{class:'project-row',role:'listitem','data-project':p.project});
    const identity=append(element('div',{class:'project-identity'}),routeLink(p.project,`#project/${encodeURIComponent(p.project)}`,{class:'project-name'}),text(`残件 ${p.open} / 全 ${p.total}件`,'muted'));
    const context=append(element('div',{class:'project-states'}),stateCounts(state.data.tasks.filter(t=>t.project===p.project)));
    const action=append(element('div',{class:'project-preview'}),text('残件から1件表示','preview-label'),element('p',{},p.nextAction || '残件なし。完了の根拠は詳細で確認できます。'));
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
  append(root,pageHeading(project || '全タスク',project?'このプロジェクトの全状態を確認。ほかの画面の絞込は引き継ぎません。':'全プロジェクトを検索・絞込で確認します。',true));
  if(project){const tasks=state.data.tasks.filter(t=>t.project===project);root.append(stateCounts(tasks));}
  append(root,filterControls(scope,project),append(element('div',{class:'results-heading'}),element('h2',{class:'section-heading'},'残件と次の行動'),element('span',{id:'result-count','aria-live':'polite'})),element('p',{id:'filter-description',class:'filter-description'}),element('div',{id:'task-results'}));
  return root;
}
function externalLink(label,url) { return element('a',{href:url,target:'_blank',rel:'noopener noreferrer'},label); }
function taskScreen(id) {
  const t=state.data.tasks.find(t=>t.id===id),root=element('div',{class:'task-screen'});
  root.append(button('前の画面へ戻る',back,{class:'text-button',id:'back'}));
  if(!t){append(root,pageHeading('タスクが見つかりません','IDが変更されたか、原本に存在しないタスクです。'),routeLink('全タスクへ','#all'));return root;}
  root.append(routeLink(t.project,`#project/${encodeURIComponent(t.project)}`,{class:'breadcrumb',id:'task-project'}));
  append(root,pageHeading(t.title,''),append(element('div',{class:'task-status-line'}),badge(t),stale(t)?text(t.verifiedAt?'古い情報':'確認日時なし','stale-badge'):null));
  append(root,append(element('section',{class:'action-detail','aria-labelledby':'next-heading'}),element('h2',{id:'next-heading'},'次の行動'),element('p',{class:'next-action'},t.nextAction)));
  const grid=element('div',{class:'detail-columns'}), info=element('section',{'aria-labelledby':'evidence-heading'}),side=element('aside',{class:'detail-facts'});
  append(info,element('h2',{id:'evidence-heading'},'根拠と進捗'));
  const links=element('div',{class:'evidence-links'});
  for(const [label,url] of [['根拠URL',t.sourceUrl],['進捗thread',t.progressThread]]) { const box=element('div');box.append(element('h3',{},label));if(url)box.append(externalLink('リンクを開く（新しいタブ）',url),element('p',{class:'source-url'},url));else box.append(element('p',{class:'muted'},'リンク未取得。確認済みのURLを明示更新で登録してください。'));links.append(box); }
  info.append(links);
  if(t.notes)append(info,element('h2',{},'補足・残っている条件'),element('p',{class:'notes'},t.notes));
  if(t.completionNote)append(info,element('h2',{},'完了の根拠'),element('p',{class:'notes'},t.completionNote));
  if(t.progressRef){const p=t.progressRef;info.append(append(element('details',{class:'reference-ids'}),element('summary',{},'参照ID（permalink未取得）'),element('p',{class:'ref-id'},`Codex ${p.taskLabel}：${p.taskId}\nSlack：${p.slackWorkspace} / ${p.slackChannel}\nroot：${p.slackRoot}`)));}
  const facts=element('dl');for(const [label,value] of [['担当',t.owner],['期限',null],['最終確認',`${format(t.verifiedAt,true)}${t.verifiedAt?' JST':''}`],['更新',`${format(t.updatedAt,true)} JST`]])append(facts,element('dt',{},label),value?element('dd',{},value):append(element('dd'),deadline(t,true)));
  append(side,element('h2',{},'この項目の情報'),facts);
  const edit=button(state.readOnly?'閲覧専用':'明示更新',()=>editTask(t),{class:'primary',id:'edit-task'});edit.disabled=state.readOnly;side.append(edit,element('p',{class:'muted'},state.readOnly?'更新はlocalhostの編集入口で行ってください。':'確認した内容だけ更新します。確認日時は明示操作で変更します。'));
  append(grid,info,side);root.append(grid);
  const projectTasks=state.data.tasks.filter(x=>x.project===t.project),context=element('section',{class:'related-project'});
  append(context,element('h2',{},`${t.project} の状況`),stateCounts(projectTasks),routeLink('プロジェクトの全残件を確認',`#project/${encodeURIComponent(t.project)}`,{id:'project-detail',class:'section-link'}));root.append(context);return root;
}
function renderScreen(restore = false) {
  if(!state.data)return;
  const firstScreen = !state.route;
  if($('#editor').open)closeEditor(false);
  state.route=parseRoute();const r=state.route;
  let page=r.type==='focus'?homeScreen():r.type==='projects'?projectScreen():r.type==='task'?taskScreen(r.id):listScreen(r.project || '');
  $('#main-content').replaceChildren(page);
  if(r.type==='all'||r.type==='project')updateTaskResults(r.project?`project:${r.project}`:'all',r.project || '');
  const active=r.type==='task'?(history.state?.from?.startsWith('#all')?'#all':history.state?.from?.startsWith('#focus')?'#focus':'#projects'):r.type==='project'?'#projects':`#${r.type}`;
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
  $('#history').replaceChildren(...[...d.history].reverse().slice(0,50).map(h=>append(element('div',{class:'history-entry'}),element('small',{},`r${h.revision} · ${format(h.at,true)} JST`),element('p',{},`${h.after?.title || h.before?.title || '原本'}：${h.before?.status || '新規'} → ${h.after?.status || 'なし'}`),element('p',{},h.reason))));
  $('#export').disabled=false;
}
async function load() {
  $('#reload').disabled=true;
  try { const response=await fetch('/api/tasks');if(!response.ok)throw Error((await response.json()).error);rememberPosition();state.readOnly=response.headers.get('x-task-desk-access')==='read-only';state.data=await response.json();state.loadedAt=new Date().toISOString();state.failed=false;$('#notice').hidden=true;updateDataInfo();renderScreen(!!state.route); }
  catch(error){state.failed=true;$('#notice').textContent=`読込失敗：${error.message}。${state.data?'前回の表示を残しています。最新情報として扱わず、再読込してください。':'再読込してください。'}`;$('#notice').hidden=false;}
  finally{$('#reload').disabled=false;}
}
function closeEditor(restore = true) { $('#editor').close();state.editing=null;if(restore && state.editorOpener)document.getElementById(state.editorOpener)?.focus({preventScroll:true}); }
function editTask(t = null) {
  if(state.readOnly||!state.data)return;
  state.editorOpener=document.activeElement.id;state.editing=t?structuredClone(t):null;state.revision=state.data.revision;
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
  state.saving=true;$('#save').disabled=true;$('#form-error').textContent='';
  try{const response=await fetch('/api/tasks',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision:state.revision,task,create:creating,confirm:f.elements.confirm.checked,reason:value('reason')})});const data=await response.json();if(!response.ok)throw Error(data.error);state.data=data;state.loadedAt=new Date().toISOString();closeEditor();rememberPosition();updateDataInfo();if(creating)navigate(`#task/${encodeURIComponent(task.id)}`);else renderScreen(true);$('#notice').textContent='原本を保存しました。変更前後の履歴とバックアップを記録しました。';$('#notice').hidden=false;}
  catch(error){$('#form-error').textContent=error.message;}
  finally{state.saving=false;$('#save').disabled=false;}
});
$('#edit-form [name=status]').addEventListener('change',event=>{$('#edit-form [name=completionNote]').required=event.target.value==='完了';});
$('#close').onclick=$('#cancel').onclick=()=>closeEditor();
$('#editor').addEventListener('cancel',()=>{state.editing=null;});
$('#editor').addEventListener('keydown',event=>{if(event.key!=='Tab')return;const controls=[...event.currentTarget.querySelectorAll('button,input,select,textarea,a[href]')].filter(e=>!e.disabled&&e.getClientRects().length);if(event.shiftKey&&document.activeElement===controls[0]){event.preventDefault();controls.at(-1).focus();}else if(!event.shiftKey&&document.activeElement===controls.at(-1)){event.preventDefault();controls[0].focus();}});
$('#quick-search').onsubmit=event=>{event.preventDefault();filtersFor('all').q=$('#global-search').value;if(location.hash==='#all')rerenderInPlace('search');else {navigate('#all');requestAnimationFrame(()=>$('#search')?.focus());}};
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
load();
