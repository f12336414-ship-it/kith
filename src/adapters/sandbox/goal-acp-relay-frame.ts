export type RelayKind=1|2|3|4|5|6|7|8|9|10|11;
export interface RelayFrame{kind:RelayKind;id:number;body:Buffer}
const MAX:Record<RelayKind,number>={1:65536,2:524288,3:131072,4:0,5:1048576,6:0,7:512,8:65536,9:65536,10:0,11:0};
const HEADER=12,MAX_FRAMES=4096,MAX_BYTES=32*1024*1024;
function check(kind:number,id:number,length:number){
  if(!Object.hasOwn(MAX,kind)||!Number.isSafeInteger(id)||id<0||id>0xffffffff||(kind===1)!==(id===0)||length<0||length>MAX[kind as RelayKind]||kind===1&&length===0||(kind>=7)!==(id>=0x80000000))throw Error('Invalid relay frame');
}
export function encodeRelayFrame(frame:RelayFrame){
  check(frame.kind,frame.id,frame.body.length);
  const head=Buffer.alloc(HEADER);
  head.writeUInt16BE(0x4b41,0);
  head[2]=1;
  head[3]=frame.kind;
  head.writeUInt32BE(frame.id,4);
  head.writeUInt32BE(frame.body.length,8);
  return Buffer.concat([head,frame.body]);
}
/** Bounded incremental parser; incomplete frames are invalid at EOF. */
export class RelayFrameDecoder{
  private header=Buffer.alloc(HEADER);
  private offset=0;
  private body:Buffer|null=null;
  private count=0;
  private bytes=0;
  push(chunk:Uint8Array):RelayFrame[]{
    this.bytes+=chunk.byteLength;
    if(this.bytes>MAX_BYTES)throw Error('Relay byte budget exhausted');
    const out:RelayFrame[]=[];
    const data=Buffer.from(chunk.buffer,chunk.byteOffset,chunk.byteLength);
    let i=0;
    while(i<data.length){
      const target=this.body??this.header,take=Math.min(data.length-i,target.length-this.offset);
      data.copy(target,this.offset,i,i+take);
      this.offset+=take;
      i+=take;
      if(this.offset!==target.length)continue;
      if(this.body===null){
        if(this.header.readUInt16BE(0)!==0x4b41||this.header[2]!==1)throw Error('Invalid relay protocol');
        const size=this.header.readUInt32BE(8);
        check(this.header[3],this.header.readUInt32BE(4),size);
        this.body=Buffer.alloc(size);
        this.offset=0;
        if(size)continue;
      }
      if(++this.count>MAX_FRAMES)throw Error('Relay frame budget exhausted');
      out.push({kind:this.header[3] as RelayKind,id:this.header.readUInt32BE(4),body:this.body});
      this.body=null;
      this.offset=0;
    }
    return out;
  }
  finish(){if(this.offset||this.body!==null)throw Error('Truncated relay frame');}
}
export class RelayWriter{
  private pending:Promise<void>=Promise.resolve();
  private frames=0;
  private bytes=0;
  private queued=0;
  constructor(private readonly writer:WritableStreamDefaultWriter<Uint8Array>,private readonly onFailure:()=>void){}
  send(frame:RelayFrame):Promise<void>{
    const encoded=encodeRelayFrame(frame);
    this.bytes+=encoded.length;
    this.queued+=encoded.length;
    if(++this.frames>MAX_FRAMES||this.bytes>MAX_BYTES||this.queued>4*1024*1024){this.onFailure();return Promise.reject(Error('Relay write budget exhausted'));}
    const operation=this.pending.then(async()=>{
      let timer:ReturnType<typeof setTimeout>|undefined;
      try{await Promise.race([this.writer.write(encoded),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Relay write timeout')),10000).unref();})]);}
      finally{clearTimeout(timer);}
    }).finally(()=>{this.queued-=encoded.length;});
    this.pending=operation;
    void operation.catch(()=>this.onFailure());
    return operation;
  }
}
