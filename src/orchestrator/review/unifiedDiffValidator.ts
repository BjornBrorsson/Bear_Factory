/**
 * Output-only patch gate. This module has no filesystem, Git or command APIs.
 * The caller must derive its exact allowlist from a trusted tracked-file
 * inventory (and decode original bytes as strict UTF-8 before applying).
 * Syntax validation is not a semantic code review or an execution approval.
 */
export interface TrackedTextFile { path: string; mode: '100644' | '100755'; text: true; }
export interface DiffLimits {
  maxBytes: number;
  maxHunks: number;
  maxLines: number;
  maxLineBytes: number;
  maxChangedLines: number;
  maxOriginalBytes: number;
  maxResultBytes: number;
  maxLineNumber: number;
}
const DEFAULT:DiffLimits={maxBytes:32*1024,maxHunks:16,maxLines:1500,maxLineBytes:4096,maxChangedLines:300,maxOriginalBytes:256*1024,maxResultBytes:256*1024,maxLineNumber:100000};
const HARD:DiffLimits={maxBytes:128*1024,maxHunks:64,maxLines:5000,maxLineBytes:16384,maxChangedLines:2000,maxOriginalBytes:1024*1024,maxResultBytes:1024*1024,maxLineNumber:1000000};
export interface ValidatedUnifiedDiff {
  ok:true; path:string; mode:TrackedTextFile['mode']; normalizedDiff:string;
  additions:number; deletions:number; hunkCount:number; changedLines:number;
}
export interface AppliedUnifiedDiff extends ValidatedUnifiedDiff { updated:string; }
export interface DiffValidationFailure { ok:false; reason:string; }
export type DiffValidationResult=ValidatedUnifiedDiff|DiffValidationFailure;
export type DiffApplyResult=AppliedUnifiedDiff|DiffValidationFailure;
type HunkLine={kind:' '|'-'|'+';text:string};
type Hunk={oldStart:number;oldCount:number;newStart:number;newCount:number;oldIndex:number;newIndex:number;lines:HunkLine[]};
type Parsed={result:ValidatedUnifiedDiff;hunks:Hunk[];limits:DiffLimits};
const fail=(reason:string):DiffValidationFailure=>({ok:false,reason});

function parseLimits(input?:Partial<DiffLimits>):DiffLimits|undefined {
  if(input!==undefined&&(!input||typeof input!=='object'||Array.isArray(input)))return undefined;
  const result={...DEFAULT};
  for(const [name,value] of Object.entries(input||{})){
    if(!Object.prototype.hasOwnProperty.call(DEFAULT,name))return undefined;
    const key=name as keyof DiffLimits;
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1||value>HARD[key])return undefined;
    result[key]=value;
  }
  return result;
}

// Reject ambiguous and platform/device paths even when an allowlist is supplied.
// Exact ASCII spelling with forward slash only makes a header unambiguous. A
// path containing ordinary interior spaces is allowed if the exact inventoried
// spelling is used; quoted paths, tabs and timestamps are not accepted.
function safePath(value:unknown):value is string {
  if(typeof value!=='string'||value.length<1||value.length>240)return false;
  const parts=value.split('/');
  return parts.every(p=>p.length>0&&p.length<=120&&/^[A-Za-z0-9_][A-Za-z0-9_. -]*$/.test(p)&&
    !/[. ]$/.test(p)&&!(/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(p)));
}

/** Additional hard deny independent of the exact inventory. Hidden entries,
 * credentials, runtime/private metadata, deployment/CI and dependency/build
 * control files are outside this first code-only lane. */
function sensitivePath(p:string):boolean {
  const parts=p.toLowerCase().split('/'),name=parts[parts.length-1];
  if(parts.some(s=>s.startsWith('.')||/^(?:secrets?|credentials?|private[-_]?keys?|node_modules|vendor|dist|build|coverage|runtime|scratch|infra(?:structure)?|deploy(?:ment|ments)?|terraform|kubernetes|k8s|ansible|ci|workflows?|tickets?)$/.test(s)))return true;
  if(/\.(?:pem|key|p12|pfx|jks|keystore|kdbx|crt|cer|gpg|asc|der|tf|tfvars|lock|sh|bash|zsh|ps1|bat|cmd)$/i.test(name))return true;
  if(/(?:^|[-_.])(?:credentials?|secrets?|passwords?|private[-_]?key|access[-_]?token|service[-_]?account)(?:[-_.]|$)/i.test(name))return true;
  if(/^(?:id_rsa|id_ed25519|known_hosts|authorized_keys|auth\.json|google-services\.json|googleservice-info\.plist|key\.properties|local\.properties|dockerfile(?:\..*)?|docker-compose(?:\..*)?|compose\.ya?ml|jenkinsfile|makefile|cmakelists\.txt|azure-pipelines\.ya?ml|package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.ya?ml|requirements(?:[-_.].*)?\.txt|pyproject\.toml|pipfile(?:\.lock)?|cargo\.(?:toml|lock)|go\.(?:mod|sum)|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.properties|pom\.xml|pubspec\.(?:ya?ml|lock))$/i.test(name))return true;
  return false;
}

function goodText(value:string):boolean {
  // LF and TAB allowed; no CR/NUL, hidden control characters, UTF-16 lone
  // surrogates, BOM or replacement glyph from a non-strict UTF-8 decoding.
  if(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u206f\ufeff\ufffd]/.test(value))return false;
  for(let i=0;i<value.length;i++){
    const c=value.charCodeAt(i);
    if(c>=0xd800&&c<=0xdbff){const n=value.charCodeAt(++i);if(!(n>=0xdc00&&n<=0xdfff))return false;}
    else if(c>=0xdc00&&c<=0xdfff)return false;
  }
  return true;
}

function trustedFiles(files:readonly TrackedTextFile[]):Map<string,TrackedTextFile>|undefined {
  if(!Array.isArray(files)||files.length<1||files.length>1000)return undefined;
  const result=new Map<string,TrackedTextFile>(),folded=new Set<string>();
  for(const file of files){
    if(!file||!safePath(file.path)||sensitivePath(file.path)||file.text!==true||!['100644','100755'].includes(file.mode)||folded.has(file.path.toLowerCase()))return undefined;
    result.set(file.path,{path:file.path,mode:file.mode,text:true});folded.add(file.path.toLowerCase());
  }
  return result;
}

const natural='(0|[1-9][0-9]{0,6})';
const headerPattern=new RegExp('^@@ -'+natural+'(?:,'+natural+')? \\+'+natural+'(?:,'+natural+')? @@$');
function parseHeader(line:string,limits:DiffLimits):Omit<Hunk,'lines'>|undefined {
  const m=line.match(headerPattern);if(!m)return undefined;
  const oldStart=Number(m[1]),oldCount=m[2]===undefined?1:Number(m[2]),newStart=Number(m[3]),newCount=m[4]===undefined?1:Number(m[4]);
  if(oldStart>limits.maxLineNumber||newStart>limits.maxLineNumber||oldCount>limits.maxLines||newCount>limits.maxLines||
     (oldCount>0&&oldStart===0)||(newCount>0&&newStart===0)||oldCount+newCount===0)return undefined;
  // For a zero-length side unified diff names the preceding line, not the
  // first line of a range. This preserves beginning/end insertion/deletion.
  const oldIndex=oldCount===0?oldStart:oldStart-1,newIndex=newCount===0?newStart:newStart-1;
  if(oldIndex+oldCount>limits.maxLineNumber||newIndex+newCount>limits.maxLineNumber)return undefined;
  return {oldStart,oldCount,newStart,newCount,oldIndex,newIndex};
}

function parseDiff(diff:unknown,allowedFiles:readonly TrackedTextFile[],overrides?:Partial<DiffLimits>):Parsed|DiffValidationFailure {
  const limits=parseLimits(overrides);if(!limits)return fail('Invalid or excessively permissive diff limits.');
  const allowed=trustedFiles(allowedFiles);if(!allowed)return fail('Tracked text allowlist is missing, ambiguous, sensitive, or contains an unsupported file type/mode.');
  if(typeof diff!=='string'||!diff.length||diff.length>limits.maxBytes||Buffer.byteLength(diff,'utf8')>limits.maxBytes)return fail('Diff is empty or exceeds the byte limit.');
  if(!goodText(diff))return fail('Diff contains CR, NUL, malformed text, or prohibited control characters.');
  const lines=diff.split('\n');if(lines[lines.length-1]==='')lines.pop();
  // Some CLI stdout renderers append exactly one blank transport line after an
  // already LF-terminated patch. An actual empty hunk line has a required
  // context/add/delete prefix, so this cannot hide a valid body line. Accept
  // at most one such empty line; all other trailing content remains invalid.
  if(diff.endsWith('\n\n')&&lines[lines.length-1]==='')lines.pop();
  if(lines.length>limits.maxLines||lines.some(l=>Buffer.byteLength(l,'utf8')>limits.maxLineBytes))return fail('Diff exceeds the line count or individual line byte limit.');
  let cursor=0;let gitHeader:string|undefined;
  if(lines[cursor]?.startsWith('diff --git '))gitHeader=lines[cursor++];
  if(!lines[cursor]?.startsWith('--- a/')||!lines[cursor+1]?.startsWith('+++ b/'))return fail('Expected one existing-file --- a/path and +++ b/path pair; extended metadata and new/deleted files are not allowed.');
  const selected=lines[cursor].slice(6),destination=lines[cursor+1].slice(6);cursor+=2;
  if(!safePath(selected)||!safePath(destination)||selected!==destination||sensitivePath(selected)||!allowed.has(selected))return fail('Diff is outside the exact tracked text allowlist or changes file identity.');
  if(gitHeader!==undefined&&gitHeader!=='diff --git a/'+selected+' b/'+selected)return fail('Git header does not exactly match the single approved file.');
  const mode=allowed.get(selected)!.mode,hunks:Hunk[]=[];
  let adds=0,deletes=0,delta=0,oldEnd=0,newEnd=0,previousOldIndex=-1,previousNewIndex=-1;
  while(cursor<lines.length){
    if(hunks.length>=limits.maxHunks)return fail('Diff exceeds the hunk limit.');
    const header=parseHeader(lines[cursor++],limits);if(!header)return fail('Malformed hunk header, unsupported metadata, or another file appeared in the diff.');
    const {oldIndex,newIndex,oldCount,newCount}=header;
    if(oldIndex<oldEnd||newIndex<newEnd||oldIndex<=previousOldIndex||newIndex<=previousNewIndex||newIndex!==oldIndex+delta)return fail('Hunk offsets overlap, are unordered, or do not match previous line-count changes.');
    let oldRead=0,newRead=0,hunkChanges=0;const body:HunkLine[]=[];
    while(oldRead<oldCount||newRead<newCount){
      const line=lines[cursor++];if(line===undefined)return fail('Hunk is truncated or its declared line counts do not match.');
      const kind=line[0];
      if(kind!==' '&&kind!=='-'&&kind!=='+')return fail('Unexpected hunk line; binary data, missing newline markers and metadata are not permitted.');
      // Avoid interpreting possible injected second-file headers as body lines,
      // even if an attacker supplied artificial counts to consume them.
      if(/^--- (?:a\/|\/dev\/null)|^\+\+\+ (?:b\/|\/dev\/null)/.test(line))return fail('Unexpected file header inside hunk.');
      if(kind!=='+'&&++oldRead>oldCount)return fail('Hunk contains too many original/deleted/context lines.');
      if(kind!=='-'&&++newRead>newCount)return fail('Hunk contains too many result/added/context lines.');
      if(kind==='+'){adds++;hunkChanges++;}else if(kind==='-'){deletes++;hunkChanges++;}
      if(adds+deletes>limits.maxChangedLines)return fail('Diff exceeds the changed-line limit.');
      body.push({kind,text:line.slice(1)});
    }
    if(!hunkChanges)return fail('Every hunk must contain an actual addition or deletion.');
    hunks.push({...header,lines:body});oldEnd=oldIndex+oldCount;newEnd=newIndex+newCount;previousOldIndex=oldIndex;previousNewIndex=newIndex;delta+=newCount-oldCount;
    // The next unread line must be another hunk header or EOF. No trailing
    // hunk body, metadata, second file, blank padding, or prose is accepted.
    if(cursor<lines.length&&!lines[cursor].startsWith('@@ '))return fail('Unexpected content after declared hunk counts; only another hunk or EOF is allowed.');
  }
  if(!hunks.length||!adds&&!deletes)return fail('Diff has no existing-file changes.');
  const normalizedDiff=['--- a/'+selected,'+++ b/'+selected,...hunks.flatMap(h=>[
    '@@ -'+h.oldStart+','+h.oldCount+' +'+h.newStart+','+h.newCount+' @@',...h.lines.map(l=>l.kind+l.text)
  ])].join('\n')+'\n';
  if(Buffer.byteLength(normalizedDiff,'utf8')>limits.maxBytes||normalizedDiff.split('\n').some(l=>Buffer.byteLength(l,'utf8')>limits.maxLineBytes))return fail('Normalized diff exceeds the byte or individual line limit.');
  return {result:{ok:true,path:selected,mode,normalizedDiff,additions:adds,deletions:deletes,hunkCount:hunks.length,changedLines:adds+deletes},hunks,limits};
}

/** Validate a single existing allowlisted tracked text file, with no side effects. */
export function validateUnifiedDiff(diff:unknown,allowedFiles:readonly TrackedTextFile[],limits?:Partial<DiffLimits>):DiffValidationResult {
  const parsed=parseDiff(diff,allowedFiles,limits);return 'result' in parsed?parsed.result:parsed;
}

function applyParsed(original:unknown,parsed:Parsed):DiffApplyResult {
  const {limits,result,hunks}=parsed;
  if(typeof original!=='string'||original.length>limits.maxOriginalBytes||Buffer.byteLength(original,'utf8')>limits.maxOriginalBytes)return fail('Original tracked text exceeds the byte limit or is not text.');
  if(!goodText(original)||original.length>0&&!original.endsWith('\n'))return fail('Original must be strict LF text ending in a newline (or empty); unsupported encoding or missing newline.');
  const source=original.length?original.slice(0,-1).split('\n'):[];
  if(source.length>limits.maxLineNumber)return fail('Original tracked text exceeds the bounded line-number range.');
  let oldCursor=0;const output:string[]=[];
  for(const h of hunks){
    if(h.oldIndex<oldCursor||h.oldIndex>source.length||h.oldIndex+h.oldCount>source.length)return fail('Hunk old range is outside the exact original file.');
    for(;oldCursor<h.oldIndex;oldCursor++)output.push(source[oldCursor]);
    if(output.length!==h.newIndex)return fail('Hunk result offset does not match the accumulated output.');
    for(const l of h.lines){
      if(l.kind!=='+'&&(oldCursor>=source.length||source[oldCursor]!==l.text))return fail('Hunk context or deletion does not match the exact original text.');
      if(l.kind!=='-')output.push(l.text);
      if(l.kind!=='+')oldCursor++;
    }
    if(oldCursor!==h.oldIndex+h.oldCount||output.length!==h.newIndex+h.newCount)return fail('Hunk line counts do not match the exact applied ranges.');
  }
  for(;oldCursor<source.length;oldCursor++)output.push(source[oldCursor]);
  if(output.length>limits.maxLineNumber)return fail('Result exceeds the bounded line-number range.');
  const updated=output.length?output.join('\n')+'\n':'';
  if(Buffer.byteLength(updated,'utf8')>limits.maxResultBytes)return fail('Applied result exceeds the byte limit.');
  if(updated===original)return fail('Applied patch is a no-op.');
  return {...result,updated};
}

/** Recommended entry point: verify the caller's trusted inventory and apply
 * against exact original bytes decoded as LF UTF-8. Never writes those bytes. */
export function validateAndApplyUnifiedDiff(original:unknown,diff:unknown,allowedFiles:readonly TrackedTextFile[],limits?:Partial<DiffLimits>):DiffApplyResult {
  const parsed=parseDiff(diff,allowedFiles,limits);return 'result' in parsed?applyParsed(original,parsed):parsed;
}

/** Apply an earlier validated result. Re-parse the normalized diff rather than
 * trusting mutable hunk objects or counts. For a fresh untrusted diff, prefer
 * validateAndApplyUnifiedDiff with the original trusted inventory. */
export function applyValidatedUnifiedDiff(original:unknown,validated:ValidatedUnifiedDiff,limits?:Partial<DiffLimits>):DiffApplyResult {
  if(!validated||validated.ok!==true)return fail('A valid normalized diff is required.');
  const parsed=parseDiff(validated.normalizedDiff,[{path:validated.path,mode:validated.mode,text:true}],limits);
  if(!('result' in parsed))return parsed;
  const check=parsed.result;
  if(check.normalizedDiff!==validated.normalizedDiff||check.path!==validated.path||check.mode!==validated.mode||
     check.additions!==validated.additions||check.deletions!==validated.deletions||check.hunkCount!==validated.hunkCount||check.changedLines!==validated.changedLines)return fail('Validated diff fields are inconsistent.');
  return applyParsed(original,parsed);
}
