import * as assert from 'node:assert/strict';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as http from 'node:http';
import * as path from 'path';
import { startFactoryDashboard, FactoryDashboardOptions } from './factoryDashboard';
import type { SafeRoute } from '../sessionMessages/protocol';
import type { SessionMessageHttpConfig } from './sessionMessageHttp';

// Run under a protected fixture parent (not an unrelated writable checkout).
// All secrets, accounts, route bindings and JWTs are generated synthetic values.
const issuer='https://fixture.cloudflareaccess.com',audience='fixture-owner',origin='https://factory.example.test';
const owner='owner@example.test';
const alias='00000000-0000-4000-8000-000000000001',revision='a'.repeat(64);
const requestId='00000000-0000-4000-8000-000000000002';
const message={requestId,alias,expectedRevision:revision,text:'Please review the existing fixture.'};
const keys=crypto.generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...keys.publicKey.export({format:'jwk'}),kid:'fixture',alg:'RS256'};
const token=(overrides:Record<string,unknown>={})=>{
 const now=Math.floor(Date.now()/1000),header=Buffer.from(JSON.stringify({alg:'RS256',kid:'fixture'})).toString('base64url');
 const payload=Buffer.from(JSON.stringify({iss:issuer,aud:audience,email:owner,sub:'synthetic-owner-subject',iat:now-5,exp:now+300,...overrides})).toString('base64url');
 const unsigned=header+'.'+payload;return unsigned+'.'+crypto.sign('RSA-SHA256',Buffer.from(unsigned),keys.privateKey).toString('base64url');
};
const laneRoute=():SafeRoute=>({alias,revision,source:'dot',routeBinding:'b'.repeat(64),policyRevision:'c'.repeat(64),messageOnly:true,noWake:true,noAdditionalSpend:true});
const suiteRoot=fs.mkdtempSync(path.join(process.cwd(),'session-http-fixture-'));
function makeDir(name:string){const p=path.join(suiteRoot,name);fs.mkdirSync(p,{mode:0o700});return p;}
const workspace=makeDir('workspace'),inbox=makeDir('control-inbox'),observations=makeDir('observations'),lane=makeDir('message-lane');
for(const name of ['requests','decisions','receipts'])fs.mkdirSync(path.join(lane,name),{mode:0o700});
const controlFile=path.join(suiteRoot,'control.json'),machineFile=path.join(suiteRoot,'machine.json'),observationFile=path.join(observations,'snapshot.json');
fs.writeFileSync(controlFile,JSON.stringify({issuer,audience,ownerEmail:owner,origin,inboxRoot:inbox,minIssuedAt:0}),{mode:0o600});
fs.writeFileSync(machineFile,JSON.stringify({issuer,audience:'fixture-machine',serviceClientId:'fixture.access',origin,inboxRoot:inbox,minIssuedAt:0}),{mode:0o600});
function writeSnapshot(offset=0){const date=new Date(Date.now()+offset).toISOString();fs.writeFileSync(observationFile,JSON.stringify({schemaVersion:1,capturedAt:date,observations:[{alias,revision,source:'dot',state:'running',lastSeenAt:date,capabilities:{view:true,message:true,pause:false,resume:false}}]}),{mode:0o600});}
writeSnapshot();
const cfg:SessionMessageHttpConfig={enabled:true,privateRoot:lane,excludedRoots:[workspace,inbox,observations],recordKey:crypto.randomBytes(32),ownerBindingKey:crypto.randomBytes(32),resolveRoute:laneRoute};
const base:FactoryDashboardOptions={workspaceRoot:workspace,controlFile,sessionObservationFile:observationFile,sessionObservationPublisherUid:process.getuid!(),keyFetcher:async()=>[jwk],port:0};
const root='/api/session-messages';
async function server(overrides:Partial<FactoryDashboardOptions>,run:(baseUrl:string)=>Promise<void>){const s=await startFactoryDashboard({...base,...overrides});try{await run('http://127.0.0.1:'+s.port);}finally{await s.close();}}
const header=(assertion=token())=>({'cf-access-jwt-assertion':assertion,'origin':origin,'content-type':'application/json;charset=utf-8','sec-fetch-site':'same-origin'});
async function post(url:string,body:BodyInit=JSON.stringify(message),headers:Record<string,string>=header(),suffix=root){return fetch(url+suffix,{method:'POST',headers,body});}
/** Real raw HTTP client, preserving duplicate header lines and streaming body. */
function rawPost(url:string,headers:string[],chunks:string[],beforeFinal?:()=>Promise<void>):Promise<{status:number;finished:number}>{
 return new Promise((resolve,reject)=>{
  const req=http.request(url+root,{method:'POST',headers:['Host',new URL(url).host,...headers]},res=>{
   res.resume();res.once('end',()=>resolve({status:res.statusCode||0,finished:Date.now()}));
  });
  req.once('error',reject);req.setTimeout(8000,()=>req.destroy(Error('raw fixture timeout')));
  void(async()=>{for(const chunk of chunks.slice(0,-1))req.write(chunk);if(beforeFinal)await beforeFinal();req.end(chunks[chunks.length-1]||'');})().catch(err=>req.destroy(err));
 });
}
const rawHeaders=(assertion=token())=>['cf-access-jwt-assertion',assertion,'origin',origin,'content-type','application/json','sec-fetch-site','same-origin'];
const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
async function main(){
 const observationRoute='/api/session-observations';
 const getFlag=async(url:string,assertion=token())=>{
  const r=await fetch(url+observationRoute,{headers:header(assertion)});
  assert.equal(r.status,200);return (await r.json() as any).messageIntakeEnabled;
 };
 await server({},async url=>{
  assert.equal((await post(url)).status,404);assert.equal(await getFlag(url),false);
 });
 await server({sessionMessageIntake:cfg},async url=>assert.equal(await getFlag(url),false));
 const composerConfig:SessionMessageHttpConfig={...cfg,ownerComposerEnabled:true};
 await server({sessionMessageIntake:composerConfig},async url=>{
  assert.equal(await getFlag(url),true);
  assert.equal(await getFlag(url,token({sub:''})),false);
  assert.equal(await getFlag(url,token({common_name:'fixture.access'})),false);
  assert.equal((await fetch(url+observationRoute,{headers:header(token({email:'other@example.test'}))})).status,401);
 });
 await server({sessionMessageIntake:{...composerConfig,privateRoot:inbox}},async url=>assert.equal(await getFlag(url),false));
 await server({sessionMessageIntake:composerConfig,machineControlFile:machineFile},async url=>{
  const machineJwt=token({aud:'fixture-machine',email:undefined,common_name:'fixture.access',sub:'',type:'app'});
  assert.equal((await fetch(url+observationRoute,{headers:{'cf-access-jwt-assertion':machineJwt}})).status,404);
 });
 await server({sessionMessageIntake:cfg,machineControlFile:machineFile},async url=>assert.equal((await post(url)).status,404));
 await server({sessionMessageIntake:cfg,sessionObservationPublisherUid:undefined},async url=>assert.equal((await post(url)).status,404));
 await server({sessionMessageIntake:{...cfg,ownerBindingKey:cfg.recordKey}},async url=>assert.equal((await post(url)).status,404));
 await server({sessionMessageIntake:{...cfg,privateRoot:inbox}},async url=>assert.equal((await post(url)).status,404));
 // Config placement must not overlap a private lane even if queues are disjoint.
 const misplaced=path.join(lane,'owner-config.json');fs.copyFileSync(controlFile,misplaced);
 try{await server({sessionMessageIntake:cfg,controlFile:misplaced},async url=>assert.equal((await post(url)).status,404));}
 finally{fs.unlinkSync(misplaced);}
 await server({sessionMessageIntake:cfg},async url=>{
  for(const [name,value,expected] of [['origin',origin,403],['cf-access-jwt-assertion',token(),403],['content-type','application/json',415]] as const){
   assert.equal((await rawPost(url,[...rawHeaders(),name,value],[JSON.stringify(message)])).status,expected);
  }
  assert.equal((await fetch(url+root,{headers:header()})).status,405);
  assert.equal((await post(url,JSON.stringify(message),header(),root+'/'+requestId)).status,405);
  assert.equal(fs.readdirSync(path.join(lane,'requests')).length,0);
 });
 // Use a new verifier/JWK fetch to observe that initial owner authentication
 // begins with a live token before the last chunk is sent after expiry.
 let observedFirstAuth=false;
 await server({sessionMessageIntake:cfg,keyFetcher:async()=>{observedFirstAuth=true;return [jwk];}},async url=>{
  const expiration=Math.floor(Date.now()/1000)+2,body=JSON.stringify(message);
  const response=await rawPost(url,rawHeaders(token({exp:expiration})),[body.slice(0,40),body.slice(40)],async()=>{
   const deadline=Date.now()+1000;while(!observedFirstAuth&&Date.now()<deadline)await sleep(10);
   assert.ok(observedFirstAuth&&Date.now()<expiration*1000,'initial JWT checked before expiry');
   await sleep(Math.max(0,expiration*1000-Date.now()+100));
  });
  assert.equal(response.status,401);assert.ok(response.finished>=expiration*1000);
  assert.equal(fs.readdirSync(path.join(lane,'requests')).length,0);
 });
 await server({sessionMessageIntake:cfg},async url=>{
  assert.equal((await post(url,JSON.stringify(message),header(token({sub:'',common_name:'fixture.access'})))).status,401);
  assert.equal((await post(url,JSON.stringify(message),header(token({sub:'synthetic-nonempty-service-subject',common_name:'fixture.access'})))).status,401);
  assert.equal((await post(url,JSON.stringify(message),header(token({sub:''})))).status,401);
  assert.equal((await post(url,JSON.stringify(message),header(token({email:'other@example.test'})))).status,401);
  assert.equal((await post(url,JSON.stringify(message),header(token({exp:Math.floor(Date.now()/1000)-1})))).status,401);
  assert.equal((await post(url,JSON.stringify(message),{...header(),origin:'https://other.example.test'})).status,403);
  assert.equal((await post(url,JSON.stringify(message),{...header(),'sec-fetch-site':'same-site'})).status,403);
  assert.equal((await post(url,JSON.stringify(message),{...header(),'content-type':'application/jsonx'})).status,415);
  assert.equal((await post(url,JSON.stringify(message),{...header(),'content-encoding':'gzip'})).status,415);
  assert.equal((await post(url,JSON.stringify(message),header(),root+'?mode=send')).status,404);
  assert.equal((await post(url,JSON.stringify(message).replace('}',',"\\u0072equestId":"'+requestId+'"}'))).status,400);
  assert.equal((await post(url,Buffer.from([0xff]) as unknown as BodyInit)).status,400);
  assert.equal((await post(url,'a'.repeat(16385))).status,400);
  assert.equal(fs.readdirSync(path.join(lane,'requests')).length,0);
  assert.equal((await post(url,JSON.stringify({...message,expectedRevision:'0'.repeat(64)}))).status,409);
  writeSnapshot(-600_000);assert.equal((await post(url)).status,409);writeSnapshot();
  const created=await post(url);assert.equal(created.status,202);const first=await created.json() as any;
  assert.equal(first.state,'queued');assert.equal(first.duplicate,false);assert.equal(first.requestId,requestId);
  assert.equal(fs.readdirSync(path.join(lane,'requests')).length,1);
  const raw=fs.readFileSync(path.join(lane,'requests',requestId+'.json'),'utf8');
  assert.ok(!raw.includes(owner)&&!raw.includes('synthetic-owner-subject')&&!raw.includes(issuer)&&!raw.includes('eyJ'));
  assert.equal(fs.readdirSync(path.join(lane,'decisions')).length,0);
  assert.equal(fs.readdirSync(path.join(lane,'receipts')).length,0);
  writeSnapshot(-600_000);const duplicate=await post(url);assert.equal(duplicate.status,202);
  const unchanged=await duplicate.json() as any;assert.equal(unchanged.duplicate,true);assert.equal(unchanged.expiresAt,first.expiresAt);
  assert.equal((await post(url,JSON.stringify({...message,text:'Changed'}))).status,409);
  const status=await fetch(url+root+'/'+requestId,{headers:header()});assert.equal(status.status,200);
  const statusText=await status.text();assert.equal(JSON.parse(statusText).state,'queued');assert.ok(!statusText.includes(message.text)&&!statusText.includes('routeBinding'));
  assert.equal((await fetch(url+root+'/'+requestId,{headers:header(token({sub:'another-owner-subject'}))})).status,404);
  assert.equal((await fetch(url+root+'/'+requestId,{headers:header(token({email:'another@example.test'}))})).status,401);
  assert.equal((await fetch(url+root+'/'+requestId+'?status=1',{headers:header()})).status,404);
 });
 console.log('PASS real loopback HTTP: disabled/default/machine, actual signed JWT, owner-bound status, exact origin/type/size/JSON, stale route, immutable queued receipt and no external action');
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>fs.rmSync(suiteRoot,{recursive:true,force:true}));
