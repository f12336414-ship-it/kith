import type {RelayFrame,RelayWriter} from './goal-acp-relay-frame.js';
export interface GuestTunnel{write(data:Uint8Array):Promise<void>;close():void}
type State={opened:boolean;resolve:(t:GuestTunnel)=>void;reject:(e:Error)=>void;onData:(data:Uint8Array)=>Promise<void>;onClose:()=>void;cleanup:()=>void};
export class GoalGuestTunnels{
  private readonly live=new Map<number,State>();
  private id=0x80000000;
  private closed=false;
  constructor(private readonly writer:RelayWriter,private readonly failure:()=>void){}
  private closeOne(id:number,notify:boolean){
    const s=this.live.get(id);
    if(!s)return;
    this.live.delete(id);
    s.cleanup();
    if(!s.opened)s.reject(Error('Provider tunnel unavailable'));
    else s.onClose();
    if(notify&&!this.closed)void this.writer.send({kind:10,id,body:Buffer.alloc(0)}).catch(this.failure);
  }
  close(){this.closed=true;for(const id of this.live.keys())this.closeOne(id,false);}
  open(host:string,port:number,signal:AbortSignal,onData:(data:Uint8Array)=>Promise<void>,onClose:()=>void){
    if(this.closed||signal.aborted||this.live.size>=16||this.id>=0x80000400)return Promise.reject(Error('Provider tunnel unavailable'));
    const id=++this.id;
    return new Promise<GuestTunnel>((resolve,reject)=>{
      const aborted=()=>this.closeOne(id,true);
      this.live.set(id,{opened:false,resolve,reject,onData,onClose,cleanup:()=>signal.removeEventListener('abort',aborted)});
      signal.addEventListener('abort',aborted,{once:true});
      void this.writer.send({kind:7,id,body:Buffer.from(JSON.stringify({host,port}))}).catch(this.failure);
    });
  }
  async handle(f:RelayFrame){
    if(f.kind<7)return false;
    if(f.kind===10){if(f.id>this.id)throw Error('Unknown provider tunnel');
      this.closeOne(f.id,false);return true;}
    const state=this.live.get(f.id);
    if(!state){if(f.id<=this.id)return true;throw Error('Unexpected provider tunnel frame');}
    if(f.kind===11&&!state.opened){
      state.opened=true;
      state.resolve({write:async bytes=>{
        if(!this.live.has(f.id))throw Error('Provider tunnel closed');
        for(let i=0;i<bytes.length;i+=65536)await this.writer.send({kind:8,id:f.id,body:Buffer.from(bytes.subarray(i,i+65536))});
      },close:()=>this.closeOne(f.id,true)});
      return true;
    }
    if(f.kind===9&&state.opened&&f.body.length){await state.onData(f.body);return true;}
    throw Error('Invalid provider tunnel frame');
  }
}
