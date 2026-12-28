import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {createHash,randomUUID} from 'crypto';
import {processDirectTicketActions,readDirectTicketResult,DirectTicketConfig} from '../src/orchestrator/dashboard/directTicketActions';
import {GitHubRequest} from '../src/orchestrator/dashboard/ticketPublisher';

const digest=(s:string)=>createHash('sha1').update(s).digest('hex');
const blob=(s:string)=>digest('blob '+Buffer.byteLength(s)+'\0'+s);
const ticket='Tickets/Ready/T-1.md',repo='example/private',workflow='.github/workflows/test.yml';
const original='# T-1 - Example\n\n| Field | Value |\n|---|---|\n| **Status** | Ready |\n| **Assignee** | - |\n';
function fixture(){
 const root=path.resolve('scratch/direct-tests-'+randomUUID());fs.mkdirSync(root,{recursive:true});
 const dirs=['inbox','queue','publish-results','direct-results'].map(d=>{const p=path.join(root,d);fs.mkdirSync(p);return p});
 const workflowSha=digest('workflow');const cfg:DirectTicketConfig={inboxRoot:dirs[0],publishQueue:dirs[1],publishResults:dirs[2],results:dirs[3],projects:[{name:'Private',repository:repo,repositoryId:123,defaultBranch:'main',credentialFile:'not-used',writeEnabled:true,workflowInventory:[{path:workflow,sha:workflowSha}]}]};
 const blobs=new Map([[blob(original),original]]);type Entry={path:string;type:string;mode:string;sha:string};const baseEntries:Entry[]=[{path:workflow,type:'blob',mode:'100644',sha:workflowSha},{path:'src/main.ts',type:'blob',mode:'100644',sha:digest('code')},{path:ticket,type:'blob',mode:'100644',sha:blob(original)}];
 const trees=new Map([[digest('tree'),baseEntries]]);type Commit={sha:string;tree:{sha:string};parents:{sha:string}[]};const initial=digest('base');const commits=new Map<string,Commit>([[initial,{sha:initial,tree:{sha:digest('tree')},parents:[]}]]);let head=initial,updates=0,creates=0;let race=false,tamper=false,published=false,advance=false,failCompare=false;
 const request:GitHubRequest=async(_repo,_token,m,s,b:any)=>{
  if(m==='GET'&&s==='')return {id:123,full_name:repo,private:true,default_branch:'main'};
  if(m==='GET'&&s.startsWith('/pulls?'))return published?[{number:42}]:[];
  if(m==='GET'&&s==='/git/ref/heads/main')return {object:{type:'commit',sha:head}};
  if(m==='GET'&&s.startsWith('/compare/')){if(failCompare){failCompare=false;throw new Error('Transient read failure');}const [from,to]=s.slice(9).split('...');let current=to,steps=0;while(current!==from&&commits.get(current)?.parents.length===1){current=commits.get(current)!.parents[0].sha;steps++;}return current===from&&steps>0?{status:'ahead',base_commit:{sha:from},merge_base_commit:{sha:from},ahead_by:steps}:{status:'diverged'};}
  if(m==='GET'&&s.startsWith('/git/commits/'))return commits.get(s.split('/').pop()!);
  if(m==='GET'&&s.startsWith('/git/trees/'))return {truncated:false,tree:trees.get(s.split('/').pop()!.split('?')[0])};
  if(m==='GET'&&s.startsWith('/contents/')){const ref=s.split('?ref=')[1];const p=decodeURIComponent(s.split('?')[0].slice('/contents/'.length));const commit=commits.get(ref)!;const e=trees.get(commit.tree.sha)!.find(x=>x.path===p)!;const text=blobs.get(e.sha)!;return {type:'file',sha:e.sha,encoding:'base64',content:Buffer.from(text).toString('base64')};}
  if(m==='POST'&&s==='/git/blobs'){const text=Buffer.from(b.content,'base64').toString('utf8');const sha=blob(text);blobs.set(sha,text);creates++;return {sha};}
  if(m==='POST'&&s==='/git/trees'){assert.strictEqual(b.tree.length,1);assert.strictEqual(b.tree[0].path,ticket);const next=trees.get(b.base_tree)!.map(e=>e.path===ticket?{...e,sha:b.tree[0].sha}:tamper&&e.path==='src/main.ts'?{...e,sha:digest('bad')}:e);const sha=digest(JSON.stringify(next));trees.set(sha,next);return {sha};}
  if(m==='POST'&&s==='/git/commits'){const sha=digest(JSON.stringify(b));const c={sha,parents:b.parents.map((sha:string)=>({sha})),tree:{sha:b.tree}};commits.set(sha,c);if(race)head=digest('race');return c;}
  if(m==='PATCH'&&s==='/git/refs/heads/main'){assert.strictEqual(b.force,false);assert.strictEqual(commits.get(b.sha)!.parents[0].sha,head);head=b.sha;updates++;if(advance){const descendant=digest('descendant-'+head);commits.set(descendant,{sha:descendant,tree:commits.get(head)!.tree,parents:[{sha:head}]});head=descendant;}return {object:{sha:b.sha}};}
  throw new Error('Unexpected mocked API '+m+' '+s);
 };
 function action(kind:'comment'|'assign',value:string,requestedAt='2026-01-01T10:00:00Z',blobSha=blob(original)){const id=randomUUID();const a={id,project:'Private',repository:repo,ticketPath:ticket,kind,value,requestedAt,blobSha};fs.writeFileSync(path.join(cfg.inboxRoot,'ticket-action-'+id+'.json'),JSON.stringify(a));fs.writeFileSync(path.join(cfg.publishQueue,'publish-'+id+'.json'),JSON.stringify({id,project:a.project,repository:repo,title:'Example',markdown:'',requestedAt,mutation:{kind,value,blobSha,ticketPath:ticket}}));return id;}
 return {cfg,action,run:()=>processDirectTicketActions(cfg,request,()=> 'mock'),result:(id:string)=>readDirectTicketResult(cfg.results,id),current:()=>blobs.get(trees.get(commits.get(head)!.tree.sha)!.find(e=>e.path===ticket)!.sha),count:()=>({updates,creates}),race:()=>race=true,tamper:()=>tamper=true,published:()=>published=true,advance:()=>advance=true,crash:()=>{advance=true;failCompare=true;}};
}
async function main(){
 const positive=fixture();const comment=positive.action('comment','Owner request');const assign=positive.action('assign','devin-cli','2026-01-01T10:00:01Z');assert.deepStrictEqual(await positive.run(),{considered:2,committed:2,blocked:0,deferred:0});assert.strictEqual(positive.result(comment)?.state,'committed');assert.strictEqual(positive.result(assign)?.beforeBlobSha,positive.result(comment)?.afterBlobSha);assert.match(positive.current()!,/Owner request/);assert.match(positive.current()!,/\| \*\*Assignee\*\* \| devin-cli \|/);await positive.run();assert.deepStrictEqual(positive.count(),{updates:2,creates:2});
 const stale=fixture();const sid=stale.action('assign','devin-cli',undefined,digest('stale'));assert.strictEqual((await stale.run()).blocked,1);assert.match(stale.result(sid)!.message!,/changed after request/);assert.deepStrictEqual(stale.count(),{updates:0,creates:0});
 const workflowChange=fixture();workflowChange.cfg.projects[0].workflowInventory=[];const wid=workflowChange.action('comment','test');assert.strictEqual((await workflowChange.run()).blocked,1);assert.match(workflowChange.result(wid)!.message!,/workflow inventory/);assert.deepStrictEqual(workflowChange.count(),{updates:0,creates:0});
 const conflict=fixture();conflict.race();const cid=conflict.action('comment','test');assert.strictEqual((await conflict.run()).blocked,1);assert.match(conflict.result(cid)!.message!,/ref moved/);assert.strictEqual(conflict.count().updates,0);
 const code=fixture();code.tamper();const tid=code.action('comment','test');assert.strictEqual((await code.run()).blocked,1);assert.match(code.result(tid)!.message!,/outside exactly/);assert.strictEqual(code.count().updates,0);
 const prior=fixture();prior.published();const pid=prior.action('comment','test');assert.strictEqual((await prior.run()).blocked,1);assert.match(prior.result(pid)!.message!,/Existing PR/);assert.deepStrictEqual(prior.count(),{updates:0,creates:0});
 const identity=fixture();identity.cfg.projects[0].repositoryId=999;const iid=identity.action('comment','test');assert.strictEqual((await identity.run()).blocked,1);assert.match(identity.result(iid)!.message!,/identity/);assert.deepStrictEqual(identity.count(),{updates:0,creates:0});
 const descendant=fixture();descendant.advance();const did=descendant.action('comment','test');assert.strictEqual((await descendant.run()).committed,1);assert.strictEqual(descendant.result(did)?.state,'committed');assert.deepStrictEqual(descendant.count(),{updates:1,creates:1});
 const recovery=fixture();recovery.crash();const rid=recovery.action('comment','test');assert.strictEqual((await recovery.run()).deferred,1);assert.strictEqual(recovery.result(rid),undefined);assert.strictEqual((await recovery.run()).committed,1);assert.strictEqual(recovery.result(rid)?.state,'committed');assert.deepStrictEqual(recovery.count(),{updates:1,creates:1});
 console.log('Direct ticket worker: 9 deterministic mocked scenarios passed');
}
main().catch(e=>{console.error(e);process.exitCode=1});
