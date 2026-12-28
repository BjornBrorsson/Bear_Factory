import { createHash } from 'crypto';

export type ReviewEvidenceMime='image/png'|'image/jpeg'|'image/webp';
export interface ReviewEvidenceAttachment {
 id:string;sourcePath:string;mimeType:ReviewEvidenceMime;size:number;bytes:Buffer;caption:string;
}
export interface ReviewEvidenceCollection {
 attachments:ReviewEvidenceAttachment[];considered:number;skipped:number;complete:boolean;
}
/** The caller binds both callbacks to the same explicitly registered private repository.
 * downloadLfs must stream with the supplied expected size as a hard cap, and authenticate
 * only to the authorized Git LFS service; the collector additionally validates the returned bytes.
 */
export interface ReviewEvidenceInput {
 repository:string;repositoryId:number;revision:string;ticketMarkdown:string;
 read:(suffix:string)=>Promise<any>;
 downloadLfs:(object:{oid:string;size:number})=>Promise<Buffer|Uint8Array>;
}
const IMAGE=/\.(?:png|jpe?g|webp)$/i,VERIFICATION=/(?:^|\/)Verification$/i,LOG=/(?:^|\/)PROJECT_LOG\.md$/i;
const SHA1=/^[a-f0-9]{40}$/,SHA256=/^[a-f0-9]{64}$/;
const MAX_IMAGE=12*1024*1024,MAX_TOTAL=80*1024*1024,MAX_IMAGES=12,MAX_MARKDOWN=128*1024,MAX_LOG=64*1024;
const MAX_REFS=80,MAX_DIRS=6,MAX_LOGS=3,MAX_TREE_CALLS=48,MAX_TREE_ENTRIES=20000,MAX_LIST=5000,MAX_BLOB_CALLS=60;
const SENSITIVE=/(?:github_pat_|gh[pousr]_[A-Za-z0-9]{12,}|cfat_|sk-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{12,}|[A-Za-z0-9_-]{64,})/i;
const DENY=/(?:^|[ ._-])(?:secrets?|credentials?|passwords?|tokens?|private[ _-]?key|api[ _-]?key|auth(?:entication|orization)?|billing|payments?|wallet|certificates?)(?:$|[ ._-])/i;
interface TreeEntry{path:string;mode:string;type:string;sha:string;size?:number;}
interface References{images:string[];directories:string[];logs:string[];truncated:boolean;}
const sha1=(bytes:Buffer)=>createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
const sha256=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
function safePath(value:string):boolean{
 return value.length>0&&value.length<=240&&!/[\\\x00-\x1f\x7f%?#:@]/.test(value)&&!SENSITIVE.test(value)&&value.split('/').length<=12&&
  value.split('/').every(part=>/^[A-Za-z0-9_-][A-Za-z0-9_. -]*$/.test(part)&&!part.includes('..')&&!part.endsWith('.')&&!part.endsWith(' ')&&!DENY.test(part.replace(/([a-z0-9])([A-Z])/g,'$1 $2'))&&!/^(?:secret|credential|password|token|apikey|privatekey)(?:[A-Za-z0-9._ -]|$)/i.test(part));
}
function normalize(raw:string):string|undefined{
 let value=raw.trim().replace(/%20/gi,' ');
 if(value.startsWith('./'))value=value.slice(2);
 if(value.endsWith('/'))value=value.slice(0,-1);
 return safePath(value)?value:undefined;
}
function extractReferences(markdown:string):References{
 const images=new Set<string>(),directories=new Set<string>(),logs=new Set<string>();let truncated=false;
 const add=(raw:string)=>{
  const value=normalize(raw);if(!value)return;
  const target=IMAGE.test(value)?images:VERIFICATION.test(value)?directories:LOG.test(value)?logs:undefined;
  if(!target||target.has(value))return;
  const limit=target===images?MAX_REFS:target===directories?MAX_DIRS:MAX_LOGS;
  if(target.size>=limit){truncated=true;return;}target.add(value);
 };
 // Only explicit Markdown link targets/backticks plus literal Verification or PROJECT_LOG paths.
 for(const match of markdown.matchAll(/!?\[[^\]\r\n]{0,300}\]\(\s*(?:<([^>\r\n]{1,240})>|([^\)\r\n]{1,260}))\s*\)/g)){
  const target=(match[1]??match[2]).trim().replace(/\s+["'][^"'\r\n]{0,100}["']$/,'');add(target);
 }
 for(const match of markdown.matchAll(/(?<!`)`([^`\r\n]{1,240})`(?!`)/g))add(match[1]);
 for(const match of markdown.matchAll(/(?:^|[\s(\[])([A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*\/(?:Verification\/?|PROJECT_LOG\.md)|PROJECT_LOG\.md)(?=$|[\s`"'\]),.;:])/gi))add(match[1]);
 return {images:[...images],directories:[...directories],logs:[...logs],truncated};
}
function priority(filename:string):number{
 const base=filename.split('/').pop()!.toLowerCase();let score=0;
 for(const [term,weight] of [['before',12],['after',11],['review',10],['variant',9],['close',8],['wide',7]] as const)if(base.includes(term))score+=weight;
 return score;
}
function mime(bytes:Buffer,filename:string):ReviewEvidenceMime|undefined{
 const ext=filename.split('.').pop()!.toLowerCase();
 if(ext==='png'&&bytes.length>=24&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&bytes.readUInt32BE(8)===13&&bytes.toString('ascii',12,16)==='IHDR'&&bytes.readUInt32BE(16)>0&&bytes.readUInt32BE(20)>0)return 'image/png';
 if((ext==='jpg'||ext==='jpeg')&&bytes.length>=4&&bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff&&bytes[bytes.length-2]===0xff&&bytes[bytes.length-1]===0xd9)return 'image/jpeg';
 if(ext==='webp'&&bytes.length>=20&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP'&&bytes.readUInt32LE(4)===bytes.length-8&&['VP8 ','VP8L','VP8X'].includes(bytes.toString('ascii',12,16)))return 'image/webp';
 return undefined;
}
function pointer(bytes:Buffer):{oid:string;size:number}|undefined{
 if(bytes.length>512)return undefined;
 const text=bytes.toString('ascii');
 const m=/^version https:\/\/git-lfs\.github\.com\/spec\/v1\noid sha256:([a-f0-9]{64})\nsize ([1-9][0-9]{0,8})\n$/.exec(text);
 if(!m||!Buffer.from(text,'ascii').equals(bytes))return undefined;
 const size=Number(m[2]);return Number.isSafeInteger(size)?{oid:m[1],size}:undefined;
}
function caption(filename:string):string{
 return filename.split('/').pop()!.replace(IMAGE,'').replace(/[_-]+/g,' ').replace(/\s+/g,' ').slice(0,100).trim()||'Review image';
}
function isRegular(entry:TreeEntry|undefined):entry is TreeEntry&{size:number}{
 return !!entry&&entry.mode==='100644'&&entry.type==='blob'&&Number.isSafeInteger(entry.size)&&entry.size!>0;
}
/** Bounded revision-bound evidence collection. Never reads arbitrary URLs, source code, or unreferenced logs.
 * On partial/missing/unverified evidence, return only independently verified attachments and complete=false.
 */
export async function collectReviewEvidence(input:ReviewEvidenceInput):Promise<ReviewEvidenceCollection>{
 const out:ReviewEvidenceCollection={attachments:[],considered:0,skipped:0,complete:false};
 const {repository,repositoryId,revision,ticketMarkdown,read,downloadLfs}=input;
 if(typeof repository!=='string'||!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)||repository.split('/').some(v=>v==='.'||v==='..')||!Number.isSafeInteger(repositoryId)||repositoryId<=0||
  typeof revision!=='string'||!SHA1.test(revision)||typeof ticketMarkdown!=='string'||Buffer.byteLength(ticketMarkdown)>MAX_MARKDOWN)return out;
 let treeSha:string;
 try{
  const repo=await read('');if(repo?.private!==true||repo.archived!==false||repo.full_name!==repository||repo.id!==repositoryId)return out;
  const commit=await read('/commits/'+revision);if(commit?.sha!==revision||typeof commit.commit?.tree?.sha!=='string'||!SHA1.test(commit.commit.tree.sha))return out;
  treeSha=commit.commit.tree.sha;
 }catch{return out;}
 out.complete=true;
 let treeCalls=0,treeEntries=0,blobCalls=0,transfer=0;
 const trees=new Map<string,Map<string,TreeEntry>|null>();
 const fail=()=>{out.complete=false;};
 async function list(sha:string):Promise<Map<string,TreeEntry>|undefined>{
  if(trees.has(sha))return trees.get(sha)||undefined;
  if(++treeCalls>MAX_TREE_CALLS){fail();return undefined;}
  trees.set(sha,null);
  try{
   const response=await read('/git/trees/'+sha);
   if(response?.sha!==sha||response.truncated!==false||!Array.isArray(response.tree)||response.tree.length>MAX_LIST||treeEntries+response.tree.length>MAX_TREE_ENTRIES){fail();return undefined;}
   treeEntries+=response.tree.length;
   const entries=new Map<string,TreeEntry>(),seen=new Set<string>();
   for(const row of response.tree){
    if(!row||typeof row.path!=='string'||!row.path||row.path.length>255||row.path.includes('/')||/[\\\x00-\x1f\x7f]/.test(row.path)||row.path==='.'||row.path==='..'||typeof row.sha!=='string'||!SHA1.test(row.sha)||seen.has(row.path.toLowerCase())){fail();return undefined;}
    seen.add(row.path.toLowerCase());entries.set(row.path,row);
   }
   trees.set(sha,entries);return entries;
  }catch{fail();return undefined;}
 }
 async function lookup(filename:string):Promise<TreeEntry|undefined>{
  if(!safePath(filename))return undefined;let sha=treeSha;
  const segments=filename.split('/');
  for(let i=0;i<segments.length;i++){
   const entries=await list(sha);const row=entries?.get(segments[i]);if(!row)return undefined;
   if(i===segments.length-1)return row;
   if(row.mode!=='040000'||row.type!=='tree')return undefined;sha=row.sha;
  }return undefined;
 }
 function reserve(size:number):boolean{
  if(transfer+size>MAX_TOTAL){fail();return false;}transfer+=size;return true;
 }
 async function readBlob(entry:TreeEntry|undefined,max:number):Promise<Buffer|undefined>{
  if(!isRegular(entry)||entry.size>max||blobCalls>=MAX_BLOB_CALLS||!reserve(entry.size)){fail();return undefined;}
  blobCalls++;
  try{
   const response=await read('/git/blobs/'+entry.sha);
   const encodedLength=Math.ceil(entry.size/3)*4;
   if(response?.sha!==entry.sha||response.encoding!=='base64'||typeof response.content!=='string'||response.content.length>encodedLength+Math.ceil(encodedLength/60)*2+4){fail();return undefined;}
   const encoded=response.content.replace(/\r?\n/g,'');
   if(encoded.length!==encodedLength||!(/^[A-Za-z0-9+/]*={0,2}$/.test(encoded))){fail();return undefined;}
   const bytes=Buffer.from(encoded,'base64');
   if(bytes.length!==entry.size||bytes.toString('base64')!==encoded||sha1(bytes)!==entry.sha){fail();return undefined;}
   return bytes;
  }catch{fail();return undefined;}
 }
 const refs=extractReferences(ticketMarkdown);if(refs.truncated)fail();
 const candidates=new Map<string,number>(),directories=new Set<string>();
 function add(filename:string,rank:number){
  if(!safePath(filename)||!IMAGE.test(filename))return;
  if(!candidates.has(filename)&&candidates.size>=MAX_REFS){fail();return;}
  candidates.set(filename,Math.max(candidates.get(filename)||0,rank+priority(filename)));
 }
 function addDirectory(filename:string){if(!safePath(filename)||!VERIFICATION.test(filename))return;if(directories.size>=MAX_DIRS&&!directories.has(filename)){fail();return;}directories.add(filename);}
 refs.images.forEach(p=>add(p,100));refs.directories.forEach(addDirectory);
 // The explicitly referenced log may nominate evidence only within its own folder. No recursive logs.
 for(const filename of refs.logs){
  const bytes=await readBlob(await lookup(filename),MAX_LOG);if(!bytes)continue;
  const text=bytes.toString('utf8');if(!Buffer.from(text,'utf8').equals(bytes)||text.includes('\0')){fail();continue;}
  const logRefs=extractReferences(text);if(logRefs.truncated)fail();
  const folder=filename.includes('/')?filename.slice(0,filename.lastIndexOf('/')+1):'';
  function local(value:string):string|undefined{
   if(!folder||value.startsWith(folder))return value;
   // Explicit relative Verification references in the project log resolve beside that log.
   if(/^Verification(?:\/|$)/i.test(value))return folder+value;
   return undefined;
  }
  logRefs.images.forEach(p=>{const target=local(p);if(target)add(target,80)});
  logRefs.directories.forEach(p=>{const target=local(p);if(target)addDirectory(target)});
 }
 let scannedDirs=0;
 async function collectDirectory(directory:string,depth:number):Promise<void>{
  if(++scannedDirs>MAX_DIRS*4){fail();return;}
  const entry=await lookup(directory);if(!entry||entry.mode!=='040000'||entry.type!=='tree'){fail();return;}
  const rows=await list(entry.sha);if(!rows)return;
  // Read only explicitly referenced Verification trees and at most two nested ordinary directories.
  const children=[...rows.values()].filter(r=>safePath(directory+'/'+r.path)).sort((a,b)=>priority(b.path)-priority(a.path)||(a.path<b.path?-1:a.path>b.path?1:0));
  if(children.length>300)fail();
  for(const row of children.slice(0,300)){
   const filename=directory+'/'+row.path;
   if(isRegular(row)&&IMAGE.test(filename))add(filename,50);
   else if(depth<2&&row.mode==='040000'&&row.type==='tree')await collectDirectory(filename,depth+1);
  }
 }
 for(const directory of directories)await collectDirectory(directory,0);
 const ordered=[...candidates.entries()].sort((a,b)=>b[1]-a[1]||(a[0]<b[0]?-1:a[0]>b[0]?1:0));out.considered=ordered.length;
 let attachmentBytes=0;const included=new Set<string>();
 for(const [filename] of ordered){
  if(out.attachments.length>=MAX_IMAGES){fail();break;}
  const entry=await lookup(filename);
  let bytes=await readBlob(entry,MAX_IMAGE);if(!bytes)continue;
  const lfs=pointer(bytes);
  if(lfs){
   if(!SHA256.test(lfs.oid)||lfs.size>MAX_IMAGE||attachmentBytes+lfs.size>MAX_TOTAL||!reserve(lfs.size)){fail();continue;}
   try{
    const downloaded=await downloadLfs(lfs);
    if(!(downloaded instanceof Uint8Array)||downloaded.byteLength!==lfs.size){fail();continue;}
    bytes=Buffer.from(downloaded);
    if(sha256(bytes)!==lfs.oid){fail();continue;}
   }catch{fail();continue;}
  }
  const mimeType=mime(bytes,filename);if(!mimeType||bytes.length>MAX_IMAGE||attachmentBytes+bytes.length>MAX_TOTAL){fail();continue;}
  const id=sha256(bytes);if(included.has(id))continue;
  included.add(id);attachmentBytes+=bytes.length;
  out.attachments.push({id,sourcePath:filename,mimeType,size:bytes.length,bytes,caption:caption(filename)});
 }
 out.skipped=out.considered-out.attachments.length;
 return out;
}
