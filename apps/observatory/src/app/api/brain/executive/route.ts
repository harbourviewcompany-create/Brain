import { operationIdentity } from "@/lib/executive-transactions";
import { hostedOperatorAccess, operatorCookieFromHeader, operatorSessionConfig, verifySession } from "@/lib/operator-session";
import { continuationEnabled, rootContext, readOperatorCommands } from "@/lib/continuation-store";
import { continuationBlockers, executiveFailure } from "@/lib/cognitive-recovery";
import { auditExecutive, auditLatestExecutiveMemory, executeExecutive, readExecutive, readUnifiedMemory, executeConfiguredExecutive, readConfiguredExecutive, executiveMode, readExecutiveActivation, readCommandTask, readExecutiveTransaction } from "@/lib/executive-store";
import { queryUnifiedMemory } from "@/lib/unified-memory";
import { isObjective } from "@/lib/executive-model";
import {compileObjective,createPlan,type PlanRequest} from "@/lib/investigation-planner";
import { solvePropositions } from "@/lib/propositional-reasoning";
import { factsAsPremises } from "@/lib/cognitive-workspace";
import { readBoundedJson } from "@/lib/bounded-json";
export const dynamic="force-dynamic";
export const runtime="nodejs";
export const maxDuration=30;
const headers={"cache-control":"no-store"};
function jsonError(detail:string,status:number,extra:Record<string,unknown>={}){
  return Response.json({detail,...extra},{status,headers});
}
async function guard(request:Request,readinessOnly=false) {
  if(!hostedOperatorAccess()){
    const config=operatorSessionConfig();
    if(!config)return jsonError("operator_auth_not_configured",503);
    if(!await verifySession(config,operatorCookieFromHeader(request.headers.get("cookie"))))
      return jsonError("operator_session_required",401);
  }
  if(!readinessOnly&&(process.env.VERCEL_ENV!=="production"||!continuationEnabled()))
    return jsonError("executive_not_enabled",503,{blockers:[...(process.env.VERCEL_ENV!=="production"?["not_production"]:[]),...continuationBlockers(process.env)]});
  return null;
}
export async function GET(request:Request) {
  const params=new URL(request.url).searchParams;
  const denied=await guard(request,params.get("activation")==="1");if(denied)return denied;
  try{
    if(params.get("activation")==="1")return Response.json(await readExecutiveActivation(),{headers});
    let mode:ReturnType<typeof executiveMode>;
    try{mode=executiveMode();}catch{return jsonError("executive_mode_invalid",503);}
    const operationId=params.get("operation_id");
    if(operationId!==null){
      try{operationIdentity(operationId);}catch{return jsonError("invalid_operation_id",400,{mode});}
      if(mode!=="legacy")return jsonError("legacy_operation_unavailable",409,{mode});
      return Response.json(await readExecutiveTransaction(operationId),{headers});
    }
    const commandTask=params.get("command_task");
    if(commandTask!==null){
      if(!/^op2?-[a-f0-9]{64}$/.test(commandTask))return jsonError("invalid_command_task_id",400,{mode});
      if(mode==="anchored")return jsonError("legacy_command_task_unavailable",409,{mode});
      try{return Response.json(await readCommandTask(commandTask,params.get("cursor")),{headers});}
      catch(error){
        if(error instanceof Error&&error.message==="task_history_cursor_invalid")return jsonError("task_history_cursor_invalid_or_expired",400,{mode});
        if(error instanceof Error&&error.message==="task_history_root_changed")return jsonError("task_history_root_changed",409,{mode});
        return jsonError("executive_history_unverified",503,{mode});
      }
    }
    if(mode==="anchored"){
      if(["audit","memory","memory_context_audit"].some(key=>params.get(key)==="1"))
        return jsonError("use_anchored_state_for_current_execution",409,{mode:"anchored",reason:"legacy_read_path_unsupported"});
      return Response.json(await readConfiguredExecutive(),{headers});
    }
    if(params.get("memory_context_audit")==="1"){
      try{return Response.json(await auditLatestExecutiveMemory(),{headers});}
      catch{return jsonError("executive_memory_context_unverified",503,{mode});}
    }
    if(params.get("memory")==="1"){
      const query=params.get("q");
      if(query!==null&&query.length>240)return jsonError("memory_query_invalid",400,{mode});
      try{
        const graph=await readUnifiedMemory();
        if(query===null)return Response.json(graph,{headers});
        return Response.json({checkpointCycles:graph.checkpointCycles,headDigest:graph.headDigest,
          headSequence:graph.headSequence,historyComplete:graph.historyComplete,
          verificationScope:graph.verificationScope,independentRollbackAnchor:false,
          ...queryUnifiedMemory(graph,query)},{headers});
      }catch{return jsonError("unified_memory_unverified_or_budget_exceeded",503,{mode});}
    }
    if(params.get("diagnostics")==="1"){
      // Authenticated read-only probes; do not initialize or modify any ledger.
      let checkpointTicks:number;
      try{checkpointTicks=(await rootContext()).root.ticks;}
      catch{return jsonError("historical_checkpoint_unverified",503,{stage:"checkpoint",mode});}
      let commandCount:number;
      try{commandCount=(await readOperatorCommands()).total;}
      catch{return jsonError("operator_journal_unverified",503,{stage:"command_journal",checkpointTicks,mode});}
      try{
        const executive=await readExecutive();
        return Response.json({...executive,checkpointTicks,commandCount,stage:"verified_read",execution_status:executive.latest?"recorded_attempt":"no_recorded_attempt",mode},{headers});
      }catch{return jsonError("executive_history_unverified",503,{stage:"executive_ledger",checkpointTicks,commandCount,mode});}
    }
    if(params.get("audit")==="1"){
      const digest=params.get("anchor_digest"),sequence=params.get("anchor_sequence");
      if((digest===null)!==(sequence===null)|| (digest!==null&&(!/^[a-f0-9]{64}$/.test(digest)||!/^\d+$/.test(sequence??"")||!Number.isSafeInteger(Number(sequence))||Number(sequence)<1)))
        return jsonError("invalid_independent_anchor",400,{mode});
      const audit=await auditExecutive(digest!==null?{digest,sequence:Number(sequence)}:undefined,16);
      return Response.json({...audit,mode},{status:audit.status==="anchor_ahead"||audit.status==="anchor_mismatch"?409:200,headers});
    }
    return Response.json(await readConfiguredExecutive(),{headers});
  }
  catch{return jsonError("executive_history_unverified",503);}
}
export async function POST(request:Request) {
  const denied=await guard(request);if(denied)return denied;
  if(request.headers.get("origin")!==new URL(request.url).origin)return jsonError("origin_required",403);
  let mode:ReturnType<typeof executiveMode>;
  try{mode=executiveMode();}catch{return jsonError("executive_mode_invalid",503);}
  const operationId=request.headers.get("idempotency-key")??undefined;
  if(operationId!==undefined){try{operationIdentity(operationId);}catch{return jsonError("invalid_operation_id",400,{mode});}}
  if(mode==="anchored"&&operationId!==undefined)return jsonError("legacy_operation_unavailable",409,{mode});
  const params=new URL(request.url).searchParams;
  if(mode==="anchored"&&(params.get("reason")==="1"||params.get("plan")==="1"))
    return jsonError("anchored_legacy_plan_or_reasoning_unsupported",409,{mode:"anchored",reason:"legacy_plan_or_reasoning_closed"});
  if(params.get("reason")==="1"){
    // Conditional logical analysis only; no acquisition, execution or memory write.
    let value:{premises:unknown;query:unknown;includeLatestFacts?:boolean};
    try{value=await readBoundedJson(request,8192) as typeof value;
      if(!value||!Array.isArray(value.premises)||(value.includeLatestFacts!==undefined&&typeof value.includeLatestFacts!=="boolean"))throw Error("shape");
      solvePropositions(value.premises,value.query);
    }catch{return jsonError("invalid_or_over_budget_reasoning_problem",400,{mode});}
    let latest:Awaited<ReturnType<typeof readExecutive>>|null=null;
    if(value.includeLatestFacts){try{latest=await readExecutive();if(!latest.latest?.reasoning)return jsonError("workspace_facts_unavailable",503,{mode});}
      catch{return jsonError("workspace_facts_unverified",503,{mode});}}
    try{
      const facts=latest?.latest?.reasoning?.facts??[];
      const result=solvePropositions([...factsAsPremises(facts),...(value.premises as unknown[])],value.query);
      return Response.json({result,authority:"conditional_on_supplied_premises",workspaceFactHead:latest?.latest?.digest??null,
        observedFacts:facts,userAssumptions:value.premises,knowledgeWrite:false,independentRollbackAnchor:false,mode},{headers});
    }catch{return jsonError("reasoning_budget_exceeded",400,{mode});}
  }
  if(new URL(request.url).searchParams.get("plan")==="1"){
    let plan:PlanRequest;
    try{const input=await readBoundedJson(request,8192) as PlanRequest;plan=typeof input?.goal==="string"&&input.checks===undefined&&input.query===undefined?compileObjective(input.goal):createPlan(input).request;}catch{return jsonError("invalid_or_unsupported_plan",400,{mode});}
    try{const result=await executeExecutive("operator",undefined,plan,operationId);return Response.json({...result,mode},{status:result.status==="already_attempted"?429:200,headers});}catch(error){return jsonError("plan_commit_unconfirmed",503,{...executiveFailure(error),mode});}
  }
  let objective:unknown,taskId:unknown;
  let nextCycle=false;
  try{
    const value=await readBoundedJson(request,512);
    if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).some(k=>!["objective","next_cycle","task_id"].includes(k)))throw Error("invalid");
    const fields=value as Record<string,unknown>;
    objective=fields.objective;nextCycle=fields.next_cycle===true;taskId=fields.task_id;
  }catch{return jsonError("invalid_investigation",400,{mode});}
  try{
    if(mode==="legacy"?(taskId!==undefined||(nextCycle?objective!==undefined:!isObjective(objective))):
      (!nextCycle||objective!==undefined||(taskId!==undefined&&(typeof taskId!=="string"||!/^[a-f0-9]{64}$/.test(taskId)))))
      return jsonError("unsupported_investigation",400,{mode,reason:mode==="legacy"?"legacy_objective_or_cycle_shape":"anchored_requires_next_cycle"});
    return Response.json(await executeConfiguredExecutive("operator",isObjective(objective)?objective:undefined,typeof taskId==="string"?taskId:undefined,operationId),{headers});
  }catch(error){return jsonError("executive_commit_unconfirmed_retry",503,{...executiveFailure(error),mode});}
}
