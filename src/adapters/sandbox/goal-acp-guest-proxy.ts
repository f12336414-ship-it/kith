import http from 'node:http';
import type {GuestRelay} from './goal-acp-guest-relay.js';
/** Loopback CONNECT only; the outer host separately verifies every DNS destination and port. */
export async function startGoalGuestProxy(relay:GuestRelay,port=18766){
  const server=http.createServer((_req,res)=>res.writeHead(405).end());
  server.maxConnections=32;
  server.headersTimeout=5000;
  server.on('connect',(req,socket,head)=>{
    const match=/^([a-z0-9.-]{1,253}):443$/.exec(req.url??'');
    if(!match){socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');return;}
    socket.pause();
    const abort=new AbortController();
    socket.once('close',()=>abort.abort());
    socket.on('error',()=>abort.abort());
    void(async()=>{
      let tunnel;
      try{
        tunnel=await relay.tunnel(match[1],443,abort.signal,bytes=>new Promise<void>((resolve,reject)=>socket.write(bytes,e=>e?reject(e):resolve())),()=>socket.end());
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if(head.length)await tunnel.write(head);
        socket.resume();
        for await(const chunk of socket){await tunnel.write(Buffer.from(chunk));}
      }catch{if(!socket.destroyed)socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');}
      finally{tunnel?.close();socket.destroy();}
    })();
  });
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
  return server;
}
