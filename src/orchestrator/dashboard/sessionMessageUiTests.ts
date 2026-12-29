import * as assert from 'node:assert/strict';
import * as vm from 'node:vm';
import {randomUUID,webcrypto} from 'node:crypto';
import {dashboardHtml,dashboardJs} from './dashboardAssets';
class FakeNode{
 tagName:string;id:string;childNodes:any[]=[];children:any[]=this.childNodes;options:any[]=[];value='';textContent='';checked=false;hidden=false;disabled=false;readOnly=false;open=false;dataset:any={};classList={toggle(){}};
 attributes:Record<string,string>={};listeners:Record<string,Array<(e:any)=>unknown>>={};focused=false;
 constructor(tag='div',id=''){this.tagName=tag.toUpperCase();this.id=id}
 append(...nodes:any[]){this.childNodes.push(...nodes);if(this.tagName==='SELECT')this.options=this.childNodes}
 replaceChildren(...nodes:any[]){this.childNodes=nodes;this.children=nodes;if(this.tagName==='SELECT')this.options=nodes}
 addEventListener(event:string,handler:(e:any)=>unknown){(this.listeners[event]??=[]).push(handler)}
 setAttribute(name:string,value:string){this.attributes[name]=String(value)}
 removeAttribute(name:string){delete this.attributes[name]}
 focus(){this.focused=true}
 getAttribute(name:string){return this.attributes[name]||''}
 set selectedIndex(n:number){this.value=this.options[n]?.value||''}
 showModal(){this.open=true}
 close(){this.open=false;void this.dispatch('close')}
 async dispatch(event:string){await Promise.all((this.listeners[event]||[]).map(h=>h({preventDefault(){},currentTarget:this,target:this})))}
}
const descendants=(n:any):any[]=>[n,...(n?.childNodes||[]).flatMap(descendants)];
const flush=()=>new Promise(resolve=>setTimeout(resolve,20));
const response=(body:unknown,status=200,mime='application/json; charset=utf-8')=>({ok:status>=200&&status<300,status,headers:{get:(k:string)=>k==='content-type'?mime:null},text:async()=>JSON.stringify(body)});
function deferred<T>(){let resolve!:(v:T)=>void;const promise=new Promise<T>(res=>{resolve=res});return{promise,resolve}}
async function main(){
 const ids=new Set<string>(),nodes:Record<string,FakeNode>={};
 for(const m of dashboardHtml.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"[^>]*>/g)){assert.ok(!ids.has(m[2]),'Duplicate ID '+m[2]);ids.add(m[2]);nodes[m[2]]=new FakeNode(m[1],m[2]);}
 for(const m of dashboardJs.matchAll(/(?:byId|set|showError)\('([^']+)'/g))assert.ok(ids.has(m[1]),'Missing DOM ID '+m[1]);
 assert.ok(dashboardHtml.includes('id="sessionMessagePanel" class="form-card" aria-labelledby="sessionMessageTitle" hidden'));
 const alias='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',other='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',revision='c'.repeat(64),nextRevision='d'.repeat(64);
 const NOW=2_000_000_000_000;let now=NOW;const iso=(n:number)=>new Date(n).toISOString();
 const row=(extra:object={})=>({alias,revision,source:'dot',state:'running',lastReportedState:'running',freshness:'fresh',lastSeenAt:iso(now),capabilities:{view:true,message:true,pause:false,resume:false},project:'<b>Fixture project</b>',ticket:'DEMO-1',providerSessionId:'PRIVATE-DO-NOT-RENDER',...extra});
 const snapshot=(enabled?:boolean,rows=[row()],extra:object={})=>({configured:true,available:true,stale:false,capturedAt:iso(now),rows,...(enabled===undefined?{}:{messageIntakeEnabled:enabled}),...extra});
 let observed:any=snapshot(),observeStatus=200,observeGate:ReturnType<typeof deferred<any>>|null=null,postStatus=202,postGate:ReturnType<typeof deferred<any>>|null=null,statusKind='queued',statusBad=false,statusExpiry=NOW+120000;
 const sessions=[{provider:'Other provider',id:'META-ONLY',title:'Metadata-only session',state:'running',kind:'local',lastActivityAt:iso(now)}];
 const overview={generatedAt:NOW,controlEnabled:true,daemon:{running:false},boards:[],capacity:[],sessions,triage:[],sessionObservationsConfigured:true};
 const calls:{path:string;method:string;body?:any;opts?:any}[]=[];
 const fetcher=async(path:string,opts:any={})=>{
  calls.push({path,method:opts.method||'GET',body:opts.body===undefined?undefined:JSON.parse(opts.body),opts});
  if(path==='/api/overview')return response(overview);
  if(path==='/api/actions')return response({actions:[]});
  if(path==='/api/session-observations')return observeGate?observeGate.promise:response(observed,observeStatus);
  if(path==='/api/session-messages'){
   if(postGate)return postGate.promise;
   if(postStatus!==202)return response({error:'<script>PRIVATE-TOKEN-DO-NOT-RENDER</script>'},postStatus);
   const p=JSON.parse(opts.body);return response({requestId:p.requestId,state:'queued',duplicate:true,requestedAt:iso(now),expiresAt:iso(now+120000)},202);
  }
  if(path.startsWith('/api/session-messages/')){
   const id=path.slice('/api/session-messages/'.length);
   const receipt=statusKind==='queued'||statusKind==='delivery-uncertain'?undefined:{state:statusKind,reason:statusKind==='expired'?'expired':statusKind==='blocked'?'route-unavailable':statusKind==='ambiguous'?'delivery-uncertain':'acknowledged',checkedAt:iso(now),acknowledgmentRecorded:statusKind==='provider-accepted'||statusKind==='delivered'};
   return response({requestId:statusBad?other:id,state:statusKind,expiresAt:iso(statusExpiry),...(receipt?{receipt}:{}),raw:'<img onerror=evil>PRIVATE-PROVIDER-OUTPUT'});
  }
  throw Error('Unexpected request '+path);
 };
 const document={hidden:false,title:'',getElementById:(id:string)=>nodes[id],createElement:(tag:string)=>new FakeNode(tag),createTextNode:(s:string)=>s,querySelectorAll:()=>[],addEventListener(){}};
 class Clock extends Date{static now(){return now;}}
 const intervals:Array<()=>void>=[],box:any={document,window:{addEventListener(){},scrollTo(){}},location:{hash:'#sessions'},history:{replaceState(){}},Option:function(label:string,value:string){return{textContent:label,value}},fetch:fetcher,setInterval:(f:()=>void)=>intervals.push(f),crypto:{randomUUID,getRandomValues:webcrypto.getRandomValues.bind(webcrypto)},Date:Clock,TextEncoder,console};
 const context=vm.createContext(box);new vm.Script(dashboardJs).runInContext(context);await flush();
 const messages=()=>calls.filter(c=>c.path==='/api/session-messages'||c.path.startsWith('/api/session-messages/'));
 const buttons=()=>descendants(nodes.observedSessionList).filter(n=>n?.tagName==='BUTTON'&&n.textContent==='Write message');
 const load=async()=>{await vm.runInContext('loadObservedSessions(true)',context);await flush()};
 const input=async(value:string)=>{nodes.sessionMessageText.value=value;await nodes.sessionMessageText.dispatch('input')};
 assert.equal(buttons().length,0);assert.equal(nodes.sessionMessagePanel.hidden,true);assert.equal(messages().length,0);
 assert.equal(descendants(nodes.sessionList).filter(n=>n?.textContent==='Write message').length,0);
 observed=snapshot(true,[row(),row({alias:other,lastSeenAt:iso(now-300000)}),row({alias:'invalid'})]);await load();
 assert.equal(buttons().length,1);assert.equal(messages().length,0);
 assert.equal(buttons()[0].attributes['aria-label'],'Write message to observed session '+alias);
 await buttons()[0].dispatch('click');
 assert.equal(nodes.sessionMessagePanel.hidden,false);assert.equal(nodes.sessionMessageText.focused,true);
 assert.ok(nodes.sessionMessageTarget.textContent.includes('<b>Fixture project</b>'));
 assert.ok(!nodes.sessionMessageTarget.textContent.includes('PRIVATE-DO-NOT-RENDER'));
 assert.ok(!descendants(nodes.observedSessionList).some(n=>n?.tagName==='SCRIPT'||n?.tagName==='IMG'||n?.tagName==='B'));
 await input('x'.repeat(2001));await nodes.sessionMessageForm.dispatch('submit');assert.equal(messages().length,0);
 await input('é'.repeat(2000));assert.equal(nodes.sessionMessageSend.disabled,false);
 await input('雪'.repeat(1500));assert.equal(nodes.sessionMessageSend.disabled,true);
 const text='<script>Send this as plain text</script>';await input(text);
 observed=snapshot(true,[row({revision:nextRevision})]);await load();
 await nodes.sessionMessageForm.dispatch('submit');assert.equal(messages().length,0);assert.equal(nodes.sessionMessageText.value,text);
 observed=snapshot(true,[row()]);await load();
 postStatus=401;postGate=deferred<any>();const failed=nodes.sessionMessageForm.dispatch('submit');await flush();
 observeGate=deferred<any>();const late=vm.runInContext('loadObservedSessions(true)',context);await flush();
 postGate.resolve(response({error:'PRIVATE-TOKEN-DO-NOT-RENDER'},401));postGate=null;await failed;
 observeGate.resolve(response(observed));observeGate=null;await late;
 assert.equal(buttons().length,0,'Pre-error observation cannot restore authorization');
 assert.equal(messages().length,1);const original=messages()[0].body;
 assert.deepEqual(Object.keys(original).sort(),['alias','expectedRevision','requestId','text']);
 assert.equal(original.alias,alias);assert.equal(original.expectedRevision,revision);assert.equal(original.text,text);
 assert.match(original.requestId,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
 assert.equal(messages()[0].opts.credentials,'same-origin');assert.equal(messages()[0].opts.redirect,'error');
 assert.equal(nodes.sessionMessageText.value,text);assert.ok(nodes.sessionMessageResult.textContent.includes('retained'));
 assert.ok(!nodes.sessionMessageResult.textContent.includes('PRIVATE-TOKEN'));assert.equal(nodes.sessionMessageRetry.disabled,true);
 observed=snapshot(true,[row()]);await load();assert.equal(messages().length,1);assert.equal(nodes.sessionMessageRetry.disabled,false);
 postStatus=202;postGate=deferred<any>();const pending=nodes.sessionMessageRetry.dispatch('click');await flush();
 await nodes.sessionMessageRetry.dispatch('click');assert.equal(messages().length,2);
 assert.deepEqual(messages()[1].body,original);assert.equal(nodes.sessionMessageRetry.disabled,true);
 postGate.resolve(response({requestId:original.requestId,state:'queued',duplicate:true,requestedAt:iso(now),expiresAt:iso(now+120000)},202));postGate=null;await pending;
 assert.ok(nodes.sessionMessageResult.textContent.includes('no provider delivery confirmed'));
 assert.equal(nodes.sessionMessageRetry.hidden,true);assert.equal(nodes.sessionMessageClear.disabled,true);
 intervals.forEach(fn=>fn());await flush();assert.equal(messages().length,2);
 statusKind='provider-accepted';await nodes.sessionMessageCheck.dispatch('click');
 assert.equal(messages()[2].path,'/api/session-messages/'+original.requestId);assert.equal(messages()[2].method,'GET');
 assert.ok(nodes.sessionMessageResult.textContent.includes('recipient delivery is not confirmed'));
 assert.ok(!nodes.sessionMessageResult.textContent.includes('PRIVATE-PROVIDER-OUTPUT'));
 statusKind='delivered';statusExpiry=NOW+120001;await nodes.sessionMessageCheck.dispatch('click');
 assert.ok(!nodes.sessionMessageResult.textContent.includes('Provider delivery confirmed'));assert.equal(nodes.sessionMessageCheck.disabled,true);
 statusExpiry=NOW+120000;observed=snapshot(true,[row()]);await load();
 statusBad=true;await nodes.sessionMessageCheck.dispatch('click');
 assert.ok(!nodes.sessionMessageResult.textContent.includes('Provider delivery confirmed'));assert.equal(nodes.sessionMessageCheck.disabled,true);
 statusBad=false;observed=snapshot(true,[row()]);await load();
 await nodes.sessionMessageCheck.dispatch('click');assert.ok(nodes.sessionMessageResult.textContent.includes('Provider delivery confirmed · recipient read is not confirmed'));
 await nodes.sessionMessageClear.dispatch('click');assert.equal(nodes.sessionMessagePanel.hidden,true);
 box.crypto={getRandomValues:webcrypto.getRandomValues.bind(webcrypto)};
 observed=snapshot(true,[row()]);await load();await buttons()[0].dispatch('click');await input('Second deliberate message');
 postStatus=202;postGate=deferred<any>();const malformed=nodes.sessionMessageForm.dispatch('submit');await flush();
 const second=messages().at(-1)?.body;postGate.resolve(response({requestId:second.requestId,state:'queued',duplicate:false,requestedAt:iso(now),expiresAt:iso(now+120001)},202));postGate=null;await malformed;
 assert.ok(nodes.sessionMessageResult.textContent.includes('Request not confirmed'));assert.equal(nodes.sessionMessageRetry.disabled,true);assert.notEqual(second.requestId,original.requestId);
 assert.match(second.requestId,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
 now+=120001;observed=snapshot(true,[row()]);await load();const before=messages().length;
 assert.equal(nodes.sessionMessageRetry.disabled,true);await nodes.sessionMessageRetry.dispatch('click');assert.equal(messages().length,before);
 assert.ok(nodes.sessionMessageResult.textContent.includes('deadline passed'));
 statusKind='ambiguous';statusExpiry=NOW+120000;await nodes.sessionMessageCheck.dispatch('click');assert.ok(nodes.sessionMessageResult.textContent.includes('do not send another copy'));
 await nodes.sessionMessageClear.dispatch('click');
 for(const value of [snapshot(true,[row(),row()]),snapshot(true,[row({lastSeenAt:iso(now+1)})]),snapshot(true,[row({capabilities:{message:null}})]),snapshot(false),snapshot(undefined)]){
  observed=value;await load();assert.equal(buttons().length,0);
 }
 observeStatus=401;await load();assert.equal(buttons().length,0);assert.equal(nodes.sessionMessagePanel.hidden,true);
 console.log('PASS observed-session composer: owner flag, freshness, target binding, bounded text, exact retry/expiry, explicit redacted status, no auto messaging');
}
main().catch(e=>{console.error(e);process.exitCode=1});
