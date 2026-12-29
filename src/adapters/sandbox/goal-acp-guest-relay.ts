import {GoalGuestTunnels,type GuestTunnel} from './goal-acp-guest-tunnels.js';
import {RelayFrameDecoder,RelayWriter,type RelayFrame} from './goal-acp-relay-frame.js';
type Pending={resolve:(x:unknown)=>void;reject:(e:Error)=>void;cleanup:()=>void};
export interface GuestRelay{
  sendAcp(chunk:Uint8Array):Promise<void>;
  service(kind:2|3,body:Record<string,unknown>,signal:AbortSignal):Promise<unknown>;
  tunnel(host:string,port:number,signal:AbortSignal,onData:(data:Uint8Array)=>Promise<void>,onClose:()=>void):Promise<GuestTunnel>;
  close():void;
}
export function startGoalAcpGuestRelay(input:ReadableStream<Uint8Array>,output:WritableStream<Uint8Array>,onAcp:(data:Uint8Array)=>Promise<void>,onClose:()=>void):GuestRelay{
  const reader=input.getReader(),pending=new Map<number,Pending>();
  let closed=false,sequence=0;
  const close=()=>{
    if(closed)return;
    closed=true;
    for(const p of pending.values()){p.cleanup();p.reject(Error('ACP relay closed'));}
    pending.clear();
    tunnels.close();
    void reader.cancel().catch(()=>{});
    onClose();
  };
  const writer=new RelayWriter(output.getWriter(),close),tunnels=new GoalGuestTunnels(writer,close);
  async function frame(f:RelayFrame){
    if(await tunnels.handle(f))return;
    if(f.kind===1){await onAcp(f.body);return;}
    const request=pending.get(f.id);
    if((f.kind!==5&&f.kind!==6)||!request)throw Error('Unexpected relay reply');
    pending.delete(f.id);
    request.cleanup();
    if(f.kind===6)request.reject(Error('Host service rejected request'));
    else{
      try{request.resolve(JSON.parse(f.body.toString('utf8')));}
      catch{request.reject(Error('Invalid service response'));close();}
    }
  }
  void(async()=>{
    const parser=new RelayFrameDecoder();
    try{
      while(!closed){
        const chunk=await reader.read();
        if(chunk.done){parser.finish();break;}
        for(const f of parser.push(chunk.value))await frame(f);
      }
    }catch{}
    finally{close();}
  })();
  return {async sendAcp(chunk){
    if(closed)throw Error('Relay closed');
    for(let i=0;i<chunk.length;i+=65536)await writer.send({kind:1,id:0,body:Buffer.from(chunk.subarray(i,i+65536))});
  },service(kind,body,signal){
    if(closed||signal.aborted||pending.size>=4||sequence>=128)return Promise.reject(Error('Guest service unavailable'));
    const id=++sequence;
    const bounded=AbortSignal.any([signal,AbortSignal.timeout(65000)]);
    return new Promise<unknown>((resolve,reject)=>{
      const cancel=()=>{void writer.send({kind:4,id,body:Buffer.alloc(0)}).catch(close);};
      bounded.addEventListener('abort',cancel,{once:true});
      pending.set(id,{resolve,reject,cleanup:()=>bounded.removeEventListener('abort',cancel)});
      void writer.send({kind,id,body:Buffer.from(JSON.stringify(body))}).catch(close);
    });
  },tunnel:(host,port,signal,onData,onClose)=>tunnels.open(host,port,signal,onData,onClose),close};
}
