import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as http from 'node:http';
import * as net from 'node:net';
import * as crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startRemoteRead } from './server';
import { parseConfig, loadConfig } from './config';
import { readStartRequests } from '../../src/orchestrator/executor/startRequests';
import { projectJobs } from './jobView';
import { strictJson, protectedJson, readOnlyProtectedJson } from './safeInputs';

const secretMarker='DO_NOT_EXPOSE_fixture_secret';
const ownerAudience='1'.repeat(64),audience='2'.repeat(64),otherAudience='3'.repeat(64);
const issuer='https://example.cloudflareaccess.com',clientId='synthetic-read.access';
const alias='c1b2c3d4-e5f6-4789-a123-123456789abc';
const baseNow=Date.now();
const iso=(delta=0)=>new Date(baseNow+delta).toISOString();
const {publicKey,privateKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
const goodJwk={...publicKey.export({format:'jwk'}),kid:'synthetic-fixture-key',alg:'RS256',use:'sig'};
function jwt(override:Record<string,unknown>={},header:Record<string,unknown>={}):string{
  const now=Math.floor(Date.now()/1000);
  const claims={iss:issuer,aud:[audience],type:'app',sub:'',common_name:clientId,iat:now-5,exp:now+600,...override};
  const b64=(o:unknown)=>Buffer.from(JSON.stringify(o)).toString('base64url');
  const message=b64({alg:'RS256',kid:goodJwk.kid,typ:'JWT',...header})+'.'+b64(claims);
  return message+'.'+crypto.sign('RSA-SHA256',Buffer.from(message),privateKey).toString('base64url');
}
const emptyPort=8761;
function write(file:string,data:unknown):void{
  fs.writeFileSync(file,JSON.stringify(data),{mode:0o600});fs.chmodSync(file,0o600);
}
function portfolio(asOf=iso(),duplicates=false){
  const ticket={id:'DEMO-1',title:secretMarker,column:'Ready',status:'Ready',priority:'High',summary:secretMarker,ticketPath:'private/DO-NOT-EXPOSE.md',assignee:secretMarker,detailKey:secretMarker,blobSha:'f'.repeat(40)};
  const board={board:'Example internal',repository:'example/private-project',mode:'tickets',writeEnabled:true,revision:'a'.repeat(40),ticketRoot:'Secrets',completedCount:1,
    columns:{Ready:1},ready:[{id:'DEMO-1',title:secretMarker,priority:'High',ticketPath:'private/DO-NOT-EXPOSE.md'}],blocked:[],tickets:[ticket,...(duplicates?[{...ticket,ticketPath:'other.md'}]:[])],
    repoStatus:{defaultBranch:'main',private:true,pushedAt:asOf,openPrsAvailable:true,openPrs:[{number:42,title:secretMarker,draft:true,state:'open',updatedAt:asOf,url:'https://github.com/example/private-project/pull/42',author:secretMarker}]}};
  return {schemaVersion:1,asOf,boards:[board,{...board,board:'Outside scope',repository:'example/nonallowed',repoStatus:undefined,tickets:[{...ticket,id:'OTHER-1'}],ready:[]}]};
}
function capacity(checkedAt=iso()){
  return {schemaVersion:1,providers:[{name:'Provider private profile',status:'live',source:secretMarker,checkedAt,windows:[
    {name:'weekly actual',unit:'percent',used:42,available:58,total:100,resetsAt:iso(86400000)},
    {name:'past reset',unit:'credits',used:1,available:4,total:5,resetsAt:iso(-60000)},
    {name:'unknown reset',unit:'credits',used:null,available:7,total:null,resetsAt:null},
    {name:secretMarker,unit:'credits',used:0,available:1000,total:1000,resetsAt:null}
  ]},{name:'Other hidden',status:'live',source:secretMarker,checkedAt,windows:[]}],
  sessions:[{provider:'devin',id:'devin-abcdef',title:secretMarker,state:'running',lastActivityAt:checkedAt,kind:'cloud'}]};
}
function observations(capturedAt=iso(),lastSeenAt=capturedAt){
  return {schemaVersion:1,capturedAt,observations:[{alias,revision:'b'.repeat(64),source:'provider',state:'running',lastSeenAt,project:'Example internal',ticket:'DEMO-1',capabilities:{view:true,message:true,pause:true,resume:true}}]};
}
function simpleRequest(port:number,url:string,headers:Record<string,string|string[]>={},method='GET',body?:string):Promise<{status:number;raw:string;headers:http.IncomingHttpHeaders}>{
  return new Promise((resolve,reject)=>{
    const req=http.request({hostname:'127.0.0.1',port,path:url,method,headers},res=>{
      let raw='';res.setEncoding('utf8');res.on('data',d=>raw+=d);res.on('end',()=>resolve({status:res.statusCode!,raw,headers:res.headers}));});
    req.once('error',reject);if(body!==undefined)req.write(body);req.end();
  });
}
function notLeaks(v:unknown){const s=JSON.stringify(v);for(const token of [secretMarker,'private/DO-NOT-EXPOSE.md','example/private-project','example/nonallowed','Outside scope','devin-abcdef','Example internal','Provider private profile','b'.repeat(64)])assert.ok(!s.includes(token),token);}
test('standalone REST + actual MCP SDK fixture',async t=>{
  // Synthetic fixture bytes owned by this test user. Production config and reader
  // never allow the runtime reader to be the publisher: the explicit fixture
  // reader injection only exists in this SDK test entry, not config or main.
  const testParent=path.join(process.cwd(),'scratch');fs.mkdirSync(testParent,{recursive:true,mode:0o700});
  const root=fs.mkdtempSync(path.join(testParent,'remote-read-'));fs.chmodSync(root,0o700);
  const p=path.join(root,'portfolio.json'),c=path.join(root,'capacity.json'),s=path.join(root,'sessions.json'),j=path.join(root,'executions.json'),cfg=path.join(root,'config.json');
  write(p,portfolio());write(c,capacity());write(s,observations());
  write(j,{schemaVersion:1,capturedAt:iso(),available:true,truncated:false,rows:[{id:alias,project:'Example internal',repository:'example/private-project',ticketId:'DEMO-1',title:'Fix it',state:'completed',active:false,sessions:[{role:'implementation',provider:'codex',sessionId:'thread-12345678',state:'completed'}]}]});
  const uid=process.getuid!(),publisherUid=uid+1;
  const source=(file:string)=>({file,publisherUid,maxAgeSeconds:300});
  const config={schemaVersion:1,enabled:true,port:emptyPort,identity:{issuer,audience,ownerAudience,otherAudiences:[otherAudience],serviceClientId:clientId,minIssuedAt:Math.floor(baseNow/1000)-60,maxTokenLifetimeSeconds:900},
    portfolio:source(p),capacity:source(c),sessionObservations:source(s),jobs:source(j),sessionProjectAliases:['example'],projects:[{alias:'example',board:'Example internal',repository:'example/private-project'}],providers:[{alias:'provider',name:'Provider private profile',windows:[{alias:'weekly',name:'weekly actual'},{alias:'passed',name:'past reset'},{alias:'credits',name:'unknown reset'}]}]};
  let reads=0;
  let server:Awaited<ReturnType<typeof startRemoteRead>>|null=null;
  try {
    await t.test('default disabled and strict config, duplicate JSON and wrong source refused',async()=>{
      assert.equal(await startRemoteRead({schemaVersion:1,enabled:false}),null);
      assert.ok(parseConfig(config));
      for(const field of ['portfolio','capacity','sessionObservations','jobs'] as const)assert.throws(()=>parseConfig({...config,[field]:{...config[field],publisherUid:uid}}),/reader/i);
      assert.throws(()=>parseConfig({...config,sessionProjectAliases:[]}),/scope/i);
      assert.throws(()=>parseConfig({...config,sessionProjectAliases:['unlisted']}),/scope/i);
      assert.throws(()=>parseConfig({...config,sessionProjectAliases:['example','example']}),/duplicate/i);
      assert.throws(()=>parseConfig({...config,projects:[...config.projects,{alias:'other',board:'Example internal',repository:'example/nonallowed'}]}),/ambiguous/i);
      assert.throws(()=>parseConfig({...config,identity:{...config.identity,audience:ownerAudience}}));
      assert.throws(()=>parseConfig({...config,identity:{...config.identity,otherAudiences:[audience]}}));
      assert.throws(()=>parseConfig({...config,projects:[...config.projects,...config.projects]}));
      assert.throws(()=>parseConfig({...config,capacity:{...source(c),file:p}}));
      assert.throws(()=>parseConfig({...config,exec:'shell'}));
      assert.throws(()=>strictJson(Buffer.from('{"a":1,"\\u0061":2}'),100));
      assert.throws(()=>strictJson(Buffer.from([0xef,0xbb,0xbf,0x7b,0x7d]),100));
      write(cfg,{schemaVersion:1,enabled:false});assert.equal(parseConfig({schemaVersion:1,enabled:false}),null);
      assert.throws(()=>loadConfig(cfg),/root-owned/i);
      const child=spawnSync(process.execPath,[path.join(process.cwd(),'dist/main.js'),'--config',cfg],{encoding:'utf8',timeout:3000});
      assert.equal(child.status,1);assert.equal(child.stderr.trim(),'Remote read startup refused');
      assert.throws(()=>readOnlyProtectedJson(p,uid,100_000),/reader/i);
      assert.throws(()=>readOnlyProtectedJson(p,publisherUid,100_000),/write access/i);
      fs.chmodSync(cfg,0o644);assert.throws(()=>loadConfig(cfg));fs.chmodSync(cfg,0o600);
    });
    const noFixture=await startRemoteRead(config,{bindPort:0,keyLoader:async()=>({keys:[goodJwk]})});
    assert.ok(noFixture);try{const denied=await simpleRequest(noFixture!.port,'/v1/sessions',{'cf-access-jwt-assertion':jwt()});assert.equal(denied.status,503);}finally{await noFixture!.close();}
    server=await startRemoteRead(config,{bindPort:0,keyLoader:async()=>{reads++;return {keys:[goodJwk]};},
      readFixtureJson:(file,pinnedUid,maxBytes)=>{assert.equal(pinnedUid,publisherUid);return protectedJson(file,uid,maxBytes);}});
    assert.ok(server);const port=server!.port,token=jwt(),auth={'cf-access-jwt-assertion':token};
    const request=(u:string,h:Record<string,string|string[]>={},m='GET',body?:string)=>simpleRequest(port,u,{...auth,...h},m,body);
    const get=async(u:string)=>{const r=await request(u);assert.equal(r.status,200,r.raw);const data=JSON.parse(r.raw);assert.equal(data.dispatchable,false);assert.equal(r.headers['cache-control'],'no-store, private');notLeaks(data);return data;};
    await t.test('unsigned, wrong machine, wrong audience, ordinary owner, expired, forged and duplicate auth denied',async()=>{
      assert.equal((await simpleRequest(port,'/v1/status')).status,401);
      for(const token of [jwt({common_name:'other.access'}),jwt({aud:ownerAudience}),jwt({aud:[audience,ownerAudience]}),
        jwt({aud:otherAudience}),jwt({sub:'owner-subject',email:'owner@example.invalid'}),jwt({exp:Math.floor(Date.now()/1000)-1}),
        jwt({exp:Math.floor(Date.now()/1000)+3600}),jwt({iss:'https://attacker.example.invalid'}),jwt({}, {jku:'https://attacker.example.invalid'}),jwt({}, {alg:'none'})]){
        assert.equal((await request('/v1/status',{'cf-access-jwt-assertion':token})).status,401);
      }
      const parts=jwt().split('.');parts[2]=Buffer.alloc(256,1).toString('base64url');
      assert.equal((await request('/v1/status',{'cf-access-jwt-assertion':parts.join('.')})).status,401);
      assert.equal((await request('/v1/status',{'cf-access-jwt-assertion':[token,token]})).status,403);
      assert.equal(reads,1);
    });
    await t.test('fixed host, no browser/owner/legacy control path and GET-only bounded API',async()=>{
      assert.equal((await request('/v1/status',{host:'evil.invalid'})).status,403);
      assert.equal((await request('/v1/status',{origin:'https://evil.invalid'})).status,403);
      assert.equal((await request('/v1/status',{'sec-fetch-site':'same-origin'})).status,403);
      assert.equal((await request('/v1/status',{cookie:'CF_Authorization=fixture'})).status,403);
      for(const u of ['/','/api/overview','/api/actions','/api/drafts','/api/session-observations','/api/session-messages','/v1/status?x=1','//v1/status','/v1/projects/example/tickets/%2e%2e','/v1/projects/example/tickets/DEMO-1/../DEMO-2']){
        assert.equal((await request(u)).status,404,u);
      }
      for(const m of ['POST','PUT','PATCH','DELETE','HEAD','OPTIONS'])assert.equal((await request('/v1/status',{},m)).status,405,m);
      assert.equal((await request('/v1/status',{'content-length':'2'},'GET','{}')).status,400);
      assert.equal((await request('/mcp')).status,405);
      assert.equal((await request('/mcp',{'content-type':'text/plain','content-length':'2'},'POST','{}')).status,415);
    });
    await t.test('Cloudflare Access may deliver an identical assertion as its sole cookie; cookie is never auth',async()=>{
      const cookie='CF_Authorization='+token;
      assert.equal((await request('/v1/status',{cookie})).status,200);
      assert.equal((await simpleRequest(port,'/v1/status',{cookie})).status,403);
      for(const value of [cookie+'; other=1',cookie+'; '+cookie,'other='+token,'CF_Authorization='+jwt({common_name:'other.access'}),'CF_Authorization='+encodeURIComponent(token).replace('.', '%2E'),'CF_Authorization="'+token+'"']){
        assert.equal((await request('/v1/status',{cookie:value})).status,403);
      }
      assert.equal((await request('/v1/status',{cookie,origin:'https://evil.invalid'})).status,403);
      assert.equal((await request('/v1/status',{cookie,'sec-fetch-site':'same-origin'})).status,403);
      assert.equal((await request('/v1/status',{cookie,'cf-access-jwt-assertion':[token,token]})).status,403);
      const rawDuplicate=await new Promise<string>((resolve,reject)=>{
        const c=net.connect(port,'127.0.0.1',()=>c.write('GET /v1/status HTTP/1.1\r\nHost: 127.0.0.1:'+port+'\r\nConnection: close\r\nCF-Access-Jwt-Assertion: '+token+'\r\nCookie: '+cookie+'\r\nCookie: '+cookie+'\r\n\r\n'));
        let raw='';c.setEncoding('utf8');c.on('data',x=>raw+=x);c.on('error',reject);c.on('end',()=>resolve(raw));
      });assert.match(rawDuplicate,/^HTTP\/1\.1 403 /);
      for(const invalid of [jwt({sub:'owner-subject',email:'owner@example.invalid'}),jwt({aud:ownerAudience}),jwt({exp:Math.floor(Date.now()/1000)-1}),jwt({}, {alg:'none'})]){
        assert.equal((await request('/v1/status',{'cf-access-jwt-assertion':invalid,cookie:'CF_Authorization='+invalid})).status,401);
      }
      const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'server/discover'});
      assert.equal((await request('/mcp',{cookie,'content-type':'application/json','transfer-encoding':'chunked'},'POST',body)).status,403);
      assert.equal((await request('/v1/status',{cookie,upgrade:'websocket'})).status,403);
      const wrong=jwt({common_name:'other.access'});
      assert.equal((await request('/v1/status',{'cf-access-jwt-assertion':wrong,cookie:'CF_Authorization='+wrong})).status,401);
      const forged=token.split('.');forged[2]=Buffer.alloc(256,1).toString('base64url');
      const bad=forged.join('.');assert.equal((await request('/v1/status',{'cf-access-jwt-assertion':bad,cookie:'CF_Authorization='+bad})).status,401);
      const client=new Client({name:'factory-cookie-test',version:'1.0'},{versionNegotiation:{mode:{pin:'2026-07-28'}}});
      try{await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:'+port+'/mcp'),{requestInit:{headers:{...auth,cookie}}}));
        const r=await client.callTool({name:'factory_status',arguments:{}});assert.ok(!r.isError);assert.deepEqual(r.structuredContent,await get('/v1/status'));
      }finally{await client.close();}
    });
    await t.test('status and exact ticket only project scope, private text/path/identity removed',async()=>{
      const overview=await get('/v1/status');assert.equal(overview.mode,'read-only');assert.equal(overview.portfolio.projects.length,1);
      const b=overview.portfolio.projects[0];assert.equal(b.project,'example');assert.equal(b.ticketCount,1);assert.deepEqual(b.readyTicketIds,['DEMO-1']);assert.equal(b.openPullRequestCount,1);
      const ticket=await get('/v1/projects/example/tickets/DEMO-1');assert.equal(ticket.status,'ready');assert.equal(ticket.column,'ready');assert.equal(ticket.priority,'high');
      assert.equal((await request('/v1/projects/unlisted/tickets/OTHER-1')).status,404);
      assert.equal((await request('/v1/projects/example/tickets/OTHER-1')).status,404);
      write(p,portfolio(iso(),true));assert.equal((await request('/v1/projects/example/tickets/DEMO-1')).status,409);
      const dupe=await get('/v1/status');assert.deepEqual(dupe.portfolio.projects[0].readyTicketIds,[]);
      write(p,portfolio());
    });
    await t.test('capacity uses explicit bindings, unknown resets/amounts and stale windows remain unknown; sessions opaque',async()=>{
      const caps=await get('/v1/capacity');assert.equal(caps.providers.length,1);assert.equal(caps.providers[0].windows.length,3);
      assert.equal(caps.providers[0].windows[0].used,42);assert.equal(caps.providers[0].windows[0].resetKnown,true);
      assert.equal(caps.providers[0].windows[1].observed,false);assert.equal(caps.providers[0].windows[1].used,null);
      assert.equal(caps.providers[0].windows[2].resetKnown,false);assert.equal(caps.providers[0].windows[2].available,7);
      const ss=await get('/v1/sessions');assert.deepEqual(ss.sessions,[{alias,source:'provider',state:'running',lastSeenAt:iso(),freshness:'fresh'}]);
      const mixed=observations(),row=mixed.observations[0],outsideAlias='d1b2c3d4-e5f6-4789-a123-123456789abc',unknownAlias='e1b2c3d4-e5f6-4789-a123-123456789abc';
      mixed.observations.push({...row,alias:outsideAlias,project:'Outside scope'},{...row,alias:unknownAlias,project:undefined as unknown as string});
      write(s,mixed);
      const scoped=await get('/v1/sessions');assert.deepEqual(scoped.sessions,ss.sessions);
      assert.ok(!JSON.stringify(scoped).includes(outsideAlias)&&!JSON.stringify(scoped).includes(unknownAlias));
      const client=new Client({name:'factory-scope-test',version:'1.0'},{versionNegotiation:{mode:{pin:'2026-07-28'}}});
      try{
        await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:'+port+'/mcp'),{requestInit:{headers:auth}}));
        const result=await client.callTool({name:'factory_sessions',arguments:{}});assert.ok(!result.isError);assert.deepEqual(result.structuredContent,scoped);notLeaks(result);
      }finally{await client.close();}
      write(p,{...portfolio(),boards:portfolio().boards.map(b=>({...b,board:'Example internal'}))});
      assert.deepEqual((await get('/v1/sessions')).sessions,[]);
      write(p,portfolio(iso(-360000)));assert.deepEqual((await get('/v1/sessions')).sessions,[]);
      write(p,portfolio());write(s,observations());
      write(c,capacity(iso(-360000)));const stale=await get('/v1/capacity');assert.equal(stale.providers[0].fresh,false);assert.equal(stale.providers[0].windows[0].available,null);
      write(s,observations(iso(-360000)));const old=await get('/v1/sessions');assert.equal(old.stale,true);assert.equal(old.sessions[0].state,'unknown');
      write(p,portfolio(iso(-360000)));assert.equal((await request('/v1/projects/example/tickets/DEMO-1')).status,503);
      write(p,portfolio(iso(60000)));assert.equal((await request('/v1/projects/example/tickets/DEMO-1')).status,503);
      write(p,portfolio());write(c,capacity());write(s,observations());
    });
    await t.test('invalid protected input fails closed: duplicate keys, links, perms and missing source',async()=>{
      fs.writeFileSync(p,'{"schemaVersion":1,"schemaVersion":1}');assert.equal((await request('/v1/projects/example/tickets/DEMO-1')).status,503);
      write(p,portfolio());fs.chmodSync(p,0o644);assert.equal((await request('/v1/projects/example/tickets/DEMO-1')).status,503);fs.chmodSync(p,0o600);
      const target=path.join(root,'other.json');fs.renameSync(p,target);fs.symlinkSync(target,p);assert.equal((await request('/v1/projects/example/tickets/DEMO-1')).status,503);fs.unlinkSync(p);
      fs.linkSync(target,p);assert.equal((await request('/v1/projects/example/tickets/DEMO-1')).status,503);fs.unlinkSync(p);fs.renameSync(target,p);
      fs.unlinkSync(c);assert.equal((await request('/v1/capacity')).status,503);write(c,capacity());
      fs.chmodSync(root,0o777);assert.equal((await request('/v1/sessions')).status,503);fs.chmodSync(root,0o700);
    });
    await t.test('MCP rechecks token expiry after a delayed request body',async()=>{
      const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'server/discover'});
      const token=jwt({exp:Math.floor(Date.now()/1000)+2});
      const status=await new Promise<number>((resolve,reject)=>{
        const req=http.request({hostname:'127.0.0.1',port,path:'/mcp',method:'POST',headers:{'cf-access-jwt-assertion':token,'content-type':'application/json','content-length':String(Buffer.byteLength(body)),accept:'application/json, text/event-stream'}},res=>{res.resume();res.once('end',()=>resolve(res.statusCode!));});
        req.once('error',reject);req.write(body.slice(0,10));
        setTimeout(()=>req.end(body.slice(10)),2300);
      });
      assert.equal(status,401);
    });
    await t.test('MCP request rejects missing auth, unsupported method, invalid size, duplicate JSON and Origin',async()=>{
      const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'server/discover'});
      const h={'content-type':'application/json','content-length':String(Buffer.byteLength(body)),accept:'application/json, text/event-stream'};
      assert.equal((await simpleRequest(port,'/mcp',h,'POST',body)).status,401);
      assert.equal((await request('/mcp',{...h,origin:'https://evil.invalid'},'POST',body)).status,403);
      const rpc=(s:string)=>request('/mcp',{'content-length':String(Buffer.byteLength(s)),'content-type':'application/json',accept:'application/json, text/event-stream'},'POST',s);
      assert.equal((await rpc('{"jsonrpc":"2.0","id":1,"method":"tools/list","method":"tools/call"}')).status,400);
      assert.equal((await rpc('{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen"}')).status,400);
      assert.equal((await rpc(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'x'.repeat(33000)}}))).status,400);
    });
    await t.test('real SDK Streamable HTTP client discovers five actual read tools, result parity and schema scope',async()=>{
      const client=new Client({name:'factory-test',version:'1.0'},{versionNegotiation:{mode:{pin:'2026-07-28'}}});
      try {
        await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:'+port+'/mcp'),{requestInit:{headers:auth}}));
        const tools=await client.listTools();
        assert.deepEqual(tools.tools.map(t=>t.name).sort(),['factory_capacity','factory_jobs','factory_sessions','factory_status','factory_ticket']);
        assert.ok(tools.tools.every(t=>t.annotations?.readOnlyHint===true));
        const checks:[string,Record<string,unknown>,string][]=[['factory_status',{},'/v1/status'],['factory_ticket',{project:'example',ticketId:'DEMO-1'},'/v1/projects/example/tickets/DEMO-1'],['factory_capacity',{},'/v1/capacity'],['factory_sessions',{},'/v1/sessions'],['factory_jobs',{},'/v1/jobs']];
        for(const [name,args,url] of checks){
          const result=await client.callTool({name,arguments:args});
          assert.ok(!result.isError,JSON.stringify(result));assert.deepEqual(result.structuredContent,await get(url));notLeaks(result);
        }
        const miss=await client.callTool({name:'factory_ticket',arguments:{project:'unlisted',ticketId:'OTHER-1'}});assert.equal(miss.isError,true);
        const invalid=await client.callTool({name:'factory_ticket',arguments:{project:'example',ticketId:'../../secret'}}).catch(()=>null);
        assert.ok(invalid===null||invalid.isError===true);
        const extra=await client.callTool({name:'factory_status',arguments:{shell:'echo nope'}}).catch(()=>null);
        assert.ok(extra===null||extra.isError===true);
        const unknown=await client.callTool({name:'factory_start',arguments:{}}).catch(()=>null);
        assert.ok(unknown===null||unknown.isError===true);
      }finally{await client.close();}
    });
    await t.test('starting a ticket needs explicit configuration, a known ticket and a live executor',async()=>{
      const url='/v1/projects/example/tickets/DEMO-1/start';
      const post=(p:number,path:string,body:string,headers:Record<string,string>=auth)=>simpleRequest(p,path,{...headers,host:'127.0.0.1:'+p,'content-type':'application/json','content-length':String(Buffer.byteLength(body))},'POST',body);
      assert.equal((await post(port,url,'{"agent":"codex"}')).status,404);
      const starts=path.join(root,'starts');fs.mkdirSync(starts,{mode:0o750});
      const enabled={...config,start:{directory:starts,agents:['auto','codex'],projects:['example']}};
      assert.throws(()=>parseConfig({...enabled,jobs:null}),/requires/);
      assert.throws(()=>parseConfig({...enabled,start:{...enabled.start,projects:['other']}}),/explicit/);
      assert.throws(()=>parseConfig({...enabled,start:{...enabled.start,directory:root}}),/data source/);
      const second=await startRemoteRead(enabled,{bindPort:0,keyLoader:async()=>({keys:[goodJwk]}),readFixtureJson:(file,_uid,max)=>protectedJson(file,uid,max)});
      const client=new Client({name:'factory-start-test',version:'1.0'},{versionNegotiation:{mode:{pin:'2026-07-28'}}});
      try{
        const q=second!.port,job=(state:string)=>write(j,{schemaVersion:1,capturedAt:new Date().toISOString(),available:true,truncated:false,rows:[{id:alias,project:'Example internal',repository:'example/private-project',ticketId:'DEMO-1',state,sessions:[],events:[]}]});
        assert.equal((await post(q,url,'{"agent":"codex"}',{})).status,401);
        assert.equal((await post(q,url,'{"agent":"shell"}')).status,400);
        assert.equal((await post(q,url,'{"agent":"codex","extra":1}')).status,400);
        assert.equal((await post(q,'/v1/projects/example/tickets/NOPE-1/start','{"agent":"codex"}')).status,404);
        job('implementing');
        assert.equal(JSON.parse((await post(q,url,'{"agent":"codex"}')).raw).error,'already-started');
        write(j,{schemaVersion:1,capturedAt:iso(-3600000),available:true,truncated:false,rows:[]});
        assert.equal(JSON.parse((await post(q,url,'{"agent":"codex"}')).raw).error,'executor-unavailable');
        assert.deepEqual(fs.readdirSync(starts),[]);
        job('failed');
        const accepted=await post(q,url,'{"agent":"codex"}');assert.equal(accepted.status,202,accepted.raw);
        await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:'+q+'/mcp'),{requestInit:{headers:auth}}));
        const tool=(await client.listTools()).tools.find(x=>x.name==='factory_start');assert.equal(tool?.annotations?.readOnlyHint,false);
        const result=await client.callTool({name:'factory_start',arguments:{project:'example',ticketId:'DEMO-1',agent:'auto'}});assert.ok(!result.isError,JSON.stringify(result));
        const found=readStartRequests(starts,uid);
        assert.deepEqual(found.map(r=>[r.repository,r.ticketPath,r.agent]).sort(),[['example/private-project','Secrets/private/DO-NOT-EXPOSE.md','auto'],['example/private-project','Secrets/private/DO-NOT-EXPOSE.md','codex']]);
        assert.ok(found.some(r=>r.id===JSON.parse(accepted.raw).requestId));
      }finally{await client.close();await second!.close();}
    });
    await t.test('SDK connects with separately negotiated legacy-era client as well',async()=>{
      const client=new Client({name:'factory-legacy-test',version:'1.0'},{versionNegotiation:{mode:'legacy'}});
      try{
        await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:'+port+'/mcp'),{requestInit:{headers:auth}}));
        const tools=await client.listTools();assert.ok(tools.tools.some(t=>t.name==='factory_status'));
        const r=await client.callTool({name:'factory_status',arguments:{}});assert.ok(!r.isError);assert.deepEqual(r.structuredContent,await get('/v1/status'));
      }finally{await client.close();}
    });
  }finally{if(server)await server.close();fs.rmSync(root,{recursive:true,force:true});}
});

test('ticket jobs are scoped, bounded to known fields and never active on stale evidence',()=>{
  const now=Date.parse('2026-01-01T12:00:00Z'),at=(m:number)=>new Date(now-m*60000).toISOString();
  const session={role:'implementation',provider:'codex',model:'m',sessionId:'thread-12345678',state:'running',active:true,startedAt:at(5),lastSeenAt:at(1),finishedAt:null,lastMessage:'Working',error:null,usage:{inputTokens:1,outputTokens:2},usedPercentBefore:10,usedPercentAfter:null,internal:secretMarker};
  const row={id:alias,project:'Example internal',repository:'example/private-project',ticketId:'DEMO-1',title:'Fix it',state:'implementing',active:true,message:'codex is working on the ticket.',question:null,updatedAt:at(1),createdAt:at(6),sessions:[session],events:[{at:at(6),text:'Job created.'}],ticketPath:secretMarker};
  const snapshot=(capturedAt:string)=>({schemaVersion:1,capturedAt,available:true,truncated:false,rows:[row,{...row,repository:'example/nonallowed'}]});
  const projects=[{alias:'example',board:'Example internal',repository:'example/private-project'}];
  const fresh:any=projectJobs(snapshot(at(1)),projects,300,now);
  assert.equal(fresh.jobs.length,1);assert.equal(fresh.jobs[0].project,'example');assert.equal(fresh.jobs[0].sessions[0].sessionId,'thread-12345678');assert.equal(fresh.jobs[0].sessions[0].active,true);
  notLeaks(fresh);
  const stale:any=projectJobs(snapshot(at(10)),projects,300,now);
  assert.equal(stale.stale,true);assert.equal(stale.jobs[0].active,false);assert.equal(stale.jobs[0].sessions[0].active,false);
  assert.throws(()=>projectJobs({schemaVersion:2},projects,300,now));
});
