/** Service-side checkpoint authority. Deploy in a distinct trust boundary:
 * independent durable CAS repository, signer and read-only investigation access.
 * The cognitive writer never receives this private signing key.
 * No bootstrap, credential provisioning or service deployment is implicit.
 */
import {createHash,createPrivateKey,createPublicKey,sign} from "node:crypto";
import {historicalDigest} from "./historical-memory";
import {segmentedInvestigations} from "./segmented-investigations";
import {verifyAuthorityHistory} from "./authority-history";
import {appendIntegratedInvestigation} from "./integrated-investigations";
import {checkpointSigningMessage,verifyCognitiveCheckpoint,type CheckpointPort,type CapturePort,type SignedCheckpoint} from "./anchored-cognitive-execution";
import type {InvestigationAnchor,InvestigationStorage} from "./durable-investigations";
import type {SnapshotPayload} from "./sovereign-persist";
type Trust=Parameters<typeof appendIntegratedInvestigation>[5];
export type CheckpointRepository={
  read:()=>Promise<InvestigationAnchor|null>;
  compareAndSet:(expected:InvestigationAnchor,next:InvestigationAnchor)=>Promise<boolean>;
};
const hex=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const iso=(v:string)=>typeof v==="string"&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
export function independentCheckpointService(config:{
  repository:CheckpointRepository;reader:Pick<InvestigationStorage,"read">;captures:Pick<CapturePort,"read">;
  root:SnapshotPayload;rootDigest:string;legacy:unknown;legacyHead:string;privateKeyPem:string;
  loadAuthority:()=>Promise<{authority:unknown;trust:Trust}>;clock?:()=>string;
}):CheckpointPort{
  const clock=config.clock??(()=>new Date().toISOString());
  const signer=createPrivateKey(config.privateKeyPem),publicKey=createPublicKey(signer);
  if(signer.asymmetricKeyType!=="ed25519"||!hex(config.rootDigest)||!hex(config.legacyHead))throw Error("independent_checkpoint_configuration_invalid");
  const publicPem=publicKey.export({type:"spki",format:"pem"}).toString();
  const fingerprint=publicKey.export({type:"spki",format:"der"}).toString("base64");
  const ledger=segmentedInvestigations({read:path=>config.reader.read(path),create:async()=>{throw Error("checkpoint_read_only");},
    publish:async()=>{throw Error("checkpoint_read_only");}},config.root,config.rootDigest,config.legacy);
  async function current(){
    const a=await config.repository.read();
    if(!a||!Number.isSafeInteger(a.sequence)||a.sequence<0||!hex(a.digest)||(a.sequence===0&&a.digest!==config.legacyHead))
      throw Error("independent_checkpoint_not_provisioned");
    return a;
  }
  async function verified(anchor:InvestigationAnchor){
    const {authority,trust}=await config.loadAuthority();
    const now=clock();
    if(!iso(now)||trust.authority.rootDigest!==config.rootDigest)throw Error("independent_checkpoint_trust_invalid");
    const history=verifyAuthorityHistory(authority,trust.authority);
    const fp=(pem:string)=>createPublicKey(pem).export({type:"spki",format:"der"}).toString("base64");
    if(history.entries.some(e=>e.fingerprint===fingerprint)||fp(trust.authority.governancePublicKeyPem)===fingerprint||
      fp(trust.witnessPublicKeyPem)===fingerprint)throw Error("independent_checkpoint_signer_conflict");
    const saved=await ledger.read(authority,{...trust,now},anchor);
    if(saved.head.legacyHead!==config.legacyHead)throw Error("independent_checkpoint_legacy_mismatch");
    return saved;
  }
  return {
    async read(){
      const anchor=await current();
      await verified(anchor);
      const unsigned:Omit<SignedCheckpoint,"signature">={schema:"brain-cognitive-checkpoint-v1",rootDigest:config.rootDigest,
        legacyHead:config.legacyHead,sequence:anchor.sequence,digest:anchor.digest,observedAt:clock()};
      return {...unsigned,signature:sign(null,checkpointSigningMessage(unsigned),signer).toString("base64url")};
    },
    async advance(expected,candidate){
      const anchor=await current();
      const prior=verifyCognitiveCheckpoint(expected,config.rootDigest,config.legacyHead,publicPem,clock());
      if(prior.sequence!==anchor.sequence||prior.digest!==anchor.digest||!Number.isSafeInteger(candidate.sequence)||
        candidate.sequence<=anchor.sequence||!hex(candidate.digest))throw Error("independent_checkpoint_conflict");
      const saved=await verified(anchor);
      if(saved.head.sequence!==candidate.sequence||saved.head.eventDigest!==candidate.digest)throw Error("independent_checkpoint_candidate_mismatch");
      const byDigest=new Map(saved.envelope.bundles.map(b=>[historicalDigest(b),b]));
      for(const event of saved.envelope.journal.events.slice(anchor.sequence)){
        if(event.kind!=="record_review"||!event.receiptDigest)continue;
        const bundle=byDigest.get(event.receiptDigest);
        if(!bundle)throw Error("independent_checkpoint_review_missing");
        for(const e of bundle.evidence){
          const bytes=await config.captures.read(e.artifactDigest);
          if(!bytes||bytes.byteLength<1||bytes.byteLength>262144||createHash("sha256").update(bytes).digest("hex")!==e.artifactDigest)
            throw Error("independent_checkpoint_artifact_invalid");
        }
      }
      // Retain only a monotonic pointer; repository must CAS atomically and
      // live outside the writer's mutable storage/credentials.
      if(!await config.repository.compareAndSet(anchor,{sequence:candidate.sequence,digest:candidate.digest}))
        throw Error("independent_checkpoint_conflict");
      const observed=await current();
      if(observed.sequence<candidate.sequence||(observed.sequence===candidate.sequence&&observed.digest!==candidate.digest))
        throw Error("independent_checkpoint_readback_failed");
      await verified({sequence:candidate.sequence,digest:candidate.digest});
    }
  };
}
