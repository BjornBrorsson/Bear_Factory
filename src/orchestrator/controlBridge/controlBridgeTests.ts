import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { digest, gitBlob, immutableWrite, parseJson, validateCommand, verifyEnvelope, verifyResult, VerifiedCommand } from './controlBridge';
import { applyCommand, applyConfig, ApplyConfig } from './controlBridgeApply';
import { BridgeGitHub, fetchOnce, FetchConfig, verifyIssue, checkRepository } from './controlBridgeFetch';
import { ticketDetailKey, writeTicketDetail } from '../dashboard/ticketDetails';
import { publishExecutorAgents, waitReason } from '../dashboard/ticketExecutions';
import { TicketActionStore } from '../dashboard/ticketActions';
import { TicketJobStore } from '../executor/jobStore';
import { processStart } from '../executor/providerSession';

async function main(){
 const parent=fs.realpathSync(process.cwd()),root=fs.mkdtempSync(path.join(parent,'bridge-tests-'));
 const dir=(name:string)=>{const p=path.join(root,name);fs.mkdirSync(p,{mode:0o750});return p};
 const now=Date.now(),created=new Date(Math.floor(now/1000)*1000).toISOString(),expires=new Date(now+3600000).toISOString(),repo='example/private-control',project='example/private-project';
 const command=(action:string,extra:object={})=>({version:1,id:randomUUID(),action,createdAt:created,expiresAt:expires,...extra});
 const issue=(cmd:any,number=1)=>({id:9000000000+number,number,node_id:'I_'+number,title:'Factory command '+cmd.id,body:JSON.stringify(cmd),repository_url:'https://api.github.com/repos/'+repo,url:'https://api.github.com/repos/'+repo+'/issues/'+number,state:'open',user:{id:123,login:'example-owner'},created_at:created,updated_at:created,comments:0});
 const proof=(i:any)=>({id:i.node_id,number:i.number,body:i.body,author:{login:i.user.login},createdAt:i.created_at,updatedAt:i.updated_at,state:'OPEN',lastEditedAt:null,editor:null});
 const repoData={id:1234,full_name:repo,private:true,visibility:'private',default_branch:'main'};
 try{
  const owner=process.getuid?.()??1000;
  const spoolDir=dir('spool'),resultDir=dir('results'),inboxRoot=dir('inbox'),publishQueue=dir('publication'),publishResults=dir('published');
  const config:FetchConfig={repository:repo,repositoryId:1234,defaultBranch:'main',actors:[{id:123,login:'example-owner'}],credentialFile:path.join(root,'unneeded-token'),spoolDir,resultDir,resultOwnerUid:owner,spoolGid:process.getgid?.()??1000};
  const acl:ApplyConfig={spoolDir,resultDir,spoolOwnerUid:owner,actorIds:[123],repositories:[project,'example/read-only','example/public'],snapshotFile:path.join(root,'portfolio.json'),inboxRoot,publishQueue,publishResults,maxSnapshotAgeMinutes:60};
  checkRepository(repoData,config);assert.throws(()=>checkRepository({...repoData,private:false},config));assert.throws(()=>checkRepository({...repoData,id:999},config));
  const status=command('status'),first=issue(status);
  const envelope=verifyIssue(first,proof(first),config,now);
  assert.throws(()=>verifyIssue({...first,user:{id:999,login:'example-owner'}},proof(first),config,now));
  assert.throws(()=>verifyIssue({...first,pull_request:{}},proof(first),config,now));
  assert.throws(()=>verifyIssue({...first,updated_at:expires},proof(first),config,now));
  assert.throws(()=>verifyIssue(first,{...proof(first),lastEditedAt:created},config,now));
  assert.throws(()=>verifyIssue(first,{...proof(first),body:'changed'},config,now));
  assert.throws(()=>verifyIssue(first,{...proof(first),editor:{login:'example-owner'}},config,now));
  assert.throws(()=>validateCommand({...status,author:'forged'},status.id,now));
  assert.throws(()=>validateCommand({...status,expiresAt:created},status.id,now));
  assert.throws(()=>validateCommand({...status,action:'shell'},status.id,now));
  const revision='a'.repeat(40),blobSha='b'.repeat(40),ticketPath='Tickets/Backlog/T1.md',key=ticketDetailKey(project,revision,ticketPath);
  const t={id:'T1',title:'Synthetic task',column:'Backlog',status:'Backlog',priority:'Normal',summary:'Synthetic',ticketPath:'Backlog/T1.md',detailKey:key,blobSha};
  const b={board:'Example',mode:'tickets',writeEnabled:true,repoStatus:{private:true,defaultBranch:'main',pushedAt:null,openPrs:[],openPrsAvailable:true},columns:{Backlog:1},repository:project,ticketRoot:'Tickets',revision,tickets:[t],ready:[{id:'T1',title:'Synthetic task',priority:'Normal',ticketPath:'Backlog/T1.md'}],blocked:[],completedCount:0};
  const snapshot=(boards:any[],asOf=new Date(now).toISOString())=>fs.writeFileSync(acl.snapshotFile,JSON.stringify({schemaVersion:1,asOf,boards}),{mode:0o640});
  snapshot([b,{...b,board:'Read only',repository:'example/read-only',writeEnabled:false,tickets:[],ready:[]},{...b,board:'Public',repository:'example/public',repoStatus:{...b.repoStatus,private:false},tickets:[],ready:[]}]);
  writeTicketDetail(acl.snapshotFile,{key,repository:project,revision,ticketPath,blobSha,markdown:'Synthetic content only'});
  assert.equal(applyCommand(envelope,acl,now).boards,2);assert.equal(applyCommand(envelope,acl,now).ready,1);
  const make=(c:any,n=2)=>{const i=issue(c,n);return verifyIssue(i,proof(i),config,now)};
  const target={repository:project,detailKey:key,blobSha,value:'auto'};
  const lookup=make(command('find-ticket',{repository:project,ticketId:'T1'}));
  fs.writeFileSync(path.join(root,'ticket-triage.json'),JSON.stringify({schemaVersion:1,entries:[{repository:project,ticketPath:t.ticketPath,blobSha,classification:'agent-ready',recommendation:'Do not export this recommendation',checkedAt:created}]}),{mode:0o640});
  const found=applyCommand(lookup,acl,now);
  assert.deepEqual(found.ticket,{repository:project,ticketId:'T1',column:'Backlog',assignee:null,detailKey:key,blobSha,writeEnabled:true,triage:'agent-ready'});
  assert.equal(verifyResult(found,lookup).code,'find-ticket');
  assert.throws(()=>verifyResult({...found,ticket:{...found.ticket,title:'Do not export title'}},lookup));
  assert.throws(()=>verifyResult({...found,ticket:{...found.ticket,repository:'example/wrong'}},lookup));
  assert.throws(()=>verifyResult({...found,ticket:{...found.ticket,assignee:'github_pat_abcdefghij'}},lookup));
  assert.throws(()=>make(command('find-ticket',{repository:project,ticketId:'../T1'})));
  assert.throws(()=>make(command('find-ticket',{repository:project,ticketId:'T1',title:'extra'})));
  assert.equal(applyCommand(make(command('find-ticket',{repository:project,ticketId:'t1'})),acl,now).code,'not-found');
  assert.equal(applyCommand(make(command('find-ticket',{repository:'example/public',ticketId:'T1'})),acl,now).code,'scope-denied');
  snapshot([{...b,repository:'example/read-only',writeEnabled:false,tickets:[{...t,detailKey:undefined,blobSha:undefined,assignee:'human-owner'}]}]);
  const readOnly=applyCommand(make(command('find-ticket',{repository:'example/read-only',ticketId:'T1'})),acl,now);
  assert.deepEqual(readOnly.ticket,{repository:'example/read-only',ticketId:'T1',column:'Backlog',assignee:'human-owner',detailKey:null,blobSha:null,writeEnabled:false,triage:null});
  snapshot([{...b,tickets:[t,{...t,ticketPath:'Backlog/other.md'}]}]);
  assert.equal(applyCommand(lookup,acl,now).code,'ambiguous-ticket');
  snapshot([b,{...b,board:'Another'}]);
  assert.equal(applyCommand(lookup,acl,now).code,'ambiguous-ticket');
  snapshot([{...b,tickets:[{...t,blobSha:undefined}]}]);
  assert.equal(applyCommand(lookup,acl,now).code,'stale-ticket');
  snapshot([b],new Date(now-2*3600000).toISOString());
  assert.equal(applyCommand(lookup,acl,now).code,'stale-ticket');
  snapshot([b,{...b,board:'Read only',repository:'example/read-only',writeEnabled:false,tickets:[],ready:[]},{...b,board:'Public',repository:'example/public',repoStatus:{...b.repoStatus,private:false},tickets:[],ready:[]}]);
  const assignment=make(command('assign',target));
  assert.equal(applyCommand(assignment,acl,now).state,'awaiting-orchestration');
  assert.equal(applyCommand(assignment,acl,now).state,'awaiting-orchestration');
  assert.equal(fs.readdirSync(inboxRoot).filter(n=>n.startsWith('ticket-action-')).length,1);
  assert.equal(fs.readdirSync(publishQueue).length,0);
  assert.equal(applyCommand(make(command('action-status',{actionId:assignment.command.id})),acl,now).state,'awaiting-orchestration');
  assert.equal(applyCommand(make(command('assign',{...target,repository:'example/public'})),acl,now).code,'scope-denied');
  assert.equal(applyCommand(make(command('assign',{...target,repository:'example/read-only'})),acl,now).code,'scope-denied');
  assert.equal(applyCommand(make(command('assign',{...target,blobSha:'c'.repeat(40)})),acl,now).code,'stale-ticket');
  assert.throws(()=>make(command('comment',{...target,value:'api_key=abcdefghijk'})));
  const comment=make(command('comment',{...target,value:'Verification note'}));
  assert.equal(applyCommand(comment,acl,now).state,'queued');
  assert.equal(fs.readdirSync(publishQueue).length,1);
  assert.equal(applyCommand(comment,acl,now).state,'queued');
  assert.equal(fs.readdirSync(publishQueue).length,1);
  const completed={...b,tickets:[{...t,column:'Completed',status:'Done'}]};snapshot([completed]);
  assert.equal(applyCommand(make(command('assign',target)),acl,now).code,'completed-ticket');
  snapshot([b],new Date(now-2*3600000).toISOString());
  assert.equal(applyCommand(make(command('assign',target)),acl,now).code,'stale-ticket');
  snapshot([b]);
  // With an executor, a start goes straight to it: one durable request, nothing in the publication queue.
  const jobs=dir('jobs'),store=new TicketJobStore(jobs);store.initialize();
  const agents=['codex','claude-code','devin-cli-pro','devin-cli-max','antigravity','devin-cloud-pro','devin-cloud-max'];
  publishExecutorAgents(jobs,[{repository:project,agents}]);
  const live:ApplyConfig={...acl,inboxRoot:dir('live-inbox'),publishQueue:dir('live-publication'),publishResults:dir('live-published'),executorJobs:jobs};
  assert.equal(applyConfig(live).executorJobs,jobs);assert.throws(()=>applyConfig({...live,executorJobs:live.inboxRoot}));assert.throws(()=>applyConfig({...live,executorJobs:'jobs'}));
  const run=(action:string,extra:object,cfg=live)=>{const e=make(command(action,extra));return {e,r:verifyResult(applyCommand(e,cfg,now),e)}};
  assert.deepEqual(run('find-ticket',{repository:project,ticketId:'T1'}).r.agents,agents);
  for(const agent of ['auto',...agents]){
   const {e,r}=run('start',{repository:project,ticketId:'T1',agent});
   assert.equal(r.state,'with-dispatcher');assert.equal(r.code,'start-request');assert.equal(r.agent,agent);
   const saved=new TicketActionStore(live.inboxRoot).list().find(a=>a.id===e.command.id)!;
   assert.equal(saved.executor,true);assert.equal(saved.value,agent==='auto'?'orchestrator':agent);
   assert.equal(run('action-status',{actionId:e.command.id}).r.agent,agent);
   assert.equal(run('assign',{...target,value:agent}).r.state,'with-dispatcher');
  }
  assert.equal(fs.readdirSync(live.publishQueue).length,0);
  const requests=()=>fs.readdirSync(live.inboxRoot).length,before=requests();
  const refused=run('start',{repository:project,ticketId:'T1',agent:'devin-cli'}).r;
  assert.equal(refused.code,'agent-unavailable');assert.deepEqual(refused.agents,agents);
  assert.equal(run('assign',{...target,value:'other-agent'}).r.code,'agent-unavailable');
  assert.equal(run('start',{repository:project,ticketId:'T1',agent:'codex'},acl).r.code,'agent-unavailable');
  assert.equal(run('start',{repository:project,ticketId:'T2',agent:'codex'}).r.code,'not-found');
  assert.equal(run('start',{repository:'example/public',ticketId:'T1',agent:'codex'}).r.code,'scope-denied');
  for(const agent of ['','Codex','codex; id','../codex',7])assert.throws(()=>make(command('start',{repository:project,ticketId:'T1',agent})));
  assert.throws(()=>make(command('start',{repository:project,ticketId:'T1',agent:'codex',prompt:'extra'})));
  snapshot([completed]);assert.equal(run('start',{repository:project,ticketId:'T1',agent:'codex'}).r.code,'completed-ticket');
  snapshot([b],new Date(now-2*3600000).toISOString());assert.equal(run('start',{repository:project,ticketId:'T1',agent:'codex'}).r.code,'stale-ticket');
  snapshot([b]);assert.equal(requests(),before);
  // The executor also wins for a project in the direct lane.
  const lane={queue:dir('lane-queue'),results:dir('lane-results'),projects:[{name:'Example',repository:project}]};
  assert.equal(run('start',{repository:project,ticketId:'T1',agent:'codex'},{...live,directLane:lane}).r.state,'with-dispatcher');
  assert.equal(fs.readdirSync(lane.queue).length+fs.readdirSync(live.publishQueue).length,0);
  // A comment still goes through publication.
  assert.equal(run('comment',{...target,value:'Another note'}).r.state,'queued');assert.equal(fs.readdirSync(live.publishQueue).length,1);
  // Progress: fixed fields from the executor's own record, and none of the text an agent wrote.
  const started=run('start',{repository:project,ticketId:'T1',agent:'codex'}).e.command.id;
  assert.equal(run('action-status',{actionId:started}).r.job,undefined);
  const job=store.create({id:randomUUID(),source:'assignment',project:'Example',repository:project,ticketId:'T1',ticketPath,title:'Private title',requestedAgent:'codex'} as any,[started])!;
  const at=new Date(now).toISOString();
  job.provider='codex';job.question='Private question?';job.prUrl='https://github.com/'+project+'/pull/7';
  job.sessions.push({role:'implementation',provider:'codex',model:'m',sessionId:'0199-abc',state:'running',startedAt:at,lastSeenAt:at,lastMessage:'Private message'});
  store.transition(job,'implementing','Private progress');
  const progress=run('action-status',{actionId:started}),view=progress.r.job!;
  assert.deepEqual({...view,updatedAt:''},{state:'implementing',waitReason:null,retryAt:null,recommendedAgent:null,active:true,updatedAt:'',provider:'codex',hasQuestion:true,testsPassed:null,reviewApproved:null,prUrl:job.prUrl,sessions:[{role:'implementation',provider:'codex',sessionId:'0199-abc',state:'running',active:true}]});
  assert.ok(!JSON.stringify(progress.r).includes('Private'));
  assert.throws(()=>verifyResult({...progress.r,job:{...view,message:'text'}},progress.e));
  const {waitReason:w,retryAt:ra,recommendedAgent:rec,...older}=view;assert.doesNotThrow(()=>verifyResult({...progress.r,job:older},progress.e));
  assert.throws(()=>verifyResult({...progress.r,job:{...view,prUrl:'https://example.com/pull/7'}},progress.e));
  // A paused job says why and when it is tried again, in fixed words.
  job.notBefore=new Date(now+600000).toISOString();job.recommendedProvider='codex';
  store.transition(job,'paused','devin-cloud-pro is paused: The provider is reported as unavailable. codex has included usage left; assign the ticket to it to continue.');
  const paused=run('action-status',{actionId:started});
  assert.deepEqual([paused.r.job!.waitReason,paused.r.job!.retryAt,paused.r.job!.recommendedAgent],['usage-reading-unavailable',job.notBefore,'codex']);
  assert.throws(()=>verifyResult({...paused.r,job:{...paused.r.job!,waitReason:'free text'}},paused.e));
  for(const [message,reason] of [['codex is paused: 95% of the included usage is spent; the limit for new work is 90%.','usage-limit'],['codex reached its included usage limit during the session.','usage-limit'],['No approved agent has confirmed included usage. codex: The capacity reading is too old.','no-agent-with-usage'],['The change is ready for review, but no approved agent has confirmed included usage.','no-agent-with-usage'],['x is not connected to the executor for this project. No other approved agent has included usage left.','agent-not-connected'],['Waiting for T0.','waiting-for-other-work'],['fetch failed It will be tried again.','temporary-error'],['Private wording','other']])assert.equal(waitReason({state:'paused',message}),reason,message);
  assert.equal(waitReason({state:'interrupted',message:'The executor restarted during this step. It will continue from the last saved step.'}),'executor-restarted');
  assert.equal(waitReason({state:'interrupted',message:'The session failed: Private'}),'session-failed');
  assert.equal(paused.r.dispatcherRunning,false);
  fs.writeFileSync(path.join(jobs,'executor.lock'),process.pid+' '+processStart(process.pid));
  // The overview: every job in one answer, without text.
  const overview=run('jobs',{});
  assert.equal(overview.r.dispatcherRunning,process.platform==='linux');
  assert.deepEqual(overview.r.jobs!.map(j=>[j.repository,j.ticketId,j.agent,j.job.state,j.job.waitReason,j.job.sessions.length]),[[project,'T1','codex','paused','usage-reading-unavailable',1]]);
  assert.ok(!JSON.stringify(overview.r).includes('Private'));
  assert.throws(()=>verifyResult({...overview.r,jobs:[{...overview.r.jobs![0],title:'x'}]},overview.e));
  assert.equal(run('jobs',{},acl).r.code,'executor-unavailable');assert.throws(()=>make(command('jobs',{repository:project})));
  const crowd=dir('crowd'),many2=new TicketJobStore(crowd);many2.initialize();
  for(let i=0;i<30;i++){const j=many2.create({id:randomUUID(),source:'assignment',project:'Example',repository:i===29?'example/unlisted':project,ticketId:'T'+i,ticketPath:'Tickets/Backlog/T'+i+'.md',title:'Private',requestedAgent:'devin-cloud-max'} as any,[])!;j.sessions.push({...job.sessions[0],provider:'devin-cloud-max',sessionId:'s'.repeat(60)});j.prUrl='https://github.com/'+project+'/pull/'+(1000+i);many2.transition(j,i===0?'completed':'paused','x')}
  const full=run('jobs',{},{...live,executorJobs:crowd}).r;
  assert.deepEqual([full.jobs!.length,full.moreJobs,full.jobs!.some(j=>j.repository!==project||j.ticketId==='T0')],[25,4,false]);
  assert.ok(Buffer.byteLength(JSON.stringify(full))<16384,'size '+JSON.stringify(full).length);
  // Two tickets with one ID: the file name says which one.
  const twinPath='Tickets/Backlog/T1_Other.md',twinKey=ticketDetailKey(project,revision,twinPath);
  snapshot([{...b,tickets:[t,{...t,ticketPath:'Backlog/T1_Other.md',detailKey:twinKey}]}]);
  writeTicketDetail(acl.snapshotFile,{key:twinKey,repository:project,revision,ticketPath:twinPath,blobSha,markdown:'Other content'});
  const twin=run('start',{repository:project,ticketId:'T1_Other',agent:'codex'});
  assert.equal(twin.r.state,'with-dispatcher');assert.equal(new TicketActionStore(live.inboxRoot).list().find(a=>a.id===twin.e.command.id)!.ticketPath,twinPath);
  snapshot([b]);
  for(let i=0;i<6;i++)job.sessions.push({...job.sessions[0],role:'review',provider:'devin-cloud-max',sessionId:'s'.repeat(60),state:'completed'});
  job.prUrl='https://github.com/example/other/pull/7';store.save(job);
  const many=run('action-status',{actionId:started}).r;
  assert.equal(many.job!.sessions.length,4);assert.equal(many.job!.prUrl,null);assert.ok(JSON.stringify(many).length<2048);
  assert.equal(applyCommand(envelope,acl,now+2*3600000).state,'expired');
  const responses=new Map<string,Buffer>();let puts=0,reads=0;const rootTree='1'.repeat(64),responseTree='2'.repeat(64);let hidden=false;let listed:any[]=[first];
  const api:BridgeGitHub={
   async get(route){
    reads++;
    if(route==='/repos/'+repo)return {status:200,value:repoData};
    if(route.includes('/branches/'))return {status:200,value:{commit:{sha:revision+revision.slice(0,24),commit:{tree:{sha:rootTree}}}}};
    if(route.endsWith('/git/trees/'+rootTree))return {status:200,value:{sha:rootTree,truncated:false,tree:responses.size&&!hidden?[{path:'README.md',type:'blob',sha:'3'.repeat(64)},{path:'responses',type:'tree',sha:responseTree}]:[]}};
    if(route.endsWith('/git/trees/'+responseTree))return {status:200,value:{sha:responseTree,truncated:false,tree:[...responses].map(([p,raw])=>({path:p.split('/')[1],type:'blob',sha:gitBlob(raw,64)}))}};
    if(route.includes('/issues?'))return {status:200,value:listed};
    if(route.endsWith('/issues/1'))return {status:200,value:first};
    if(route.includes('/contents/responses/')){
     const p=route.split('/contents/')[1].split('?')[0];const raw=responses.get(p);
     return raw?{status:200,value:{type:'file',path:p,encoding:'base64',sha:gitBlob(raw,64),size:raw.length,content:raw.toString('base64')}}:{status:404,value:null};
    }
    throw Error('unexpected-route');
   },
   async put(route,body:any){assert.equal(route,'/repos/'+repo+'/contents/responses/'+status.id+'.json');assert.equal(body.branch,'main');assert.equal(body.sha,undefined);puts++;if(responses.has('responses/'+status.id+'.json'))return {status:422,value:null};responses.set('responses/'+status.id+'.json',Buffer.from(body.content,'base64'));return {status:201,value:{}}},
   async issueEditProof(){return proof(first)}
  };
  assert.deepEqual(await fetchOnce(config,api,now),{accepted:1,rejected:0,published:0,conflicts:0});
  assert.equal((await fetchOnce(config,api,now)).accepted,0);
  const fromDisk=verifyEnvelope(parseJson(fs.readFileSync(path.join(spoolDir,status.id+'.json')),16384),status.id);
  const response=applyCommand(fromDisk,acl,now);
  assert.throws(()=>verifyResult({...response,privateData:'secret'},fromDisk));
  assert.equal(immutableWrite(resultDir,status.id+'.json',response),true);
  assert.equal(immutableWrite(resultDir,status.id+'.json',{...response,ready:999}),false);
  assert.equal((await fetchOnce(config,api,now)).published,1);assert.equal(puts,1);
  reads=0;for(let i=0;i<30;i++)responses.set('responses/'+randomUUID()+'.json',Buffer.from('{}'));
  assert.deepEqual(await fetchOnce(config,api,now),{accepted:0,rejected:0,published:0,conflicts:0});assert.equal(puts,1);
  assert.equal(reads,5); // However many responses there are.
  // A response published after the listing was read is never overwritten.
  hidden=true;assert.deepEqual(await fetchOnce(config,api,now),{accepted:0,rejected:0,published:0,conflicts:0});assert.equal(puts,2);hidden=false;
  responses.set('responses/'+status.id+'.json',Buffer.from('different'));
  assert.equal((await fetchOnce(config,api,now)).conflicts,1);assert.equal(puts,2);
  const duplicate=command('status'),duplicateA=issue(duplicate,2),duplicateB=issue(duplicate,3);
  listed=[duplicateA,duplicateB];
  assert.equal((await fetchOnce(config,api,now)).rejected,2);
  assert.equal(fs.existsSync(path.join(spoolDir,duplicate.id+'.json')),false);
  console.log('Control bridge synthetic tests passed: identity, immutable owner issues, strict schema/TTL, private scope, stale blob, exact ticket discovery, idempotency, no-overwrite publication, duplicate rejection.');
 }finally{const actual=fs.realpathSync(root);if(path.dirname(actual)!==parent||!path.basename(actual).startsWith('bridge-tests-'))throw Error('test-cleanup-scope');fs.rmSync(actual,{recursive:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1});
