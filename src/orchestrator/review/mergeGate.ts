/** A live merge is authorized only by coordinator-owned execution evidence, never by a ticket's prose or a heuristic review. */
export type ValidationKind='technical'|'look-and-feel'|'product-decision'|'release-approval'|'unknown';
export interface SessionReceipt { sessionId:string; role:'implementation'|'publication'|'review'|'verification'; repository:string; headSha:string; baseSha:string; state:'succeeded'|'failed'|'running'; startedAt:number; finishedAt:number; }
export interface IndependentReview { sessionId:string; headSha:string; baseSha:string; approved:boolean; criteria:Array<{criterion:string;passed:boolean}>; blockingFindings:string[]; validationKind:ValidationKind; }
export interface TestReceipt {sessionId:string;headSha:string;baseSha:string;commands:Array<{command:string;exitCode:number}>;}
export interface MergeCandidate {repository:string;number:number;headSha:string;baseSha:string;baseRef:string;headRef:string;open:boolean;draft:boolean;mergeable:boolean;mergeableState:string;reviewDecision:'approved'|'changes-requested'|'unknown';checks:Array<{name:string;headSha:string;state:'success'|'pending'|'failure'|'skipped'|'neutral'}>;checksComplete:boolean;changedFiles:string[];filesComplete:boolean;}
export interface MergeEvidence {implementationSessionId:string;review:IndependentReview;tests:TestReceipt;validationKind:ValidationKind;humanApprovedHeadSha?:string;}
export interface ProjectMergePolicy {repository:string;enabled:boolean;allowedBase:string;requiredCheckNames:string[];allowTestOnly?:boolean;metadataOnlyPath?:string;}
export type SessionLookup=(sessionId:string)=>SessionReceipt|undefined;
export interface MergeDecision {allowed:boolean;reasons:string[];requiresHuman:boolean;}
const sha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{40}$/i.test(v);
const visual=(p:string)=>/\.(?:png|jpe?g|webp|svg|gif|blend|glb|gltf|fbx|obj|psd|wav|ogg|mp3|mp4|mov|ttf|otf)$/i.test(p);
const sensitive=(p:string)=>/(?:^|\/)(?:\.github\/workflows\/|\.env(?:\.|$)|.*\.pem$|.*\.p12$|.*\.keystore$)/i.test(p);
export function evaluateMergeGate(candidate:MergeCandidate,evidence:MergeEvidence,policy:ProjectMergePolicy,lookup:SessionLookup):MergeDecision {
  const reasons:string[]=[];let requiresHuman=false;
  if(!policy.enabled||candidate.repository!==policy.repository)reasons.push('Repository is not enabled for automatic merge');
  if(!sha(candidate.headSha)||!sha(candidate.baseSha)||candidate.baseRef!==policy.allowedBase||candidate.headRef===candidate.baseRef||!Number.isSafeInteger(candidate.number)||candidate.number<1)reasons.push('PR identity/base is not verified');
  if(!candidate.open||candidate.draft||candidate.mergeable!==true||candidate.mergeableState!=='clean')reasons.push('PR is not clean, mergeable and open');
  if(candidate.reviewDecision==='changes-requested')reasons.push('GitHub has outstanding changes requested');
  if(!candidate.filesComplete||!candidate.changedFiles.length)reasons.push('Complete changed-file inventory is unavailable');
  if(candidate.changedFiles.some(p=>sensitive(p)))reasons.push('Secret or workflow modification requires separate authorization');
  const humanApproved=evidence.humanApprovedHeadSha===candidate.headSha;
  if(evidence.validationKind==='unknown'||evidence.review.validationKind==='unknown')reasons.push('Validation classification is unknown');
  if(evidence.validationKind!=='technical'||evidence.review.validationKind!=='technical'||candidate.changedFiles.some(visual)){
    requiresHuman=!humanApproved;if(requiresHuman)reasons.push('Look-and-feel, product or release validation requires owner decision');
  }
  const implementation=lookup(evidence.implementationSessionId),reviewer=lookup(evidence.review.sessionId),verifier=lookup(evidence.tests.sessionId);
  const scoped=(r:SessionReceipt|undefined,roles:SessionReceipt['role'][]):r is SessionReceipt=>!!r&&r.state==='succeeded'&&roles.includes(r.role)&&r.repository===candidate.repository&&r.headSha===candidate.headSha&&r.baseSha===candidate.baseSha&&Number.isFinite(r.finishedAt)&&r.finishedAt>=r.startedAt;
  if(policy.metadataOnlyPath&&(candidate.changedFiles.length!==1||candidate.changedFiles[0]!==policy.metadataOnlyPath||!/\.md$/i.test(policy.metadataOnlyPath)))reasons.push('Metadata-only publication changed files outside its expected ticket');
  if(!scoped(implementation,policy.metadataOnlyPath?['publication','implementation']:['implementation'])||implementation.sessionId!==evidence.implementationSessionId)reasons.push('Verified implementation session receipt missing');
  if(!scoped(reviewer,['review'])||reviewer.sessionId!==evidence.review.sessionId||reviewer.sessionId===evidence.implementationSessionId||!implementation||reviewer.startedAt<implementation.finishedAt)reasons.push('Separate fresh reviewer session receipt missing');
  if(!scoped(verifier,['review','verification'])||verifier.sessionId!==evidence.tests.sessionId||verifier.sessionId===evidence.implementationSessionId||!implementation||verifier.startedAt<implementation.finishedAt)reasons.push('Independent verification session receipt missing');
  if(evidence.review.headSha!==candidate.headSha||evidence.review.baseSha!==candidate.baseSha||!evidence.review.approved||!evidence.review.criteria.length||evidence.review.criteria.some(c=>!c.criterion.trim()||c.passed!==true)||evidence.review.blockingFindings.length)reasons.push('Independent review not approved for exact head/base and all criteria');
  if(evidence.tests.headSha!==candidate.headSha||evidence.tests.baseSha!==candidate.baseSha||!evidence.tests.commands.length||evidence.tests.commands.some(t=>!t.command.trim()||t.exitCode!==0))reasons.push('Independent test evidence is missing, stale or failed');
  if(!candidate.checksComplete)reasons.push('CI check list incomplete');
  if(candidate.checks.some(c=>c.headSha!==candidate.headSha||c.state==='failure'||c.state==='pending'))reasons.push('CI checks are stale, pending or failed');
  for(const name of policy.requiredCheckNames)if(!candidate.checks.some(c=>c.name===name&&c.headSha===candidate.headSha&&c.state==='success'))reasons.push('Required check not successful: '+name);
  if(!policy.allowTestOnly&&!candidate.checks.some(c=>c.headSha===candidate.headSha&&c.state==='success'))reasons.push('No verified CI success; project must explicitly permit independent tests without CI');
  return {allowed:reasons.length===0,reasons,requiresHuman};
}
/** Caller must load session receipts from the coordinator's protected attempt registry and fresh GitHub metadata. */
export async function mergeVerifiedPullRequest(params:{policy:ProjectMergePolicy;evidence:MergeEvidence;lookup:SessionLookup;readFresh:()=>Promise<MergeCandidate>;mergeExact:(repo:string,number:number,headSha:string)=>Promise<{merged:boolean;sha?:string}>}):Promise<{decision:MergeDecision;merged:boolean;sha?:string}>{
  const candidate=await params.readFresh();const decision=evaluateMergeGate(candidate,params.evidence,params.policy,params.lookup);
  if(!decision.allowed)return {decision,merged:false};
  // Recheck head/base and all gates immediately before the conditional GitHub merge.
  const fresh=await params.readFresh();const latest=evaluateMergeGate(fresh,params.evidence,params.policy,params.lookup);
  if(!latest.allowed||fresh.number!==candidate.number||fresh.repository!==candidate.repository||fresh.headSha!==candidate.headSha||fresh.baseSha!==candidate.baseSha)return {decision:{allowed:false,requiresHuman:latest.requiresHuman,reasons:[...latest.reasons,'PR changed before merge']},merged:false};
  const result=await params.mergeExact(fresh.repository,fresh.number,fresh.headSha);
  return {decision:latest,merged:result.merged===true,sha:result.sha};
}