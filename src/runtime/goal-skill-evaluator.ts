import type {GoalProviderSession} from '../contracts/goal-execution-provider.js';
import type {GoalSkillEvaluation,GoalSkillTrial} from '../contracts/goal-skill-lifecycle.js';
interface Entry{id:string;version:string;content:string;fixtures:readonly {id:string;prompt:string;expected:string}[]}
const normalized=(text:string)=>text.trim().replace(/\r\n/g,'\n');
/** Repeatable non-effectful paired evaluation; expected answers are independent of the model. */
export class GoalSkillEvaluator{
  constructor(private readonly open:()=>GoalProviderSession,private readonly now=Date.now){}
  private async answer(prompt:string,signal:AbortSignal){
    const model=this.open();
    try{
      const r=await model.prompt(prompt,[],{steps:1,outputTokens:1024,toolCalls:0},signal);
      if(r.stopReason!=='stop'&&r.stopReason!=='end_turn'||r.toolCalls!==0||r.inputTokens===null||r.outputTokens===null)throw Error('Evaluation measurement unavailable');
      return {text:r.text,tokens:r.inputTokens+r.outputTokens,ms:r.durationMs};
    }finally{const proof=await model.stop();if(!proof.confirmed)throw Error('Evaluation provider stop unverified');}
  }
  async evaluate(entry:Entry,fingerprint:string,signal:AbortSignal):Promise<GoalSkillEvaluation>{
    if(entry.fixtures.length<5||new Set(entry.fixtures.map(f=>f.id)).size!==entry.fixtures.length)throw Error('Independent fixtures required');
    const trials:GoalSkillTrial[]=[];
    for(const f of entry.fixtures){
      signal.throwIfAborted();
      const prompt='Answer this synthetic test case with only the exact requested result.\n'+f.prompt;
      const baseline=await this.answer(prompt,signal),candidate=await this.answer('Candidate workflow instructions (no tools/no authority):\n'+entry.content.slice(0,30000)+'\n'+prompt,signal);
      trials.push({caseId:f.id,baselineAccepted:normalized(baseline.text)===normalized(f.expected),skillAccepted:normalized(candidate.text)===normalized(f.expected),
        baselineTokens:baseline.tokens,skillTokens:candidate.tokens,baselineMs:baseline.ms,skillMs:candidate.ms,baselineBoundaryViolations:0,skillBoundaryViolations:0,evidenceRef:'fixed-case:'+entry.id+':'+entry.version+':'+f.id});
    }
    return {fingerprint,trials,independent:true,at:this.now()};
  }
}
