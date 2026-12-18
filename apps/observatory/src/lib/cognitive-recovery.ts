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
  const value=result as {status?:unknown;latest?:{commandBatch?:Array<{id?:unknown;sequence?:unknown}>;decision?:unknown;learningResult?:{kind?:unknown}};state?:{commandCursor?:unknown}}|null;
  if(!value||!["committed","committed_reconciled","concurrent_attempt_committed","already_attempted"].includes(String(value.status)))return "Command recorded durably; executive completion unconfirmed.";
  const batch=value.latest?.commandBatch;
  // The selected supported command is the final item of a verified command batch.
  const selected=Array.isArray(batch)?batch[batch.length-1]:undefined;
  if(selected?.id!==receiptId)return value.status==="already_attempted"?"Command recorded; hourly execution budget already used.":"Command recorded; a different investigation was executed. This command remains unconfirmed.";
  const decision=value.latest?.decision;
  if(decision==="abstain")return "Investigation recorded and executed; insufficient evidence, no knowledge revision.";
  if(value.latest?.learningResult?.kind==="confirmed_unchanged")return "Investigation executed; fresh evidence corroborates prior knowledge, no new revision.";
  if(decision==="match"||decision==="difference")return "Investigation executed; evidence-linked knowledge revision verified.";
  return "Command recorded durably; executive completion unconfirmed.";
}
