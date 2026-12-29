import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { startFactoryDashboard } from '../src/orchestrator/dashboard/factoryDashboard';
import { parseSessionObservations, readSessionObservations } from '../src/orchestrator/dashboard/sessionObservations';

class FakeNode {
 tagName:string; id:string; childNodes:any[]=[]; children:any[]=this.childNodes; options:any[]=[]; value=''; textContent=''; checked=false; hidden=false; disabled=false; dataset:any={}; classList={toggle(){}};
 constructor(tag='div',id=''){this.tagName=tag.toUpperCase();this.id=id}
 append(...nodes:any[]){this.childNodes.push(...nodes);if(this.tagName==='SELECT')this.options=this.childNodes}
 replaceChildren(...nodes:any[]){this.childNodes=nodes;this.children=nodes;if(this.tagName==='SELECT')this.options=nodes}
 addEventListener(){} setAttribute(){} removeAttribute(){} focus(){} getAttribute(){return '#sessions'}
 set selectedIndex(n:number){this.value=this.options[n]?.value||''}
}
function text(node:any):string{return [node.textContent,...(node.childNodes||[]).map(text)].join(' ')}
async function main(){
 const parent=fs.realpathSync(process.cwd()),root=fs.mkdtempSync(path.join(parent,'session-observation-test-'));
 const publisherUid=typeof process.getuid==='function'?process.getuid():undefined;
 const protectedPlatform=process.platform!=='win32'&&publisherUid!==undefined&&!!fs.constants.O_NOFOLLOW;
 const now=Date.now(),iso=(ms:number)=>new Date(ms).toISOString();
 const active={alias:crypto.randomUUID(),revision:'a'.repeat(64),source:'dot',lastSeenAt:iso(now-1000),state:'running',capabilities:{view:true,message:true,pause:false,resume:null},project:'Synthetic demo',ticket:'DEMO-1'};
 const stale={...active,alias:crypto.randomUUID(),lastSeenAt:iso(now-360000)};
 const raw={schemaVersion:1,capturedAt:iso(now),observations:[active,stale]};
 const file=path.join(root,'observations.json'),write=(value:unknown)=>fs.writeFileSync(file,JSON.stringify(value),{mode:0o640});
 const first=parseSessionObservations(raw,now);
 assert.equal(first.rows[0].state,'running');assert.equal(first.rows[0].capabilities.message,true);
 assert.equal(first.rows[1].state,'unknown');assert.equal(first.rows[1].lastReportedState,'running');assert.equal(first.rows[1].capabilities.message,null);
 assert.equal(parseSessionObservations(raw,now+360000).rows[0].state,'unknown');
 for(const bad of [{...raw,schemaVersion:2},{...raw,observations:[active,active]},{...raw,observations:[{...active,source:'unknown'}]},{...raw,observations:[{...active,state:'started'}]},{...raw,observations:[{...active,revision:'real-provider-id'}]},{...raw,observations:[{...active,alias:'real-provider-id'}]},{...raw,observations:[{...active,alias:'c1b2c3d4-e5f6-1789-a123-123456789abc'}]},{...raw,observations:[{...active,alias:'c1b2c3d4-e5f6-4789-7123-123456789abc'}]},{...raw,observations:Array.from({length:201},()=>({...active,alias:crypto.randomUUID()}))},{...raw,observations:[{...active,project:'https://example.invalid'}]},{...raw,observations:[{...active,token:'private'}]},{...raw,observations:[{...active,capabilities:{...active.capabilities,message:'true'}}]},{...raw,observations:[{...active,lastSeenAt:iso(now+1)}]},{...raw,capturedAt:iso(now+60000)},{...raw,observations:[{...active,lastSeenAt:'2026-02-31T12:00:00.000Z'}]}])assert.throws(()=>parseSessionObservations(bad,now));
 write(raw);
 assert.equal(readSessionObservations(file,publisherUid,now).available,protectedPlatform);
 assert.equal(readSessionObservations(file,undefined,now).available,false);
 if(publisherUid!==undefined)assert.equal(readSessionObservations(file,publisherUid+1,now).available,false);
 assert.equal(readSessionObservations(undefined,publisherUid,now).configured,false);
 assert.equal(readSessionObservations(path.join(root,'missing'),publisherUid,now).available,false);
 if(protectedPlatform){
  fs.chmodSync(file,0o644);assert.equal(readSessionObservations(file,publisherUid,now).available,false);
  fs.chmodSync(file,0o666);assert.equal(readSessionObservations(file,publisherUid,now).available,false);fs.chmodSync(file,0o640);
  const link=path.join(root,'link.json');fs.symlinkSync(file,link);assert.equal(readSessionObservations(link,publisherUid,now).available,false);
  const hard=path.join(root,'hard.json');fs.linkSync(file,hard);assert.equal(readSessionObservations(file,publisherUid,now).available,false);fs.unlinkSync(hard);
  const ancestor=path.join(root,'substitutable'),leaf=path.join(ancestor,'publisher'),nested=path.join(leaf,'snapshot.json');
  fs.mkdirSync(ancestor,{mode:0o700});fs.mkdirSync(leaf,{mode:0o750});fs.writeFileSync(nested,JSON.stringify(raw),{mode:0o640});
  assert.equal(readSessionObservations(nested,publisherUid,now).available,true);
  fs.chmodSync(ancestor,0o777);assert.equal(readSessionObservations(nested,publisherUid,now).available,false);fs.chmodSync(ancestor,0o700);
  fs.chmodSync(leaf,0o755);assert.equal(readSessionObservations(nested,publisherUid,now).available,false);fs.chmodSync(leaf,0o750);
  const badLink=path.join(root,'dir-link');fs.symlinkSync(leaf,badLink,'dir');assert.equal(readSessionObservations(path.join(badLink,'snapshot.json'),publisherUid,now).available,false);
  fs.writeFileSync(file,Buffer.alloc(192*1024+1,32));assert.equal(readSessionObservations(file,publisherUid,now).available,false);
  fs.writeFileSync(file,Buffer.from([0xc3,0x28]));assert.equal(readSessionObservations(file,publisherUid,now).available,false);
  write(raw);
 }
 const {publicKey,privateKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048}),jwk:any=publicKey.export({format:'jwk'});jwk.kid='test';jwk.alg='RS256';
 const controlFile=path.join(root,'control.json'),machineControlFile=path.join(root,'machine.json'),origin='https://factory.example.invalid',issuer='https://example.cloudflareaccess.com',audience='synthetic-audience',ownerEmail='owner@example.invalid',seconds=Math.floor(Date.now()/1000),inboxRoot=path.join(root,'inbox');
 fs.writeFileSync(controlFile,JSON.stringify({issuer,origin,audience,ownerEmail,minIssuedAt:seconds-5,inboxRoot}));
 fs.writeFileSync(machineControlFile,JSON.stringify({issuer,origin,audience:'machine-audience',serviceClientId:'test.access',minIssuedAt:seconds-5,inboxRoot}));
 const sign=(claims:object)=>{const f=(x:any)=>Buffer.from(JSON.stringify(x)).toString('base64url');const p=f({alg:'RS256',kid:'test'})+'.'+f({iss:issuer,exp:seconds+300,iat:seconds,...claims});return p+'.'+crypto.sign('RSA-SHA256',Buffer.from(p),privateKey).toString('base64url');};
 const headers={'cf-access-jwt-assertion':sign({aud:[audience],email:ownerEmail})};
 const options={workspaceRoot:root,boardPaths:[],sessionObservationFile:file,sessionObservationPublisherUid:publisherUid,port:0,keyFetcher:async()=>[jwk]};
 const owner=await startFactoryDashboard({...options,controlFile});
 let machine:Awaited<ReturnType<typeof startFactoryDashboard>>|undefined;
 let anonymous:Awaited<ReturnType<typeof startFactoryDashboard>>|undefined;
 try{
  const base='http://127.0.0.1:'+owner.port,endpoint=base+'/api/session-observations';
  assert.equal((await fetch(endpoint)).status,401);
  assert.equal((await fetch(endpoint,{headers:{'cf-access-jwt-assertion':sign({aud:[audience],email:'not-owner@example.invalid'})}})).status,401);
  assert.equal((await fetch(endpoint,{headers:{...headers,'sec-fetch-site':'cross-site'}})).status,403);
  assert.equal((await fetch(endpoint,{headers,method:'POST'})).status,405);
  const response=await fetch(endpoint,{headers});assert.equal(response.status,200);assert.equal(response.headers.get('cache-control'),'no-store');
  const data:any=await response.json();assert.equal(data.available,protectedPlatform);if(protectedPlatform){assert.equal(data.rows[0].alias,active.alias);assert.equal(data.rows[1].state,'unknown');}else assert.deepEqual(data.rows,[]);
  const displayData=protectedPlatform?data:first;
  const overview:any=await(await fetch(base+'/api/overview')).json();assert.equal(overview.sessionObservationsConfigured,true);assert.ok(!JSON.stringify(overview).includes(active.alias));
  const html=await(await fetch(base+'/')).text(),script=await(await fetch(base+'/app.js')).text();
  const nodes:Record<string,FakeNode>={};for(const m of html.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"[^>]*>/g))nodes[m[2]]=new FakeNode(m[1],m[2]);
  const document={hidden:false,title:'',getElementById:(id:string)=>nodes[id],createElement:(tag:string)=>new FakeNode(tag),createTextNode:(s:string)=>s,querySelectorAll:()=>[],addEventListener(){}};
  let fakeNow=now,stallOverview=false;const ticks:Array<()=>void>=[];class Clock extends Date {static now(){return fakeNow;}}
  const box:any={document,window:{addEventListener(){},scrollTo(){}},location:{hash:'#sessions'},history:{replaceState(){}},Option:function(label:string,value:string){return {textContent:label,value}},Date:Clock,fetch:async(url:string)=>{if(stallOverview&&url==='/api/overview')return new Promise(()=>{});return {ok:true,status:200,text:async()=>JSON.stringify(url==='/api/session-observations'?displayData:overview)};},setInterval(fn:()=>void){ticks.push(fn)},console};
  new vm.Script(script).runInNewContext(box);await new Promise(r=>setTimeout(r,30));
  assert.equal(nodes.pageTitle.textContent,'Agent sessions');assert.equal(nodes.observedSessionList.childNodes.length,2);
  assert.ok(text(nodes.observedSessionList).includes('Synthetic demo / DEMO-1'));assert.ok(text(nodes.observedSessionList).includes('Stale · unknown'));assert.ok(text(nodes.observedSessionList).includes('message: reported supported'));assert.ok(text(nodes.observedSessionList).includes('message: unknown'));assert.ok(text(nodes.observedSessionList).includes('no session actions enabled'));
  assert.ok(text(nodes.sessionList).includes('No session metadata'));
  assert.ok(ticks.length>0);stallOverview=true;fakeNow=now+60000;ticks.forEach(fn=>fn());await new Promise(r=>setTimeout(r,10));
  assert.ok(text(nodes.observedSessionList).includes('message: reported supported'),'first row is still within its freshness window');
  fakeNow=now+360000;ticks.forEach(fn=>fn());await new Promise(r=>setTimeout(r,10));
  assert.ok(!text(nodes.observedSessionList).includes('message: reported supported'),'stalled overview must not preserve current capabilities');
  assert.equal(text(nodes.observedSessionList).match(/Stale · unknown/g)?.length,2,'stalled overview must age every row');
  assert.ok(text(nodes.observedSessionList).includes('Last reported: running (not current status)'));
  write({...raw,observations:[{...active,providerSessionId:'PRIVATE-ID'}]});
  const unavailable:any=await(await fetch(endpoint,{headers})).json();assert.equal(unavailable.available,false);assert.equal(unavailable.rows.length,0);assert.ok(!JSON.stringify(unavailable).includes('PRIVATE-ID'));
  machine=await startFactoryDashboard({...options,machineControlFile});
  const mh={'cf-access-jwt-assertion':sign({aud:['machine-audience'],common_name:'test.access',sub:'',type:'app'})};
  assert.equal((await fetch('http://127.0.0.1:'+machine.port+'/api/session-observations',{headers:mh})).status,404);
  anonymous=await startFactoryDashboard(options);
  assert.equal((await fetch('http://127.0.0.1:'+anonymous.port+'/api/session-observations')).status,404);
 }finally{
  await owner.close();if(machine)await machine.close();if(anonymous)await anonymous.close();
  fs.rmSync(root,{recursive:true});
 }
 console.log('Session observation tests passed: strict parser, stale status/capabilities, protected bounded file, owner-only real HTTP endpoint, provider separation and dashboard DOM smoke.');
}
main().catch(e=>{console.error(e);process.exitCode=1});
