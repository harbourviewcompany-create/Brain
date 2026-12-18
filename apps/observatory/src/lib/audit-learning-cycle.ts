import { auditRepository, scoreAudit, type AuditInput, type AuditStrategy, type Finding } from "./repository-audit-task";
import { taskExperienceLedger } from "./task-experience-ledger";
import { historicalDigest } from "./historical-memory";
type Ledger=ReturnType<typeof taskExperienceLedger>;
type Review={reviewer:string;expected:readonly Finding[];benchmark:string;executionDigest:string;attestation:string};
type Result=ReturnType<typeof auditRepository>;
/** Trusted adapters must authenticate source acquisition and reviewer signatures.
 * The review is bound to the actual execution; a caller-provided score is never accepted. */
export async function runAuditLearningCycle(args:{taskId:string;executor:string;benchmark:string;input:AuditInput;budget:number;ledger:Ledger;review:(result:Result)=>Promise<Review>;verifyReview:(review:Review,result:Result)=>Promise<boolean>;explorationStrategy:AuditStrategy}){
 const {taskId,executor,benchmark,input,budget,ledger}=args;
 if(!taskId.trim()||!executor.trim()||!benchmark.trim())throw Error("audit_task_invalid");
 const prior=await ledger.read();
 if(prior.state.receipts.some(r=>r.experience.taskId===taskId))throw Error("audit_task_already_recorded");
 const selection=await ledger.select("repository-audit",benchmark);
 const strategy=selection.strategy??args.explorationStrategy;
 if(strategy!=="manifest-first"&&strategy!=="lexical")throw Error("audit_strategy_unknown");
 const result=auditRepository(input,strategy,budget);
 const review=await args.review(result);
 if(!review.reviewer.trim()||review.reviewer===executor||review.benchmark!==benchmark||review.executionDigest!==historicalDigest(result)||!await args.verifyReview(review,result))throw Error("audit_review_unverified");
 const metrics=scoreAudit(result,review.expected);
 const reviewDigest=historicalDigest(review);
 const committed=await ledger.append({experience:{taskId,skill:"repository-audit",strategy,benchmark,score:metrics.score,evidenceIds:[metrics.executionDigest,reviewDigest],reviewer:review.reviewer,executor},executionDigest:metrics.executionDigest,reviewDigest});
 return {result,metrics,reviewDigest,experienceDigest:committed.digest,priorExperienceDigest:selection.digest,learningStatus:"evaluated_experience_committed" as const};
}
