import type {RelayFrame,RelayWriter} from './goal-acp-relay-frame.js';
import type {NativeEgressTunnel} from './goal-native-egress.js';
type Open=(host:string,port:number,signal:AbortSignal)=>Promise<NativeEgressTunnel>;
type Tunnel={abort:AbortController;stream?:NativeEgressTunnel;writer?:WritableStreamDefaultWriter<Uint8Array>;queued:number;pending:Promise<void>};
export class GoalHostTunnels{
  private readonly live=new Map<number,Tunnel>();
  private last=0x80000000;
  private closed=false;
  constructor(private readonly output:RelayWriter,private readonly open:Open|undefined,private readonly active:()=>boolean,private readonly failure:()=>void){}
  private closeOne(id:number,notify:boolean){
    const t=this.live.get(id);
    if(!t)return;
    this.live.delete(id);
    t.abort.abort();
    t.stream?.close();
    if(notify&&!this.closed)void this.output.send({kind:10,id,body:Buffer.alloc(0)}).catch(this.failure);
  }
  close(){this.closed=true;for(const id of this.live.keys())this.closeOne(id,false);}
  handle(frame:RelayFrame){
    if(frame.kind<7)return false;
    if(this.closed||!this.open||!this.active())throw Error('Provider tunnel unavailable');
    const {kind,id,body}=frame;
    if(kind===7){
      if(id!==this.last+1||id>0x80000400||this.live.size>=16)throw Error('Provider tunnel budget exceeded');
      this.last=id;
      const params=JSON.parse(body.toString('utf8'));
      if(!params||typeof params.host!=='string'||params.port!==443||Object.keys(params).length!==2)throw Error('Invalid provider tunnel destination');
      const t:Tunnel={abort:new AbortController(),queued:0,pending:Promise.resolve()};
      this.live.set(id,t);
      void this.begin(id,t,params.host,params.port);
      return true;
    }
    if(kind===10){if(id>this.last)throw Error('Unknown tunnel close');
      this.closeOne(id,false);return true;}
    const t=this.live.get(id);
    if(kind!==8||!t?.writer||!body.length||t.queued+body.length>1048576)throw Error('Provider tunnel write denied');
    t.queued+=body.length;
    t.pending=t.pending.then(async()=>{if(t.abort.signal.aborted||!this.active())throw Error('Provider tunnel closed');await t.writer!.write(body);}).finally(()=>{t.queued-=body.length;});
    void t.pending.catch(()=>this.closeOne(id,true));
    return true;
  }
  private async begin(id:number,t:Tunnel,host:string,port:number){
    try{
      const stream=await this.open!(host,port,t.abort.signal);
      if(t.abort.signal.aborted||this.closed||!this.active()){stream.close();throw Error('Provider tunnel fenced');}
      t.stream=stream;
      t.writer=stream.writable.getWriter();
      await this.output.send({kind:11,id,body:Buffer.alloc(0)});
      const reader=stream.readable.getReader();
      try{
        while(!t.abort.signal.aborted&&this.active()){
          const chunk=await reader.read();
          if(chunk.done)break;
          for(let offset=0;offset<chunk.value.length;offset+=65536)await this.output.send({kind:9,id,body:Buffer.from(chunk.value.subarray(offset,offset+65536))});
        }
      }finally{void reader.cancel().catch(()=>{});}
    }catch{}finally{this.closeOne(id,true);}
  }
}
