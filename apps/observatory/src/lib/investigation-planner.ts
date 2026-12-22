import {historicalDigest} from "./historical-memory";
import type {Objective,LearningResult} from "./executive-model";
import {solvePropositions,type Formula} from "./propositional-reasoning";
export type PlanRequest={goal:string;checks:{id:string;objective:Objective;dependsOn:string[]}[];query:Formula};
export type PlanState={request:PlanRequest;id:string;commandId?:string;results:Record<string,{value:boolean;sequence:number;evidenceIds:string[]}>;status:"active"|"resolved"|"blocked";attempts:Record<string,number>;conclusion:ReturnType<typeof solvePropositions>|null};
export function createPlan(input:PlanRequest):PlanState{
 if(!input||typeof input.goal!=="string"||!input.goal.trim()||input.goal.length>240||!Array.isArray(input.checks)||input.checks.length<1||input.checks.length>8)throw Error("plan_invalid");
 const seen=new Set<string>();
 const checks=input.checks.map(c=>{if(!c||typeof c.id!=="string"||!/^[a-z][a-z0-9_]{0,47}$/.test(c.id)||seen.has(c.id)||!["deployment_alignment","dependency_currency","repository_default_branch","node_lts_alignment"].includes(c.objective)||!Array.isArray(c.dependsOn)||new Set(c.dependsOn).size!==c.dependsOn.length||c.dependsOn.some(d=>!seen.has(d)))throw Error("plan_dependency_invalid");seen.add(c.id);return {id:c.id,objective:c.objective,dependsOn:c.dependsOn};});
 const proof=solvePropositions([],input.query);if(proof.atoms.some(a=>!seen.has(a)))throw Error("plan_query_unbound");
 const request={goal:input.goal,checks,query:input.query};return {request,id:historicalDigest(request),results:{},attempts:{},status:"active",conclusion:null};
}
export function nextCheck(plan:PlanState|undefined){return plan?.status==="active"?plan.request.checks.find(c=>!Object.hasOwn(plan.results,c.id)&&(plan.attempts[c.id]??0)<3&&c.dependsOn.every(d=>Object.hasOwn(plan.results,d))):undefined;}
export function advancePlan(plan:PlanState,objective:Objective,sequence:number,decision:"match"|"difference"|"abstain",learning:LearningResult):PlanState{
 const task=nextCheck(plan);if(!task||task.objective!==objective)throw Error("plan_task_mismatch");
 const results={...plan.results},attempts={...plan.attempts,[task.id]:(plan.attempts[task.id]??0)+1};
 if(decision!=="abstain"){if(learning.freshEvidenceIds.length!==2)throw Error("plan_evidence_missing");results[task.id]={value:decision==="match",sequence,evidenceIds:learning.freshEvidenceIds};}
 const complete=plan.request.checks.every(c=>Object.hasOwn(results,c.id));
 const conclusion=complete?solvePropositions(Object.entries(results).map(([atom,r])=>r.value?{atom}:{not:{atom}}),plan.request.query):null;
 const next:PlanState={...plan,results,attempts,conclusion,status:complete?"resolved":"active"};
 if(!complete&&!nextCheck(next))next.status="blocked";return next;
}

// Closed grammar: every clause must match an approved capability.
const clauses:Record<Objective,RegExp>={deployment_alignment:/^(?:deployment alignment|deployment matches github main|deployment matches main)$/,dependency_currency:/^(?:dependency currency|next\.js is latest|next\.js version matches latest)$/,repository_default_branch:/^(?:repository default branch|repository default branch is main|default branch is main)$/,node_lts_alignment:/^(?:node lts alignment|node\.js matches active lts|node runtime matches active lts)$/};
export function compileObjective(goal:string):PlanRequest{
 if(typeof goal!=="string"||goal.length>240||!goal.trim())throw Error("objective_invalid");
 const normalized=goal.trim().toLowerCase().replace(/[?.!]$/,"").replace(/^(?:verify|check|investigate|determine whether)\s+/,"").replace(/\s+/g," ");
 const parts=normalized.split(/\s+and\s+|\s*;\s*/);
 if(parts.length<1||parts.length>8)throw Error("objective_budget");
 const checks=parts.map((part,i)=>{const objective=(Object.keys(clauses) as Objective[]).find(o=>clauses[o].test(part));if(!objective)throw Error("unsupported_objective_clause");return {id:"check_"+(i+1),objective,dependsOn:[]};});
 if(new Set(checks.map(c=>c.objective)).size!==checks.length)throw Error("duplicate_objective");
 const atoms=checks.map(c=>({atom:c.id}));
 return createPlan({goal,checks,query:atoms.length===1?atoms[0]:{and:atoms}}).request;
}

/** Protocol 2 admits complete supported goals from the durable command stream.
 * Keep this compiler stable for replay; future grammar versions need a new
 * protocol number. The entire goal must compile, never only a known fragment. */
export function compileCommandPlan(content:string,mode:string):PlanRequest|null {
 if(mode!=="inspect"&&mode!=="solve")return null;
 const normalized=content.trim().toLowerCase().replace(/\s+/g," ");
 // Preserve the two originally supported underscore aliases.
 const aliases:Record<string,string>={"investigate deployment_alignment":"investigate deployment alignment","investigate dependency_currency":"investigate dependency currency"};
 try{return compileObjective(aliases[normalized]??content);}catch{return null;}
}
export function classifyCommandPlan(content:string,mode:string):Objective|null {
 return compileCommandPlan(content,mode)?.checks[0]?.objective??null;
}
