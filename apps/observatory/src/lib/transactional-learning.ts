/**
 * Deterministic, review-authorized learning. The original root never changes.
 * Each revision is an atomic event containing exact evidence, decision and
 * before/after confidence; arbitrary confidence or prediction outcomes cannot
 * be submitted. The reviewer explicitly attests relevance and sufficiency.
 */
import {createPublicKey,verify} from "node:crypto";
import {historicalDigest} from "./historical-memory";
import {verifyJournal} from "./cognitive-continuation";
import {evaluateInvestigationEvidence,type ObservationCapture} from "./investigation-evidence";
import {isSourceAuthority,type SourceAuthority} from "./epistemic-integrity";
import type {SnapshotPayload} from "./sovereign-persist";
const hex=/^[a-f0-9]{64}$/;
const iso=(v:unknown):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
export type LearningReview={schema:"brain-learning-review-v1";rootDigest:string;investigationDigest:string;beliefId:string;
  evidenceDigest:string;previousDigest:string;direction:"supports"|"contradicts";reviewedAt:string;reviewerKeyId:string;signature:string};
export type ReviewAuthority={keyId:string;publicKeyPem:string;validFrom:string;validUntil:string;revoked:boolean};
export function isReviewAuthority(value:unknown):value is ReviewAuthority{
  if(!object(value)||typeof value.keyId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value.keyId)||
    typeof value.revoked!=="boolean"||!iso(value.validFrom)||!iso(value.validUntil)||value.validFrom>value.validUntil||
    typeof value.publicKeyPem!=="string"||value.publicKeyPem.length>4096)return false;
  try{return createPublicKey(value.publicKeyPem).asymmetricKeyType==="ed25519";}catch{return false;}
}
/** Trusted out-of-band authority snapshot for an independently retained head.
 * Never obtain these records from the journal, captures, or request payload. */
export type HistoricalAuthorityEpoch={rootDigest:string;throughSequence:number;headDigest:string;sources:SourceAuthority[];reviewers:ReviewAuthority[]};
export function isHistoricalAuthorityEpoch(value:unknown):value is HistoricalAuthorityEpoch{
  return object(value)&&typeof value.rootDigest==="string"&&hex.test(value.rootDigest)&&
    typeof value.throughSequence==="number"&&Number.isSafeInteger(value.throughSequence)&&value.throughSequence>0&&value.throughSequence<=MAX_LEARNING_EVENTS&&
    typeof value.headDigest==="string"&&hex.test(value.headDigest)&&
    Array.isArray(value.sources)&&value.sources.length>0&&value.sources.length<=32&&value.sources.every(isSourceAuthority)&&
    Array.isArray(value.reviewers)&&value.reviewers.length>0&&value.reviewers.length<=8&&value.reviewers.every(isReviewAuthority);
}
export type LearningEvent={schema:"brain-learning-event-v1";sequence:number;rootDigest:string;investigationDigest:string;
  beliefId:string;previousDigest:string;evidenceDigest:string;observationDigests:string[];artifactDigests:string[];review:LearningReview;
  confidenceBefore:number;confidenceAfter:number;digest:string};
export type LearningJournal={schema:"brain-learning-journal-v1";rootDigest:string;events:LearningEvent[]};
export type LearningInput={review:LearningReview;captures:readonly ObservationCapture[]};
export const MAX_LEARNING_EVENTS=128;
export function emptyLearningJournal(rootDigest:string):LearningJournal{
  if(!hex.test(rootDigest))throw Error("invalid_learning_root");
  return {schema:"brain-learning-journal-v1",rootDigest,events:[]};
}
export function reviewSigningMessage(review:Omit<LearningReview,"signature">):Buffer{
  return Buffer.from("brain-learning-review-v1:"+historicalDigest(review),"utf8");
}
function verifyReview(review:LearningReview,authorities:readonly ReviewAuthority[],now:string){
  if(!object(review)||Object.keys(review).sort().join("|")!==["schema","rootDigest","investigationDigest","beliefId","evidenceDigest","previousDigest","direction","reviewedAt","reviewerKeyId","signature"].sort().join("|")||
    review.schema!=="brain-learning-review-v1"||!iso(now)||!iso(review.reviewedAt)||review.reviewedAt>now||
    !["supports","contradicts"].includes(review.direction)||typeof review.signature!=="string"||!/^[A-Za-z0-9_-]{86}$/.test(review.signature))throw Error("invalid_learning_review");
  if(!authorities.every(isReviewAuthority))throw Error("learning_reviewer_untrusted");
  const matches=authorities.filter(a=>a.keyId===review.reviewerKeyId);
  if(matches.length!==1||matches[0].revoked!==false)throw Error("learning_reviewer_untrusted");
  if(matches.length!==1||!iso(matches[0].validFrom)||!iso(matches[0].validUntil)||review.reviewedAt<matches[0].validFrom||review.reviewedAt>matches[0].validUntil)throw Error("learning_reviewer_untrusted");
  const {signature,...unsigned}=review;
  const key=createPublicKey(matches[0].publicKeyPem);
  if(key.asymmetricKeyType!=="ed25519"||!verify(null,reviewSigningMessage(unsigned),key,Buffer.from(signature,"base64url")))throw Error("learning_review_signature_invalid");
  return key;
}
export function appendLearning(root:SnapshotPayload,rootDigest:string,continuation:unknown,journal:LearningJournal,input:LearningInput,
  sources:readonly SourceAuthority[],reviewers:readonly ReviewAuthority[],now:string):LearningEvent{
  if(journal.schema!=="brain-learning-journal-v1"||journal.rootDigest!==rootDigest||journal.events.length>=MAX_LEARNING_EVENTS)throw Error("invalid_learning_journal");
  const review=input.review,previous=journal.events.at(-1)?.digest??rootDigest;
  if(review.rootDigest!==rootDigest||review.previousDigest!==previous||journal.events.some(e=>e.investigationDigest===review.investigationDigest)||
    (journal.events.length>0&&review.reviewedAt<journal.events[journal.events.length-1].review.reviewedAt))throw Error("learning_replay_or_stale_review");
  const reviewerKey=verifyReview(review,reviewers,now);
  const verified=verifyJournal(continuation,root,rootDigest);
  const cycle=verified.cycles.find(c=>c.digest===review.investigationDigest);
  if(!cycle||cycle.plan.beliefId!==review.beliefId||cycle.plan.kind!=="evidence_review"||review.reviewedAt<cycle.completedAt)throw Error("learning_investigation_mismatch");
  const evaluation=evaluateInvestigationEvidence(root,rootDigest,verified,review.investigationDigest,input.captures,sources,review.reviewedAt);
  const assessment=evaluation.assessment;
  if(assessment.status!=="qualified_for_review"||assessment.evidenceDigests.length<2||historicalDigest(assessment)!==review.evidenceDigest||
    (review.direction==="supports"?assessment.supportingGroups.length<2:assessment.contradictingGroups.length<2))throw Error("learning_evidence_insufficient");
  const keyDer=reviewerKey.export({type:"spki",format:"der"});
  for(const authority of sources){
    if(createPublicKey(authority.publicKeyPem).export({type:"spki",format:"der"}).equals(keyDer))throw Error("reviewer_source_not_independent");
  }
  const artifactDigests=[...new Set(evaluation.results.flatMap(r=>r.status==="attributed"?[r.observation.artifactSha256]:[]))].sort();
  const usedArtifacts=new Set(journal.events.flatMap(e=>e.artifactDigests));
  if(artifactDigests.some(d=>usedArtifacts.has(d)))throw Error("learning_artifact_already_used");
  const used=new Set(journal.events.flatMap(e=>e.observationDigests));
  if(assessment.evidenceDigests.some(d=>used.has(d)))throw Error("learning_evidence_already_used");
  const belief=root.beliefs.find(b=>object(b)&&b.id===review.beliefId);
  if(!object(belief)||typeof belief.confidence!=="number"||!Number.isFinite(belief.confidence)||belief.confidence<0||belief.confidence>1)throw Error("learning_belief_invalid");
  const confidenceBefore=[...journal.events].reverse().find(e=>e.beliefId===review.beliefId)?.confidenceAfter??belief.confidence;
  // Conservative, fixed policy: reviewer attests direction, not a probability.
  // This is a bounded heuristic update, NOT statistically calibrated learning.
  const confidenceAfter=Math.round(Math.min(1,Math.max(0,confidenceBefore+(review.direction==="supports"?0.02:-0.02)))*1000000)/1000000;
  if((review.direction==="supports"&&confidenceAfter<=confidenceBefore)||(review.direction==="contradicts"&&confidenceAfter>=confidenceBefore))throw Error("learning_no_directional_change");
  const event={schema:"brain-learning-event-v1" as const,sequence:journal.events.length+1,rootDigest,investigationDigest:review.investigationDigest,
    beliefId:review.beliefId,previousDigest:previous,evidenceDigest:review.evidenceDigest,observationDigests:assessment.evidenceDigests,artifactDigests,
    review:{...review},confidenceBefore,confidenceAfter};
  return {...event,digest:historicalDigest(event)};
}
/** Replay verifies all raw observations, reviews and derived state rather than
 * trusting a stored confidence or journal digest. Artifact bytes stay external
 * to the event and are supplied from verified immutable captures. */
export function replayLearning(value:unknown,root:SnapshotPayload,rootDigest:string,continuation:unknown,
  inputs:readonly LearningInput[],sources:readonly SourceAuthority[],reviewers:readonly ReviewAuthority[],now:string,
  trustedHistoricalEpochs:readonly HistoricalAuthorityEpoch[]=[]):LearningJournal{
  const journal=emptyLearningJournal(rootDigest);
  if(!object(value)||value.schema!==journal.schema||value.rootDigest!==rootDigest||!Array.isArray(value.events)||
    value.events.length!==inputs.length||inputs.length>MAX_LEARNING_EVENTS)throw Error("learning_journal_invalid");
  // Historical keys may verify only a prefix bounded by an independently
  // retained exact event digest. They never authorize a new suffix event.
  if(!Array.isArray(trustedHistoricalEpochs)||trustedHistoricalEpochs.length>16||!trustedHistoricalEpochs.every(isHistoricalAuthorityEpoch))
    throw Error("learning_historical_authority_invalid");
  let previousSequence=0;
  for(const epoch of trustedHistoricalEpochs){
    if(epoch.rootDigest!==rootDigest||epoch.throughSequence<=previousSequence)
      throw Error("learning_historical_authority_invalid");
    if(epoch.throughSequence>value.events.length)throw Error("learning_historical_anchor_ahead");
    const anchored=value.events[epoch.throughSequence-1];
    if(!object(anchored)||anchored.digest!==epoch.headDigest)throw Error("learning_historical_anchor_mismatch");
    previousSequence=epoch.throughSequence;
  }
  for(const [i,input] of inputs.entries()){
    const historical=trustedHistoricalEpochs.find(epoch=>i+1<=epoch.throughSequence);
    const event=appendLearning(root,rootDigest,continuation,journal,input,historical?.sources??sources,historical?.reviewers??reviewers,now);
    if(historicalDigest(value.events[i])!==historicalDigest(event))throw Error("learning_replay_mismatch");
    journal.events.push(event);
  }
  if(historicalDigest(journal)!==historicalDigest(value))throw Error("learning_envelope_mismatch");
  return journal;
}
