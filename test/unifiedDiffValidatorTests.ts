import * as assert from 'node:assert/strict';
import { validateUnifiedDiff, applyValidatedUnifiedDiff, validateAndApplyUnifiedDiff, TrackedTextFile, DiffLimits } from '../src/orchestrator/review/unifiedDiffValidator';

const file:TrackedTextFile={path:'src/example.ts',mode:'100644',text:true};
const allow=[file];
const old='one\ntwo\nthree\nfour\nfive\n';
const patch=(body:string,p=file.path)=>'--- a/'+p+'\n+++ b/'+p+'\n'+body;
const replacement=patch('@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n');
const checked=validateUnifiedDiff(replacement,allow);assert.equal(checked.ok,true);
if(checked.ok){
  assert.equal(checked.normalizedDiff,replacement);assert.equal(checked.path,file.path);assert.equal(checked.additions,1);assert.equal(checked.deletions,1);assert.equal(checked.changedLines,2);assert.equal(checked.hunkCount,1);
  const applied=applyValidatedUnifiedDiff(old,checked);assert.equal(applied.ok,true);if(applied.ok)assert.equal(applied.updated,'one\nTWO\nthree\nfour\nfive\n');
  assert.equal(applyValidatedUnifiedDiff(old,{...checked,changedLines:99}).ok,false,'mutated validated result refused');
  assert.equal(applyValidatedUnifiedDiff(old,{...checked,normalizedDiff:checked.normalizedDiff+'\n'}).ok,false,'mutated normalized bytes refused');
}
function success(original:string,diff:string,expected:string,allowed:TrackedTextFile[]=allow,limits?:Partial<DiffLimits>){const result=validateAndApplyUnifiedDiff(original,diff,allowed,limits);assert.equal(result.ok,true, result.ok?'':result.reason);if(result.ok)assert.equal(result.updated,expected);}
function reject(diff:unknown,reason:string,allowed:TrackedTextFile[]=allow,limits?:Partial<DiffLimits>){const r=validateUnifiedDiff(diff,allowed,limits);assert.equal(r.ok,false,reason);if(!r.ok)assert.ok(r.reason.trim(),reason+' returns explicit reason');}
function rejectApply(original:unknown,diff:string,reason:string,limits?:Partial<DiffLimits>){const r=validateAndApplyUnifiedDiff(original,diff,allow,limits);assert.equal(r.ok,false,reason);if(!r.ok)assert.ok(r.reason.trim());}

success(old,replacement,'one\nTWO\nthree\nfour\nfive\n');
success(old,'diff --git a/src/example.ts b/src/example.ts\n'+replacement,'one\nTWO\nthree\nfour\nfive\n');
success(old,replacement.trimEnd(),'one\nTWO\nthree\nfour\nfive\n');
success(old,replacement+'\n','one\nTWO\nthree\nfour\nfive\n');
const transported=validateUnifiedDiff(replacement+'\n',allow);assert.equal(transported.ok,true);if(transported.ok)assert.equal(transported.normalizedDiff,replacement);
const spaced:TrackedTextFile={path:'src/with space.ts',mode:'100755',text:true};
success(old,'diff --git a/src/with space.ts b/src/with space.ts\n'+patch('@@ -1 +1 @@\n-one\n+ONE\n',spaced.path),'ONE\ntwo\nthree\nfour\nfive\n',[spaced]);
success(old,patch('@@ -0,0 +1 @@\n+zero\n'),'zero\n'+old);
success(old,patch('@@ -2,0 +3 @@\n+insert\n'),'one\ntwo\ninsert\nthree\nfour\nfive\n');
success(old,patch('@@ -5,0 +6 @@\n+end\n'),old+'end\n');
success(old,patch('@@ -1 +0,0 @@\n-one\n'),'two\nthree\nfour\nfive\n');
success(old,patch('@@ -5 +4,0 @@\n-five\n'),'one\ntwo\nthree\nfour\n');
success(old,patch('@@ -1 +1,2 @@\n-one\n+ONE\n+extra\n@@ -3 +4 @@\n-three\n+THREE\n'),'ONE\nextra\ntwo\nTHREE\nfour\nfive\n');
success(old,patch('@@ -1 +0,0 @@\n-one\n@@ -3 +2 @@\n-three\n+THREE\n'),'two\nTHREE\nfour\nfive\n');
success('',patch('@@ -0,0 +1 @@\n+new text in existing empty file\n'),'new text in existing empty file\n');
success('hello\n',patch('@@ -1 +0,0 @@\n-hello\n'),'');
success('\tåäö 🌲\n',patch('@@ -1 +1 @@\n-\tåäö 🌲\n+\tåäö 🌳\n'),'\tåäö 🌳\n');
success('hello\n',patch('@@ -1 +1 @@\n-hello\n+\n'),'\n');

// Every rejected input must remain fail-closed even if an attacker supplied
// its spelling in the purported tracked allowlist.
for(const p of ['../secret.ts','src/../../escape.ts','/etc/passwd','C:/Windows/system.ini','src\\evil.ts','src//evil.ts','src/./evil.ts','src/../evil.ts','src/test.ts:ads','src/test.ts.','src/test.ts ','src/NUL.ts','src/COM1','src/PRN.txt','src/%2e%2e/key.ts','src/test\t.ts','src/foo".ts','src/évil.ts','.git/config','.env','.github/workflows/ci.yml','.ssh/id_rsa','src/credentials.json','src/private-key.pem','src/secret/token.ts','deployment/setup.ts','infra/main.tf','package.json','src/requirements.txt','src/run.ps1','Dockerfile','Tickets/card.md'])reject(patch('@@ -1 +1 @@\n-a\n+b\n',p),'sensitive/ambiguous path '+JSON.stringify(p),[{path:p,mode:'100644',text:true}]);
reject(patch('@@ -1 +1 @@\n-a\n+b\n','src/other.ts'),'other file');
reject(patch('@@ -1 +1 @@\n-a\n+b\n','SRC/EXAMPLE.ts'),'case must match exactly');
reject(replacement,'symlink mode',[{...file,mode:'120000'} as any]);
reject(replacement,'submodule mode',[{...file,mode:'160000'} as any]);
reject(replacement,'unknown mode',[{...file,mode:'100664'} as any]);
reject(replacement,'binary inventory',[{...file,text:false} as any]);
reject(replacement,'duplicate case-insensitive inventory',[file,{...file,path:'SRC/EXAMPLE.TS'}]);
reject(replacement,'empty inventory',[]);
reject(replacement,'publisher may not accept malformed inventory',[{} as TrackedTextFile]);
reject('--- a/src/example.ts\n+++ b/src/other.ts\n@@ -1 +1 @@\n-a\n+b\n','rename without metadata');
reject('--- /dev/null\n+++ b/src/example.ts\n@@ -0,0 +1 @@\n+new\n','new file');
reject('--- a/src/example.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n','delete file');
reject('diff --git a/src/other.ts b/src/example.ts\n'+replacement,'mismatched git header');
reject('diff --git a/src/example.ts b/src/example.ts\nindex 1234567..abcdef0 100644\n'+replacement,'index metadata forbidden');
for(const metadata of ['old mode 100644\nnew mode 100755\n','new file mode 100644\n','deleted file mode 100644\n','similarity index 100%\nrename from src/example.ts\nrename to src/other.ts\n','GIT binary patch\nliteral 4\n1234\n','Binary files a/src/example.ts and b/src/example.ts differ\n','Index: src/example.ts\n'])reject('diff --git a/src/example.ts b/src/example.ts\n'+metadata+replacement,'unsupported metadata');
reject('--- a/src/example.ts\t2026-01-01\n+++ b/src/example.ts\n@@ -1 +1 @@\n-a\n+b\n','timestamp header');
reject('--- "a/src/example.ts"\n+++ "b/src/example.ts"\n@@ -1 +1 @@\n-a\n+b\n','quoted header');
reject(replacement+patch('@@ -1 +1 @@\n-a\n+b\n','src/other.ts'),'multi-file patch',[file,{...file,path:'src/other.ts'}]);
reject(patch('@@ -1,2 +1,2 @@\n-old\n--- a/src/other.ts\n+new\n+++ b/src/other.ts\n'),'injected second header within declared counts');
reject('```diff\n'+replacement+'```\n','markdown fence');
reject('Here is the diff:\n'+replacement,'prose prefix');
reject(replacement+'\n\n','excess trailing blank padding');
reject(replacement+'\n'+patch('@@ -1 +1 @@\n-a\n+b\n','src/other.ts'),'transport blank cannot conceal another file',[file,{...file,path:'src/other.ts'}]);
reject(replacement+'more prose','trailing content');
reject(replacement+'+extra\n','trailing extra hunk line');
reject(replacement.replace('\n','\r\n'),'CRLF');
for(const c of ['\0','\u0001','\u001b','\u007f','\u202e','\ufeff','\ufffd','\ud800','\udc00'])reject(replacement.replace('TWO','T'+c+'WO'),'invalid control or malformed Unicode');
reject(patch('@@ -1,2 +1,2 @@\n-one\n+ONE\n'),'truncated counts');
reject(patch('@@ -1,1 +1,1 @@\n-one\n-two\n+ONE\n'),'excess original lines');
reject(patch('@@ -1,1 +1,1 @@\n+ONE\n+TWO\n-one\n'),'excess new lines');
reject(patch('@@ -1 +1 @@\none\n'),'bare hunk line');
reject(patch('@@ -1 +1 @@\n-one\n+ONE\n\\ No newline at end of file\n'),'no-newline marker');
reject(patch('@@ -1 +1 @@\n one\n'),'context-only hunk');
reject(patch('@@ -0 +1 @@\n-one\n+ONE\n'),'zero start with nonzero count');
reject(patch('@@ -1 +0 @@\n-one\n+ONE\n'),'zero new start with nonzero count');
reject(patch('@@ --1 +1 @@\n-one\n+ONE\n'),'negative old start');
reject(patch('@@ -01 +1 @@\n-one\n+ONE\n'),'noncanonical leading zero');
reject(patch('@@ -1,999999999 +1 @@\n-one\n+ONE\n'),'oversized count');
reject(patch('@@ -1 +1 @@ unexpected heading\n-one\n+ONE\n'),'unsupported hunk header tail');
reject(patch('@@ -1 +2 @@\n-one\n+ONE\n'),'inconsistent first offset');
reject(patch('@@ -1 +1,2 @@\n-one\n+ONE\n+extra\n@@ -3 +3 @@\n-three\n+THREE\n'),'later offset ignores accumulated line delta');
reject(patch('@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n@@ -3 +3 @@\n-three\n+THREE\n'),'overlapping old/new range');
reject(patch('@@ -3 +3 @@\n-three\n+THREE\n@@ -1 +1 @@\n-one\n+ONE\n'),'unordered hunks');
reject(patch('@@ -0,0 +1 @@\n+a\n@@ -0,0 +2 @@\n+b\n'),'duplicate insertion location');
reject(patch('@@ -1000001 +1000001 @@\n-one\n+ONE\n'),'oversized offset');
reject(patch('@@ -1,0 +1,0 @@\n'),'empty hunk');
reject(patch(''),'missing hunks');
reject(null,'nonstring diff');
reject(replacement,'byte limit',allow,{maxBytes:20});
reject(replacement,'line limit',allow,{maxLines:4});
reject(replacement,'line byte limit',allow,{maxLineBytes:6});
reject(replacement,'changed line limit',allow,{maxChangedLines:1});
reject(patch('@@ -1 +1 @@\n-one\n+ONE\n@@ -3 +3 @@\n-three\n+THREE\n'),'hunk limit',allow,{maxHunks:1});
for(const limits of [{maxBytes:Infinity},{maxBytes:0},{maxBytes:200000},{maxLines:1.5},{bogus:42},null])reject(replacement,'invalid limit',allow,limits as any);

rejectApply('one\nwrong\nthree\nfour\nfive\n',replacement,'deletion mismatch');
rejectApply('wrong\ntwo\nthree\nfour\nfive\n',replacement,'context mismatch');
rejectApply('zero\none\ntwo\nthree\n',replacement,'no fuzz or offset adjustment');
rejectApply('one\n',replacement,'hunk exceeds original');
rejectApply(old,patch('@@ -6 +6 @@\n-not there\n+new\n'),'range outside original');
rejectApply(old,patch('@@ -6,0 +7 @@\n+outside\n'),'insertion beyond EOF');
rejectApply(old.slice(0,-1),replacement,'original missing newline');
rejectApply(old.replace('\n','\r\n'),replacement,'original CRLF');
rejectApply(old.replace('one','\0one'),replacement,'original contains NUL');
rejectApply(old,patch('@@ -1 +1 @@\n-one\n+one\n'),'applied no-op rejected');
rejectApply(old,replacement,'original size limit',{maxOriginalBytes:8});
rejectApply(old,replacement,'result size limit',{maxResultBytes:8});
rejectApply(Buffer.from(old),replacement,'caller must provide decoded text');
console.log('Unified diff validator: canonical single-file changes, exact application, offset/count and adversarial path/metadata/text/limit tests passed.');
