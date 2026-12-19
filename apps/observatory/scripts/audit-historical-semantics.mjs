/** Offline, metadata-only semantic audit of a user-authorized historical snapshot.
 * No network calls, no credential access, no memory writes. The caller retains
 * the original bytes privately. This does not replace the recovery validator.
 */
import {readFileSync,statSync} from "node:fs";
import {createHash} from "node:crypto";
import {pathToFileURL} from "node:url";

function auditHistoricalSemantics(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) throw Error("snapshot_object_required");
  const tables = ["beliefs","evidence","predictions","outcomes","signals","contradictions","curiosity","learning","edges"];
  const counts = {}, invalidRows = {}, missingIds = {}, duplicateIds = {}, indexes = {};
  const obj = x => x !== null && typeof x === "object" && !Array.isArray(x);
  const id = x => typeof x === "string" && x.trim().length > 0;
  for (const table of tables) {
    const rows = snapshot[table];
    if (!Array.isArray(rows)) throw Error("snapshot_table_missing:" + table);
    counts[table] = rows.length; invalidRows[table] = 0; missingIds[table] = 0; duplicateIds[table] = 0;
    const index = new Map();
    for (const row of rows) {
      if (!obj(row)) { invalidRows[table]++; continue; }
      if (!id(row.id)) { missingIds[table]++; continue; }
      if (index.has(row.id)) duplicateIds[table]++; else index.set(row.id,row);
    }
    indexes[table] = index;
  }
  const links = {malformedReferenceArrays:0,duplicateReferences:0,missingBeliefEvidence:0,missingEvidenceBeliefs:0,missingPredictionBeliefs:0,missingOutcomePredictions:0,missingCuriosityBeliefs:0,missingContradictionBeliefs:0,missingBeliefContradictions:0,missingEdgeBeliefEndpoints:0,ambiguousEdgeEndpoints:0,nonreciprocalBeliefEvidence:0,nonreciprocalEvidenceBelief:0};
  const epistemic = {legacyInternalPatternEvidence:0,evidenceWithoutExplicitSource:0,beliefsLinkedToLegacyInternalPattern:0,establishedBeliefsWithoutEvidenceLinks:0,establishedBeliefsWithOnlyLegacyInternalPattern:0,invalidBeliefConfidence:0,invalidEvidenceReliability:0,invalidForecastProbability:0,resolvedPredictionsWithoutRecordedOutcome:0,recordedOutcomesWithoutExplicitEvidenceReference:0};
  const references = (row,key) => {const v=row[key]; if(!Array.isArray(v)||!v.every(id)){links.malformedReferenceArrays++;return [];} const unique=[...new Set(v)];links.duplicateReferences+=v.length-unique.length;return unique;};
  const inRange = x => typeof x==="number"&&Number.isFinite(x)&&x>=0&&x<=1;
  const internal = new Set();
  const beliefLinks = new Map(), evidenceLinks = new Map();
  for(const e of indexes.evidence.values()){
    if(typeof e.claim==="string"&&/^(Attended focus|Endogenous observation) at tick \d+:/u.test(e.claim)){internal.add(e.id);epistemic.legacyInternalPatternEvidence++;}
    if(!id(e.source_id)&&!id(e.source))epistemic.evidenceWithoutExplicitSource++;
    if(!inRange(e.reliability))epistemic.invalidEvidenceReliability++;
    evidenceLinks.set(e.id,references(e,"belief_ids"));
  }
  for(const b of indexes.beliefs.values()){
    if(!inRange(b.confidence))epistemic.invalidBeliefConfidence++;
    const refs=references(b,"evidence_ids");beliefLinks.set(b.id,refs);
    if(refs.some(x=>internal.has(x)))epistemic.beliefsLinkedToLegacyInternalPattern++;
    if(b.state==="established"&&Array.isArray(b.evidence_ids)&&b.evidence_ids.length===0)epistemic.establishedBeliefsWithoutEvidenceLinks++;
    if(b.state==="established"&&refs.length>0&&refs.every(x=>internal.has(x)))epistemic.establishedBeliefsWithOnlyLegacyInternalPattern++;
    for(const x of references(b,"contradiction_ids"))if(!indexes.contradictions.has(x))links.missingBeliefContradictions++;
  }
  for(const [b,refs] of beliefLinks)for(const x of refs){if(!indexes.evidence.has(x))links.missingBeliefEvidence++;else if(!evidenceLinks.get(x).includes(b))links.nonreciprocalBeliefEvidence++;}
  for(const [e,refs] of evidenceLinks)for(const x of refs){if(!indexes.beliefs.has(x))links.missingEvidenceBeliefs++;else if(!beliefLinks.get(x).includes(e))links.nonreciprocalEvidenceBelief++;}
  const outcomePredictions=new Set();
  for(const o of indexes.outcomes.values()){
    if(!id(o.prediction_id)||!indexes.predictions.has(o.prediction_id))links.missingOutcomePredictions++;else outcomePredictions.add(o.prediction_id);
    if(!id(o.evidence_id)&&!(Array.isArray(o.evidence_ids)&&o.evidence_ids.some(id)))epistemic.recordedOutcomesWithoutExplicitEvidenceReference++;
  }
  for(const p of indexes.predictions.values()){
    if(!id(p.belief_id)||!indexes.beliefs.has(p.belief_id))links.missingPredictionBeliefs++;
    if(!inRange(p.forecast_probability))epistemic.invalidForecastProbability++;
    if(["confirmed","failed"].includes(p.status)&&!outcomePredictions.has(p.id))epistemic.resolvedPredictionsWithoutRecordedOutcome++;
  }
  for(const c of indexes.curiosity.values())if(c.linked_belief!=null&&(!id(c.linked_belief)||!indexes.beliefs.has(c.linked_belief)))links.missingCuriosityBeliefs++;
  for(const c of indexes.contradictions.values())for(const x of references(c,"belief_ids"))if(!indexes.beliefs.has(x))links.missingContradictionBeliefs++;
  for(const e of indexes.edges.values()){
    if((id(e.source)&&id(e.source_node_id)&&e.source!==e.source_node_id)||(id(e.target)&&id(e.target_node_id)&&e.target!==e.target_node_id))links.ambiguousEdgeEndpoints++;
    for(const x of [e.source_node_id??e.source,e.target_node_id??e.target])if(!id(x)||!indexes.beliefs.has(x))links.missingEdgeBeliefEndpoints++;
  }
  return {format:"brain-historical-semantic-audit-v1",counts,invalidRows,missingIds,duplicateIds,links,epistemic,limitations:["Counts only; duplicate rows are excluded from link traversal after first occurrence.","Missing references can reflect bounded historical retention or schema evolution, not necessarily corruption.","Legacy internal text patterns are provenance leads, not conclusive origin or truth judgments.","Graph endpoint checks assume the legacy sovereign belief-only graph.","Absent explicit source/evidence fields do not prove no independent evidence existed.","No historical completeness, external truth, or production liveness certification."]};
}

function runSemanticSelfTests() {
  const check=(v,msg)=>{if(!v)throw Error("self_test_failed:"+msg);};
  const blank=()=>Object.fromEntries(["beliefs","evidence","predictions","outcomes","signals","contradictions","curiosity","learning","edges"].map(k=>[k,[]]));
  const b={id:"b1",statement:"private test claim",confidence:0.8,state:"established",evidence_ids:["e1"],contradiction_ids:[]};
  const e={id:"e1",claim:"Endogenous observation at tick 3: private test claim",reliability:0.5,belief_ids:["b1"]};
  const good={...blank(),beliefs:[b],evidence:[e],predictions:[{id:"p1",belief_id:"b1",forecast_probability:0.8,status:"confirmed"}],outcomes:[{id:"o1",prediction_id:"p1"}]};
  const before=JSON.stringify(good); const a=auditHistoricalSemantics(good);
  check(a.epistemic.legacyInternalPatternEvidence===1&&a.epistemic.establishedBeliefsWithOnlyLegacyInternalPattern===1,"internal_provenance");
  check(a.epistemic.recordedOutcomesWithoutExplicitEvidenceReference===1&&a.epistemic.resolvedPredictionsWithoutRecordedOutcome===0,"outcome_provenance");
  check(JSON.stringify(good)===before&&!JSON.stringify(a).includes("private test claim"),"no_mutation_or_payload_disclosure");
  const bad={...blank(),beliefs:[{...b,confidence:2,evidence_ids:["missing","missing"],contradiction_ids:["missing"]},b],evidence:[{...e,belief_ids:["b2"],reliability:-1}],predictions:[{id:"p",belief_id:"b2",forecast_probability:NaN,status:"failed"}],curiosity:[{id:"c",linked_belief:"b2"}],edges:[{id:"edge",source:"b1",source_node_id:"b2",target:"b3"}]};
  const d=auditHistoricalSemantics(bad);
  check(d.duplicateIds.beliefs===1&&d.links.duplicateReferences===1&&d.links.missingBeliefEvidence===1&&d.links.missingEvidenceBeliefs===1,"duplicate_orphan");
  check(d.epistemic.invalidBeliefConfidence===1&&d.epistemic.invalidEvidenceReliability===1&&d.epistemic.invalidForecastProbability===1,"invalid_probability");
  check(d.links.missingPredictionBeliefs===1&&d.epistemic.resolvedPredictionsWithoutRecordedOutcome===1&&d.links.missingCuriosityBeliefs===1&&d.links.missingBeliefContradictions===1,"related_records");
  check(d.links.ambiguousEdgeEndpoints===1&&d.links.missingEdgeBeliefEndpoints===2,"graph_endpoints");
  const mismatch=auditHistoricalSemantics({...blank(),beliefs:[b],evidence:[{...e,claim:"independent example",source_id:"s1",belief_ids:[]}]});
  check(mismatch.links.nonreciprocalBeliefEvidence===1&&mismatch.epistemic.legacyInternalPatternEvidence===0&&mismatch.epistemic.evidenceWithoutExplicitSource===0,"nonreciprocal_external");
  const malformed=auditHistoricalSemantics({...blank(),beliefs:[{...b,evidence_ids:"e1"},null,{}]});
  check(malformed.links.malformedReferenceArrays===1&&malformed.invalidRows.beliefs===1&&malformed.missingIds.beliefs===1,"malformed");
  let failed=false;try{auditHistoricalSemantics({});}catch{failed=true;}check(failed,"missing_table_rejected");
  return {status:"passed",assertionGroups:10};
}

export {auditHistoricalSemantics};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
const args=process.argv.slice(2);
if(args.length===1&&args[0]==="--self-test"){console.log(JSON.stringify(runSemanticSelfTests()));}
else {
  try {
    if(args.length!==3||args[1]!=="--expected-raw-sha256"||!/^[a-f0-9]{64}$/.test(args[2]))throw Error("usage");
    const file=args[0];const stat=statSync(file);
    if(!stat.isFile()||stat.size<1||stat.size>1048576)throw Error("invalid_size");
    const raw=readFileSync(file);
    if(raw.length!==stat.size||raw.length>1048576||createHash("sha256").update(raw).digest("hex")!==args[2])throw Error("raw_digest_mismatch");
    const parsed=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(raw));
    console.log(JSON.stringify({rawDigestMatches:true,...auditHistoricalSemantics(parsed)},null,2));
  } catch { console.error("Audit refused: invalid input, size, digest or snapshot structure. No memory content emitted."); process.exitCode=1; }
}
}
