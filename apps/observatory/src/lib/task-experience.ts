/** Pure experience projection. Persistence and reviewer authentication belong to the executive boundary. */
export type Experience = Readonly<{taskId:string; skill:string; strategy:string; benchmark:string; score:number; evidenceIds:readonly string[]; reviewer:string; executor:string}>;
export type StrategyStats = {strategy:string; attempts:number; mean:number; lowerBound:number};
export function summarizeExperience(rows:readonly Experience[],skill:string,benchmark:string):StrategyStats[]{
  const seen=new Set<string>(), groups=new Map<string,number[]>();
  for(const r of rows){
    if(r.skill!==skill||r.benchmark!==benchmark)continue;
    if(!r.taskId.trim()||!r.strategy.trim()||!r.reviewer.trim()||!r.executor.trim()||r.reviewer===r.executor||!r.evidenceIds.length||r.evidenceIds.some(x=>!x.trim())||!Number.isFinite(r.score)||r.score<0||r.score>1)throw new Error("invalid_experience");
    if(seen.has(r.taskId))throw new Error("duplicate_task_experience");
    seen.add(r.taskId);
    const scores=groups.get(r.strategy)??[];scores.push(r.score);groups.set(r.strategy,scores);
  }
  return Array.from(groups,([strategy,scores])=>{
    const attempts=scores.length,mean=scores.reduce((a,b)=>a+b,0)/attempts;
    return {strategy,attempts,mean,lowerBound:Math.max(0,mean-Math.sqrt(Math.log(20)/(2*attempts)))};
  }).sort((a,b)=>b.lowerBound-a.lowerBound||b.attempts-a.attempts||(a.strategy<b.strategy?-1:a.strategy>b.strategy?1:0));
}
/** No promotion on incomparable benchmarks or sparse evidence. Scores are not proof of reviewer identity. */
export function preferredStrategy(rows:readonly Experience[],skill:string,benchmark:string,minimumAttempts=5):string|null{
  if(!Number.isSafeInteger(minimumAttempts)||minimumAttempts<5)throw new Error("invalid_minimum_attempts");
  const ranked=summarizeExperience(rows,skill,benchmark).filter(x=>x.attempts>=minimumAttempts);
  return ranked.length&&ranked[0].lowerBound>0?ranked[0].strategy:null;
}
