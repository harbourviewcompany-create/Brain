/** BR-INT-003: actual browser handoff helper, synthetic HTTP and tab storage. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import ts from 'typescript';
const js=ts.transpileModule(fs.readFileSync('src/lib/executive-request.ts','utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
const {requestExecutive}=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
const path='/api/brain/executive',body={next_cycle:true},hex='a'.repeat(64);
function fixture(){
  const values=new Map(),posts=[];let protocol=1,mode='legacy',behavior='lost',generation=0;
  const storage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
  const deps={storage,identity:()=>`ui:fixture-${++generation}`,fetch:async(url,options)=>{
    if(url.endsWith('?activation=1'))return Response.json({mode,transaction_protocol:protocol});
    const id=options.headers['idempotency-key'];posts.push({url,options,id});
    if(behavior==='lost')throw Error('connection lost');
    if(behavior==='503')return Response.json({detail:'unconfirmed'},{status:503});
    if(behavior==='400'||behavior==='429')return Response.json({detail:'invalid'},{status:Number(behavior)});
    if(behavior==='bad-already')return Response.json({status:'already_attempted'});
    if(behavior==='already')return Response.json({status:'already_attempted',state:{rootDigest:hex,sequence:0}});
    if(behavior==='legacy')return Response.json({status:'committed'});
    const rootDigest=behavior==='bad-root'?'malformed':hex,sequence=behavior==='bad-sequence'?-1:1;
    const binding={operationId:behavior==='wrong'?'another':id,requestFingerprint:hex,admissionDigest:hex};
    return Response.json({status:'committed_reconciled',receipt:{format:'brain-executive-receipt-v1',...binding,eventDigest:hex,rootDigest,sequence},event:{digest:hex,rootDigest,after:{sequence},transaction:binding}});
  }};
  return {deps,values,posts,set:(b,p=1,m='legacy')=>{behavior=b;protocol=p;mode=m;}};
}
for(const endpoint of [path,path+'?plan=1']){
  const f=fixture();await assert.rejects(()=>requestExecutive(endpoint,body,undefined,f.deps));
  const id=f.posts[0].id;assert.equal(f.values.size,1);
  // A new invocation represents a page reload, using only persisted tab bytes.
  f.set('503');assert.equal((await requestExecutive(endpoint,body,undefined,f.deps)).status,503);assert.equal(f.posts[1].id,id);
  const postCount=f.posts.length;
  await assert.rejects(()=>requestExecutive(endpoint,{objective:'deployment_alignment'},undefined,f.deps),/previous unconfirmed/);assert.equal(f.posts.length,postCount);
  f.set('wrong');await assert.rejects(()=>requestExecutive(endpoint,body,undefined,f.deps),/receipt unconfirmed/);assert.equal(f.values.size,1);
  f.set('ok');assert.equal((await requestExecutive(endpoint,body,undefined,f.deps)).status,200);assert.equal(f.posts.at(-1).id,id);assert.equal(f.values.size,0);
  await requestExecutive(endpoint,body,undefined,f.deps);assert.notEqual(f.posts.at(-1).id,id);
}
for(const status of ['bad-root','bad-sequence','bad-already']){const f=fixture();f.set(status);await assert.rejects(()=>requestExecutive(path,body,undefined,f.deps));assert.equal(f.values.size,1);}
const command=fixture();command.set('ok');await requestExecutive(path,body,'command:op2-'+hex,command.deps);assert.equal(command.posts[0].id,'command:op2-'+hex);
for(const status of ['400','429','already']){
  const f=fixture();f.set(status);await requestExecutive(path,body,undefined,f.deps);assert.equal(f.values.size,0);
}
for(const [protocol,mode] of [[0,'legacy'],[1,'anchored']]){
  const f=fixture();f.set('legacy',protocol,mode);await requestExecutive(path,body,undefined,f.deps);assert.equal(f.posts[0].id,undefined);assert.equal(f.values.size,0);
}
const downgrade=fixture();await assert.rejects(()=>requestExecutive(path,body,undefined,downgrade.deps));downgrade.set('legacy',0);
await assert.rejects(()=>requestExecutive(path,body,undefined,downgrade.deps),/transactional recovery/);assert.equal(downgrade.posts.length,1);
const broken=fixture();broken.deps.storage.setItem=()=>{throw Error('storage denied');};broken.set('ok');
await assert.rejects(()=>requestExecutive(path,body,undefined,broken.deps));assert.equal(broken.posts.length,0);
const invalid=fixture();invalid.set('ok',2);await assert.rejects(()=>requestExecutive(path,body,undefined,invalid.deps));assert.equal(invalid.posts.length,0);
for(const file of ['src/components/observatory/CognitiveExecutivePanel.tsx','src/components/observatory/LivingCognitiveMachine.tsx']){
  const source=fs.readFileSync(file,'utf8');assert(source.includes('requestExecutive('));assert(!source.includes('fetch("/api/brain/executive",{method:"POST"'));
}
console.log('BR-INT-003 browser handoff: persistent identity, reload/retry, conflicts, receipt binding, downgrade and both callers passed');
