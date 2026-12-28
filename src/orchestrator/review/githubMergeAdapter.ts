import { MergeCandidate, ProjectMergePolicy, MergeEvidence, SessionLookup, mergeVerifiedPullRequest } from './mergeGate';
export type GitHubMergeRequest=(repository:string,method:'GET'|'PUT',suffix:string,body?:unknown)=>Promise<any>;
const safeRepo=(s:string)=>/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(s)&&s.split('/').every(p=>p!=='.'&&p!=='..');
/** Fetch only live PR metadata, full change inventory, and statuses; fail closed on pagination/identity ambiguity. */
export async function readGitHubMergeCandidate(repo:string,number:number,request:GitHubMergeRequest):Promise<MergeCandidate>{
 if(!safeRepo(repo)||!Number.isSafeInteger(number)||number<1)throw new Error('Invalid PR identity');
 const pr=await request(repo,'GET','/pulls/'+number);
 if(pr.number!==number||pr.base?.repo?.full_name?.toLowerCase()!==repo.toLowerCase()||pr.head?.repo?.full_name?.toLowerCase()!==repo.toLowerCase()||typeof pr.base?.ref!=='string'||typeof pr.head?.ref!=='string'||!/^([a-f0-9]{40})$/i.test(pr.head?.sha||''))throw new Error('Unverified or external PR identity');
 const branch=await request(repo,'GET','/branches/'+encodeURIComponent(pr.base.ref));const baseSha=branch.commit?.sha;
 if(!/^[a-f0-9]{40}$/i.test(baseSha||''))throw new Error('Base branch revision unavailable');
 const files:string[]=[];let filesComplete=true;
 for(let page=1;page<=10;page++){
  const rows=await request(repo,'GET','/pulls/'+number+'/files?per_page=100&page='+page);
  if(!Array.isArray(rows)){filesComplete=false;break;}
  for(const row of rows){if(typeof row.filename!=='string'){filesComplete=false;break;}files.push(row.filename);if(row.status==='renamed'&&typeof row.previous_filename==='string')files.push(row.previous_filename);}
  if(rows.length<100)break;if(page===10)filesComplete=false;
 }
 if(!Number.isSafeInteger(pr.changed_files)||files.length<pr.changed_files)filesComplete=false;
 const checks:MergeCandidate['checks']=[];let checksComplete=true;
 const seenCheckIds=new Set<number>();let expected:number|undefined;
 for(let page=1;page<=10;page++){
  const rows=await request(repo,'GET','/commits/'+pr.head.sha+'/check-runs?filter=latest&per_page=100&page='+page);
  if(!Array.isArray(rows.check_runs)||!Number.isSafeInteger(rows.total_count)){checksComplete=false;break;}
  expected=rows.total_count;
  for(const row of rows.check_runs){if(seenCheckIds.has(row.id))continue;seenCheckIds.add(row.id);const state=row.status!=='completed'?'pending':row.conclusion==='success'?'success':row.conclusion==='skipped'?'skipped':row.conclusion==='neutral'?'neutral':'failure';checks.push({name:String(row.name||''),headSha:row.head_sha||'',state});}
  if(rows.check_runs.length<100)break;if(page===10)checksComplete=false;
 }
 if(expected!==seenCheckIds.size)checksComplete=false;
 const statuses=await request(repo,'GET','/commits/'+pr.head.sha+'/status?per_page=100');
 if(!Array.isArray(statuses.statuses)||statuses.sha!==pr.head.sha||statuses.total_count!==statuses.statuses.length)checksComplete=false;
 else for(const row of statuses.statuses)checks.push({name:String(row.context||''),headSha:statuses.sha,state:row.state==='success'?'success':row.state==='pending'?'pending':'failure'});
 const reviews=new Map<string,any>();let reviewsComplete=true;
 for(let page=1;page<=10;page++){
  const rows=await request(repo,'GET','/pulls/'+number+'/reviews?per_page=100&page='+page);
  if(!Array.isArray(rows)){reviewsComplete=false;break;}
  for(const r of rows)if(r.user?.login&&['APPROVED','CHANGES_REQUESTED','DISMISSED'].includes(r.state))reviews.set(r.user.login,r);
  if(rows.length<100)break;if(page===10)reviewsComplete=false;
 }
 if(!reviewsComplete)throw new Error('Review submissions incomplete');
 let reviewDecision:MergeCandidate['reviewDecision']='unknown';if([...reviews.values()].some(r=>r.state==='CHANGES_REQUESTED'))reviewDecision='changes-requested';else if([...reviews.values()].some(r=>r.state==='APPROVED'&&r.commit_id===pr.head.sha))reviewDecision='approved';
 return {repository:repo,number,headSha:pr.head.sha,baseSha,baseRef:pr.base.ref,headRef:pr.head.ref,open:pr.state==='open'&&!pr.merged,draft:pr.draft===true,mergeable:pr.mergeable===true,mergeableState:pr.mergeable_state||'unknown',reviewDecision,checks,checksComplete,changedFiles:files,filesComplete};
}
/** Caller must provide protected, verified coordinator receipts; this adapter never merges based on PR comments or claimed approvals. */
export async function mergeGitHubVerified(params:{repository:string;number:number;policy:ProjectMergePolicy;evidence:MergeEvidence;lookup:SessionLookup;request:GitHubMergeRequest;mergeMethod?:'squash'|'merge'|'rebase'}){
 const {repository,number,policy,evidence,lookup,request}=params;
 if(repository!==policy.repository)throw new Error('Unapproved repository');
 return mergeVerifiedPullRequest({policy,evidence,lookup,readFresh:()=>readGitHubMergeCandidate(repository,number,request),mergeExact:async(repo,pr,headSha)=>{
  if(repo!==repository||pr!==number)throw new Error('Merge identity changed');
  const result=await request(repo,'PUT','/pulls/'+pr+'/merge',{sha:headSha,merge_method:params.mergeMethod||'squash'});
  return {merged:result.merged===true,sha:typeof result.sha==='string'?result.sha:undefined};
 }});
}