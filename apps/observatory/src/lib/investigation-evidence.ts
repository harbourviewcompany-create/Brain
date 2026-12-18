/** Connect signed observations to a replay-verified, actual investigation.
 * Callers must obtain the root and source registry from independent trusted
 * configuration. Request payloads cannot supply authority keys.
 */
import { verifyJournal } from "./cognitive-continuation";
import { assessEvidence, qualifyObservation, type SourceAuthority, type Qualification } from "./epistemic-integrity";
import type { SnapshotPayload } from "./sovereign-persist";

export type ObservationCapture = { observation:unknown; artifact:Uint8Array };
export function evaluateInvestigationEvidence(
  root:SnapshotPayload, rootDigest:string, untrustedJournal:unknown,
  investigationDigest:string, captures:readonly ObservationCapture[],
  authority:readonly SourceAuthority[], now:string,
) {
  const journal = verifyJournal(untrustedJournal,root,rootDigest);
  const investigation = journal.cycles.find(c=>c.digest===investigationDigest);
  if (!investigation || investigation.plan.kind==="await_observation" || !investigation.plan.beliefId)
    throw Error("investigation_not_found_or_unbound");
  if (captures.length>32 || captures.reduce((sum,c)=>sum+c.artifact.byteLength,0)>4194304)
    throw Error("investigation_capture_limit");
  const target = {rootDigest,investigationDigest,beliefId:investigation.plan.beliefId,
    predictionId:investigation.plan.predictionId,openedAt:investigation.completedAt,now};
  const results:Qualification[] = captures.map(c=>qualifyObservation(c.observation,c.artifact,authority,target));
  return {investigationDigest,rootDigest,beliefId:target.beliefId,predictionId:target.predictionId,
    assessment:assessEvidence(results,target),results};
}
