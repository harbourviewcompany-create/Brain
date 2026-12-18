/**
 * Qualification is a pure boundary: authentication establishes attribution,
 * not truth. Only explicitly trusted independent source keys can attest data.
 * Legacy records remain untouched; unsupported claims are not promoted.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { historicalDigest } from "./historical-memory";
const hash = /^[a-f0-9]{64}$/;
const key = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const timestamp = (v:unknown):v is string => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const record = (v:unknown):v is Record<string,unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export type SourceAuthority = {
  sourceId:string;
  independenceGroup:string;
  publicKeyPem:string;
  keyId:string;
  validFrom:string;
  validUntil:string;
  revoked:boolean;
};
export function isSourceAuthority(value:unknown):value is SourceAuthority {
  if(!record(value)||typeof value.sourceId!=="string"||!key.test(value.sourceId)||
    typeof value.keyId!=="string"||!key.test(value.keyId)||typeof value.independenceGroup!=="string"||
    !key.test(value.independenceGroup)||typeof value.revoked!=="boolean"||!timestamp(value.validFrom)||
    !timestamp(value.validUntil)||value.validFrom>value.validUntil||typeof value.publicKeyPem!=="string"||
    value.publicKeyPem.length>4096)return false;
  try{return createPublicKey(value.publicKeyPem).asymmetricKeyType==="ed25519";}catch{return false;}
}
export type Observation = {
  schema:"brain-observation-v1";
  rootDigest:string;
  investigationDigest:string;
  sourceId:string;
  keyId:string;
  observedAt:string;
  artifactSha256:string;
  claim:string;
  relation:"supports"|"contradicts"|"inconclusive";
  beliefId:string;
  predictionId:string|null;
  signature:string;
};
export type Qualification =
  | { status:"attributed"; observation:Observation; digest:string; independenceGroup:string; truth:"not_established"; signerFingerprint:string }
  | { status:"quarantined"; reason:string };
// Only immutable results issued by this module can establish attribution.
const attributed=new WeakSet<object>();
const quarantine = (reason:string):Qualification => ({status:"quarantined",reason});
const fields = ["schema","rootDigest","investigationDigest","sourceId","keyId","observedAt","artifactSha256","claim","relation","beliefId","predictionId","signature"].sort().join("|");

export function signingMessage(observation:Omit<Observation,"signature">):Buffer {
  return Buffer.from("brain-observation-v1:"+historicalDigest(observation),"utf8");
}

/** Check actual captured bytes, exact investigation and an independently provisioned key. */
export function qualifyObservation(input:unknown, artifact:Uint8Array, authority:readonly SourceAuthority[],
  expected:{rootDigest:string;investigationDigest:string;beliefId:string;predictionId:string|null;openedAt:string;now:string}):Qualification {
  if (!record(input) || Object.keys(input).sort().join("|") !== fields ||
      input.schema !== "brain-observation-v1" || (typeof input.rootDigest !== "string" || !hash.test(input.rootDigest)) ||
      (typeof input.investigationDigest !== "string" || !hash.test(input.investigationDigest)) || (typeof input.artifactSha256 !== "string" || !hash.test(input.artifactSha256)) ||
      typeof input.sourceId !== "string" || !key.test(input.sourceId) ||
      typeof input.keyId !== "string" || !key.test(input.keyId) ||
      typeof input.beliefId !== "string" || !key.test(input.beliefId) ||
      (input.predictionId !== null && (typeof input.predictionId !== "string" || !key.test(input.predictionId))) ||
      typeof input.claim !== "string" || input.claim.trim().length === 0 || input.claim.length > 4096 ||
      (typeof input.relation !== "string" || !["supports","contradicts","inconclusive"].includes(input.relation)) ||
      typeof input.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(input.signature) ||
      !timestamp(input.observedAt)) return quarantine("malformed_observation");
  if (input.rootDigest !== expected.rootDigest || input.investigationDigest !== expected.investigationDigest ||
      input.beliefId !== expected.beliefId || input.predictionId !== expected.predictionId) return quarantine("investigation_mismatch");
  if (!timestamp(expected.openedAt) || !timestamp(expected.now) || input.observedAt < expected.openedAt || input.observedAt > expected.now)
    return quarantine("observation_time_outside_investigation");
  if (artifact.byteLength < 1 || artifact.byteLength > 1048576 ||
      createHash("sha256").update(artifact).digest("hex") !== input.artifactSha256) return quarantine("artifact_integrity_mismatch");
  if(!authority.every(isSourceAuthority))return quarantine("source_authority_invalid");
  const matches = authority.filter(a => a.sourceId === input.sourceId && a.keyId === input.keyId);
  if (matches.length !== 1) return quarantine("source_authority_missing_or_ambiguous");
  const source = matches[0];
  if (source.revoked !== false || input.observedAt < source.validFrom || input.observedAt > source.validUntil)
    return quarantine("source_authority_invalid");
  const observation = input as unknown as Observation;
  const {signature,...unsigned} = observation;
  let signerFingerprint:string;
  try {
    const publicKey = createPublicKey(source.publicKeyPem);
    if (publicKey.asymmetricKeyType !== "ed25519" ||
        !verify(null,signingMessage(unsigned),publicKey,Buffer.from(signature,"base64url"))) return quarantine("signature_invalid");
    signerFingerprint = createHash("sha256").update(publicKey.export({type:"spki",format:"der"})).digest("hex");
  } catch { return quarantine("signature_invalid"); }
  const qualified:Qualification=Object.freeze({status:"attributed",observation:Object.freeze({...observation}),digest:historicalDigest(unsigned),
    independenceGroup:source.independenceGroup,truth:"not_established",signerFingerprint});
  attributed.add(qualified);
  return qualified;
}

export type EvidenceAssessment = {
  status:"no_attributed_evidence"|"insufficient_independence"|"conflicting_evidence"|"qualified_for_review";
  supportingGroups:string[];
  contradictingGroups:string[];
  evidenceDigests:string[];
  automaticBeliefRevision:false;
  automaticPredictionResolution:false;
};
/** Multiple reports from a common group or copies of the same artifact cannot
 * manufacture independent corroboration. Even corroboration requires review. */
export function assessEvidence(results:readonly Qualification[], target:{rootDigest:string;investigationDigest:string;beliefId:string;predictionId:string|null}):EvidenceAssessment {
  const accepted = results.filter((r):r is Extract<Qualification,{status:"attributed"}>=>!!r && attributed.has(r) && r.status==="attributed" &&
    r.observation.rootDigest===target.rootDigest && r.observation.investigationDigest===target.investigationDigest &&
    r.observation.beliefId===target.beliefId && r.observation.predictionId===target.predictionId);
  const supports = new Set<string>(), contradicts = new Set<string>();
  const digests = new Set<string>();
  const artifactGroups = new Map<string,Set<string>>();
  const signerGroups = new Map<string,Set<string>>();
  for (const r of accepted) {
    const a = r.observation.artifactSha256;
    const groups = artifactGroups.get(a) ?? new Set<string>();
    groups.add(r.independenceGroup); artifactGroups.set(a,groups);
    const signers = signerGroups.get(r.signerFingerprint) ?? new Set<string>();
    signers.add(r.independenceGroup); signerGroups.set(r.signerFingerprint,signers);
  }
  for (const r of accepted) {
    digests.add(r.digest);
    // Shared artifact cannot support independence, even under separate keys.
    if ((artifactGroups.get(r.observation.artifactSha256)?.size ?? 0) > 1 ||
        (signerGroups.get(r.signerFingerprint)?.size ?? 0) > 1) continue;
    if (r.observation.relation === "supports") supports.add(r.independenceGroup);
    if (r.observation.relation === "contradicts") contradicts.add(r.independenceGroup);
  }
  const conflicting = accepted.some(r=>r.observation.relation==="supports") && accepted.some(r=>r.observation.relation==="contradicts");
  const status = conflicting ? "conflicting_evidence" : accepted.length === 0 ? "no_attributed_evidence" :
    Math.max(supports.size,contradicts.size) >= 2 ? "qualified_for_review" : "insufficient_independence";
  return {status,supportingGroups:[...supports].sort(),contradictingGroups:[...contradicts].sort(),evidenceDigests:[...digests].sort(),
    automaticBeliefRevision:false,automaticPredictionResolution:false};
}
