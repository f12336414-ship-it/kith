import http from 'node:http';
import type {GuestRelay} from './goal-acp-guest-relay.js';
function streamResult(res:http.ServerResponse,data:Record<string,unknown>){
  const choices=data.choices as Array<{message:Record<string,unknown>;index:number;finish_reason:string}>;
  if(!Array.isArray(choices)||!choices.length)throw Error('Invalid model response');
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
  const emit=(items:unknown[],usage?:unknown)=>res.write('data: '+JSON.stringify({id:data.id,object:'chat.completion.chunk',created:data.created,model:data.model,choices:items,...(usage?{usage}:{})})+'\n\n');
  for(const c of choices){
    const delta={...c.message};
    if(Array.isArray(delta.tool_calls))delta.tool_calls=delta.tool_calls.map((t,i)=>({...t,index:i}));
    emit([{index:c.index,delta,finish_reason:null}]);
    emit([{index:c.index,delta:{},finish_reason:c.finish_reason}]);
  }
  if(data.usage)emit([],data.usage);
  res.end('data: [DONE]\n\n');
}
export async function startGoalGuestHttp(relay:GuestRelay){
  const server=http.createServer(async(req,res)=>{
    const abort=new AbortController();
    res.on('close',()=>abort.abort());
    try{
      if(req.method!=='POST'||!['/v1/chat/completions','/mcp'].includes(req.url??'')){res.writeHead(404).end();return;}
      const chunks:Buffer[]=[];
      let size=0;
      for await(const raw of req){
        const chunk=Buffer.from(raw);
        size+=chunk.length;
        if(size>500000)throw Error('Bounded body exceeded');
        chunks.push(chunk);
      }
      const data=JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if(!data||typeof data!=='object'||Array.isArray(data))throw Error('Invalid body');
      const result=await relay.service(req.url==='/mcp'?3:2,data,abort.signal);
      if(result===null){res.writeHead(202).end();return;}
      if(req.url==='/v1/chat/completions'&&data.stream===true){
        streamResult(res,result as Record<string,unknown>);
        return;
      }
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(result));
    }catch{if(!res.headersSent)res.writeHead(502);res.end();}
  });
  server.requestTimeout=65000;
  server.headersTimeout=5000;
  server.maxConnections=8;
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(18765,'127.0.0.1',resolve);});
  return server;
}
