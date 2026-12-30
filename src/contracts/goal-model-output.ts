/** Wire-level contracts shared by provider consumers and atomic storage verification; no provider dependency. */
export class GoalModelOutputError extends Error{}
/** JSON.parse accepts duplicate members (last wins); proposals and verifier decisions must be unambiguous. */
function uniqueObjectKeys(source:string){
  const containers:(Set<string>|null)[]=[];
  for(const match of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/g)){
    const token=match[0];
    if(token==='{'||token==='['){
      if(containers.length>=32)return false;
      containers.push(token==='{'?new Set():null);
    }else if(token==='}'||token===']')containers.pop();
    else{
      const keys=containers.at(-1);
      if(!keys)continue;
      let i=match.index+token.length;
      while(/^[\t\r\n ]$/.test(source[i]??''))i++;
      if(source[i]!==':')continue;
      const name=JSON.parse(token) as string;
      if(keys.has(name))return false;
      keys.add(name);
    }
  }
  return true;
}
/** Accept exactly one whole object or one whole Markdown JSON fence. Never search for an inner fragment. */
export function decodeGoalObject(text:string):Record<string,unknown>{
  if(typeof text!=='string'||text.length>120000)throw new GoalModelOutputError('Invalid Goal model output size');
  let source=text.trim();
  const envelopeInfo=(s:string)=>`len=${s.length},startsWithFence=${s.startsWith('```')},startsWithBrace=${s.startsWith('{')},endsWithBrace=${s.endsWith('}')}`;
  if(source.startsWith('```')){
    const fence=/^```(?:json)?[\t ]*\r?\n([\s\S]*)\r?\n```$/i.exec(source);
    if(!fence)throw new GoalModelOutputError(`Invalid Goal model output envelope (${envelopeInfo(source)})`);
    source=fence[1].trim();
  }
  if(!source.startsWith('{')||!source.endsWith('}'))throw new GoalModelOutputError(`Invalid Goal model output envelope (${envelopeInfo(source)})`);
  let json:unknown;
  try{json=JSON.parse(source);}catch{throw new GoalModelOutputError('Invalid Goal model JSON');}
  if(!uniqueObjectKeys(source))throw new GoalModelOutputError('Ambiguous or deeply nested Goal model JSON');
  return json as Record<string,unknown>;
}
export function readArtifactOutput(text:string,expected:readonly string[]){
  const doc=decodeGoalObject(text),a=doc.artifacts;
  if(Object.keys(doc).length!==2||!Object.hasOwn(doc,'answer')||typeof doc.answer!=='string'||!doc.answer.trim()||
    !a||typeof a!=='object'||Array.isArray(a)||!Object.hasOwn(doc,'artifacts'))throw new GoalModelOutputError('Invalid declared output');
  const artifacts=a as Record<string,unknown>;
  if(expected.length>8||new Set(expected).size!==expected.length||Object.keys(artifacts).length!==expected.length||
    !expected.every(k=>/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(k)&&Object.hasOwn(artifacts,k)&&typeof artifacts[k]==='string'&&
      artifacts[k].trim()&&artifacts[k].length<=60000))throw new GoalModelOutputError('Invalid declared artifacts');
  return {answer:doc.answer,artifacts:artifacts as Record<string,string>};
}
