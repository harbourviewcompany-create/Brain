/** Browser transaction handoff. Pending identity survives uncertain responses
 * and reloads in this tab. This is a retry token, never a transaction authority. */
export type ExecutiveRequestDependencies={fetch:typeof fetch;storage:Pick<Storage,"getItem"|"setItem"|"removeItem">;identity:()=>string};
const pendingKey="brain-executive-pending-v1";
const safeId=(value:unknown):value is string=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const hex=(value:unknown)=>typeof value==="string"&&/^[a-f0-9]{64}$/.test(value);
const record=(value:unknown):value is Record<string,unknown>=>value!==null&&typeof value==="object"&&!Array.isArray(value);
export async function requestExecutive(path:string,body:Record<string,unknown>,operationId?:string,dependencies?:ExecutiveRequestDependencies):Promise<Response>{
  if(!["/api/brain/executive","/api/brain/executive?plan=1"].includes(path))throw Error("Invalid investigation request");
  const requestFetch=dependencies?.fetch??globalThis.fetch;
  const readiness=await requestFetch("/api/brain/executive?activation=1",{cache:"no-store"});
  if(!readiness.ok)throw Error("Executive readiness unavailable; no investigation submitted");
  const activation:unknown=await readiness.json();
  if(!record(activation)||!["legacy","anchored"].includes(String(activation.mode))||
    (activation.transaction_protocol!==undefined&&activation.transaction_protocol!==0&&activation.transaction_protocol!==1))throw Error("Executive readiness invalid; no investigation submitted");
  const payload=JSON.stringify(body),keyed=activation.mode==="legacy"&&activation.transaction_protocol===1;
  let storage:ExecutiveRequestDependencies["storage"]|undefined,saved:string|null=null;
  try{storage=dependencies?.storage??window.sessionStorage;saved=storage.getItem(pendingKey);}catch{
    if(keyed)throw Error("Investigation recovery storage unavailable; no investigation submitted");
  }
  if(!keyed){
    if(saved!==null)throw Error("Pending investigation requires transactional recovery before another action");
    return requestFetch(path,{method:"POST",headers:{"content-type":"application/json"},body:payload});
  }
  if(!storage)throw Error("Investigation recovery storage unavailable; no investigation submitted");
  let pending:{path:string;payload:string;id:string};
  if(saved!==null){
    const parsed:unknown=JSON.parse(saved);
    if(!record(parsed)||!safeId(parsed.id)||typeof parsed.path!=="string"||typeof parsed.payload!=="string")throw Error("Pending investigation record unavailable; retain it for recovery");
    if(parsed.path!==path||parsed.payload!==payload||(operationId!==undefined&&parsed.id!==operationId))throw Error("Retry the previous unconfirmed investigation before starting another");
    pending={path:parsed.path,payload:parsed.payload,id:parsed.id};
  }else{
    const id=operationId??(dependencies?.identity??(()=>"ui:"+crypto.randomUUID()))();
    if(!safeId(id))throw Error("Invalid investigation identity");
    pending={path,payload,id};
    storage.setItem(pendingKey,JSON.stringify(pending));
  }
  const response=await requestFetch(path,{method:"POST",headers:{"content-type":"application/json","idempotency-key":pending.id},body:payload});
  if(response.ok){
    const value:unknown=await response.clone().json();
    if(!record(value))throw Error("Investigation response unconfirmed; retry the same action");
    if(value.status==="already_attempted"){
      if(!record(value.state)||!hex(value.state.rootDigest)||!Number.isSafeInteger(value.state.sequence)||Number(value.state.sequence)<0)
        throw Error("Investigation budget response unconfirmed; retry the same action");
    }else{
      const receipt=value.receipt,event=value.event;
      if(!["committed","committed_reconciled"].includes(String(value.status))||!record(receipt)||!record(event)||
        receipt.format!=="brain-executive-receipt-v1"||!hex(receipt.rootDigest)||!Number.isSafeInteger(receipt.sequence)||Number(receipt.sequence)<1||receipt.operationId!==pending.id||!hex(receipt.requestFingerprint)||!hex(receipt.admissionDigest)||!hex(receipt.eventDigest)||
        receipt.eventDigest!==event.digest||receipt.rootDigest!==event.rootDigest||!record(event.after)||receipt.sequence!==event.after.sequence||!record(event.transaction)||event.transaction.operationId!==pending.id||
        event.transaction.requestFingerprint!==receipt.requestFingerprint||event.transaction.admissionDigest!==receipt.admissionDigest)
        throw Error("Investigation receipt unconfirmed; retry the same action");
    }
    // A competing response must not clear a newer pending record.
    if(storage.getItem(pendingKey)===JSON.stringify(pending))storage.removeItem(pendingKey);
  }else if(response.status===400||response.status===429){
    if(storage.getItem(pendingKey)===JSON.stringify(pending))storage.removeItem(pendingKey);
  }
  return response;
}
