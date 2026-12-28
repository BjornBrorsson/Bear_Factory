import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import {startFactoryDashboard} from '../src/orchestrator/dashboard/factoryDashboard';
import {ticketDetailKey,writeTicketDetail} from '../src/orchestrator/dashboard/ticketDetails';
import {reviewIdentity,ReviewEvidenceConfig,readReviewQuestion} from '../src/orchestrator/dashboard/reviewEvidenceStore';
import {publishReviewQuestion} from '../src/orchestrator/review/reviewQuestionPublisher';
import {GitHubError} from '../src/orchestrator/dashboard/ticketPublisher';
const b=(s:string)=>crypto.createHash('sha1').update('blob '+Buffer.byteLength(s)+'\0').update(s).digest('hex');
async function main(){
 fs.mkdirSync(path.resolve('scratch'),{recursive:true});const root=fs.mkdtempSync(path.resolve('scratch','review-evidence-'));
 const e=path.join(root,'evidence'),q=path.join(root,'questions'),rr=path.join(root,'results'),dd=path.join(root,'discussion'),inbox=path.join(root,'inbox');
 for(const d of [e,path.join(e,'manifests'),path.join(e,'blobs'),q,rr,dd,inbox])fs.mkdirSync(d,{recursive:true});
 const project='Example',repo='example/private',ticketId='ART-1',ticketPath='Tickets/Assistance Required/ART-1.md',revision='a'.repeat(40);
 const markdown='# ART-1 - Art review\n\n| Field | Value |\n|---|---|\n| Status | Assistance Required |\n| Assignee | devin-cli |\n\n## Acceptance Criteria\n- [ ] Owner considers the result\n';
 const blobSha=b(markdown),key=ticketDetailKey(repo,revision,ticketPath),identity=reviewIdentity(repo,ticketPath,blobSha);
 const cfg:ReviewEvidenceConfig={schemaVersion:1,evidenceRoot:e,questionsDirectory:q,resultsDirectory:rr,discussionDirectory:dd,projects:[{repository:repo,agents:['devin-cli']}]};
 const configFile=path.join(root,'review.json');fs.writeFileSync(configFile,JSON.stringify(cfg));
 const snapshotFile=path.join(root,'portfolio.json');fs.writeFileSync(snapshotFile,JSON.stringify({schemaVersion:1,asOf:new Date().toISOString(),boards:[{board:project,repository:repo,revision,mode:'tickets',writeEnabled:true,ticketRoot:'Tickets',repoStatus:{defaultBranch:'main',private:true,pushedAt:null,openPrs:[],openPrsAvailable:true},ready:[],blocked:[],completedCount:0,columns:{'Assistance Required':1},tickets:[{id:ticketId,title:'Art review',column:'Assistance Required',status:'Assistance Required',priority:'Normal',summary:'Art',ticketPath:'Assistance Required/ART-1.md',assignee:'devin-cli',detailKey:key,blobSha}]}]}));
 writeTicketDetail(snapshotFile,{key,repository:repo,revision,ticketPath,blobSha,markdown});
 const bytes=Buffer.from([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,1,0,0,0,1]),id=crypto.createHash('sha256').update(bytes).digest('hex');
 fs.writeFileSync(path.join(e,'blobs',id),bytes);fs.writeFileSync(path.join(e,'manifests','review-'+identity+'.json'),JSON.stringify({schemaVersion:1,repository:repo,ticketPath,ticketBlobSha:blobSha,ticketId,revision,checkedAt:new Date().toISOString(),attachments:[{id,sourcePath:'tasks/art/Verification/after.png',caption:'After',mimeType:'image/png',size:bytes.length,sourceRevision:revision}]}));
 const {publicKey,privateKey}=crypto.generateKeyPairSync('rsa',{modulusLength:2048}),jwk:any=publicKey.export({format:'jwk'});jwk.kid='test';jwk.alg='RS256';
 const control=path.join(root,'control.json'),origin='https://factory.example.invalid',issuer='https://example.cloudflareaccess.com',audience='synthetic-audience',ownerEmail='owner@example.invalid',now=Math.floor(Date.now()/1000);
 fs.writeFileSync(control,JSON.stringify({issuer,origin,audience,ownerEmail,minIssuedAt:now-5,inboxRoot:inbox}));
 const sign=()=>{const f=(x:any)=>Buffer.from(JSON.stringify(x)).toString('base64url');const p=f({alg:'RS256',kid:'test'})+'.'+f({iss:issuer,aud:[audience],email:ownerEmail,exp:now+60,iat:now});return p+'.'+crypto.sign('RSA-SHA256',Buffer.from(p),privateKey).toString('base64url');};
 const dashboard=await startFactoryDashboard({workspaceRoot:root,boardPaths:[],snapshotFile,controlFile:control,reviewEvidenceFile:configFile,port:0,keyFetcher:async()=>[jwk]});
 let asked:any;
 try{
  const base='http://127.0.0.1:'+dashboard.port+'/api/tickets/'+key,headers={'cf-access-jwt-assertion':sign()},url=base+'/review-attachments/'+id;
  assert.strictEqual((await fetch(base+'/review-evidence')).status,401);assert.strictEqual((await fetch(url)).status,401);
  const x=await (await fetch(base+'/review-evidence',{headers})).json() as any;assert.strictEqual(x.attachments.length,1);assert.strictEqual(x.attachments[0].url,'/api/tickets/'+key+'/review-attachments/'+id);assert.strictEqual(x.questionEnabled,true);
  const image=await fetch(url,{headers});assert.strictEqual(image.status,200);assert.strictEqual(image.headers.get('content-type'),'image/png');assert.ok(image.headers.get('content-security-policy')?.includes("img-src 'self'"));assert.deepStrictEqual(Buffer.from(await image.arrayBuffer()),bytes);
  const post=(body:any,h:any)=>fetch(base+'/review-question',{method:'POST',headers:{'Content-Type':'application/json',...h},body:JSON.stringify(body)});
  assert.strictEqual((await post({blobSha,question:'What is changed?'},{Origin:origin})).status,401);
  assert.strictEqual((await post({blobSha,question:'What is changed?'},{...headers,Origin:'https://wrong.invalid'})).status,403);
  assert.strictEqual((await post({blobSha:'f'.repeat(40),question:'What is changed?'},{...headers,Origin:origin})).status,400);
  const r=await post({blobSha,question:'What is changed?'},{...headers,Origin:origin});assert.strictEqual(r.status,202);asked=readReviewQuestion(path.join(q,'question-'+(await r.json() as any).id+'.json'));assert.strictEqual(asked.question,'What is changed?');
  const d=await (await fetch(base+'/review-evidence',{headers})).json() as any;assert.strictEqual(d.discussion.length,1);assert.strictEqual(d.discussion[0].state,'queued');
  fs.writeFileSync(path.join(e,'blobs',id),Buffer.alloc(bytes.length));assert.strictEqual((await fetch(url,{headers})).status,400);
 }finally{await dashboard.close();}
 const p={name:project,repository:repo,repositoryId:123,ticketRoot:'Tickets',credentialFile:'/unused',writeEnabled:true,agents:['devin-cli'],ownerRecipient:'review-owner'};let writes=0,bodyContent='',target='';
 const request=async(method:'GET'|'PUT',suffix:string,body?:any)=>{
  if(method==='PUT'){writes++;assert.ok(suffix.startsWith('/contents/MessageBoard/DIRECT_MESSAGES/devin-cli/'));target=suffix;bodyContent=Buffer.from(body.content,'base64').toString('utf8');assert.ok(bodyContent.includes('What is changed?')&&bodyContent.includes('not approval')&&bodyContent.includes('MessageBoard/DIRECT_MESSAGES/review-owner/'));return{content:{sha:b(bodyContent)},commit:{sha:'c'.repeat(40)}};}
  if(suffix==='')return{private:true,archived:false,full_name:repo,id:123,default_branch:'main'};
  if(suffix==='/git/ref/heads/main')return{object:{sha:revision}};
  if(suffix.startsWith('/contents/Tickets/'))return{type:'file',sha:blobSha,encoding:'base64',content:Buffer.from(markdown).toString('base64')};
  if(suffix.startsWith('/contents/MessageBoard/DIRECT_MESSAGES/devin-cli?'))return[];
  if(suffix===target+'?ref='+('c'.repeat(40)))return{type:'file',sha:b(bodyContent),encoding:'base64',content:Buffer.from(bodyContent).toString('base64')};
  throw new GitHubError(404);
 };
 let sent=await publishReviewQuestion(asked,p,request);assert.strictEqual(sent.state,'sent');assert.strictEqual(writes,1);
 sent=await publishReviewQuestion({...asked,agent:'other'},p,request);assert.strictEqual(sent.state,'blocked');assert.strictEqual(writes,1);
 sent=await publishReviewQuestion(asked,{...p,ownerRecipient:'../unsafe'},request);assert.strictEqual(sent.state,'blocked');assert.strictEqual(writes,1);
 console.log('Protected review attachments and question routes: owner JWT/origin/current blob/digest checks, real HTTP binary response, safe separate queue and direct DM publisher verified.');
}
main().catch(e=>{console.error(e);process.exit(1)});
