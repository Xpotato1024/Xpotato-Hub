import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seed } from './fixture.mjs';
import { writeData } from '../apps/local-hub/storage/store.mjs';
import { createMCPServer, protocolVersion } from '../apps/local-hub/mcp/server.mjs';
test('MCP2 HTTP: required mirror headers/encoded name/mismatch/unknown method/GET boundaries',async()=>{
  const path=join(await mkdtemp(join(tmpdir(),'hub-http-contract-')),'tasks.json');await writeData(path,structuredClone(seed));
  const server=createMCPServer({dataPath:path,authenticate:async()=>({id:'test-dot',kind:'dot',taskIds:['demo-unknown']})});await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try{
    const url=`http://127.0.0.1:${server.address().port}/mcp`,meta={'io.modelcontextprotocol/protocolVersion':protocolVersion,'io.modelcontextprotocol/clientCapabilities':{}},message={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'hub_task_get',arguments:{taskId:'demo-unknown'},_meta:meta}};
    const headers={'Content-Type':'application/json','MCP-Protocol-Version':protocolVersion,'Mcp-Method':'tools/call','Mcp-Name':'hub_task_get'},send=(h,m=message)=>fetch(url,{method:'POST',headers:h,body:JSON.stringify(m)});
    assert.equal((await fetch(url)).status,405);
    for(const h of[{...headers,'Mcp-Method':'events/list'},{...headers,'Mcp-Name':'different'},{'Content-Type':'application/json','MCP-Protocol-Version':protocolVersion,'Mcp-Method':'tools/call'}]){const r=await send(h);assert.equal(r.status,400);assert.equal((await r.json()).error.code,-32020);}
    const encoded=`=?base64?${Buffer.from('hub_task_get').toString('base64')}?=`;const good=await send({...headers,'Mcp-Name':encoded});assert.equal(good.status,200);assert.equal((await good.json()).result.structuredContent.task.id,'demo-unknown');
    const unknown=await send({...headers,'Mcp-Method':'unknown/method'},{...message,method:'unknown/method'});assert.equal(unknown.status,404);assert.equal((await unknown.json()).error.code,-32601);
    const oldMeta={...meta,'io.modelcontextprotocol/protocolVersion':'2025-11-25'},old=await send({...headers,'MCP-Protocol-Version':'2025-11-25'},{...message,params:{...message.params,_meta:oldMeta}});assert.equal(old.status,400);assert.equal((await old.json()).error.code,-32022);
    const missing=await send(headers,{...message,params:{...message.params,_meta:{'io.modelcontextprotocol/protocolVersion':protocolVersion}}});assert.equal(missing.status,400);assert.equal((await missing.json()).error.code,-32602);
  }finally{await new Promise(r=>server.close(r));}
});
