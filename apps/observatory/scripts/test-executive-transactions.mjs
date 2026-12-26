/** BR-INT-003: real ledger, deterministic synthetic storage, no external IO. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import ts from 'typescript';
const dir=fs.mkdtempSync(path.resolve('.transaction-test-'));
const compiled=new Set();
function compile(file){
  const target=path.join(dir,path.basename(file,'.ts')+'.mjs');
  if(compiled.has(file))return target;
  compiled.add(file);
  const js=ts.transpileModule(fs.readFileSync(file,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const dependencies=[];
  fs.writeFileSync(target,js.replace(/(from\s+|import\s+)(["'])(\.\/[^"']+)\2/g,(_,p,q,s)=>{
    const dep=path.resolve(path.dirname(file),s+'.ts');dependencies.push(dep);return p+q+'./'+path.basename(dep,'.ts')+'.mjs'+q;
  }));
  dependencies.forEach(compile);return target;
}
try{
  const {executiveLedger}=await import(pathToFileURL(compile(path.resolve('src/lib/executive-ledger.ts'))));
  assert.equal(typeof executiveLedger({},'a'.repeat(64),'fixture').transact,'function','durable transaction entrypoint must exist');
  const {SOURCES}=await import(pathToFileURL(compile(path.resolve('src/lib/executive-model.ts'))));
  const {requestFingerprint}=await import(pathToFileURL(compile(path.resolve('src/lib/executive-transactions.ts'))));
  const root='a'.repeat(64),prefix='fixture',request={trigger:'operator',objective:'dependency_currency'};
  const time=i=>new Date(Date.UTC(2026,0,1,i)).toISOString();
  function fixture(){
    const data=new Map();let revision=0,writes=0,reads=0,fail=null,dead=false,hook=null;
    const check=()=>{if(dead)throw Error('process stopped');};
    async function write(kind,p,value,expected){
      check();const position=++writes;
      if(fail?.position===position&&fail.when==='before'){dead=true;throw Error('power loss');}
      if(kind==='create'?data.has(p):(data.get(p)?.etag??null)!==expected)throw Error('conditional conflict');
      data.set(p,{value:structuredClone(value),etag:String(++revision)});
      if(hook)await hook(kind,p,value);
      if(fail?.position===position&&fail.when==='after'){dead=true;throw Error('power loss');}
    }
    const storage={read:async p=>{check();reads++;return data.has(p)?structuredClone(data.get(p)):null;},
      create:(p,v)=>write('create',p,v),publish:(p,v,e)=>write('publish',p,v,e)};
    return {data,storage,ledger:()=>executiveLedger(storage,root,prefix),get writes(){return writes;},get reads(){return reads;},
      crash:(position,when)=>{fail={position,when};},restart:()=>{dead=false;fail=null;},hook:f=>{hook=f;}};
  }
  const observe=(at,objective)=>SOURCES[objective].map(source=>({source,observedAt:at,failure:null,raw:JSON.stringify(
    source==='installed_next'?{name:'next',version:'15.5.24'}:source==='npm_next_tags'?{latest:'16.0.0'}:
    source==='deployment_metadata'?{commit:'b'.repeat(40)}:{ref:'refs/heads/main',object:{type:'commit',sha:'b'.repeat(40)}})}));
  let calls=0;
  const acquisition=at=>({protocol:1,mode:'read_only_repeatable',acquire:async(objective,context)=>{calls++;assert.equal(context.operationId.length>0,true);return {startedAt:at,completedAt:at,observations:observe(at,objective)};}});
  const f=fixture();
  const first=await f.ledger().transact('op:first',request,acquisition(time(0)),()=>time(0));
  assert.equal(first.status,'committed');assert.equal(first.receipt.sequence,1);assert.equal(first.event.digest,first.receipt.eventDigest);
  const writesPerTransaction=f.writes;
  const retry=await f.ledger().transact('op:first',{objective:'dependency_currency',trigger:'operator'},acquisition(time(1)),()=>time(1));
  assert.equal(retry.receipt.eventDigest,first.event.digest);assert.equal(calls,1);
  assert.equal(requestFingerprint(root,request),requestFingerprint(root,{objective:'dependency_currency',trigger:'operator'}));
  await assert.rejects(()=>f.ledger().transact('op:first',{...request,objective:'deployment_alignment'},acquisition(time(1)),()=>time(1)),/identity_conflict/);
  for(const bad of ['', '../bad', 'x'.repeat(129), '__proto__/head'])await assert.rejects(()=>f.ledger().transact(bad,request,acquisition(time(1)),()=>time(1)));
  await assert.rejects(()=>f.ledger().transact('bad-contract',request,{acquire:async()=>[]},()=>time(1)),/contract_required/);
  await assert.rejects(()=>f.ledger().transact('bad-request',{...request,cancel:true},acquisition(time(1)),()=>time(1)),/request_invalid/);
  assert.equal((await f.ledger().read()).state.sequence,1);
  // Every immutable/CAS write cut, before and after, stops all further IO.
  // New ledger instance recovers without any process-local candidate state.
  for(let cut=1;cut<=writesPerTransaction;cut++)for(const when of ['before','after']){
    const t=fixture();t.crash(cut,when);
    await assert.rejects(()=>t.ledger().transact('crash',request,acquisition(time(0)),()=>time(0)));
    const evidenceDurable=[...t.data.keys()].some(p=>p.includes('/acquisitions/'));
    t.restart();const before=calls;
    const recovered=await t.ledger().transact('crash',request,acquisition(time(24)),()=>time(24));
    assert.equal(recovered.receipt.sequence,1,`write ${cut} ${when}`);
    assert.equal((await t.ledger().read()).state.sequence,1);
    if(evidenceDurable)assert.equal(calls,before,`durable evidence reused at ${cut} ${when}`);
    assert.equal((await t.ledger().transaction('crash')).event.digest,recovered.receipt.eventDigest);
  }
  // Exercise the same cut matrix when index insertion splits an existing
  // leaf and when it descends an existing branch. Previous receipts survive.
  let indexedCuts=0;
  for(const seeds of [1,2]){
    const probe=fixture();
    for(let i=0;i<seeds;i++)await probe.ledger().transact('seed:'+i,request,acquisition(time(i)),()=>time(i));
    const start=probe.writes;await probe.ledger().transact('new',request,acquisition(time(seeds)),()=>time(seeds));
    const delta=probe.writes-start;
    for(let cut=1;cut<=delta;cut++)for(const when of ['before','after']){
      const t=fixture(),previous=[];
      for(let i=0;i<seeds;i++)previous.push((await t.ledger().transact('seed:'+i,request,acquisition(time(i)),()=>time(i))).receipt);
      t.crash(t.writes+cut,when);
      await assert.rejects(()=>t.ledger().transact('new',request,acquisition(time(seeds)),()=>time(seeds)));t.restart();
      assert.equal((await t.ledger().transact('new',request,acquisition(time(24)),()=>time(24))).receipt.sequence,seeds+1);
      for(let i=0;i<seeds;i++)assert.deepEqual((await t.ledger().transaction('seed:'+i)).receipt,previous[i]);
      indexedCuts++;
    }
  }
  // Acquisition limits are unchanged. A durable admission does not authorize
  // an unbounded capture window, future evidence or observations before it.
  for(const frame of [
    {startedAt:time(0),completedAt:time(1),observations:observe(time(0),'dependency_currency')},
    {startedAt:time(0),completedAt:time(2),observations:observe(time(2),'dependency_currency')},
    {startedAt:time(-1),completedAt:time(0),observations:observe(time(0),'dependency_currency')}
  ]){
    const t=fixture();
    await assert.rejects(()=>t.ledger().transact('bad-frame',request,{protocol:1,mode:'read_only_repeatable',acquire:async()=>frame},()=>time(1)));
    assert.equal((await t.ledger().read()).state.sequence,0);
  }
  // A conforming provider can return its original cached time frame following
  // a pre-persistence interruption; stable context identifies that same capture.
  const cached=fixture();let cachedContext;
  await assert.rejects(()=>cached.ledger().transact('cached',request,{protocol:1,mode:'provider_idempotency',acquire:async(_o,c)=>{cachedContext=c;throw Error('response lost');}},()=>time(0)));
  const cachedResult=await cached.ledger().transact('cached',request,{protocol:1,mode:'provider_idempotency',acquire:async(o,c)=>{assert.deepEqual(c,cachedContext);return {startedAt:time(0),completedAt:time(0),observations:observe(time(0),o)};}},()=>time(48));
  assert.equal(cachedResult.event.startedAt,time(0));
  // Admission reservation survives failed acquisition, including long downtime.
  const pending=fixture();let admissionContext;
  await assert.rejects(()=>pending.ledger().transact('pending',request,{protocol:1,mode:'provider_idempotency',acquire:async(_o,c)=>{admissionContext=c;throw Error('disconnect');}},()=>time(0)));
  let competitorCalls=0;
  await assert.rejects(()=>pending.ledger().transact('competitor',request,{protocol:1,mode:'read_only_repeatable',acquire:async()=>{competitorCalls++;return [];}},()=>time(1)),/admission_conflict/);
  await assert.rejects(()=>pending.ledger().run('operator',async()=>{competitorCalls++;return [];},()=>time(1)),/in_progress/);
  assert.equal(competitorCalls,0);
  const resumed=await pending.ledger().transact('pending',request,{protocol:1,mode:'provider_idempotency',acquire:async(o,c)=>{assert.deepEqual(c,admissionContext);return {startedAt:time(48),completedAt:time(48),observations:observe(time(48),o)};}},()=>time(48));
  assert.equal(resumed.event.startedAt,time(48));assert.equal(resumed.event.completedAt,time(48));
  // Actual scheduled dispatcher resumes yesterday's verified reservation
  // before deriving today's identity; operator reservations are never stolen.
  const midnight=fixture();let midnightContext;
  await assert.rejects(()=>midnight.ledger().scheduled({trigger:'scheduled'},{protocol:1,mode:'read_only_repeatable',acquire:async(_o,c)=>{midnightContext=c;throw Error('interrupted');}},()=>time(23)));
  assert.equal(midnightContext.operationId,'scheduled:2026-01-01');
  const nextDay=await midnight.ledger().scheduled({trigger:'scheduled'},acquisition(time(48)),()=>time(48));
  assert.equal(nextDay.receipt.operationId,midnightContext.operationId);assert.equal(nextDay.receipt.sequence,1);
  assert.equal((await midnight.ledger().transaction(midnightContext.operationId)).event.digest,nextDay.event.digest);
  await assert.rejects(()=>pending.ledger().scheduled({trigger:'operator'},acquisition(time(49)),()=>time(49)),/scheduled_request_invalid/);
  const operatorPending=fixture();await assert.rejects(()=>operatorPending.ledger().transact('operator-pending',request,{protocol:1,mode:'read_only_repeatable',acquire:async()=>{throw Error('stop');}},()=>time(0)));
  await assert.rejects(()=>operatorPending.ledger().scheduled({trigger:'scheduled'},acquisition(time(24)),()=>time(24)),/in_progress/);
  // Contract/request callbacks are snapshotted synchronously, before the
  // first storage await, including the scheduled entrypoint's initial read.
  for(const entry of ['transact','scheduled']){
    const t=fixture(),contract=acquisition(time(0)),mutable={trigger:entry==='scheduled'?'scheduled':'operator',...(entry==='scheduled'?{}:{objective:'dependency_currency'})};
    const read=t.storage.read;let changed=false;
    t.storage.read=async p=>{const result=await read(p);if(!changed){changed=true;contract.mode='invalid';contract.acquire=async()=>{throw Error('mutated callback');};mutable.trigger='invalid';}return result;};
    const result=entry==='scheduled'?await t.ledger().scheduled(mutable,contract,()=>time(0)):
      await t.ledger().transact('mutable-contract',mutable,contract,()=>time(0));
    assert.equal(result.receipt.sequence,1);assert.equal((await t.ledger().transaction(result.receipt.operationId)).event.digest,result.event.digest);
  }
  // Lost admission and completion acknowledgements reconcile via the same head.
  for(const phase of ['admission','completion']){
    const t=fixture();let thrown=false;
    t.hook(async(kind,_p,value)=>{if(kind==='publish'&&!thrown&&(phase==='admission'?value.pending!==null:value.pending===null)){thrown=true;throw Error('ack lost');}});
    assert.equal((await t.ledger().transact('ack',request,acquisition(time(0)),()=>time(0))).receipt.sequence,1);
    assert.equal(thrown,true);
  }
  // Deterministic acquisition barrier: two fresh calls cannot both finish with
  // different transaction receipts. Same identity can return the same receipt.
  for(const same of [true,false]){
    const t=fixture();let release,entered;const gate=new Promise(r=>{release=r;}),started=new Promise(r=>{entered=r;});
    const a=t.ledger().transact('race-a',request,{protocol:1,mode:'provider_idempotency',acquire:async(o)=>{entered();await gate;return {startedAt:time(0),completedAt:time(0),observations:observe(time(0),o)};}},()=>time(0));
    await started;
    const b=t.ledger().transact(same?'race-a':'race-b',request,{...acquisition(time(0)),mode:'provider_idempotency'},()=>time(0));
    const bResult=await Promise.allSettled([b]);release();const aResult=await Promise.allSettled([a]);
    const results=[...aResult,...bResult];
    assert.equal((await t.ledger().read()).state.sequence,1);
    if(same){assert(results.every(r=>r.status==='fulfilled'));assert.equal(results[0].value.receipt.eventDigest,results[1].value.receipt.eventDigest);}
    else{assert.equal(bResult[0].status,'rejected');assert.equal(await t.ledger().transaction('race-b'),null);}
  }
  // History advances far beyond the old 128-event acknowledgement limit.
  // Legacy API preserves the v2 index; historical receipts stay discoverable.
  for(let i=1;i<=140;i++)await f.ledger().run('operator',async o=>observe(time(i),o),()=>time(i));
  let readsBefore=f.reads;const ancient=await f.ledger().transact('op:first',request,acquisition(time(150)),()=>time(150));
  assert.equal(ancient.state.sequence,141);assert.equal(ancient.event.after.sequence,1);
  assert.equal(ancient.receipt.eventDigest,first.event.digest);assert(f.reads-readsBefore<=8,'historical indexed recovery must not scan all events');
  assert.equal((await f.ledger().history(4)).events.length,4);
  // Diverse identities exercise radix node splitting, branch/leaf lookup and
  // inherited roots. Receipts and events are immutable across index growth.
  const receipts=new Map([['op:first',first.receipt]]);
  for(let i=141;i<181;i++){
    const id='indexed:'+i;const result=await f.ledger().transact(id,request,acquisition(time(i)),()=>time(i));receipts.set(id,result.receipt);
  }
  for(const [id,receipt] of receipts){readsBefore=f.reads;assert.deepEqual((await f.ledger().transaction(id)).receipt,receipt);assert(f.reads-readsBefore<=70);}
  assert.equal(await f.ledger().transaction('absent'),null);
  // Tampered referenced evidence, index and event fail closed; missing objects
  // never turn into permission to reacquire or create another completion.
  for(const segment of ['/transaction-index/','/events/','/admissions/','/acquisitions/']){
    const t=fixture();
    if(segment==='/admissions/'||segment==='/acquisitions/'){
      const cut=segment==='/admissions/'?3:5;t.crash(cut,'before');
      await assert.rejects(()=>t.ledger().transact('corrupt',request,acquisition(time(0)),()=>time(0)));t.restart();
    }else await t.ledger().transact('corrupt',request,acquisition(time(0)),()=>time(0));
    const key=[...t.data.keys()].find(k=>k.includes(segment));assert(key,segment);
    const saved=structuredClone(t.data.get(key));t.data.set(key,{...saved,value:{...saved.value,tampered:true}});
    const before=calls;
    await assert.rejects(()=>t.ledger().transact('corrupt',request,acquisition(time(1)),()=>time(1)));
    assert.equal(calls,before);t.data.set(key,saved);
    assert.equal((await t.ledger().transact('corrupt',request,acquisition(time(1)),()=>time(1))).receipt.sequence,1);
  }
  for(const segment of ['/admissions/','/acquisitions/']){
    const t=fixture();await t.ledger().transact('finished',request,acquisition(time(0)),()=>time(0));
    const key=[...t.data.keys()].find(k=>k.includes(segment));t.data.delete(key);const before=calls;
    await assert.rejects(()=>t.ledger().transaction('finished'));await assert.rejects(()=>t.ledger().transact('finished',request,acquisition(time(1)),()=>time(1)));
    assert.equal(calls,before);
  }
  // Independently validate the recovered ancestry patch as well as the new
  // keyed path: legacy delayed ACKs traverse deeper than one predecessor.
  const legacy=fixture();let legacyAdvanced=false;
  legacy.hook(async(kind)=>{
    if(kind!=='publish'||legacyAdvanced)return;legacyAdvanced=true;
    for(let i=1;i<=3;i++)await legacy.ledger().run('operator',async o=>observe(time(i),o),()=>time(i));
    throw Error('legacy ack lost after later commits');
  });
  const legacyResult=await legacy.ledger().run('operator',async o=>observe(time(0),o),()=>time(0));
  assert.equal(legacyResult.status,'committed_reconciled');assert.equal(legacyResult.state.sequence,4);
  const legacyRace=fixture();let arrivals=0,releaseLegacy;
  const legacyGate=new Promise(r=>{releaseLegacy=r;});
  const contend=objective=>legacyRace.ledger().run('operator',async o=>{if(++arrivals===2)releaseLegacy();await legacyGate;return observe(time(0),o);},()=>time(0),objective);
  const contenders=await Promise.allSettled([contend('deployment_alignment'),contend('dependency_currency')]);
  assert.equal(contenders.filter(r=>r.status==='fulfilled').length,1,'legacy competitor must never acknowledge another candidate');
  assert.equal((await legacyRace.ledger().read()).state.sequence,1);
  // Real process death with disk-backed immutable objects, followed by a fresh
  // interpreter. This fixture certifies process recovery, not provider CAS.
  const {spawnSync}=await import('node:child_process');
  const worker=path.join(dir,'crash-worker.mjs');
  const ledgerUrl=pathToFileURL(compile(path.resolve('src/lib/executive-ledger.ts'))).href;
  fs.writeFileSync(worker,`
    import fs from 'node:fs';import path from 'node:path';
    import {executiveLedger} from ${JSON.stringify(ledgerUrl)};
    const [base,cut]=process.argv.slice(2),root='a'.repeat(64);
    const disk=p=>path.join(base,Buffer.from(p).toString('base64url')+'.json');
    const read=async p=>fs.existsSync(disk(p))?JSON.parse(fs.readFileSync(disk(p),'utf8')):null;
    let rev=0;
    const write=(p,value)=>fs.writeFileSync(disk(p),JSON.stringify({value,etag:String(Date.now())+':'+(++rev)}),{flush:true});
    const storage={read,create:async(p,v)=>{if(fs.existsSync(disk(p)))throw Error('exists');write(p,v);if(cut==='evidence'&&p.includes('/acquisitions/'))process.kill(process.pid,'SIGKILL');},
      publish:async(p,v,e)=>{if(((await read(p))?.etag??null)!==e)throw Error('cas');write(p,v);if(cut==='committed'&&v.pending===null)process.kill(process.pid,'SIGKILL');}};
    const result=await executiveLedger(storage,root,'fixture').transact('process-crash',{trigger:'operator',objective:'dependency_currency'},
      {protocol:1,mode:'read_only_repeatable',acquire:async()=>{
        if(cut==='recover')throw Error('must reuse durable evidence');
        return {startedAt:'2026-01-01T00:00:00.000Z',completedAt:'2026-01-01T00:00:00.000Z',observations:[{source:'installed_next',observedAt:'2026-01-01T00:00:00.000Z',raw:'{"name":"next","version":"15.5.24"}',failure:null},
          {source:'npm_next_tags',observedAt:'2026-01-01T00:00:00.000Z',raw:'{"latest":"16.0.0"}',failure:null}]};}},()=> '2026-01-01T00:00:00.000Z');
    console.log(JSON.stringify(result.receipt));
  `);
  for(const cut of ['evidence','committed']){
    const base=path.join(dir,'disk-'+cut);fs.mkdirSync(base);
    const killed=spawnSync(process.execPath,[worker,base,cut],{encoding:'utf8'});assert.equal(killed.signal,'SIGKILL',killed.stderr);
    const recovered=spawnSync(process.execPath,[worker,base,'recover'],{encoding:'utf8'});assert.equal(recovered.status,0,recovered.stderr);
    assert.equal(JSON.parse(recovered.stdout).sequence,1);
    const again=spawnSync(process.execPath,[worker,base,'recover'],{encoding:'utf8'});assert.equal(again.stdout,recovered.stdout);assert.equal(again.status,0,again.stderr);
  }
  // The original caller is paused after its CAS, while unrelated work advances
  // the head. Its completion is still its own event, never the newer result.
  const advanced=fixture();let advancedOnce=false;
  advanced.hook(async(kind,_p,value)=>{
    if(kind!=='publish'||value.pending!==null||advancedOnce)return;advancedOnce=true;
    for(let i=1;i<=3;i++)await advanced.ledger().run('operator',async o=>observe(time(i),o),()=>time(i));
    throw Error('delayed acknowledgement lost');
  });
  const advancedResult=await advanced.ledger().transact('advanced',request,acquisition(time(0)),()=>time(0));
  assert.equal(advancedResult.latest.after.sequence,4);assert.equal(advancedResult.event.after.sequence,1);
  assert.equal(advancedResult.status,'committed_reconciled');
  // Independent raw-chain inventory: the index must resolve exactly the
  // committed transaction events, and preserve every historical receipt.
  let raw=f.data.get('fixture/head.json').value.digest,transactionCount=0;
  while(raw){
    const event=f.data.get('fixture/events/'+raw+'.json').value;
    assert.equal(raw,event.digest);
    if(event.transaction){transactionCount++;assert.equal(receipts.get(event.transaction.operationId).eventDigest,raw);}
    raw=event.previousDigest;
  }
  assert.equal(transactionCount,receipts.size);
  console.log(`BR-INT-003 transaction certification passed: ${writesPerTransaction*2+indexedCuts} write cuts, CAS races, 181-event history, radix index, integrity and recovery`);
}finally{fs.rmSync(dir,{recursive:true,force:true});}
