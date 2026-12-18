import { operatorCookieFromHeader, operatorSessionConfig, verifySession } from "@/lib/operator-session";
import { continuationEnabled, rootContext, readOperatorCommands } from "@/lib/continuation-store";
import { continuationBlockers, executiveFailure } from "@/lib/cognitive-recovery";
import { auditExecutive, auditLatestExecutiveMemory, executeExecutive, readExecutive, readUnifiedMemory, executeConfiguredExecutive, readConfiguredExecutive, executiveMode, readExecutiveActivation } from "@/lib/executive-store";
import { queryUnifiedMemory } from "@/lib/unified-memory";
import { isObjective } from "@/lib/executive-model";
import {compileObjective,createPlan,type PlanRequest} from "@/lib/investigation-planner";
import { solvePropositions } from "@/lib/propositional-reasoning";
import { factsAsPremises } from "@/lib/cognitive-workspace";
export const dynamic="force-dynamic";
export const runtime="nodejs";
export const maxDuration=30;
const headers={"cache-control":"no-store"};
async function guard(request:Request,readinessOnly=false) {
  const config=operatorSessionConfig();
  if(!config)return Response.json({detail:"operator_auth_not_configured"},{status:503,headers});
  if(!await verifySession(config,operatorCookieFromHeader(request.headers.get("cookie"))))
    return Response.json({detail:"operator_session_required"},{status:401,headers});
  if(!readinessOnly&&(process.env.VERCEL_ENV!=="production"||!continuationEnabled()))return Response.json({detail:"executive_not_enabled",blockers:[...(process.env.VERCEL_ENV!=="production"?["not_production"]:[]),...continuationBlockers(process.env)]},{status:503,headers});
  return null;
}
export async function GET(request:Request) {
  const params=new URL(request.url).searchParams;
  const denied=await guard(request,params.get("activation")==="1");if(denied)return denied;
  try{
    if(params.get("activation")==="1")return Response.json(await readExecutiveActivation(),{headers});
    if(executiveMode()==="anchored"){
      if(["audit","memory","memory_context_audit"].some(key=>params.get(key)==="1"))
        return Response.json({detail:"use_anchored_state_for_current_execution"},{status:409,headers});
      return Response.json(await readConfiguredExecutive(),{headers});
    }
    if(params.get("memory_context_audit")==="1"){
      try{return Response.json(await auditLatestExecutiveMemory(),{headers});}
      catch{return Response.json({detail:"executive_memory_context_unverified"},{status:503,headers});}
    }
    if(params.get("memory")==="1"){
      const query=params.get("q");
      if(query!==null&&query.length>240)return Response.json({detail:"memory_query_invalid"},{status:400,headers});
      try{
        const graph=await readUnifiedMemory();
        if(query===null)return Response.json(graph,{headers});
        return Response.json({checkpointCycles:graph.checkpointCycles,headDigest:graph.headDigest,
          headSequence:graph.headSequence,historyComplete:graph.historyComplete,
          verificationScope:graph.verificationScope,independentRollbackAnchor:false,
          ...queryUnifiedMemory(graph,query)},{headers});
      }catch{return Response.json({detail:"unified_memory_unverified_or_budget_exceeded"},{status:503,headers});}
    }
    if(params.get("diagnostics")==="1"){
      // Authenticated read-only probes; do not initialize or modify any ledger.
      let checkpointTicks:number;
      try{checkpointTicks=(await rootContext()).root.ticks;}
      catch{return Response.json({detail:"historical_checkpoint_unverified",stage:"checkpoint"},{status:503,headers});}
      let commandCount:number;
      try{commandCount=(await readOperatorCommands()).total;}
      catch{return Response.json({detail:"operator_journal_unverified",stage:"command_journal",checkpointTicks},{status:503,headers});}
      try{
        const executive=await readExecutive();
        return Response.json({...executive,checkpointTicks,commandCount,stage:"verified_read",execution_status:executive.latest?"recorded_attempt":"no_recorded_attempt"},{headers});
      }catch{return Response.json({detail:"executive_history_unverified",stage:"executive_ledger",checkpointTicks,commandCount},{status:503,headers});}
    }
    if(params.get("audit")==="1"){
      const digest=params.get("anchor_digest"),sequence=params.get("anchor_sequence");
      if((digest===null)!==(sequence===null)|| (digest!==null&&(!/^[a-f0-9]{64}$/.test(digest)||!/^\d+$/.test(sequence??"")||!Number.isSafeInteger(Number(sequence))||Number(sequence)<1)))
        return Response.json({detail:"invalid_independent_anchor"},{status:400,headers});
      const audit=await auditExecutive(digest!==null?{digest,sequence:Number(sequence)}:undefined,16);
      return Response.json(audit,{status:audit.status==="anchor_ahead"||audit.status==="anchor_mismatch"?409:200,headers});
    }
    return Response.json(await readConfiguredExecutive(),{headers});
  }
  catch{return Response.json({detail:"executive_history_unverified"},{status:503,headers});}
}
export async function POST(request:Request) {
  const denied=await guard(request);if(denied)return denied;
  if(request.headers.get("origin")!==new URL(request.url).origin)return Response.json({detail:"origin_required"},{status:403,headers});
  let mode:ReturnType<typeof executiveMode>;
  try{mode=executiveMode();}catch{return Response.json({detail:"executive_mode_invalid"},{status:503,headers});}
  const params=new URL(request.url).searchParams;
  if(mode==="anchored"&&(params.get("reason")==="1"||params.get("plan")==="1"))
    return Response.json({detail:"anchored_legacy_plan_or_reasoning_unsupported"},{status:409,headers});
  if(params.get("reason")==="1"){
    // Conditional logical analysis only; no acquisition, execution or memory write.
    let value:{premises:unknown;query:unknown;includeLatestFacts?:boolean};
    try{const body=await request.text();if(Buffer.byteLength(body)>8192)throw Error("size");value=JSON.parse(body);
      if(!value||!Array.isArray(value.premises)||(value.includeLatestFacts!==undefined&&typeof value.includeLatestFacts!=="boolean"))throw Error("shape");
      solvePropositions(value.premises,value.query);
    }catch{return Response.json({detail:"invalid_or_over_budget_reasoning_problem"},{status:400,headers});}
    let latest:Awaited<ReturnType<typeof readExecutive>>|null=null;
    if(value.includeLatestFacts){try{latest=await readExecutive();if(!latest.latest?.reasoning)return Response.json({detail:"workspace_facts_unavailable"},{status:503,headers});}
      catch{return Response.json({detail:"workspace_facts_unverified"},{status:503,headers});}}
    try{
      const facts=latest?.latest?.reasoning?.facts??[];
      const result=solvePropositions([...factsAsPremises(facts),...(value.premises as unknown[])],value.query);
      return Response.json({result,authority:"conditional_on_supplied_premises",workspaceFactHead:latest?.latest?.digest??null,
        observedFacts:facts,userAssumptions:value.premises,knowledgeWrite:false,independentRollbackAnchor:false},{headers});
    }catch{return Response.json({detail:"reasoning_budget_exceeded"},{status:400,headers});}
  }
  if(new URL(request.url).searchParams.get("plan")==="1"){
    let plan:PlanRequest;
    try{const body=await request.text();if(Buffer.byteLength(body)>8192)throw Error("size");const input=JSON.parse(body);plan=typeof input?.goal==="string"&&input.checks===undefined&&input.query===undefined?compileObjective(input.goal):createPlan(input).request;}catch{return Response.json({detail:"invalid_or_unsupported_plan"},{status:400,headers});}
    try{const result=await executeExecutive("operator",undefined,plan);return Response.json(result,{status:result.status==="already_attempted"?429:200,headers});}catch(error){return Response.json({detail:"plan_commit_unconfirmed",...executiveFailure(error)},{status:503,headers});}
  }
  let objective:unknown,taskId:unknown;
  let nextCycle=false;
  try{
    const reader=request.body?.getReader();if(!reader)throw Error("missing body");
    const chunks:Uint8Array[]=[];let size=0;
    try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>512){await reader.cancel();throw Error("size");}chunks.push(value);}}
    finally{reader.releaseLock();}
    const value=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks)));
    if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).some(k=>!["objective","next_cycle","task_id"].includes(k)))throw Error("invalid");
    objective=value.objective;nextCycle=value.next_cycle===true;taskId=value.task_id;
  }catch{return Response.json({detail:"invalid_investigation"},{status:400,headers});}
  try{
    if(mode==="legacy"?(taskId!==undefined||(nextCycle?objective!==undefined:!isObjective(objective))):
      (!nextCycle||objective!==undefined||(taskId!==undefined&&(typeof taskId!=="string"||!/^[a-f0-9]{64}$/.test(taskId)))))
      return Response.json({detail:"unsupported_investigation"},{status:400,headers});
    return Response.json(await executeConfiguredExecutive("operator",isObjective(objective)?objective:undefined,typeof taskId==="string"?taskId:undefined),{headers});
  }catch(error){return Response.json({detail:"executive_commit_unconfirmed_retry",...executiveFailure(error)},{status:503,headers});}
}
