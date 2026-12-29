import type {GoalDiagnosticClaim,GoalDiagnosticObservation,GoalIncidentDiagnosticPort,GoalIncidentProbes} from '../contracts/goal-incident-diagnostics.js';
/** Only inspect a known binding or prior execution; fixture lookup is restricted to reviewed host registrations. */
export async function probeGoalIncident(p:GoalIncidentProbes,c:GoalDiagnosticClaim,signal:AbortSignal):Promise<GoalDiagnosticObservation>{
  const i=c.incident;
  signal.throwIfAborted();
  if(p.fixture&&(i.reproduction||i.suspectedLayer==='harness'||i.suspectedLayer==='unknown'||c.checkNumber>1)){
    const fixture=await p.fixture(i,signal);
    if(fixture)return fixture;
  }
  if(i.suspectedLayer==='mcp'&&i.evidence.binding&&p.mcpMetadata){
    const metadata=await p.mcpMetadata(i.evidence.binding,signal);
    if(metadata)return metadata;
  }
  if(i.suspectedLayer==='environment'&&p.environmentStop){
    const stop=await p.environmentStop(i.evidence.attemptId,signal);
    if(stop)return stop;
  }
  if(p.fixture&&c.checkNumber===1&&i.suspectedLayer!=='harness'&&i.suspectedLayer!=='unknown'){
    const fixture=await p.fixture(i,signal);
    if(fixture)return fixture;
  }
  return {kind:'unavailable',reason:'no_reviewed_probe'};
}
export class GoalIncidentDiagnostics{
  private active?:Promise<void>;
  private current?:AbortController;
  private closed=false;
  private closing=false;
  constructor(private readonly port:GoalIncidentDiagnosticPort,private readonly probes:GoalIncidentProbes,private readonly now=Date.now){}
  /** Host calls with idle/active decision every scheduler tick, including when stopped. */
  kick(allowLowPriority:boolean):Promise<void>|undefined{
    if(this.closing||this.closed)return;
    if(!allowLowPriority){this.current?.abort();return this.active;}
    if(!this.active)this.active=this.run().catch(()=>{}).finally(()=>{this.active=undefined;this.current=undefined;});
    return this.active;
  }
  private async run(){
    const c=this.port.claim(this.now());
    if(!c)return;
    const abort=new AbortController(),timeout=AbortSignal.timeout(c.timeoutMs);
    this.current=abort;
    const signal=AbortSignal.any([abort.signal,timeout]);
    let o:GoalDiagnosticObservation;
    try{o=await probeGoalIncident(this.probes,c,signal);}
    catch{o={kind:'unavailable',reason:'probe_failed'};}
    if(signal.aborted)o={kind:'unavailable',reason:timeout.aborted?'probe_timeout':'probe_cancelled'};
    // Never release the single-flight slot just because of a timeout. Wait for probe settlement;
    // on closing, the durable owner remains until the process is proven gone.
    if(!this.closed)this.port.settle(c,o,this.now());
  }
  async close(){
    this.closing=true;
    this.current?.abort();
    const active=this.active;
    if(active){
      let timer:ReturnType<typeof setTimeout>|undefined;
      await Promise.race([active,new Promise<void>(r=>{timer=setTimeout(r,1000);})]);
      clearTimeout(timer);
    }
    this.closed=true;
  }
}
