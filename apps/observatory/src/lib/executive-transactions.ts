/** BR-INT-003. Immutable transaction artifacts; only the executive CAS head
 * grants admission or commits the receipt-index root. No separate authority. */
import { historicalDigest } from "./historical-memory";
import { isObjective, type Objective, type Trigger, type ExecutiveEvent } from "./executive-model";
import { createPlan, type PlanRequest } from "./investigation-planner";
import type { ExecutiveStorage } from "./executive-ledger";
export type TransactionRequest={trigger:Trigger;objective?:Objective;planRequest?:PlanRequest;workspaceProtocol?:1;planProtocol?:1;commandProtocol?:2};
export type TransactionBinding={operationId:string;requestFingerprint:string;admissionDigest:string};
export type TransactionReceipt=TransactionBinding & {format:"brain-executive-receipt-v1";rootDigest:string;eventDigest:string;sequence:number};
export type AcquisitionContext=TransactionBinding & {startedAt:string};
export type AcquisitionFrame={startedAt:string;completedAt:string;observations:ExecutiveEvent["observations"]};
export type TransactionAcquisition={protocol:1;mode:"read_only_repeatable"|"provider_idempotency";acquire:(objective:Objective,context:AcquisitionContext)=>Promise<AcquisitionFrame>};
export function acquisitionContract(value:TransactionAcquisition):TransactionAcquisition {
  if(!value||value.protocol!==1||!["read_only_repeatable","provider_idempotency"].includes(value.mode)||typeof value.acquire!=="function")throw Error("executive_acquisition_contract_required");
  return {protocol:1,mode:value.mode,acquire:value.acquire};
}
export const transactionHex=(x:unknown):x is string=>typeof x==="string"&&/^[a-f0-9]{64}$/.test(x);
export function operationIdentity(value:unknown):asserts value is string {
  if(typeof value!=="string"||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value))throw Error("executive_operation_identity_invalid");
}
export function normalizeTransactionRequest(value:TransactionRequest):TransactionRequest {
  if(Buffer.byteLength(JSON.stringify(value)??"null")>8192)throw Error("executive_transaction_request_budget");
  if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).some(k=>!["trigger","objective","planRequest","workspaceProtocol","planProtocol","commandProtocol"].includes(k))||
    !["scheduled","operator"].includes(value.trigger)||(value.objective!==undefined&&!isObjective(value.objective))||
    (value.workspaceProtocol!==undefined&&value.workspaceProtocol!==1)||(value.planProtocol!==undefined&&value.planProtocol!==1)||
    (value.commandProtocol!==undefined&&value.commandProtocol!==2)||(value.planProtocol===1&&value.workspaceProtocol!==1)||
    (value.commandProtocol===2&&value.planProtocol!==1)||(value.planRequest!==undefined&&value.planProtocol!==1))throw Error("executive_transaction_request_invalid");
  return structuredClone({trigger:value.trigger,...(value.objective===undefined?{}:{objective:value.objective}),
    ...(value.planRequest===undefined?{}:{planRequest:createPlan(value.planRequest).request}),
    ...(value.workspaceProtocol===undefined?{}:{workspaceProtocol:1 as const}),...(value.planProtocol===undefined?{}:{planProtocol:1 as const}),
    ...(value.commandProtocol===undefined?{}:{commandProtocol:2 as const})});
}
export function requestFingerprint(rootDigest:string,request:TransactionRequest){
  return historicalDigest({format:"brain-executive-request-v1",rootDigest,request:normalizeTransactionRequest(request)});
}
export function verifyTransactionBinding(value:TransactionBinding):TransactionBinding {
  if(!value||typeof value!=="object")throw Error("executive_transaction_binding_invalid");
  operationIdentity(value.operationId);
  if(!transactionHex(value.requestFingerprint)||!transactionHex(value.admissionDigest)||
    Object.keys(value).sort().join("|")!=="admissionDigest|operationId|requestFingerprint")throw Error("executive_transaction_binding_invalid");
  return value;
}
export function verifyTransactionReceipt(value:TransactionReceipt,rootDigest:string):TransactionReceipt {
  if(!value||value.format!=="brain-executive-receipt-v1"||value.rootDigest!==rootDigest||!transactionHex(value.eventDigest)||
    !Number.isSafeInteger(value.sequence)||value.sequence<1||Object.keys(value).sort().join("|")!=="admissionDigest|eventDigest|format|operationId|requestFingerprint|rootDigest|sequence")throw Error("executive_transaction_receipt_invalid");
  verifyTransactionBinding({operationId:value.operationId,requestFingerprint:value.requestFingerprint,admissionDigest:value.admissionDigest});
  return value;
}
/** Compressed radix Merkle index. Each node splits at least one key nibble;
 * lookup/update is bounded by 65 nodes regardless of ledger age. */
type IndexNode={kind:"leaf";key:string;receipt:TransactionReceipt}|{kind:"branch";prefix:string;children:Record<string,string>};
export function transactionObjects(storage:ExecutiveStorage,prefix:string,rootDigest:string){
  const budget=(value:unknown)=>{if(Buffer.byteLength(JSON.stringify(value)??"null")>1048576)throw Error("executive_transaction_object_budget");};
  async function save(kind:string,value:unknown){
    budget(value);
    const digest=historicalDigest(value),path=`${prefix}/${kind}/${digest}.json`;
    try{await storage.create(path,structuredClone(value));}catch{/* Exact readback resolves ambiguous create. */}
    const actual=await storage.read(path);
    if(!actual||historicalDigest(actual.value)!==digest)throw Error("executive_transaction_object_unverified");
    return digest;
  }
  async function load(kind:string,digest:string):Promise<unknown>{
    if(!transactionHex(digest))throw Error("executive_transaction_address_invalid");
    const saved=await storage.read(`${prefix}/${kind}/${digest}.json`);
    if(saved)budget(saved.value);
    if(!saved||historicalDigest(saved.value)!==digest)throw Error("executive_transaction_object_unverified");
    return saved.value;
  }
  async function node(digest:string):Promise<IndexNode>{
    const n=await load("transaction-index",digest) as IndexNode;
    if(!n||typeof n!=="object")throw Error("executive_transaction_index_invalid");
    if(n.kind==="leaf"){
      if(Object.keys(n).sort().join("|")!=="key|kind|receipt"||!transactionHex(n.key)||n.key!==historicalDigest({operationId:verifyTransactionReceipt(n.receipt,rootDigest).operationId}))throw Error("executive_transaction_index_invalid");
    }else if(n.kind==="branch"){
      if(Object.keys(n).sort().join("|")!=="children|kind|prefix"||typeof n.prefix!=="string"||!/^[a-f0-9]{0,63}$/.test(n.prefix)||!n.children||typeof n.children!=="object"||Array.isArray(n.children)||
        Object.keys(n.children).length<2||Object.keys(n.children).length>16||Object.entries(n.children).some(([k,v])=>!(/^[a-f0-9]$/.test(k))||!transactionHex(v)))throw Error("executive_transaction_index_invalid");
    }else throw Error("executive_transaction_index_invalid");
    return n;
  }
  const keyOf=(n:IndexNode)=>n.kind==="leaf"?n.key:n.prefix;
  async function lookup(index:string|null,operationId:string){
    operationIdentity(operationId);
    const key=historicalDigest({operationId});let expected="",cursor=index;
    for(let count=0;cursor&&count<65;count++){
      const n=await node(cursor),prefixKey=keyOf(n);
      if(!prefixKey.startsWith(expected))throw Error("executive_transaction_index_link_invalid");
      if(n.kind==="leaf")return n.key===key?n.receipt:null;
      if(!key.startsWith(n.prefix))return null;
      const digit=key[n.prefix.length];expected=n.prefix+digit;cursor=n.children[digit]??null;
    }
    if(cursor)throw Error("executive_transaction_index_budget");
    return null;
  }
  async function insert(index:string|null,receipt:TransactionReceipt){
    verifyTransactionReceipt(receipt,rootDigest);
    const key=historicalDigest({operationId:receipt.operationId});
    const leaf:IndexNode={kind:"leaf",key,receipt};
    async function update(cursor:string|null,expected:string,depth:number):Promise<string>{
      if(depth>64)throw Error("executive_transaction_index_budget");
      if(!cursor)return save("transaction-index",leaf);
      const n=await node(cursor),nk=keyOf(n);
      if(!nk.startsWith(expected))throw Error("executive_transaction_index_link_invalid");
      let common=0;while(common<key.length&&common<nk.length&&key[common]===nk[common])common++;
      if(common<nk.length){
        const fresh=await save("transaction-index",leaf);
        return save("transaction-index",{kind:"branch",prefix:key.slice(0,common),children:{[nk[common]]:cursor,[key[common]]:fresh}});
      }
      if(n.kind==="leaf"){
        if(historicalDigest(n.receipt)!==historicalDigest(receipt))throw Error("executive_transaction_identity_conflict");
        return cursor;
      }
      const digit=key[n.prefix.length];
      const child=await update(n.children[digit]??null,n.prefix+digit,depth+1);
      return save("transaction-index",{...n,children:{...n.children,[digit]:child}});
    }
    return update(index,"",0);
  }
  return {save,load,lookup,insert};
}
