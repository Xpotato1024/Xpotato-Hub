import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
const root=path.resolve(process.argv[2]);
const dir=path.join(root,'doc/spec-v2');
const names=fs.readdirSync(dir).filter(f=>f.endsWith('.md')).map(f=>'doc/spec-v2/'+f);
for(const n of fs.readdirSync(path.join(root,'doc/adr'))) if(/^00[4-8]-.*\.md$/.test(n)) names.push('doc/adr/'+n);
const checks=[];
function check(name,ok){assert.ok(ok,name);checks.push({name,status:'pass'});}
const text=new Map(),hashes={};
for(const name of names){const bytes=fs.readFileSync(path.join(root,name));const s=new TextDecoder('utf-8',{fatal:true}).decode(bytes);text.set(name,s);hashes[name]=crypto.createHash('sha256').update(bytes).digest('hex');check(name+' encoding',!s.includes('\r')&&!s.startsWith('\uFEFF')&&!s.includes('\uFFFD'));check(name+' heading',s.startsWith('# '));}
check('13 design documents',names.length===13);
for(const [name,s]of text){for(const m of s.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)){const url=m[1].split('#')[0];if(!url||/^[a-z]+:/i.test(url))continue;check(name+' -> '+url,fs.existsSync(path.resolve(root,path.dirname(name),url)));}}
const req=text.get('doc/spec-v2/requirements.md');const acc=text.get('doc/spec-v2/acceptance.md');
const ids=[...req.matchAll(/^\| ((?:FR|NFR)-\d+) \|/gm)].map(x=>x[1]);
check('25 unique requirements',ids.length===25&&new Set(ids).size===25);
const cases=[...acc.matchAll(/^\| (A\d+) \|/gm)].map(x=>x[1]);
check('56 unique acceptance cases',cases.length===56&&new Set(cases).size===56);
check('contiguous acceptance case IDs',cases.every((v,i)=>v==='A'+String(i+1).padStart(2,'0')));
check('requirements cover all acceptance cases',cases.every(v=>req.includes(v)));
check('application acceptance explicitly Not Run',acc.includes('全件 **Not Run')&&acc.includes('アプリ/実接続のPASSと扱わない'));
const source=text.get('doc/spec-v2/sources.md');const sourceIds=new Set([...source.matchAll(/^\| (S\d+) \|/gm)].map(x=>x[1]));
check('13 primary source groups',sourceIds.size===13);
for(const [name,s]of text)for(const m of s.matchAll(/\[(S\d+(?:,S\d+)*)\]/g))check(name+' source '+m[1],m[1].split(',').every(x=>sourceIds.has(x)));
const report={kind:'documentation_structure_only',checkedAt:new Date().toISOString(),requirements:ids.length,acceptanceScenarios:cases.length,applicationAcceptance:'not_run',checks,sourceHashes:hashes,notTested:['Go implementation','actual OAuth/Cloudflare/Tunnel','Hermes/Dots end-to-end','production migration/restore']};
fs.writeFileSync(path.join(dir,'validation.json'),JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify({checks:checks.length,failed:0,documents:names.length,requirements:ids.length,acceptanceScenarios:cases.length,applicationAcceptance:'not_run'}));
