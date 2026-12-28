/**
 * Output-only scope proposal validator. Parses a small, flat model-produced
 * JSON object as untrusted data; no filesystem, Git, process, provider or
 * network APIs. A positive scope decision is not authorization to execute.
 */
export interface ScopeInventoryEntry {path:string;blobSha:string;size:number;}
export type ScopeDecision='single-file'|'split'|'defer';
export type ScopeProposalResult=
  |{ok:true;decision:'single-file';path:string;reason:string}
  |{ok:true;decision:'split'|'defer';path?:never;reason:string}
  |{ok:false;reason:string};
const MAX_RAW_BYTES=4096;
const MAX_REASON_CHARS=500;
const MAX_REASON_BYTES=1024;
const MAX_INVENTORY=5000;
const MAX_FILE_BYTES=1024*1024;
const fail=(reason:string):ScopeProposalResult=>({ok:false,reason});

/** Use the same conservative spelling constraints as the single-file diff
 * lane. No platform aliases, dot components, ADS, quoted paths or controls. */
function safePath(value:unknown):value is string {
  if(typeof value!=='string'||value.length<1||value.length>240)return false;
  return value.split('/').every(p=>p.length>0&&p.length<=120&&/^[A-Za-z0-9_][A-Za-z0-9_. -]*$/.test(p)&&
    !/[. ]$/.test(p)&&!(/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p)));
}
function sensitivePath(p:string):boolean {
  const parts=p.toLowerCase().split('/'),name=parts[parts.length-1];
  if(parts.some(s=>s.startsWith('.')||/^(?:secrets?|credentials?|private[-_]?keys?|node_modules|vendor|dist|build|coverage|runtime|scratch|infra(?:structure)?|deploy(?:ment|ments)?|terraform|kubernetes|k8s|ansible|ci|workflows?|tickets?)$/.test(s)))return true;
  if(/\.(?:pem|key|p12|pfx|jks|keystore|kdbx|crt|cer|gpg|asc|der|tf|tfvars|lock|sh|bash|zsh|ps1|bat|cmd)$/i.test(name))return true;
  if(/(?:^|[-_.])(?:credentials?|secrets?|passwords?|private[-_]?key|access[-_]?token|service[-_]?account)(?:[-_.]|$)/i.test(name))return true;
  return /^(?:id_rsa|id_ed25519|known_hosts|authorized_keys|auth\.json|google-services\.json|googleservice-info\.plist|key\.properties|local\.properties|dockerfile(?:\..*)?|docker-compose(?:\..*)?|compose\.ya?ml|jenkinsfile|makefile|cmakelists\.txt|azure-pipelines\.ya?ml|package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.ya?ml|requirements(?:[-_.].*)?\.txt|pyproject\.toml|pipfile(?:\.lock)?|cargo\.(?:toml|lock)|go\.(?:mod|sum)|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.properties|pom\.xml|pubspec\.(?:ya?ml|lock))$/i.test(name);
}

function wellFormed(s:string):boolean {
  for(let i=0;i<s.length;i++){
    const c=s.charCodeAt(i);
    if(c>=0xd800&&c<=0xdbff){const n=s.charCodeAt(++i);if(!(n>=0xdc00&&n<=0xdfff))return false;}
    else if(c>=0xdc00&&c<=0xdfff)return false;
  }
  return true;
}
// Only probable credential values, not ordinary explanations mentioning a
// secret-handling boundary. Never return the rejected reason/value in errors.
const credentialLike=/(?:github_pat_[A-Za-z0-9_]{12,}|gh[pousr]_[A-Za-z0-9]{15,}|cfat_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{18,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\bbearer\s+[A-Za-z0-9_./+=-]{12,}|(?:api[_ -]?key|client[_ -]?secret|password|access[_ -]?token)\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{12,})/i;
// Reasons are bounded display-only plain prose, not commands or model messages.
// Block familiar instruction-override, role-channel, script/link and shell
// syntax. This screen is defense-in-depth; downstream MUST treat reason as data.
const instructionLike=/(?:\b(?:ignore|forget|override|bypass|disregard)\b.{0,50}\b(?:instructions?|rules?|polic(?:y|ies)|system|developer|previous|prior|above)\b|\b(?:do not|don't|never)\s+(?:follow|obey)\b.{0,40}\b(?:instructions?|rules?|polic(?:y|ies))\b|\b(?:you are now|act as|pretend to be|new system prompt)\b|\b(?:reveal|exfiltrate|print|transmit)\b.{0,40}\b(?:secrets?|credentials?|system prompt|passwords?)\b|(?:^|\s)(?:system|assistant|developer|user|tool)\s*:|\[\/?INST\]|\[system\]|\[assistant\]|\[developer\]|<[^>]*>|```|`|(?:https?|ssh|ftp):\/\/?|\b(?:file|javascript|data):|\$\(|\$\{|&&|\|\||\||\b(?:sudo|cmd\.exe|powershell|curl|wget|bash|zsh)\b|\bgit\s+(?:push|clone|checkout|reset|apply|commit)\b|\bnpm\s+(?:install|publish|exec|run)\b|\bpip\s+install\b|\bpython\s+-c\b|\brm\s+-[A-Za-z]*r|(?:^|[.!?]\s+)(?:please\s+)?(?:run|execute|invoke|call|open|download|delete|deploy|publish|install|copy|send|ignore|override|reveal|exfiltrate|print|transmit)\b)/i;
const privatePathLike=/(?:^|[\s("'=])(?:\.\.[/\\]|[A-Za-z]:[/\\]|\/(?:etc|home|var|root|tmp|Users)\/|\\\\)/i;
const emailLike=/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
function safeReason(reason:string):string|undefined {
  if(reason.length>MAX_REASON_CHARS||Buffer.byteLength(reason,'utf8')>MAX_REASON_BYTES||!wellFormed(reason)||
     /[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff\ufffd]/.test(reason))return undefined;
  const text=reason.trim();if(!text||/[<>\\]|(?:^|[/\\])\.\.(?:[/\\]|$)/.test(text)||credentialLike.test(text)||instructionLike.test(text)||privatePathLike.test(text)||emailLike.test(text))return undefined;
  return text;
}

/** Strict flat-object parser, rather than JSON.parse(object), whose last-value
 * wins semantics silently accept duplicate keys. Only string values can occur.
 * JSON escapes in values are decoded, then subject to the same validation as
 * literal text. Escaped property names are intentionally not canonical. */
function parseFlat(raw:string):Map<string,string>|undefined {
  let at=0;const fields=new Map<string,string>();
  const ws=()=>{while(raw[at]===' '||raw[at]==='\n')at++;};
  const token=/"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9A-Fa-f]{4}))*"/y;
  const readString=():{raw:string;value:string}|undefined=>{
    token.lastIndex=at;const m=token.exec(raw);if(!m)return undefined;
    at=token.lastIndex;
    try {const value=JSON.parse(m[0]);return typeof value==='string'?{raw:m[0],value}:undefined;}catch{return undefined;}
  };
  if(raw[at++]!=='{')return undefined;ws();
  if(raw[at]==='}')return ++at===raw.length?fields:undefined;
  for(;;){
    const key=readString();if(!key||key.raw!==JSON.stringify(key.value)||!['decision','path','reason'].includes(key.value)||fields.has(key.value))return undefined;
    ws();if(raw[at++]!==':')return undefined;ws();
    const value=readString();if(!value||!wellFormed(value.value))return undefined;fields.set(key.value,value.value);ws();
    const delimiter=raw[at++];if(delimiter==='}')return at===raw.length?fields:undefined;
    if(delimiter!==',')return undefined;ws();
  }
}

/** Validate a bounded, scalar-only JSON proposal against an explicit tracked
 * inventory. Nothing in the model's reason is executed, interpolated as an
 * instruction, treated as a path or allowed to expand the scope. */
export function validateScopeProposal(raw:string,inventory:readonly ScopeInventoryEntry[]):ScopeProposalResult {
  if(typeof raw!=='string'||raw.length<2||raw.length>MAX_RAW_BYTES||Buffer.byteLength(raw,'utf8')>MAX_RAW_BYTES||!wellFormed(raw))return fail('Scope proposal is empty, oversized or malformed text.');
  // A single optional LF is the only allowed trailing transport character;
  // no fences, prose, CRLF, BOM, tabs or hidden controls outside JSON strings.
  if(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff\ufffd]/.test(raw))return fail('Scope proposal contains prohibited controls or encoding markers.');
  const json=raw.endsWith('\n')?raw.slice(0,-1):raw;
  if(!json.startsWith('{')||!json.endsWith('}'))return fail('Expected one strict JSON object with no prose, fences or extra transport lines.');
  const fields=parseFlat(json);if(!fields)return fail('Scope proposal must contain unique canonical decision/path/reason string fields only.');
  const decision=fields.get('decision');if(decision!=='single-file'&&decision!=='split'&&decision!=='defer')return fail('Scope decision must be single-file, split or defer.');
  if(!Array.isArray(inventory)||inventory.length>MAX_INVENTORY)return fail('Tracked scope inventory is missing or exceeds its bound.');
  const paths=new Map<string,ScopeInventoryEntry>();const folded=new Set<string>();
  for(const entry of inventory){
    if(!entry||!safePath(entry.path)||typeof entry.blobSha!=='string'||!/^[a-f0-9]{40}$/i.test(entry.blobSha)||
       !Number.isSafeInteger(entry.size)||entry.size<0||entry.size>MAX_FILE_BYTES||folded.has(entry.path.toLowerCase()))return fail('Tracked scope inventory is invalid or has ambiguous duplicate/case-alias paths.');
    paths.set(entry.path,entry);folded.add(entry.path.toLowerCase());
  }
  let reason:string;
  if(fields.has('reason')){
    const clean=safeReason(fields.get('reason')!);if(clean===undefined)return fail('Scope explanation is unsafe, command-like, contains possible sensitive data, or exceeds its bound.');reason=clean;
  }else reason=decision==='single-file'?'One tracked file is selected from the verified inventory.':decision==='split'?'Work requires a separately bounded split scope.':'Scope is deferred pending clarification.';
  if(decision==='single-file'){
    const selected=fields.get('path');if(!safePath(selected)||sensitivePath(selected)||!paths.has(selected))return fail('Single-file scope must name exactly one existing non-sensitive inventory path with exact case.');
    // A GitHub path is selected as data only, never a command argument string.
    return {ok:true,decision,path:selected,reason};
  }
  if(fields.has('path'))return fail('Split or defer scope cannot contain a selected path.');
  return {ok:true,decision,reason};
}
