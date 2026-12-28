import * as assert from 'assert';
import * as vm from 'vm';
import { randomUUID } from 'crypto';
import { dashboardHtml, dashboardJs } from './dashboardAssets';
class FakeNode{
 tagName:string;id:string;childNodes:any[]=[];children:any[]=this.childNodes;options:any[]=[];value='';textContent='';checked=false;hidden=false;disabled=false;open=false;dataset:any={};classList={toggle(){}};
 attributes:Record<string,string>={};listeners:Record<string,Array<(e:any)=>unknown>>={};
 constructor(tag='div',id=''){this.tagName=tag.toUpperCase();this.id=id}
 append(...nodes:any[]){this.childNodes.push(...nodes);if(this.tagName==='SELECT')this.options=this.childNodes}
 replaceChildren(...nodes:any[]){this.childNodes=nodes;this.children=nodes;if(this.tagName==='SELECT')this.options=nodes}
 addEventListener(event:string,handler:(e:any)=>unknown){(this.listeners[event]??=[]).push(handler)}
 setAttribute(name:string,value:string){this.attributes[name]=String(value)}
 removeAttribute(name:string){delete this.attributes[name]}
 focus(){}
 getAttribute(name:string){return this.attributes[name]||''}
 set selectedIndex(n:number){this.value=this.options[n]?.value||''}
 showModal(){this.open=true}
 close(){this.open=false;void this.dispatch('close')}
 async dispatch(event:string){await Promise.all((this.listeners[event]||[]).map(h=>h({preventDefault(){},currentTarget:this,target:this})))}
}
const descendants=(n:any):any[]=>[n,...(n?.childNodes||[]).flatMap(descendants)];
const texts=(n:any)=>descendants(n).map(v=>v?.textContent||'').join(' ');
const flush=()=>new Promise(resolve=>setTimeout(resolve,30));
const response=(body:unknown,status=200)=>({ok:status>=200&&status<300,status,text:async()=>JSON.stringify(body)});
async function main(){
 const ids=new Set<string>(),nodes:Record<string,FakeNode>={};
 for(const m of dashboardHtml.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"[^>]*>/g)){assert.ok(!ids.has(m[2]),'Duplicate ID '+m[2]);ids.add(m[2]);nodes[m[2]]=new FakeNode(m[1],m[2]);}
 for(const m of dashboardJs.matchAll(/(?:byId|set|showError)\('([^']+)'/g))assert.ok(ids.has(m[1]),'Missing DOM ID '+m[1]);
 assert.ok(dashboardHtml.includes('Human review feedback / rework notes'));assert.ok(dashboardHtml.includes('Auto waits for the earlier ticket change'));assert.ok(!dashboardHtml.includes('Publish comment PR'));
 const key='a'.repeat(64),blobSha='b'.repeat(40),sha='c'.repeat(40),sha64='d'.repeat(64),repository='example/private',ticketPath='Tickets/Backlog/Test.md',project='Synthetic project';
 const now=new Date().toISOString(),predecessor=randomUUID();
 const make=(state:string,extra:object={})=>({id:randomUUID(),project,repository,ticketPath,blobSha,kind:'assign',value:'auto',requestedAt:now,state,...extra});
 const waiting=make('waiting-for-predecessor',{predecessorId:predecessor,waitingReason:'An earlier feedback update is not committed yet.'});
 const committed=make('queued',{kind:'comment',value:'Please improve silhouette',publication:{state:'committed',commitSha:sha,url:'https://untrusted.example'}});
 const direct=make('committed',{commitSha:sha64});
 const reason='<script>never markup</script> Resolve a conflicting ticket update.';
 const blocked=make('blocked',{blockedReason:reason});
 const routed=make('routed',{route:{state:'selected',agent:'devin-cli',reason:'Local technical agent selected'}});
 const awaiting=make('awaiting-orchestration');
 const legacy=make('merged',{publication:{state:'merged',url:'https://github.com/example/private/pull/42'}});
 const moved=make('reconciled',{ticketPath:'Tickets/Assistance Required/Old.md',reconciliation:{targetPath:ticketPath,agent:'devin-cloud'},publication:{state:'reconciled',commitSha:'f'.repeat(40),repository,message:'Reconciled at current ticket'}});
 const badRepo=make('committed',{repository:'example/../escape',commitSha:sha});
 const badSha=make('committed',{commitSha:sha+'?redirect=x'});
 const conflicting=make('committed',{commitSha:sha,publication:{state:'committed',commitSha:sha64}});
 const mismatch=make('committed',{publication:{state:'committed',commitSha:sha,repository:'example/other'}});
 const absent=make('committed',{repository:null,commitSha:sha});
 let actions=[waiting,committed,direct,blocked,routed,awaiting,legacy,moved,badRepo,badSha,conflicting,mismatch,absent];
 let detailActions=[waiting,committed,blocked,routed,awaiting,legacy,moved];
 const ticket={id:'TEST-1',title:'Review example',column:'Backlog',status:'Backlog',priority:'Normal',detailKey:key,blobSha,ticketPath:'Backlog/Test.md'};
 const overview={generatedAt:Date.now(),controlEnabled:true,daemon:{running:false},boards:[{board:project,repository,ticketRoot:'Tickets',mode:'tickets',writeEnabled:true,tickets:[ticket],ready:[],blocked:[],columns:{Backlog:1},completedCount:0}],capacity:[],sessions:[],triage:[]};
 const calls:Array<{path:string;method:string;body?:string}>=[];
 const fetcher=async(path:string,opts:any={})=>{
  calls.push({path,method:opts.method||'GET',body:opts.body});
  if(path==='/api/overview')return response(overview);
  if(path==='/api/actions')return response({actions});
  if(path==='/api/tickets/'+key)return response({board:project,ticket,detail:{key,blobSha,repository,ticketPath,markdown:'# Synthetic ticket'},actions:detailActions,assignableAgents:['auto','devin-cli'],publishEnabled:true,writeEnabled:true});
  if(path==='/api/tickets/'+key+'/review-evidence')return response({available:false,attachments:[],discussion:[],questionEnabled:false});
  if(path==='/api/tickets/'+key+'/comment'||path==='/api/tickets/'+key+'/assign')return response({state:'queued'},202);
  throw Error('Unexpected request '+path);
 };
 const document={hidden:false,title:'',getElementById:(id:string)=>nodes[id],createElement:(tag:string)=>new FakeNode(tag),createTextNode:(s:string)=>s,querySelectorAll:()=>[],addEventListener(){}};
 const box:any={document,window:{addEventListener(){},scrollTo(){}},location:{hash:'#requests'},history:{replaceState(){}},Option:function(label:string,value:string){return {textContent:label,value}},fetch:fetcher,setInterval(){},crypto:{randomUUID},console};
 const context=vm.createContext(box);new vm.Script(dashboardJs).runInContext(context);await flush();
 assert.equal(nodes.pageTitle.textContent,'Request activity');
 assert.equal(nodes.requestList.children.length,actions.length);
 const summary=texts(nodes.requestList);
 assert.ok(summary.includes('Waiting for earlier ticket change'));assert.ok(summary.includes('Earlier request: '+predecessor));assert.ok(summary.includes('Ticket metadata committed'));
 assert.ok(summary.includes('not a code merge'));assert.ok(summary.includes('Waiting for Auto selection'));assert.ok(summary.includes('not a running code session'));assert.ok(summary.includes('Reason / next step'));assert.ok(summary.includes(reason));assert.ok(!descendants(nodes.requestList).some(n=>n?.tagName==='SCRIPT'));
 const links=descendants(nodes.requestList).filter(n=>n?.tagName==='A').map(n=>n.href).sort();
 assert.deepEqual(links,['https://github.com/example/private/commit/'+sha,'https://github.com/example/private/commit/'+sha64,'https://github.com/example/private/pull/42','https://github.com/example/private/commit/'+'f'.repeat(40)].sort());
 assert.ok(nodes.requestState.options.some(o=>o.value==='waiting-for-predecessor'&&o.textContent==='Waiting for earlier ticket change'));
 nodes.requestState.value='waiting-for-predecessor';await nodes.requestState.dispatch('change');assert.equal(nodes.requestList.children.length,1);assert.ok(texts(nodes.requestList).includes('earlier ticket change'));
 nodes.requestState.value='';nodes.requestSearch.value='metadata committed';await nodes.requestSearch.dispatch('input');assert.ok(nodes.requestList.children.length>=2);nodes.requestSearch.value='';await nodes.requestSearch.dispatch('input');
 assert.equal(calls.filter(c=>c.method==='POST').length,0);
 vm.runInContext('openTicketDetail('+JSON.stringify(key)+')',context);await flush();
 assert.equal(nodes.ticketActionList.children.length,detailActions.length);assert.ok(texts(nodes.ticketActionList).includes('Waiting for earlier ticket change'));
 nodes.ticketComment.value='Unsaved feedback draft';
 const evidenceGets=calls.filter(c=>c.path.endsWith('/review-evidence')).length;
 const updated={...waiting,state:'committed',publication:{state:'committed',commitSha:'e'.repeat(40)}};
 actions=actions.map(a=>a.id===waiting.id?updated:a);detailActions=detailActions.map(a=>a.id===waiting.id?updated:a);
 await vm.runInContext('loadRequests()',context);await flush();
 assert.ok(texts(nodes.ticketActionList).includes('Ticket metadata committed'));assert.ok(!texts(nodes.ticketActionList).includes('Waiting for earlier ticket change'));assert.ok(texts(nodes.ticketActionList).includes('Reconciled in current ticket'));assert.ok(texts(nodes.ticketActionList).includes('Selected agent: devin-cloud'));
 assert.equal(nodes.ticketComment.value,'Unsaved feedback draft');assert.equal(calls.filter(c=>c.path.endsWith('/review-evidence')).length,evidenceGets);
 assert.equal(calls.filter(c=>c.method==='POST').length,0);
 nodes.ticketComment.value='Revise the pose';await nodes.ticketCommentForm.dispatch('submit');await flush();
 assert.equal(nodes.ticketComment.value,'');assert.ok(nodes.ticketActionStatus.textContent.includes('Feedback update requested'));
 nodes.ticketAgent.value='auto';await nodes.ticketAssignForm.dispatch('submit');await flush();
 assert.ok(nodes.ticketActionStatus.textContent.includes('waits for earlier ticket changes'));
 const posts=calls.filter(c=>c.method==='POST');assert.equal(posts.length,2);
 assert.equal(posts[0].path,'/api/tickets/'+key+'/comment');assert.equal(JSON.parse(posts[0].body!).value,'Revise the pose');
 assert.equal(posts[1].path,'/api/tickets/'+key+'/assign');assert.equal(JSON.parse(posts[1].body!).value,'auto');
 assert.notEqual(JSON.parse(posts[0].body!).requestId,JSON.parse(posts[1].body!).requestId);
 console.log('Ticket action history frontend tests passed: predecessor waits, direct metadata commit links, blocked reasons, agent-selection semantics, live action refresh, explicit feedback and Auto only.');
}
main().catch(e=>{console.error(e);process.exitCode=1});
