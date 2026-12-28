import { strict as assert } from 'assert';
import { createHash } from 'crypto';
import { collectReviewEvidence, ReviewEvidenceInput } from '../src/orchestrator/review/reviewEvidenceCollector';
const repository='example/private-project',repositoryId=101,revision='a'.repeat(40),rootSha='b'.repeat(40);
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const gitBlob=(b:Buffer)=>createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex');
const png=(seed:number)=>{const b=Buffer.alloc(28);Buffer.from([137,80,78,71,13,10,26,10]).copy(b);b.writeUInt32BE(13,8);b.write('IHDR',12);b.writeUInt32BE(320,16);b.writeUInt32BE(200,20);b.writeUInt32BE(seed,24);return b;};
const jpeg=Buffer.from([0xff,0xd8,0xff,0xe0,0x01,0xff,0xd9]);
const webp=Buffer.alloc(20);webp.write('RIFF',0);webp.writeUInt32LE(12,4);webp.write('WEBPVP8X',8);
const lfsPointer=(oid:string,size:number)=>Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:'+oid+'\nsize '+size+'\n');
class Fixture{
 trees=new Map<string,any[]>();treePaths=new Map([['',rootSha]]);blobs=new Map<string,Buffer>();lfs=new Map<string,Buffer>();calls:string[]=[];lfsCalls:{oid:string;size:number}[]=[];
 repo:any={private:true,archived:false,full_name:repository,id:repositoryId};commit:any={sha:revision,commit:{tree:{sha:rootSha}}};
 badBlob?:string;wrongBlobSha?:string;truncatedTree?:string;wrongTree?:string;
 constructor(){this.trees.set(rootSha,[]);}
 tree(path:string):string{
  const existing=this.treePaths.get(path);if(existing)return existing;
  const i=path.lastIndexOf('/'),parent=i<0?'':path.slice(0,i),name=path.slice(i+1),parentSha=this.tree(parent);
  const sha=createHash('sha1').update('tree:'+path).digest('hex');this.treePaths.set(path,sha);this.trees.set(sha,[]);this.trees.get(parentSha)!.push({path:name,mode:'040000',type:'tree',sha});return sha;
 }
 add(path:string,bytes:Buffer,mode='100644',declaredSize=bytes.length):string{
  const i=path.lastIndexOf('/'),parent=i<0?'':path.slice(0,i),name=path.slice(i+1),sha=gitBlob(bytes);this.blobs.set(sha,bytes);this.trees.get(this.tree(parent))!.push({path:name,mode,type:'blob',sha,size:declaredSize});return sha;
 }
 addLfs(path:string,bytes:Buffer){const oid=hash(bytes);this.lfs.set(oid,bytes);this.add(path,lfsPointer(oid,bytes.length));return oid;}
 input(ticketMarkdown:string):ReviewEvidenceInput{return {repository,repositoryId,revision,ticketMarkdown,
  read:async suffix=>{this.calls.push(suffix);if(suffix==='')return this.repo;if(suffix==='/commits/'+revision)return this.commit;
   if(suffix.startsWith('/git/trees/')){const sha=suffix.slice('/git/trees/'.length),tree=this.trees.get(sha);if(!tree)throw Error('Missing fixture tree');return {sha:sha===this.wrongTree?'f'.repeat(40):sha,truncated:sha===this.truncatedTree,tree};}
   if(suffix.startsWith('/git/blobs/')){const sha=suffix.slice('/git/blobs/'.length),bytes=this.blobs.get(sha);if(!bytes)throw Error('Missing fixture blob');let content=bytes.toString('base64');if(sha===this.badBlob)content=Buffer.alloc(bytes.length,0).toString('base64');return {sha:sha===this.wrongBlobSha?'f'.repeat(40):sha,encoding:'base64',content};}
   throw Error('Unexpected non-read-only suffix');},
  downloadLfs:async object=>{this.lfsCalls.push(object);const bytes=this.lfs.get(object.oid);if(!bytes)throw Error('Missing LFS object');return bytes;}
 };}
}
async function main(){
 const f=new Fixture();
 const before=f.addLfs('tasks/demo/Verification/camp_before.png',png(1));
 f.addLfs('tasks/demo/Verification/camp_review.png',png(2));f.add('tasks/demo/Verification/camp_variant.jpg',jpeg);f.add('tasks/demo/Verification/wide.webp',webp);f.add('tasks/demo/Verification/details/close.png',png(3));
 f.add('tasks/demo/other.png',png(4));f.add('tasks/demo/extra.png',png(5));f.add('unrelated/private.png',png(99));
 f.add('tasks/demo/Verification/secret.png',png(6));f.add('tasks/demo/Verification/.hidden.png',png(7));f.add('tasks/demo/Verification/unsupported.svg',Buffer.from('<svg>'));f.add('tasks/demo/Verification/link.png',Buffer.from('unrelated/private.png'),'120000');
 f.add('tasks/demo/PROJECT_LOG.md',Buffer.from('![review image](tasks/demo/other.png)\n`Verification/extra.png`\n`unrelated/private.png`\n'));
 const direct=f.add('tasks/demo/Verification/extra.png',png(8));
 const text='Review `tasks/demo/Verification/` plus `tasks/demo/PROJECT_LOG.md`. ![do not expose this caption](tasks/demo/Verification/camp_before.png). ![external](https://example.invalid/x.png). `../unrelated/private.png` `tasks/demo/Verification/.hidden.png` `tasks/demo/Verification/secret.png` `tasks/demo/Verification/unsupported.svg`.';
 const got=await collectReviewEvidence(f.input(text));
 assert.equal(got.complete,true);assert.equal(got.attachments.length,7);assert.equal(got.attachments[0].sourcePath,'tasks/demo/Verification/camp_before.png');assert.equal(got.attachments[0].id,before);assert.equal(got.attachments[0].mimeType,'image/png');assert.ok(got.attachments.every(a=>a.id===hash(a.bytes)&&a.size===a.bytes.length&&!a.caption.includes('do not expose')));
 assert.ok(got.attachments.some(a=>a.mimeType==='image/jpeg'));assert.ok(got.attachments.some(a=>a.mimeType==='image/webp'));assert.ok(got.attachments.some(a=>a.sourcePath.endsWith('/details/close.png')));assert.ok(f.calls.includes('/git/blobs/'+direct));
 assert.equal(f.lfsCalls.length,2);assert.ok(!got.attachments.some(a=>/secret|hidden|svg|unrelated|link\.png/.test(a.sourcePath)));assert.ok(!f.calls.includes('/git/blobs/'+gitBlob(png(99))));
 assert.ok(got.attachments.findIndex(a=>a.sourcePath.includes('review'))<got.attachments.findIndex(a=>a.sourcePath.endsWith('wide.webp')),'verification priority is deterministic');
 const wrong=new Fixture();const wrongHash=wrong.add('proof/wrong.png',png(10));wrong.badBlob=wrongHash;
 const wrongSha=wrong.add('proof/identity.png',png(11));wrong.wrongBlobSha=wrongSha;
 const invalidLfs=wrong.add('proof/invalid.png',lfsPointer('f'.repeat(64),100));wrong.lfs.set('f'.repeat(64),Buffer.alloc(100));
 wrong.add('proof/badsize.png',lfsPointer('e'.repeat(64),100));wrong.lfs.set('e'.repeat(64),Buffer.alloc(99));
 wrong.add('proof/malformed.png',Buffer.from('version https://git-lfs.github.com/spec/v1\noid sha256:'+'1'.repeat(64)+'\nsize 100\nextra bad\n'));
 wrong.add('proof/svg.png',Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));wrong.add('proof/wrongtype.jpg',png(12));wrong.add('proof/tiny.png',Buffer.from([137,80,78,71,13,10,26,10]));
 wrong.add('proof/oversized.png',png(13),'100644',12*1024*1024+1);wrong.add('proof/link.png',png(14),'120000');
 wrong.add('proof/good.png',png(15));
 const miss=await collectReviewEvidence(wrong.input(['wrong','identity','invalid','badsize','malformed','svg','tiny','oversized','link','good','missing'].map(p=>'`proof/'+p+'.png`').join(' ')+' `proof/wrongtype.jpg`'));
 assert.equal(miss.complete,false);assert.deepEqual(miss.attachments.map(x=>x.sourcePath),['proof/good.png']);assert.ok(wrong.calls.includes('/git/blobs/'+invalidLfs));assert.equal(wrong.lfsCalls.length,2,'only exact pointers invoke LFS');assert.ok(!wrong.calls.includes('/git/blobs/'+gitBlob(png(13))),'oversized declared blob never fetched');
 const traversal=new Fixture();const disallowed=traversal.add('safe/target.png',png(20));traversal.add('safe/secret.png',png(21));traversal.add('safe/secretScreenshot.png',png(23));traversal.add('safe/link/child.png',png(22));const parent=traversal.trees.get(traversal.treePaths.get('safe')!)!.find(r=>r.path==='link');parent.mode='120000';parent.type='blob';
 const nope=await collectReviewEvidence(traversal.input('![x](https://example.invalid/safe/target.png) `../safe/target.png` `safe/%2e%2e/target.png` `safe\\target.png` `/safe/target.png` `safe/secret.png` `safe/secretScreenshot.png` `safe/link/child.png` `safe/target.svg`'));
 assert.equal(nope.attachments.length,0);assert.ok(!traversal.calls.includes('/git/blobs/'+disallowed));
 for(const field of [{private:false},{id:repositoryId+1},{full_name:'wrong/repo'},{archived:true}]){const bad=new Fixture();bad.repo={...bad.repo,...field};assert.deepEqual((await collectReviewEvidence(bad.input('`foo.png`'))).attachments,[]);assert.deepEqual(bad.calls,['']);}
 const stale=new Fixture();stale.commit.sha='d'.repeat(40);assert.equal((await collectReviewEvidence(stale.input('`foo.png`'))).complete,false);assert.equal(stale.calls.length,2);
 for(const badTree of ['truncated','wrong']){const bad=new Fixture();bad.add('proof.png',png(30));if(badTree==='truncated')bad.truncatedTree=rootSha;else bad.wrongTree=rootSha;const result=await collectReviewEvidence(bad.input('`proof.png`'));assert.equal(result.complete,false);assert.equal(result.attachments.length,0);assert.equal(bad.calls.length,3);}
 const duplicate=new Fixture();duplicate.add('Proof.png',png(31));duplicate.add('proof.png',png(32));assert.equal((await collectReviewEvidence(duplicate.input('`proof.png`'))).complete,false);
 const cap=new Fixture();for(let i=0;i<15;i++)cap.add('Verification/variant-'+String(i).padStart(2,'0')+'.png',png(100+i));
 const limited=await collectReviewEvidence(cap.input('`Verification/`'));assert.equal(limited.attachments.length,12);assert.equal(limited.considered,15);assert.equal(limited.skipped,3);assert.equal(limited.complete,false);
 // Reserve attempted transfer, not only successful attachments: repeated malicious LFS failures cannot consume unlimited bandwidth.
 const budget=new Fixture();const max=12*1024*1024;
 for(let i=0;i<8;i++){const oid=String(i).repeat(64);budget.add('Verification/image-'+i+'.png',lfsPointer(oid,max));budget.lfs.set(oid,Buffer.alloc(1));}
 const capBytes=await collectReviewEvidence(budget.input('`Verification/`'));assert.equal(capBytes.attachments.length,0);assert.equal(budget.lfsCalls.length,6);assert.ok(budget.lfsCalls.reduce((n,x)=>n+x.size,0)<=80*1024*1024);assert.equal(capBytes.complete,false);
 const maxLfs=new Fixture();maxLfs.add('proof.png',lfsPointer('a'.repeat(64),max+1));const rejected=await collectReviewEvidence(maxLfs.input('`proof.png`'));assert.equal(rejected.attachments.length,0);assert.equal(maxLfs.lfsCalls.length,0);
 const spaced=new Fixture();spaced.add('proof/Before Review.png',png(54));const spacedResult=await collectReviewEvidence(spaced.input('![before](<proof/Before Review.png>) proof/Before%20Review.png'));assert.equal(spacedResult.attachments.length,1);
 const logOnly=new Fixture();logOnly.add('tasks/demo/PROJECT_LOG.md',Buffer.from('`Verification/review.png`'));logOnly.addLfs('tasks/demo/Verification/review.png',png(55));const logResult=await collectReviewEvidence(logOnly.input('tasks/demo/PROJECT_LOG.md'));assert.equal(logResult.attachments.length,1);
 console.log('Review evidence collector tests passed: scoped private revision, Git/LFS digest, MIME, bounded discovery and transfer, strict paths and partial failure.');
}
main().catch(e=>{console.error(e);process.exit(1)});
