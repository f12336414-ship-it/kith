import net from 'node:net';
import tls from 'node:tls';
function connect(proxy:URL,signal:AbortSignal):Promise<net.Socket>{
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const secure=proxy.protocol==='https:',port=Number(proxy.port||(secure?443:proxy.protocol==='http:'?80:1080));
    const socket=secure?tls.connect({host:proxy.hostname,port,servername:net.isIP(proxy.hostname)?undefined:proxy.hostname}):net.createConnection({host:proxy.hostname,port});
    const deadline=setTimeout(()=>socket.destroy(Error('Configured proxy connection timed out')),10000).unref();
    const abort=()=>socket.destroy(Error('Provider proxy cancelled'));
    signal.addEventListener('abort',abort,{once:true});
    socket.once('error',e=>{clearTimeout(deadline);reject(e);});
    socket.once(secure?'secureConnect':'connect',()=>{clearTimeout(deadline);socket.pause();
      resolve(socket);});
    socket.once('close',()=>signal.removeEventListener('abort',abort));
  });
}
async function read(socket:net.Socket,n:number,signal:AbortSignal):Promise<Buffer>{
  if(n<0||n>16384)throw Error('Invalid proxy frame');
  if(n===0)return Buffer.alloc(0);
  return new Promise((resolve,reject)=>{
    const fail=(e:Error)=>{cleanup();reject(e);};
    const cleanup=()=>{socket.off('readable',attempt);socket.off('error',fail);
      socket.off('end',end);signal.removeEventListener('abort',aborted);};
    const end=()=>fail(Error('Proxy closed during negotiation')),aborted=()=>fail(Error('Proxy negotiation cancelled'));
    const attempt=()=>{const data=socket.read(n) as Buffer|null;if(data){cleanup();resolve(data);}};
    socket.on('readable',attempt);socket.on('error',fail);
    socket.once('end',end);signal.addEventListener('abort',aborted,{once:true});
    if(signal.aborted)aborted();else attempt();
  });
}
async function httpConnect(socket:net.Socket,proxy:URL,host:string,signal:AbortSignal){
  const user=decodeURIComponent(proxy.username),pass=decodeURIComponent(proxy.password);
  const credentials=user||pass?'Proxy-Authorization: Basic '+Buffer.from(user+':'+pass).toString('base64')+'\r\n':'';
  socket.write('CONNECT '+host+':443 HTTP/1.1\r\nHost: '+host+':443\r\n'+credentials+'\r\n');
  const bytes:number[]=[];
  while(bytes.length<16384){
    bytes.push((await read(socket,1,signal))[0]);
    if(bytes.slice(-4).join(',')==='13,10,13,10')break;
  }
  if(bytes.length>=16384||!/^HTTP\/1\.[01] 200(?: |\r)/.test(Buffer.from(bytes).toString('latin1')))throw Error('Configured HTTP proxy refused reviewed provider');
}
async function socksConnect(socket:net.Socket,proxy:URL,host:string,signal:AbortSignal){
  const user=Buffer.from(decodeURIComponent(proxy.username)),pass=Buffer.from(decodeURIComponent(proxy.password)),auth=user.length>0||pass.length>0;
  if(user.length>255||pass.length>255)throw Error('Invalid SOCKS credential length');
  socket.write(Buffer.from(auth?[5,2,0,2]:[5,1,0]));
  const method=await read(socket,2,signal);
  if(method[0]!==5||method[1]!==0&&method[1]!==2)throw Error('Configured SOCKS proxy rejected');
  if(method[1]===2){
    if(!auth)throw Error('Configured SOCKS credentials unavailable');
    socket.write(Buffer.concat([Buffer.from([1,user.length]),user,Buffer.from([pass.length]),pass]));
    const ack=await read(socket,2,signal);
    if(ack[0]!==1||ack[1]!==0)throw Error('Configured SOCKS credentials rejected');
  }
  const name=Buffer.from(host);
  socket.write(Buffer.concat([Buffer.from([5,1,0,3,name.length]),name,Buffer.from([1,187])]));
  const reply=await read(socket,4,signal);
  if(reply[0]!==5||reply[1]!==0)throw Error('Configured SOCKS proxy denied reviewed provider');
  const size=reply[3]===1?4:reply[3]===4?16:reply[3]===3?(await read(socket,1,signal))[0]:0;
  if(!size)throw Error('Invalid SOCKS response');
  await read(socket,size+2,signal);
}
/** The upstream proxy is owner configuration, never supplied by the guest. */
export async function dialConfiguredNativeProxy(proxyUrl:string,host:string,signal:AbortSignal){
  const proxy=new URL(proxyUrl);
  if(!['http:','https:','socks5:','socks5h:'].includes(proxy.protocol)||proxy.search||proxy.hash||proxy.pathname&&proxy.pathname!=='/')throw Error('Unsupported configured provider proxy');
  const bounded=AbortSignal.any([signal,AbortSignal.timeout(15000)]),socket=await connect(proxy,signal);
  // Handshake timer must not close a successful long-lived TLS tunnel.
  try{if(proxy.protocol.startsWith('socks'))await socksConnect(socket,proxy,host,bounded);else await httpConnect(socket,proxy,host,bounded);}
  catch(e){socket.destroy();throw e;}
  return socket;
}
