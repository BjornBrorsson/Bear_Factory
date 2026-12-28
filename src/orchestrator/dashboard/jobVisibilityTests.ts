import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { spawn, ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { readExecutionJobs } from './jobVisibility';

function waitForPort(child:ChildProcess):Promise<number>{
 return new Promise((resolve,reject)=>{
  let text='',settled=false;
  const timer=setTimeout(()=>{if(!settled){settled=true;reject(Error('Dashboard CLI did not start'));}},15000);
  child.stdout?.on('data',chunk=>{
   text+=chunk.toString();const m=text.match(/Factory dashboard listening locally on http:\/\/127\.0\.0\.1:(\d+)/);
   if(m&&!settled){settled=true;clearTimeout(timer);resolve(Number(m[1]))}
  });
  child.once('error',e=>{if(!settled){settled=true;clearTimeout(timer);reject(e)}});
  child.once('exit',code=>{if(!settled){settled=true;clearTimeout(timer);reject(Error('Dashboard exited '+code))}});
 });
}
class FakeNode {
 tagName:string;id:string;childNodes:any[]=[];children:any[]=this.childNodes;options:any[]=[];value='';textContent='';checked=false;hidden=false;disabled=false;dataset:any={};classList={toggle(){}};
 constructor(tag='div',id=''){this.tagName=tag.toUpperCase();this.id=id}
 append(...nodes:any[]){this.childNodes.push(...nodes);if(this.tagName==='SELECT')this.options=this.childNodes}
 replaceChildren(...nodes:any[]){this.childNodes=nodes;this.children=nodes;if(this.tagName==='SELECT')this.options=nodes}
 addEventListener(){} setAttribute(){} removeAttribute(){} focus(){} getAttribute(){return '#jobs'}
 set selectedIndex(n:number){this.value=this.options[n]?.value||''}
}
async function smokeRender(html:string,script:string,overview:any){
 const nodes:Record<string,FakeNode>={};
 for(const m of html.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"[^>]*>/g))nodes[m[2]]=new FakeNode(m[1],m[2]);
 const document={hidden:false,title:'',getElementById:(id:string)=>nodes[id],createElement:(tag:string)=>new FakeNode(tag),createTextNode:(s:string)=>s,querySelectorAll:()=>[],addEventListener(){}};
 const box:any={document,window:{addEventListener(){},scrollTo(){}},location:{hash:'#jobs'},history:{replaceState(){}},Option:function(label:string,value:string){return {textContent:label,value}},fetch:async()=>({ok:true,status:200,text:async()=>JSON.stringify(overview)}),setInterval(){},console};
 new vm.Script(script).runInNewContext(box);
 await new Promise(resolve=>setTimeout(resolve,30));
 assert.equal(nodes.pageTitle.textContent,'Execution jobs');
 assert.equal(nodes.jobList.children.length,5);
 assert.equal(nodes.jobStats.children.length,4);
 assert.equal(nodes.error.textContent,''); // CLI reports daemon offline through the existing warning banner; reset below if needed.
}
async function main(){
 const parent=fs.realpathSync(process.cwd()),root=fs.mkdtempSync(path.join(parent,'jobs-dashboard-test-'));
 let child:ChildProcess|undefined;
 try{
  const jobs=path.join(root,'jobs'),results=path.join(root,'results');fs.mkdirSync(jobs,{mode:0o750});fs.mkdirSync(results,{mode:0o750});
  const now=new Date().toISOString();
  const project='Synthetic demo',repository='example/private',ticketId='DEMO-1',ticketPath='Tickets/Backlog/demo.md',detailKey='a'.repeat(64),blobSha='b'.repeat(40);
  const t={id:ticketId,title:'Demo ticket',column:'Backlog',status:'Backlog',priority:'Normal',summary:'Synthetic fixture',ticketPath:'Backlog/demo.md',detailKey,blobSha};
  const board={board:project,mode:'tickets',writeEnabled:true,repoStatus:{private:true,defaultBranch:'main',pushedAt:null,openPrs:[],openPrsAvailable:true},columns:{Backlog:1},repository,ticketRoot:'Tickets',revision:'c'.repeat(40),tickets:[t],ready:[],blocked:[],completedCount:0,source:'snapshot',asOf:now};
  const snapshotFile=path.join(root,'snapshot.json');fs.writeFileSync(snapshotFile,JSON.stringify({schemaVersion:1,asOf:now,boards:[board]}));
  const queued=randomUUID(),deferred=randomUUID(),blocked=randomUUID(),candidate=randomUUID(),invalidProof=randomUUID(),invalid=randomUUID(),orphan=randomUUID();
  const hide='PRIVATE-SOURCE-MUST-NOT-LEAK-xyz';
  const write=(dir:string,name:string,value:unknown)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(value),{mode:0o640});
  function job(id:string){return {schemaVersion:1,id,actionId:id,state:'queued',project,repository,ticketPath,ticketId,provider:'devin-cli',model:'swe-2-1-medium',requiresLiveFreeEntitlement:true,createdAt:now,sourceMarkdown:hide,objective:hide,acceptanceCriteria:[hide],title:hide,assignment:{reviewSessionId:hide}}}
  for(const id of [queued,blocked,candidate,invalidProof])write(jobs,'job-'+id+'.json',job(id));
  write(jobs,'job-'+invalid+'.json',{...job(invalid),state:'unknown'});
  for(const id of [queued,deferred,invalid])write(jobs,'deferred-'+id+'.json',{schemaVersion:1,id,state:'deferred',reason:hide,checkedAt:now});
  const outcome=(id:string,state:string,extra:object={})=>({schemaVersion:1,id,state,message:hide,checkedAt:now,...extra});
  write(results,'code-result-'+blocked+'.json',outcome(blocked,'blocked'));
  write(results,'code-result-'+candidate+'.json',outcome(candidate,'candidate-ready',{implementationSessionId:'implementation-123',reviewSessionId:'review-456'}));
  write(results,'code-result-'+invalidProof+'.json',outcome(invalidProof,'candidate-ready',{implementationSessionId:'same',reviewSessionId:'same'}));
  write(results,'code-result-'+orphan+'.json',outcome(orphan,'blocked'));
  const actions=[{id:deferred,kind:'assign' as const,project,repository,ticketPath}];
  const direct=readExecutionJobs(jobs,results,[board],actions);
  assert.equal(direct.available,true);assert.equal(direct.runnerResultsAvailable,true);
  assert.deepEqual(direct.counts,{queued:2,deferred:1,blocked:1,'candidate-ready':1});
  assert.equal(direct.invalidRecords,3);
  assert.equal(direct.rows.find(r=>r.id===deferred)?.ticketId,ticketId);
  assert.equal(direct.rows.find(r=>r.id===blocked)?.severity,'bad');
  assert.equal(direct.rows.find(r=>r.id===candidate)?.severity,'good');
  assert.equal(direct.rows.find(r=>r.id===candidate)?.status,'candidate-ready');
  assert.equal(direct.rows.find(r=>r.id===queued)?.status,'queued');
  assert.equal(direct.rows.some(r=>r.id===invalid),false);
  assert.ok(!JSON.stringify(direct).includes(hide));assert.ok(!JSON.stringify(direct).includes('review-456'));assert.ok(!JSON.stringify(direct).includes('Backlog/demo.md'));
  assert.equal(readExecutionJobs(undefined).configured,false);
  assert.equal(readExecutionJobs(path.join(root,'missing')).available,false);
  assert.equal(readExecutionJobs(jobs,path.join(root,'missing')).runnerResultsAvailable,false);
  child=spawn(process.execPath,[path.join(parent,'dist','cli.js'),'dashboard','--port','0','--no-local-boards','--snapshot',snapshotFile,'--jobs',jobs,'--code-results',results],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const port=await waitForPort(child),base='http://127.0.0.1:'+port;
  const resp=await fetch(base+'/api/overview');assert.equal(resp.status,200);const payload:any=await resp.json();
  assert.deepEqual(payload.executionJobs.counts,direct.counts);assert.equal(payload.executionJobs.rows.find((row:any)=>row.id===candidate).status,'candidate-ready');
  assert.ok(!JSON.stringify(payload.executionJobs).includes(hide));assert.ok(!JSON.stringify(payload.executionJobs).includes('sourceMarkdown'));assert.ok(!JSON.stringify(payload.executionJobs).includes('objective'));
  const h=await (await fetch(base+'/')).text(),script=await (await fetch(base+'/app.js')).text();
  assert.ok(h.includes('Execution jobs'));assert.ok(h.includes('id="jobList"'));new vm.Script(script);
  const ids=new Set([...h.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]));
  for(const m of script.matchAll(/(?:byId|set|showError)\('([^']+)'/g))assert.ok(ids.has(m[1]),'Missing DOM ID '+m[1]);
  await smokeRender(h,script,{...payload,warning:undefined});
  assert.equal((await fetch(base+'/api/overview',{method:'POST'})).status,405);
  assert.equal((await fetch(base+'/api/jobs',{method:'POST'})).status,405);
  console.log('Job dashboard tests passed through real loopback CLI HTTP entry point, safe projections and synthetic DOM smoke render.');
 }finally{
  if(child&&!child.killed){child.kill();await new Promise<void>(resolve=>{if(child!.exitCode!==null)resolve();else child!.once('exit',()=>resolve())})}
  const actual=fs.realpathSync(root);if(path.dirname(actual)!==parent||!path.basename(actual).startsWith('jobs-dashboard-test-'))throw Error('test-cleanup-scope');fs.rmSync(actual,{recursive:true});
 }
}
main().catch(e=>{console.error(e);process.exitCode=1});
