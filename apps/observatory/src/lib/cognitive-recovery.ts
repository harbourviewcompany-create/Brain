/** Pure, fail-closed diagnostics and immutable historical projections. */
export function continuationBlockers(env:Record<string,string|undefined>):string[]{
  const blockers:string[]=[];
  if(env.BRAIN_CONTINUATION_MODE!=="enabled")blockers.push("continuation_mode_disabled");
  if(env.BRAIN_RUNTIME_MODE!=="sovereign"||env.BRAIN_API_URL?.trim())blockers.push("runtime_authority_conflict");
  if(!env.CRON_SECRET?.trim())blockers.push("scheduler_credential_missing");
  if(!env.BLOB_READ_WRITE_TOKEN?.trim())blockers.push("journal_storage_credential_missing");
  return blockers;
}
export function projectLegacyContradiction(row:Record<string,unknown>,known:ReadonlySet<string>):Record<string,unknown>{
  // Missing arrays and status remain missing. Only an explicit, resolvable pair
  // in the original record may supply the canonical belief relationship.
  if(Object.prototype.hasOwnProperty.call(row,"belief_ids"))return row;
  const {left,right}=row;
  if(typeof left!=="string"||typeof right!=="string"||left===right||!known.has(left)||!known.has(right))return row;
  return {...row,belief_ids:[left,right],relationship_projection:"historical_left_right"};
}
export function commandExecutionMessage(receiptId:string,result:unknown):string{
  const value=result as {status?:unknown;latest?:{commandBatch?:Array<{id?:unknown;sequence?:unknown}>;decision?:unknown;learningResult?:{kind?:unknown}};state?:{commandCursor?:unknown;investigationPlan?:{commandId?:unknown;status?:unknown;request?:{checks?:unknown[]};results?:Record<string,unknown>;conclusion?:{verdict?:unknown}}}}|null;
  if(!value||!["committed","committed_reconciled","concurrent_attempt_committed","already_attempted"].includes(String(value.status)))return "Command recorded durably; executive completion unconfirmed.";
  const plan=value.state?.investigationPlan;
  if(plan?.commandId===receiptId){
    const done=Object.keys(plan.results??{}).length,total=plan.request?.checks?.length??0;
    if(plan.status==="resolved")return `Task completed: ${done}/${total} evidence-backed checks; conclusion ${String(plan.conclusion?.verdict??"unavailable")}. Result retained in the executive ledger.`;
    if(plan.status==="blocked")return `Task blocked: ${done}/${total} checks resolved; remaining evidence unavailable. Recorded results retained.`;
    if(plan.status==="active")return `Task accepted: ${done}/${total} evidence-backed checks complete. Remaining checks are queued for subsequent executive cycles.`;
  }
  const batch=value.latest?.commandBatch;
  // The selected supported command is the final item of a verified command batch.
  const selected=Array.isArray(batch)?batch[batch.length-1]:undefined;
  if(value.latest && "commandProtocol" in value.latest && value.latest.commandProtocol===2 && batch?.some(ref=>ref.id===receiptId))return "Command retained, but no supported task was compiled for it. No task completion is claimed.";
  if(selected?.id!==receiptId)return value.status==="already_attempted"?"Command recorded; hourly execution budget already used.":"Command recorded; a different investigation was executed. This command remains unconfirmed.";
  const decision=value.latest?.decision;
  if(decision==="abstain")return "Investigation recorded and executed; insufficient evidence, no knowledge revision.";
  if(value.latest?.learningResult?.kind==="confirmed_unchanged")return "Investigation executed; fresh evidence corroborates prior knowledge, no new revision.";
  if(decision==="match"||decision==="difference")return "Investigation executed; evidence-linked knowledge revision verified.";
  return "Command recorded durably; executive completion unconfirmed.";
}

/** A stage identifies where execution stopped, not why an external service failed.
 * No provider exception, URL, path, payload or secret crosses the API boundary.
 * An immutable event without a published head is not a committed attempt. */
export type ExecutiveStage="checkpoint"|"executive_read"|"command_scan"|"memory_context"|"evidence_acquisition"|"event_construction"|"immutable_event"|"head_publication"|"commit_readback";
class ExecutiveStageError extends Error {
  constructor(readonly stage:ExecutiveStage){super("executive_stage_failed");this.name="ExecutiveStageError";}
}
export async function executiveStage<T>(stage:ExecutiveStage,operation:()=>T|Promise<T>):Promise<T>{
  try{return await operation();}
  catch(error){if(error instanceof ExecutiveStageError)throw error;throw new ExecutiveStageError(stage);}
}
export function executiveFailure(error:unknown){
  const stage=error instanceof ExecutiveStageError?error.stage:"unknown";
  // A transport failure or a failed readback cannot prove that a write did not commit.
  const publication=stage==="head_publication"||stage==="commit_readback"||stage==="unknown"?"unconfirmed":"not_started";
  return {stage,publication,automatic_retry:false as const};
}
