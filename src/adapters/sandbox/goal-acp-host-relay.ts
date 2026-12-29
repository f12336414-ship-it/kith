import type {AcpProcessTransport} from '../../contracts/acp-transport.js';
import {GoalHostTunnels} from './goal-acp-host-tunnels.js';
import type {NativeEgressTunnel} from './goal-native-egress.js';
import {RelayFrameDecoder,RelayWriter,type RelayFrame} from './goal-acp-relay-frame.js';
export interface RelayServices{
  active():boolean;
  tunnel?(host:string,port:number,signal:AbortSignal):Promise<NativeEgressTunnel>;
  model(input:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
  mcp(input:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
}
/** The container can select only typed services, never a host URL, key, header or command. */
export function connectGoalAcpRelay(physical:AcpProcessTransport,services:RelayServices):AcpProcessTransport{
  const input=physical.readable.getReader(),pending=new Map<number,AbortController>();
  let controller:ReadableStreamDefaultController<Uint8Array>,closed=false,lastId=0,requests=0;
  let stopPromise:Promise<void>|undefined;
  const stop=()=>stopPromise??=(async()=>{
    closed=true;
    for(const c of pending.values())c.abort();
    pending.clear();
    tunnels.close();
    try{controller?.error(Error('ACP relay closed'));}catch{}
    void input.cancel().catch(()=>{});
    await physical.stop();
  })();
  const fail=()=>{void stop().catch(()=>{});};
  const output=new RelayWriter(physical.writable.getWriter(),fail),tunnels=new GoalHostTunnels(output,services.tunnel,services.active,fail);
  const readable=new ReadableStream<Uint8Array>({start(c){controller=c;},cancel:stop},{highWaterMark:1048576,size:c=>c.byteLength});
  function frame(f:RelayFrame){
    if(closed)throw Error('Relay closed');
    if(tunnels.handle(f))return;
    if(f.kind===1){
      if((controller.desiredSize??0)<f.body.length)throw Error('ACP unread bytes exceeded');
      controller.enqueue(f.body);
      return;
    }
    if(f.kind===4){
      const request=pending.get(f.id);
      if(f.id>lastId)throw Error('Unknown cancellation');
      request?.abort();
      return;
    }
    if((f.kind!==2&&f.kind!==3)||f.id!==lastId+1||++requests>128||pending.size>=4||!services.active())throw Error('Relay request denied');
    lastId=f.id;
    const body=JSON.parse(f.body.toString('utf8'));
    if(!body||typeof body!=='object'||Array.isArray(body))throw Error('Invalid request body');
    const request=new AbortController();
    pending.set(f.id,request);
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(60000)]);
    const operation=Promise.resolve().then(()=>f.kind===2?services.model(body,signal):services.mcp(body,signal));
    // A non-cooperative service may not continue receiving new work after its deadline.
    const abort=()=>{if(!closed)fail();};
    signal.addEventListener('abort',abort,{once:true});
    void operation.then(async result=>{
      if(signal.aborted||closed||!services.active())throw Error('Relay request expired');
      const data=Buffer.from(JSON.stringify(result));
      await output.send({kind:5,id:f.id,body:data});
    }).catch(async()=>{if(!closed)await output.send({kind:6,id:f.id,body:Buffer.alloc(0)});}).catch(fail).finally(()=>{signal.removeEventListener('abort',abort);pending.delete(f.id);});
  }
  void(async()=>{
    const parser=new RelayFrameDecoder();
    try{
      while(!closed){
        const chunk=await input.read();
        if(chunk.done){parser.finish();break;}
        for(const f of parser.push(chunk.value))frame(f);
      }
    }catch{}
    finally{fail();}
  })();
  const writable=new WritableStream<Uint8Array>({async write(chunk){
    if(closed)throw Error('Relay closed');
    for(let i=0;i<chunk.length;i+=65536)await output.send({kind:1,id:0,body:Buffer.from(chunk.subarray(i,i+65536))});
  },close:stop,abort:stop});
  return {...physical,readable,writable,stop};
}
