import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { spawn, ChildProcess } from 'child_process';
import { readScopePlans, safeScopeSourcePath } from './scopePlanVisibility';
import { ticketDetailKey } from './ticketDetails';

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
class FakeNode{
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
 assert.equal(nodes.scopeList.children.length,4);assert.equal(nodes.scopeStats.children.length,4);
 const descendants=(n:any):any[]=>[n,...(n.childNodes||[]).flatMap(descendants)];
 const text=descendants(nodes.scopeList).map(n=>n?.textContent||'').join(' ');
 assert.ok(text.includes('not assigned'));assert.ok(text.includes('src/feature.ts'));assert.ok(!text.includes('PRIVATE-MODEL'));
 assert.equal(nodes.error.textContent,'');
}
async function main(){
 if(process.platform!=='win32'&&process.getuid?.()!==0){console.log('Scope dashboard integration requires root to create protected receipt fixture (not run).');return;}
 const parent=fs.realpathSync(process.cwd()),root=fs.mkdtempSync(path.join(parent,'scope-dashboard-test-'));
 let child:ChildProcess|undefined;
 try{
  const scope=path.join(root,'scope');fs.mkdirSync(scope,{mode:0o750});
  const now=new Date().toISOString(),checkedAt=new Date(Date.parse(now)-3600000).toISOString();
  const project='Synthetic demo',repository='example/private',revision='c'.repeat(40),blobSha='b'.repeat(40);
  const mk=(i:number,extra:object={})=>{const ticketPath='Backlog/Ready/ticket-'+i+'.md';return {id:'DEMO-'+i,title:'Demo ticket '+i,column:'Backlog',status:'Backlog',priority:'Normal',summary:'Synthetic fixture',ticketPath,detailKey:ticketDetailKey(repository,revision,'Tickets/'+ticketPath),blobSha,assignee:null,...extra}};
  const tickets=Array.from({length:11},(_,i)=>mk(i+1,i===5?{assignee:'devin-cli'}:i===6?{status:'Completed'}:{}));
  const ready=tickets.filter(t=>t.id!=='DEMO-8').map(t=>({id:t.id,title:t.title,priority:t.priority,ticketPath:t.ticketPath}));
  const board={board:project,mode:'tickets',writeEnabled:true,repoStatus:{private:true,defaultBranch:'main',pushedAt:null,openPrs:[],openPrsAvailable:true},columns:{Backlog:tickets.length},repository,ticketRoot:'Tickets',revision,tickets,ready,blocked:[{id:'DEMO-9',reason:'Synthetic blocker'}],completedCount:0,source:'snapshot',asOf:now};
  const snapshotFile=path.join(root,'snapshot.json');fs.writeFileSync(snapshotFile,JSON.stringify({schemaVersion:1,asOf:now,boards:[board]}));
  const hidden='PRIVATE-MODEL-REASON-NOT-EXPOSED';
  const write=(dir:string,name:string,value:unknown)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(value),{mode:0o640});
  const receipt=(i:number,state:string,extra:object={})=>({schemaVersion:1,detailKey:tickets[i-1].detailKey,repository,project,ticketId:tickets[i-1].id,revision,blobSha,state,checkedAt,reason:hidden,modelOutput:hidden,sourceMarkdown:hidden,...extra});
  const valid={selectedPath:'src/feature.ts',planningSessionId:'planner-123',reviewSessionId:'reviewer-456'};
  const put=(i:number,state:string,extra:object={})=>write(scope,'scope-plan-'+tickets[i-1].detailKey+'.json',receipt(i,state,extra));
  put(1,'scope-ready',valid);put(2,'split',{selectedPath:'private/secret.ts',reason:hidden});put(3,'deferred');put(4,'blocked');
  put(5,'scope-ready',{...valid,revision:'d'.repeat(40)});put(6,'scope-ready',valid);put(7,'scope-ready',valid);put(8,'scope-ready',valid);put(9,'scope-ready',valid);
  put(10,'scope-ready',{...valid,selectedPath:'../../sensitive.ts'});put(11,'scope-ready',{...valid,reviewSessionId:valid.planningSessionId});
  for(const unsafe of ['../foo.ts','/root/foo.ts','C:\\foo.ts','https://foo/bar.ts','src/.hidden.ts','src/nested/../a.ts','src/token.ts','src/passwords.ts','src/feature.md','src/feature.ts/','src/feature','src/nul.ts','src/file.ts?x=1'])assert.equal(safeScopeSourcePath(unsafe),false,unsafe);
  assert.equal(safeScopeSourcePath('src/feature.ts'),true);assert.equal(safeScopeSourcePath('Game Scripts/movement.gd'),true);
  const direct=readScopePlans(scope,[board]);
  assert.equal(direct.available,true);assert.equal(direct.staleRecords,5);assert.equal(direct.invalidRecords,2);assert.deepEqual(direct.counts,{'scope-ready':1,split:1,deferred:1,blocked:1});
  assert.equal(direct.rows.find(r=>r.state==='scope-ready')?.selectedPath,valid.selectedPath);assert.equal(direct.rows.find(r=>r.state==='split')?.selectedPath,undefined);
  assert.ok(!JSON.stringify(direct).includes(hidden));assert.ok(!JSON.stringify(direct).includes('reviewer-456'));assert.ok(!JSON.stringify(direct).includes('secret.ts'));assert.ok(!JSON.stringify(direct).includes('Backlog/Ready/'));
  const readOnly={...board,writeEnabled:false};assert.equal(readScopePlans(scope,[readOnly]).rows.length,0);
  const publicBoard={...board,repoStatus:{...board.repoStatus,private:false}};assert.equal(readScopePlans(scope,[publicBoard]).rows.length,0);
  assert.equal(readScopePlans(scope,[board,{...board}]).rows.length,0);
  assert.equal(readScopePlans(scope,[],[scope]).available,false);
  assert.equal(readScopePlans(path.join(root,'missing'),[board]).available,false);
  assert.equal(readScopePlans(undefined,[board]).configured,false);
  child=spawn(process.execPath,[path.join(parent,'dist','cli.js'),'dashboard','--port','0','--no-local-boards','--snapshot',snapshotFile,'--scope-plans',scope],{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const port=await waitForPort(child),base='http://127.0.0.1:'+port;
  const resp=await fetch(base+'/api/overview');assert.equal(resp.status,200);const payload:any=await resp.json();assert.deepEqual(payload.scopePlans.counts,direct.counts);assert.ok(!JSON.stringify(payload.scopePlans).includes(hidden));
  const html=await (await fetch(base+'/')).text(),script=await (await fetch(base+'/app.js')).text();assert.ok(html.includes('Scope suggestions'));new vm.Script(script);
  const ids=new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m=>m[1]));
  for(const m of script.matchAll(/(?:byId|set|showError)\('([^']+)'/g))assert.ok(ids.has(m[1]),'Missing DOM ID '+m[1]);
  await smokeRender(html,script,{...payload,warning:undefined});
  assert.equal((await fetch(base+'/api/overview',{method:'POST'})).status,405);assert.equal((await fetch(base+'/api/scope-plans',{method:'POST'})).status,405);
  console.log('Scope dashboard tests passed through real loopback CLI HTTP entry point, exact Ready/unassigned identity, strict source path and synthetic DOM smoke render.');
 }finally{
  if(child&&!child.killed){child.kill();await new Promise<void>(resolve=>{if(child!.exitCode!==null)resolve();else child!.once('exit',()=>resolve())})}
  const actual=fs.realpathSync(root);if(path.dirname(actual)!==parent||!path.basename(actual).startsWith('scope-dashboard-test-'))throw Error('test-cleanup-scope');fs.rmSync(actual,{recursive:true});
 }
}
main().catch(e=>{console.error(e);process.exitCode=1});
