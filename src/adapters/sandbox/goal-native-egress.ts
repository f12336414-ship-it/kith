import net from 'node:net';
import {dialConfiguredNativeProxy} from './goal-native-proxy-dial.js';
import {lookup} from 'node:dns/promises';
import {Readable,Writable} from 'node:stream';
export interface NativeEgressTunnel{readable:ReadableStream<Uint8Array>;writable:WritableStream<Uint8Array>;close():void}
export type NativeDial=(address:string,family:number,signal:AbortSignal)=>Promise<net.Socket>;
export type NativeLookup=(host:string)=>Promise<readonly {address:string;family:number}[]>;
const dns:NativeLookup=host=>lookup(host,{all:true,verbatim:true});
export function publicNativeAddress(address:string,family:number):boolean{
  if(family===4&&net.isIP(address)===4){
    const [a,b]=address.split('.').map(Number);
    return a>0&&a<224&&a!==10&&a!==127&&!(a===169&&b===254)&&!(a===172&&b>=16&&b<=31)&&!(a===192&&(b===168||b===0||b===2))&&!(a===100&&b>=64&&b<=127)&&!(a===198&&(b===18||b===19||b===51))&&!(a===203&&b===0);
  }
  if(family===6&&net.isIP(address)===6){
    const s=address.toLowerCase();
    return /^[23][0-9a-f]{3}:/.test(s)&&!s.startsWith('2001:db8:')&&!s.startsWith('2001:0:')&&!s.startsWith('2002:');
  }
  return false;
}
const dial:NativeDial=(address,family,signal)=>new Promise((resolve,reject)=>{
  signal.throwIfAborted();
  const socket=net.createConnection({host:address,family,port:443});
  const timer=setTimeout(()=>socket.destroy(Error('Provider egress timeout')),10000).unref();
  const abort=()=>socket.destroy(Error('Provider egress cancelled'));
  signal.addEventListener('abort',abort,{once:true});
  socket.once('error',error=>{clearTimeout(timer);reject(error);});
  socket.once('connect',()=>{clearTimeout(timer);resolve(socket);});
  socket.once('close',()=>signal.removeEventListener('abort',abort));
});
/** Exact reviewed HTTPS destinations only, with DNS pinned before dialing. Never terminates TLS or accepts arbitrary proxy hosts. */
export class GoalNativeEgress{
  private readonly allowed:Set<string>;
  constructor(hosts:readonly string[],private readonly lookupHost:NativeLookup=dns,private readonly connect:NativeDial=dial,private readonly proxyUrl?:string){
    if(!hosts.length||hosts.length>32||hosts.some(h=>!validHost(h)))throw Error('Invalid reviewed provider host allowlist');
    this.allowed=new Set(hosts);
  }
  async open(host:string,port:number,signal:AbortSignal):Promise<NativeEgressTunnel>{
    if(port!==443||!validHost(host)||!this.allowed.has(host))throw Error('Provider egress target denied');
    signal.throwIfAborted();
    if(this.proxyUrl){
      const socket=await dialConfiguredNativeProxy(this.proxyUrl,host,signal);
      return {readable:Readable.toWeb(socket) as ReadableStream<Uint8Array>,writable:Writable.toWeb(socket) as WritableStream<Uint8Array>,close:()=>socket.destroy()};
    }
    const addresses=await this.lookupHost(host);
    if(!addresses.length||addresses.length>16||addresses.some(a=>!publicNativeAddress(a.address,a.family)))throw Error('Provider DNS address denied');
    signal.throwIfAborted();
    let socket:net.Socket|undefined;
    for(const address of addresses){try{socket=await this.connect(address.address,address.family,signal);break;}catch{signal.throwIfAborted();}}
    if(!socket)throw Error('Reviewed provider endpoint unavailable');
    return {readable:Readable.toWeb(socket) as ReadableStream<Uint8Array>,writable:Writable.toWeb(socket) as WritableStream<Uint8Array>,close:()=>socket!.destroy()};
  }
}
function validHost(h:string){
  return typeof h==='string'&&h.length<=253&&/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(h)&&!net.isIP(h)&&!h.endsWith('.local')&&!h.endsWith('.localhost');
}
