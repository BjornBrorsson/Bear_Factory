import * as assert from 'assert';
import * as vm from 'vm';
import { dashboardHtml, dashboardJs } from './dashboardAssets';

class FakeNode {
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
const flush=()=>new Promise(resolve=>setTimeout(resolve,25));
function deferred<T>(){let resolve!:(v:T)=>void;const promise=new Promise<T>(res=>{resolve=res});return {promise,resolve}}
const response=(body:unknown,status=200)=>({ok:status>=200&&status<300,status,text:async()=>JSON.stringify(body)});
async function main(){
 const ids=new Set<string>(),nodes:Record<string,FakeNode>={};
 for(const m of dashboardHtml.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"[^>]*>/g)){assert.ok(!ids.has(m[2]),'Duplicate ID '+m[2]);ids.add(m[2]);nodes[m[2]]=new FakeNode(m[1],m[2]);}
 for(const m of dashboardJs.matchAll(/(?:byId|set|showError)\('([^']+)'/g))assert.ok(ids.has(m[1]),'Missing DOM ID '+m[1]);
 const key='a'.repeat(64),otherKey='b'.repeat(64),blobSha='c'.repeat(40),otherBlob='d'.repeat(40),image1='e'.repeat(64),image2='f'.repeat(64),bad='1'.repeat(64),now=new Date().toISOString();
 const route=(k:string,id:string)=>'/api/tickets/'+k+'/review-attachments/'+id;
 const makeTicket=(k:string,sha:string)=>({board:'Synthetic project',ticket:{id:'TEST-1',title:'Review example',column:'Backlog',status:'Backlog',priority:'Normal',detailKey:k,blobSha:sha},detail:{key:k,blobSha:sha,repository:'example/private',markdown:'# Synthetic ticket'},actions:[],assignableAgents:['auto'],publishEnabled:false,writeEnabled:true});
 const img=(k:string,id:string,extra:object={})=>({id,caption:'Screenshot',mimeType:'image/png',size:1024,sourcePath:'review/screenshots/preview.png',url:route(k,id),...extra});
 const text1='<script>alert("not markup")</script>',text2='<img src="https://untrusted.example" onerror="bad()">';
 let evidence:any={available:true,attachments:[
  img(key,image1,{caption:text2}),img(key,image2,{mimeType:'image/jpeg',sourcePath:'review/second.jpg'}),
  img(key,bad,{url:'https://untrusted.example/evil.png'}),img(key,bad,{url:'//untrusted.example/evil.png'}),
  img(key,bad,{url:'javascript:alert(1)'}),img(otherKey,bad),img(key,bad,{mimeType:'image/svg+xml'}),
  img(key,bad,{url:route(key,image1)}),img(key,bad,{url:route(key,bad)+'?redirect=x'}),
  img(key,bad,{url:route(key,bad).replace('/api','/%61pi')}),img(key,image1)
 ],discussion:[{direction:'to-agent',text:text1,at:now,state:'sent'},{direction:'from-agent',text:text2,at:now},{direction:'bogus',text:'do not include',at:now}],questionEnabled:true};
 const otherEvidence={available:true,attachments:[img(otherKey,image2,{caption:'Second ticket only'})],discussion:[],questionEnabled:false};
 let evidenceStatus=200,postStatus=202,postGate:ReturnType<typeof deferred<any>>|null=null,evidenceGate:ReturnType<typeof deferred<any>>|null=null,mismatched=false;
 const calls:Array<{path:string;method:string;body?:any}>=[];
 const overview={generatedAt:Date.now(),controlEnabled:true,daemon:{running:false},boards:[],capacity:[],sessions:[],triage:[]};
 const fetcher=async (path:string,opts:any={})=>{
  calls.push({path,method:opts.method||'GET',body:opts.body});
  if(path==='/api/overview')return response(overview);
  if(path==='/api/actions')return response({actions:[]});
  if(path==='/api/tickets/'+key)return response(mismatched?{...makeTicket(key,blobSha),detail:{...makeTicket(key,blobSha).detail,blobSha:otherBlob}}:makeTicket(key,blobSha));
  if(path==='/api/tickets/'+otherKey)return response(makeTicket(otherKey,otherBlob));
  if(path==='/api/tickets/'+key+'/review-evidence'){if(evidenceGate)return evidenceGate.promise;return response(evidence,evidenceStatus)}
  if(path==='/api/tickets/'+otherKey+'/review-evidence')return response(otherEvidence);
  if(path==='/api/tickets/'+key+'/review-question'){if(postGate)return postGate.promise;return response(postStatus===202?{state:'queued'}:{error:'failure'},postStatus)}
  throw Error('Unexpected request '+path);
 };
 const document={hidden:false,title:'',getElementById:(id:string)=>nodes[id],createElement:(tag:string)=>new FakeNode(tag),createTextNode:(s:string)=>s,querySelectorAll:()=>[],addEventListener(){}};
 const box:any={document,window:{addEventListener(){},scrollTo(){}},location:{hash:'#overview'},history:{replaceState(){}},Option:function(label:string,value:string){return {textContent:label,value}},fetch:fetcher,setInterval(){},console};
 const context=vm.createContext(box);new vm.Script(dashboardJs).runInContext(context);
 await flush();
 vm.runInContext('openTicketDetail('+JSON.stringify(key)+')',context);await flush();
 const attachments=descendants(nodes.reviewAttachments),images=attachments.filter(n=>n?.tagName==='IMG'),links=attachments.filter(n=>n?.tagName==='A');
 assert.equal(images.length,2);assert.ok(images.every(n=>[route(key,image1),route(key,image2)].includes(n.src)));
 assert.ok(links.length===4&&links.every(n=>[route(key,image1),route(key,image2)].includes(n.href)&&n.target==='_blank'&&n.rel==='noopener noreferrer'));
 assert.ok(attachments.some(n=>n?.tagName==='FIGCAPTION'&&n.textContent===text2));
 assert.ok(attachments.some(n=>String(n?.textContent||'').includes('preview.png')));assert.ok(!attachments.some(n=>String(n?.textContent||'').includes('review/screenshots/')));
 assert.equal(descendants(nodes.reviewDiscussion).filter(n=>n?.tagName==='ARTICLE').length,2);
 assert.ok(descendants(nodes.reviewDiscussion).some(n=>n?.tagName==='P'&&n.textContent===text1));
 assert.ok(!descendants(nodes.reviewDiscussion).some(n=>n?.tagName==='SCRIPT'||n?.tagName==='IMG'));
 assert.equal(nodes.reviewQuestionForm.hidden,false);assert.equal(calls.filter(c=>c.method==='POST').length,0);
 nodes.reviewQuestion.value='  Why is this image different?  ';postGate=deferred<any>();
 const pending=nodes.reviewQuestionForm.dispatch('submit');await flush();
 assert.equal(nodes.reviewQuestionSubmit.disabled,true);assert.ok(nodes.reviewQuestionStatus.textContent.includes('Sending'));
 await nodes.reviewQuestionForm.dispatch('submit');
 assert.equal(calls.filter(c=>c.method==='POST').length,1);
 const first=calls.find(c=>c.method==='POST')!;assert.equal(first.path,'/api/tickets/'+key+'/review-question');
 assert.deepEqual(JSON.parse(first.body),{blobSha,question:'Why is this image different?'});
 postGate.resolve(response({state:'queued'},202));postGate=null;await pending;await flush();
 assert.equal(nodes.reviewQuestion.value,'');assert.ok(nodes.reviewQuestionStatus.textContent.includes('No decision or approval'));
 nodes.reviewQuestion.value='Preserve this on uncertain failure';postStatus=500;
 await nodes.reviewQuestionForm.dispatch('submit');assert.equal(nodes.reviewQuestion.value,'Preserve this on uncertain failure');assert.ok(nodes.reviewQuestionStatus.textContent.includes('not confirmed'));assert.equal(calls.filter(c=>c.method==='POST').length,2);
 evidence={...evidence,questionEnabled:false};await nodes.reviewEvidenceRefresh.dispatch('click');await flush();
 assert.equal(nodes.reviewQuestionForm.hidden,true);await nodes.reviewQuestionForm.dispatch('submit');assert.equal(calls.filter(c=>c.method==='POST').length,2);
 evidenceStatus=500;await nodes.reviewEvidenceRefresh.dispatch('click');await flush();assert.equal(nodes.reviewEvidenceError.hidden,false);assert.equal(nodes.reviewQuestionForm.hidden,true);assert.equal(nodes.reviewAttachments.children.length,0);
 evidenceStatus=200;evidence={available:false,attachments:[img(key,image1)],discussion:[],questionEnabled:false};
 await nodes.reviewEvidenceRefresh.dispatch('click');await flush();assert.equal(descendants(nodes.reviewAttachments).filter(n=>n?.tagName==='IMG').length,0);assert.ok(nodes.reviewEvidenceStatus.textContent.includes('No review evidence'));
 evidenceGate=deferred<any>();vm.runInContext('openTicketDetail('+JSON.stringify(key)+')',context);await flush();
 vm.runInContext('openTicketDetail('+JSON.stringify(otherKey)+')',context);await flush();
 evidenceGate.resolve(response({available:true,attachments:[img(key,image1)],discussion:[],questionEnabled:true}));evidenceGate=null;await flush();
 const current=descendants(nodes.reviewAttachments).filter(n=>n?.tagName==='IMG');assert.equal(current.length,1);assert.equal(current[0].src,route(otherKey,image2));assert.equal(nodes.reviewQuestionForm.hidden,true);
 mismatched=true;evidence={available:true,attachments:[],discussion:[],questionEnabled:true};
 vm.runInContext('openTicketDetail('+JSON.stringify(key)+')',context);await flush();assert.equal(nodes.reviewQuestionForm.hidden,true);
 assert.equal(calls.filter(c=>c.method==='POST').length,2);assert.ok(calls.filter(c=>c.method==='POST').every(c=>c.path.endsWith('/review-question')));
 console.log('Review evidence frontend tests passed: safe same-ticket image links, literal discussion text, pending/success/failure, explicit question gate, stale response isolation and no unintended writes.');
}
main().catch(e=>{console.error(e);process.exitCode=1});
