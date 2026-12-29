import {proxyDriverOptions} from '../../../contracts/configured-proxy.js';
import {isLocalModelUrl} from '../../../contracts/model-types.js';
import type {ModelPin} from '../../../contracts/model-types.js';
import {fetch as proxyFetch,ProxyAgent} from 'undici';
type JsonObject=Record<string,unknown>;
const permitted=new Set(['model','messages','tools','tool_choice','parallel_tool_calls','temperature','stream','stream_options','max_tokens','max_completion_tokens','top_p','stop','frequency_penalty','presence_penalty','response_format']);
/** A fixed OpenAI-compatible endpoint; no guest credentials, URLs, HTTP headers or arbitrary model choice. */
export class GoalAcpModelService{
  private count=0;
  private totalInput=0;
  private totalOutput=0;
  private unknownInput=false;
  private unknownOutput=false;
  private queue:Promise<unknown>=Promise.resolve();
  private closed=false;
  private readonly url:string;
  private readonly proxy?:ProxyAgent;
  constructor(readonly pin:ModelPin,baseUrl:string,private readonly key:string,private readonly limits:{steps:number;outputTokens:number},private readonly active:()=>boolean,proxyUrl?:string){
    const url=new URL(baseUrl);
    if(url.username||url.password||url.search||url.hash||!isLocalModelUrl(baseUrl)&&url.protocol!=='https:'||!key)throw Error('Invalid pinned ACP endpoint');
    this.url=baseUrl.replace(/\/+$/,'')+'/chat/completions';
    this.proxy=proxyUrl?new ProxyAgent(proxyDriverOptions(proxyUrl)):undefined;
  }
  call(input:JsonObject,signal:AbortSignal){
    const work=this.queue.then(()=>this.execute(input,signal));
    this.queue=work.catch(()=>null);
    return work;
  }
  private async execute(input:JsonObject,signal:AbortSignal){
    if(this.closed||!this.active()||signal.aborted||++this.count>this.limits.steps||Object.keys(input).some(k=>!permitted.has(k))||!Array.isArray(input.messages)||!input.messages.length||input.messages.length>128)throw Error('Model request rejected');
    for(const message of input.messages){
      if(!message||!['system','developer','user','assistant','tool'].includes(message.role)||
        message.content!==null&&message.content!==undefined&&typeof message.content!=='string'&&(!Array.isArray(message.content)||message.content.some((part:unknown)=>!part||typeof part!=='object'||(part as JsonObject).type!=='text'||typeof (part as JsonObject).text!=='string')))throw Error('Unsupported relay message');
    }
    if(input.tools!==undefined&&(!Array.isArray(input.tools)||input.tools.length>128||input.tools.some(t=>!t||t.type!=='function'||typeof t.function?.name!=='string'||Object.keys(t).some(k=>!['type','function'].includes(k)))))throw Error('Non-function tools denied');
    if(input.model!==undefined&&!['worker','kith-worker',this.pin.model].includes(String(input.model)))throw Error('Unpinned model requested');
    const body:JsonObject={...input,model:this.pin.model,stream:false,max_tokens:this.limits.outputTokens};
    delete body.stream_options;
    delete body.max_completion_tokens;
    if(JSON.stringify(body).length>250000)throw Error('Model context exceeded');
    const r=await proxyFetch(this.url,{method:'POST',headers:{authorization:'Bearer '+this.key,'content-type':'application/json'},redirect:'error',body:JSON.stringify(body),signal,dispatcher:this.proxy});
    if(!r.ok||!r.body)throw Error('Pinned model request failed');
    const reader=r.body.getReader(),chunks:Uint8Array[]=[];
    let size=0;
    try{
      while(true){
        const x=await reader.read();
        if(x.done)break;
        size+=x.value.byteLength;
        if(size>900000)throw Error('Model response exceeded');
        chunks.push(x.value);
      }
    }finally{await reader.cancel().catch(()=>{});}
    const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if(!Array.isArray(data?.choices)||!data.choices.length)throw Error('Invalid pinned model result');
    const usage=data.usage;
    if(Number.isSafeInteger(usage?.prompt_tokens)&&usage.prompt_tokens>=0)this.totalInput+=usage.prompt_tokens;else this.unknownInput=true;
    if(Number.isSafeInteger(usage?.completion_tokens)&&usage.completion_tokens>=0)this.totalOutput+=usage.completion_tokens;else this.unknownOutput=true;
    return data;
  }
  usage(){return {steps:this.count,inputTokens:this.unknownInput?null:this.totalInput,outputTokens:this.unknownOutput?null:this.totalOutput};}
  async stop(){this.closed=true;
    await this.queue;
    await this.proxy?.destroy();}
}
