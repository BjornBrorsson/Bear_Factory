import { strict as assert } from 'assert';
import { collectScopeInventory } from '../src/orchestrator/review/scopeInventory';
const treeSha='a'.repeat(40),otherSha='d'.repeat(40),blobSha='b'.repeat(40),dirSha='c'.repeat(40);
const dir=(path:string)=>({path,mode:'040000',type:'tree',sha:dirSha});
const file=(path:string,size=100,mode='100644',type='blob',sha=blobSha)=>({path,size,mode,type,sha});
const query='/git/trees/'+treeSha+'?recursive=1';
const read=(rows:any[],overrides:any={})=>async(suffix:string)=>{
 assert.equal(suffix,query,'must fetch only exact recursive tree metadata, never a blob');
 return {sha:treeSha,truncated:false,tree:rows,...overrides};
};
async function main(){
 const rows=[
  dir('src'),dir('src/render'),dir('src/ui'),dir('src/lfs'),dir('src/.hidden'),dir('src/tests'),dir('src/credentials'),dir('src/workflows'),dir('src-old'),dir('outside'),
  file('src/render/world_renderer.gd',512),file('src/render/band_emission.gd',800),file('src/ui/portrait_view.gd',1500),file('src/render/landscape.gd',200),file('src/unrelated.py',300),
  file('src/explicit.ts',1024),file('src/render/huge.gd',30*1024+1),file('src/render/empty.gd',0),file('src/render/symlink.gd',10,'120000'),file('src/render/executable.gd',200,'100755'),
  file('src/render/binary.bin'),file('src/render/picture.png'),file('src/render/pointer.gd.lfs'),file('src/render/portrait.min.js'),file('src/lfs/portrait.gd'),file('src/.hidden/portrait.ts'),file('src/tests/portrait.test.ts'),file('src/oauthSession.ts'),file('src/api_key.ts'),file('src/privateKey.ts'),file('src/credentials/portrait.ts'),file('src/workflows/portrait.ts'),file('src/render/BuildPortrait.ts'),
  file('src-old/portrait.ts'),file('outside/portrait.ts'),file('src/link',10,'120000'),file('src/link/portrait.ts'),file('src/render/git-submodule',100,'160000','commit'),file('src/render/invalidSize.ts',1.25),
  file('src/render/'+'Z'.repeat(64)+'.ts')
 ];
 const first=await collectScopeInventory(read(rows),treeSha,['src/'],'Fix portrait renderer stripes in `src/explicit.ts`',['Verify deterministic band emission and landscape render']);
 assert.equal(first.complete,true);assert.equal(first.considered,rows.length);
 assert.equal(first.candidates[0].path,'src/explicit.ts','exact explicit path dominates lexical rank');
 const paths=first.candidates.map(c=>c.path);
 assert.ok(paths.includes('src/render/world_renderer.gd'),'renderer morphological match');
 assert.ok(paths.includes('src/render/band_emission.gd'),'acceptance criteria match');
 assert.ok(paths.includes('src/ui/portrait_view.gd'),'moderately relevant basename match');
 assert.ok(paths.includes('src/render/landscape.gd'),'moderate related-directory/criterion match');
 assert.ok(!paths.includes('src/unrelated.py'),'unrelated path omitted');
 assert.deepEqual(new Set(paths),new Set(['src/explicit.ts','src/render/world_renderer.gd','src/render/band_emission.gd','src/ui/portrait_view.gd','src/render/landscape.gd']),'symlink, executable, binary/LFS-like names, hidden, secrets, test harness, CI/build, oversized, malformed and unapproved paths excluded');
 assert.ok(first.candidates.every(c=>c.blobSha===blobSha&&c.size>0&&c.size<=30*1024&&Object.keys(c).sort().join(',')==='blobSha,path,size'),'only shortlisted metadata fields returned');
 const reversed=await collectScopeInventory(read([...rows].reverse()),treeSha,['src'],'Fix portrait renderer stripes in `src/explicit.ts`',['Verify deterministic band emission and landscape render']);
 assert.deepEqual(reversed,first,'stable ordering independent of input tree order and trailing slash');
 const noMatch=await collectScopeInventory(read(rows),treeSha,['src'],'Fix bug and add tests',['verify regression passes']);
 assert.equal(noMatch.complete,true);assert.equal(noMatch.candidates.length,0,'generic technical words do not send unrelated filenames');
 const unsafeExplicit=await collectScopeInventory(read(rows),treeSha,['src'],'Fix `src/credentials/portrait.ts` and `outside/portrait.ts`',[]);
 assert.ok(!unsafeExplicit.candidates.some(c=>c.path.includes('credentials')||c.path.startsWith('outside/')),'explicit mention cannot bypass scope or deny policy');
 const badTrees=[
  read(rows,{truncated:true}),read(rows,{sha:otherSha}),read(rows,{truncated:undefined}),read(rows,{tree:null}),
  read([...rows,file('src/render/../escape.gd')]),read([...rows,file('/absolute.gd')]),read([...rows,file('src\\bad.gd')]),
  read([...rows,file('src/render/WORLD_RENDERER.gd')]),read([...rows,rows[10]]),read([...rows,file('src/render/wrong.gd',100,'badmode')]),
  read(Array.from({length:25001},(_,i)=>file('f'+i+'.ts'))),async()=>{throw Error('private data never returned')}
 ];
 for(const source of badTrees){const out=await collectScopeInventory(source,treeSha,['src'],'portrait renderer',[]);assert.deepEqual(out,{candidates:[],considered:0,complete:false},'incomplete/ambiguous/malformed tree fails closed');}
 let calls=0;const never=async()=>{calls++;return {sha:treeSha,truncated:false,tree:rows}};
 for(const roots of [[],['.'],['/src'],['../src'],['src/../other'],['src/.hidden'],['src/tests'],['src/credentials'],['src','SRC/']])assert.equal((await collectScopeInventory(never,treeSha,roots,'portrait',[])).complete,false);
 assert.equal((await collectScopeInventory(never,'not-sha',['src'],'portrait',[])).complete,false);
 assert.equal(calls,0,'invalid approvals must not cause external reads');
 const missingAncestor=await collectScopeInventory(read([dir('src'),file('src/ghost/portrait.gd')]),treeSha,['src'],'portrait',[]);
 assert.equal(missingAncestor.candidates.length,0,'unproven ancestor rejected');
 const many=[dir('src'),...Array.from({length:100},(_,i)=>file('src/portrait_'+String(i).padStart(3,'0')+'.ts',100))];
 const shortlist=await collectScopeInventory(read(many),treeSha,['src'],'portrait',['verify']);
 assert.equal(shortlist.candidates.length,60,'shortlist hard bounded');assert.equal(shortlist.candidates[0].path,'src/portrait_000.ts');assert.equal(shortlist.candidates[59].path,'src/portrait_059.ts');
 const exactly=[dir('src'),...Array.from({length:24999},(_,i)=>file('src/portrait_'+String(i).padStart(5,'0')+'.ts',100))];
 const max=await collectScopeInventory(read(exactly),treeSha,['src'],'portrait',[]);assert.equal(max.complete,true);assert.equal(max.considered,25000);assert.equal(max.candidates.length,60);
 console.log('Scope inventory tests passed: verified bounded metadata, denied paths, exact roots/parents, deterministic lexical ranking and no-match/fail-closed behavior.');
}
main().catch(e=>{console.error(e);process.exit(1)});
