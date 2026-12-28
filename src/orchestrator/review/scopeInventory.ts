/** Read-only lexical inventory of bounded candidate source paths, never source contents.
 * It is NOT proof that a blob is text, or permission to edit it. The caller must independently
 * verify the selected exact tree/blob bytes (including UTF-8, LFS, binary and secret checks).
 */
export interface ScopeInventory {
  candidates: {path:string;blobSha:string;size:number}[];
  /** Number of entries in a verified complete recursive tree, including excluded entries. */
  considered:number;
  complete:boolean;
}
const MAX_ENTRIES=25000,MAX_SOURCE=30*1024,MAX_CANDIDATES=60;
const SHA=/^[a-f0-9]{40}$/;
const CODE=/\.(?:ts|tsx|js|jsx|py|gd|cs|dart|rs|go|java|kt|cpp|c|h|hpp)$/i;
const MODES=new Map([['040000','tree'],['100644','blob'],['100755','blob'],['120000','blob'],['160000','commit']]);
// Reject access/security, money, deployment, tests/harnesses, generated and opaque artifacts.
// Tokens are split on camel case and separators so AuthService, foo.test.ts and api_key.ts fail too.
const DENY=new Set(('auth authentication authorization authorisation authorize oauth oidc saml sso login logout signin signout credential credentials secret secrets password passwords passwd passphrase token tokens jwt apikey accesskey privatekey certificate certificates cert certs pem ssh key keys iam rbac acl permission permissions security encrypt encryption decrypt decryption signing passwordreset payment payments billing checkout wallet subscription subscriptions invoicing invoice invoices finance financial ci cd pipeline pipelines workflow workflows deploy deployment deployments release releases infra infrastructure terraform docker dockerfile kubernetes k8s ansible build builds dist vendor vendors node_modules generated autogen bundle bundles min binary binaries lfs pointer pointers env config configs configuration settings test tests testing testcase testcases testharness harness harnesses spec specs fixtures fixture mocks mock stubs stub benchmarks benchmark ticket tickets migrations migration').split(' '));
const SECRET_NAME=/(?:github_pat_|gh[pousr]_[A-Za-z0-9]{12,}|cfat_|sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{12,}|[A-Za-z0-9_-]{64,})/i;
const STOP=new Set(('the a an and or to in for of from by on at is are was were be been being has have had do does it its this that these those can could should must not no all any when where while after before with without using use used via into out over under new existing current explicit single same one two three file files source code path paths folder folders directory directories project repo repository application app script scripts src lib library modules module core common util utils helper helpers main index base default service services manager managers controller controllers handler handlers model models data implementation implement change changes update updates add remove fix fixes bug bugfix issue issues regression test tests testing headless automated verify verification validation validate acceptance criteria criterion build compile lint typecheck suite pass passes ensure correct technical feature support works work behavior behaviour functionality logic function functions method methods class classes result results state states godot flutter node python typescript javascript dart java example examples case cases version values value return').split(' '));
function structuralPath(value:unknown):value is string {
  return typeof value==='string'&&value.length>0&&value.length<=4096&&!/[\\\x00-\x1f\x7f]/.test(value)&&
    value.split('/').every(part=>part.length>0&&part!=='.'&&part!=='..');
}
function tokens(value:string):string[]{
 return value.replace(/([a-z0-9])([A-Z])/g,'$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g,'$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}
function denied(path:string):boolean{
 if(SECRET_NAME.test(path))return true;
 return path.split('/').some(part=>{
  const lower=part.toLowerCase();
  if(lower.startsWith('.')||lower.includes('..')||DENY.has(lower)||/^__.*__$/.test(lower))return true;
  // Prefix protections for concatenated/common sensitive spellings, in addition to token matching.
  if(/^(?:auth(?:entication|orization|orisation)?|oauth|secret|credential|password|apikey|accesskey|privatekey|csrf|xsrf|jwt|payment|billing|deploy|test(?:ing|harness|case)?|workflow|migration)(?:[._-]|[A-Z0-9]|$)/i.test(part))return true;
  return tokens(part).some(word=>DENY.has(word));
 });
}
function safePath(value:string):boolean{
 return value.length<=200&&value.split('/').length<=10&&value.split('/').every(part=>/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))&&!denied(value);
}
function stem(word:string):string{
 if(word.length>5&&word.endsWith('ies'))return word.slice(0,-3)+'y';
 if(word.length>6&&word.endsWith('ers'))return word.slice(0,-3);
 if(word.length>5&&word.endsWith('ing'))return word.slice(0,-3);
 if(word.length>5&&word.endsWith('er'))return word.slice(0,-2);
 if(word.length>4&&word.endsWith('s')&&!word.endsWith('ss'))return word.slice(0,-1);
 return word;
}
function terms(value:string):Set<string>{
 return new Set(tokens(value).filter(t=>t.length>=3&&!/^\d+$/.test(t)&&!STOP.has(t)).map(stem).filter(t=>t.length>=3&&!STOP.has(t)));
}
function intersects(a:Set<string>,b:Set<string>):number{
 let count=0;for(const t of a)if(b.has(t))count++;return count;
}
function pathMention(body:string,filename:string):boolean{
 let offset=0;
 while(offset<body.length){const i=body.indexOf(filename,offset);if(i<0)return false;
  const left=i===0?'':body[i-1],right=body[i+filename.length]||'';
  if(!/[A-Za-z0-9_./-]/.test(left)&&!/[A-Za-z0-9_./-]/.test(right))return true;
  offset=i+filename.length;
 }
 return false;
}
const incomplete=():ScopeInventory=>({candidates:[],considered:0,complete:false});
/** Fetch only one exact recursive tree, reject incomplete/ambiguous metadata, and rank safe paths.
 * Root prefixes are explicitly authorized and matched case-sensitively at a slash boundary.
 * No filenames or error text from a rejected entry are returned to downstream model prompts.
 */
export async function collectScopeInventory(read:(suffix:string)=>Promise<any>,treeSha:string,roots:string[],objective:string,acceptanceCriteria:string[]):Promise<ScopeInventory>{
 if(typeof treeSha!=='string'||!SHA.test(treeSha)||!Array.isArray(roots)||!roots.length||roots.length>32||
    typeof objective!=='string'||!objective.trim()||objective.length>12000||!Array.isArray(acceptanceCriteria)||acceptanceCriteria.length>30||
    acceptanceCriteria.some(c=>typeof c!=='string'||c.length>1000))return incomplete();
 const approved=roots.map(r=>typeof r==='string'?r.replace(/\/$/,''):'');
 if(approved.some(r=>!structuralPath(r)||!safePath(r))||new Set(approved.map(r=>r.toLowerCase())).size!==approved.length)return incomplete();
 let response:any;try{response=await read('/git/trees/'+treeSha+'?recursive=1')}catch{return incomplete()}
 if(!response||response.sha!==treeSha||response.truncated!==false||!Array.isArray(response.tree)||response.tree.length>MAX_ENTRIES)return incomplete();
 // Keep exact path and case-folded uniqueness. Recursive GitHub tree output includes parent trees.
 const entries=new Map<string,any>(),folded=new Set<string>();
 for(const row of response.tree){
  if(!row||!structuralPath(row.path)||typeof row.sha!=='string'||!SHA.test(row.sha)||MODES.get(row.mode)!==row.type||!MODES.has(row.mode))return incomplete();
  const key=row.path.toLowerCase();if(folded.has(key))return incomplete();folded.add(key);entries.set(row.path,row);
 }
 const body=[objective,...acceptanceCriteria].join('\n');
 const objectiveTerms=terms(objective),criteriaTerms=terms(acceptanceCriteria.join('\n'));
 const explicit=new Set([...body.matchAll(/\x60([^\x60\r\n]{1,220})\x60/g)].map(m=>m[1]));
 const ranked:{path:string;blobSha:string;size:number;score:number}[]=[];
 for(const row of entries.values()){
  const filename=row.path as string;
  if(row.mode!=='100644'||row.type!=='blob'||!Number.isSafeInteger(row.size)||row.size<1||row.size>MAX_SOURCE||!safePath(filename)||!CODE.test(filename))continue;
  const root=approved.filter(r=>filename.startsWith(r+'/')).sort((a,b)=>b.length-a.length)[0];if(!root)continue;
  // Prove every parent is an exact ordinary tree entry; never traverse symlink/submodule ancestors.
  const parts=filename.split('/');let valid=true;
  for(let i=1;i<parts.length;i++){const ancestor=entries.get(parts.slice(0,i).join('/'));if(!ancestor||ancestor.mode!=='040000'||ancestor.type!=='tree'){valid=false;break;}}
  if(!valid)continue;
  const local=filename.slice(root.length+1),localParts=local.split('/');
  const base=terms(localParts.pop()!.replace(CODE,'')),dirs=terms(localParts.join('/'));
  const relevance=12*intersects(base,objectiveTerms)+10*intersects(base,criteriaTerms)+4*intersects(dirs,objectiveTerms)+3*intersects(dirs,criteriaTerms);
  const score=(explicit.has(filename)?10000:pathMention(body,filename)?5000:0)+relevance;
  if(score<=0)continue;
  ranked.push({path:filename,blobSha:row.sha,size:row.size,score});
 }
 ranked.sort((a,b)=>b.score-a.score||(a.path<b.path?-1:a.path>b.path?1:0));
 return {candidates:ranked.slice(0,MAX_CANDIDATES).map(({path,blobSha,size})=>({path,blobSha,size})),considered:entries.size,complete:true};
}
