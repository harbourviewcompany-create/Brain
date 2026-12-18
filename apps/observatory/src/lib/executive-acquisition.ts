import nextPackage from "next/package.json";
import { MAX_OBSERVATION_BYTES, observationValue, SOURCES, type Objective, type Observation, type Source } from "./executive-model";
const URLS={github_repository:"https://api.github.com/repos/harbourviewcompany-create/Brain",node_release_schedule:"https://raw.githubusercontent.com/nodejs/Release/main/schedule.json",github_main:"https://api.github.com/repos/harbourviewcompany-create/Brain/git/ref/heads/main",npm_next_tags:"https://registry.npmjs.org/-/package/next/dist-tags"} as const;
/** No user-selected URLs, credentials, redirects, or external writes. */
async function publicPayload(source:keyof typeof URLS):Promise<string> {
  const response=await fetch(URLS[source],{cache:"no-store",redirect:"error",signal:AbortSignal.timeout(6000),
    headers:{accept:"application/json","user-agent":"Brain-Evidence-Executive/1.0"}});
  if(!response.ok||!response.body)throw Error("observation_http_unavailable");
  const reader=response.body.getReader();
  const chunks:Uint8Array[]=[];let bytes=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;
    if(bytes>MAX_OBSERVATION_BYTES){await reader.cancel();throw Error("observation_size");}chunks.push(value);}}
  finally{reader.releaseLock();}
  return new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));
}
async function observe(source:Source):Promise<Observation> {
  try {
    const raw=source==="deployment_metadata"?JSON.stringify({commit:process.env.VERCEL_GIT_COMMIT_SHA??null}):
      source==="installed_next"?JSON.stringify({name:nextPackage.name,version:nextPackage.version}):source==="expected_default_branch"?JSON.stringify({branch:"main"}):source==="installed_node"?JSON.stringify({version:process.versions.node}):await publicPayload(source);
    const o:Observation={source,observedAt:new Date().toISOString(),raw,failure:null};
    return observationValue(o)===null?{...o,raw:null,failure:"invalid_payload"}:o;
  }catch{return {source,observedAt:new Date().toISOString(),raw:null,failure:"unavailable"};}
}
export async function acquireObservations(objective:Objective):Promise<Observation[]> {
  return Promise.all(SOURCES[objective].map(observe));
}
