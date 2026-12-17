/** Finite propositional entailment with explicit unknown and inconsistent cases.
 * User premises are assumptions, never automatically factual observations. */
export type Formula={atom:string}|{not:Formula}|{and:Formula[]}|{or:Formula[]}|{implies:[Formula,Formula]};
type Valuation=Record<string,boolean>;
const atomPattern=/^[a-z][a-z0-9_]{0,47}$/;
const isRecord=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
export const MAX_REASONING_ATOMS=8,MAX_REASONING_PREMISES=16;
export function solvePropositions(premises:unknown,query:unknown){
  if(!Array.isArray(premises)||premises.length>MAX_REASONING_PREMISES)throw Error("reasoning_premise_budget");
  const atoms=new Set<string>();let count=0;
  function parse(v:unknown,depth=0):Formula{
    if(++count>128||depth>8||!isRecord(v)||Object.keys(v).length!==1)throw Error("reasoning_formula_invalid");
    if("atom" in v){if(typeof v.atom!=="string"||!atomPattern.test(v.atom))throw Error("reasoning_atom_invalid");atoms.add(v.atom);if(atoms.size>MAX_REASONING_ATOMS)throw Error("reasoning_atom_budget");return {atom:v.atom};}
    if("not" in v)return {not:parse(v.not,depth+1)};
    if("implies" in v){if(!Array.isArray(v.implies)||v.implies.length!==2)throw Error("reasoning_implication_invalid");return {implies:[parse(v.implies[0],depth+1),parse(v.implies[1],depth+1)]};}
    if("and" in v||"or" in v){const key="and" in v?"and":"or";const list=v[key];if(!Array.isArray(list)||list.length<2||list.length>8)throw Error("reasoning_connective_invalid");const children=list.map(x=>parse(x,depth+1));return key==="and"?{and:children}:{or:children};}
    throw Error("reasoning_formula_invalid");
  }
  const parsed=premises.map(x=>parse(x)),q=parse(query),names=[...atoms].sort();
  function evaluate(p:Formula,v:Valuation):boolean{
    if("atom" in p)return v[p.atom];
    if("not" in p)return !evaluate(p.not,v);
    if("and" in p)return p.and.every(x=>evaluate(x,v));
    if("or" in p)return p.or.some(x=>evaluate(x,v));
    return !evaluate(p.implies[0],v)||evaluate(p.implies[1],v);
  }
  let satisfying=0,yes=0,no=0;let witness:Valuation|null=null,counterexample:Valuation|null=null;
  for(let mask=0;mask<(1<<names.length);mask++){
    const v=Object.fromEntries(names.map((name,i)=>[name,Boolean(mask&(1<<i))]));
    if(!parsed.every(p=>evaluate(p,v)))continue;
    satisfying++;if(evaluate(q,v)){yes++;witness??=v;}else{no++;counterexample??=v;}
  }
  const verdict:"entailed"|"contradicted"|"undetermined"|"inconsistent"=satisfying===0?"inconsistent":no===0?"entailed":yes===0?"contradicted":"undetermined";
  return {verdict,atoms:names,satisfyingValuations:satisfying,queryTrue:yes,queryFalse:no,witness,counterexample};
}
export type ProofResult=ReturnType<typeof solvePropositions>;
