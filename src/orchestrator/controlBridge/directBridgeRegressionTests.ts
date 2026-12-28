import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { digest, immutableWrite, parseJson, validateCommand, verifyResult, VerifiedCommand } from './controlBridge';
import { applyCommand, applyOnce, ApplyConfig } from './controlBridgeApply';
import { TicketActionStore } from '../dashboard/ticketActions';
import { TicketPublishQueue } from '../dashboard/ticketPublisher';
import { ticketDetailKey, writeTicketDetail } from '../dashboard/ticketDetails';

async function main(){
 if(process.platform!=='win32'&&process.getuid?.()!==0){console.log('Direct reconciliation receipt fixture needs root-owned directories (not run).');return}
 const parent=fs.realpathSync(process.cwd()),root=fs.mkdtempSync(path.join(parent,'direct-bridge-regressions-'));
 try{
  const owner=process.getuid?.()??0,now=Date.now(),created=new Date(now).toISOString(),expires=new Date(now+3600000).toISOString();
  const project='Synthetic demo',repository='example/private',revision='a'.repeat(40),blobSha='b'.repeat(40),ticketPath='Tickets/Backlog/Test.md',key=ticketDetailKey(repository,revision,ticketPath);
  const t={id:'TEST-1',title:'Synthetic task',column:'Backlog',status:'Backlog',priority:'Normal',summary:'Synthetic fixture',ticketPath:'Backlog/Test.md',detailKey:key,blobSha};
  const b={board:project,mode:'tickets',writeEnabled:true,repoStatus:{private:true,defaultBranch:'main',pushedAt:null,openPrs:[],openPrsAvailable:true},columns:{Backlog:1},repository,ticketRoot:'Tickets',revision,tickets:[t],ready:[],blocked:[],completedCount:0};
  const snapshotFile=path.join(root,'snapshot.json');fs.writeFileSync(snapshotFile,JSON.stringify({schemaVersion:1,asOf:created,boards:[b]}),{mode:0o640});
  const detail={key,repository,revision,ticketPath,blobSha,markdown:'Synthetic content only'};writeTicketDetail(snapshotFile,detail);
  const makeDir=(prefix:string,name:string)=>{const dir=path.join(root,prefix+'-'+name);fs.mkdirSync(dir,{mode:0o750});return dir};
  const config=(prefix:string):ApplyConfig=>({spoolDir:makeDir(prefix,'spool'),resultDir:makeDir(prefix,'responses'),spoolOwnerUid:owner,actorIds:[123],repositories:[repository],snapshotFile,inboxRoot:makeDir(prefix,'inbox'),publishQueue:makeDir(prefix,'legacy-queue'),publishResults:makeDir(prefix,'legacy-results'),maxSnapshotAgeMinutes:60,directLane:{queue:makeDir(prefix,'direct-queue'),results:makeDir(prefix,'direct-results'),projects:[{name:project,repository}]}});
  const cmd=(action:string,extra:object={},id=randomUUID())=>({version:1,id,action,createdAt:created,expiresAt:expires,...extra});
  const envelope=(raw:any,issueNumber:number):VerifiedCommand=>({version:1,issueNumber,issueId:1000+issueNumber,actorId:123,commandDigest:digest(Buffer.from(JSON.stringify(raw))),command:validateCommand(raw,raw.id,now)});
  const fixture=config('direct'),lane=fixture.directLane!,store=new TicketActionStore(fixture.inboxRoot,new TicketPublishQueue(fixture.publishQueue,fixture.publishResults),lane);
  const target={repository,detailKey:key,blobSha};
  const malformed=store.request('comment',project,t.title,detail,{requestId:randomUUID(),value:'Existing unrelated review note'},now-10);
  fs.writeFileSync(path.join(lane.results,'direct-result-'+malformed.id+'.json'),'{corrupt',{mode:0o640});
  const validComment=envelope(cmd('comment',{...target,value:'Specific rework feedback'}),1);
  const ack=applyCommand(validComment,fixture,now,now);
  assert.equal(ack.state,'direct-queued');assert.equal(verifyResult(ack,validComment).state,'direct-queued');
  assert.equal(store.status(malformed.id)?.state,'blocked');assert.equal(store.status(validComment.command.id)?.state,'direct-queued');
  assert.equal(store.all().length,2);
  const job=JSON.parse(fs.readFileSync(path.join(lane.queue,'publish-'+validComment.command.id+'.json'),'utf8'));
  assert.equal(job.mutation.value,'Specific rework feedback');assert.equal(job.mutation.blobSha,blobSha);
  const auto=envelope(cmd('assign',{...target,value:'auto'}),2);
  const waiting=applyCommand(auto,fixture,now,now+1);
  assert.equal(waiting.state,'waiting-for-predecessor');assert.equal(verifyResult(waiting,auto).state,'waiting-for-predecessor');
  assert.equal(store.status(auto.command.id)?.predecessorId,validComment.command.id);
  assert.ok(store.status(auto.command.id)?.waitingReason?.includes('earlier feedback'));
  const checkAuto=envelope(cmd('action-status',{actionId:auto.command.id}),3);
  assert.equal(applyCommand(checkAuto,fixture,now).state,'waiting-for-predecessor');
  const committed={id:validComment.command.id,state:'committed',repository,ticketPath,requestedBlobSha:blobSha,beforeBlobSha:blobSha,afterBlobSha:'c'.repeat(40),baseSha:'d'.repeat(40),commitSha:'e'.repeat(40),checkedAt:new Date(now+2).toISOString()};
  fs.writeFileSync(path.join(lane.results,'direct-result-'+validComment.command.id+'.json'),JSON.stringify(committed),{mode:0o640});
  assert.equal(store.status(auto.command.id)?.state,'waiting-for-predecessor');assert.ok(store.status(auto.command.id)?.waitingReason?.includes('committed'));
  const movedPath='Tickets/Assistance Required/Test.md';
  fs.writeFileSync(path.join(lane.results,'reconciled-'+auto.command.id+'.json'),JSON.stringify({id:auto.command.id,repository,ticketPath,requestedBlobSha:blobSha,targetPath:movedPath,targetBlobSha:'f'.repeat(40),commitSha:'1'.repeat(40),checkedAt:new Date(now+3).toISOString(),message:'Owner-authorized reconciliation only',agent:'devin-cloud'}),{mode:0o640});
  const reconciled=applyCommand(checkAuto,fixture,now);
  assert.equal(reconciled.state,'reconciled');assert.equal(reconciled.agent,'devin-cloud');
  assert.equal(store.forTicket(repository,movedPath).find(a=>a.id===auto.command.id)?.state,'reconciled');
  assert.equal(store.status(auto.command.id)?.publicationLane,'reconciliation');
  assert.equal(store.status(auto.command.id)?.directReceipt,undefined);
  const collision=envelope(cmd('comment',{...target,value:'Different feedback'}),4);
  fs.writeFileSync(path.join(lane.queue,'publish-'+collision.command.id+'.json'),JSON.stringify({id:collision.command.id,project,repository,title:'Existing orphan',markdown:'',requestedAt:created,mutation:{kind:'comment',ticketPath,blobSha,value:'Unrelated'}}),{mode:0o640});
  assert.equal(applyCommand(collision,fixture,now,now+4).state,'rejected');assert.equal(store.status(collision.command.id),undefined);
  // Reverse lexical UUID order: later Auto must not overtake earlier owner feedback.
  // The actual apply worker intentionally refuses running under the spool-owner UID;
  // this isolated Windows fixture exercises the complete batch path without changing OS identities.
  if(process.platform==='win32'){
   const ordered=config('ordered'),commentId='ffffffff-ffff-4fff-8fff-ffffffffffff',autoId='00000000-0000-4000-8000-000000000001';
   const first=envelope(cmd('comment',{...target,value:'Earlier owner feedback'},commentId),100),second=envelope(cmd('assign',{...target,value:'auto'},autoId),101);
   immutableWrite(ordered.spoolDir,second.command.id+'.json',second);immutableWrite(ordered.spoolDir,first.command.id+'.json',first);
   assert.deepEqual(applyOnce(ordered,now),{processed:2,skipped:0,rejected:0});
   const orderedStore=new TicketActionStore(ordered.inboxRoot,new TicketPublishQueue(ordered.publishQueue,ordered.publishResults),ordered.directLane);
   const one=orderedStore.status(commentId)!,two=orderedStore.status(autoId)!;
   assert.ok(one.requestedAt<two.requestedAt);assert.equal(two.predecessorId,commentId);
   assert.equal(verifyResult(parseJson(fs.readFileSync(path.join(ordered.resultDir,autoId+'.json')),2048),second).state,'waiting-for-predecessor');
  }
  console.log('Direct bridge regressions passed: exact queued acknowledgement despite corrupt unrelated receipt, predecessor wait, reconciliation agent and target, queue collision, ordered owner commands.');
 }finally{const actual=fs.realpathSync(root);if(path.dirname(actual)!==parent||!path.basename(actual).startsWith('direct-bridge-regressions-'))throw Error('test-cleanup-scope');fs.rmSync(actual,{recursive:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1});
