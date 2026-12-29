import type {ChildProcess} from 'node:child_process';
import type {Readable,Writable} from 'node:stream';
import {CdpSessionClient} from './cdp-session.js';

/** Independent DevTools pipe belongs to the exact child we launched; a fixed TCP port alone
 * is not evidence. Challenge with an owned blank Target, match the exact Target through
 * the TCP browser-level CDP session, then close the challenge through the child pipe. */
export interface BrowserLaunchIdentity{contextId:string;dispose():Promise<boolean>}
export const validBrowserContextId=(id:unknown):id is string=>typeof id==='string'&&/^[a-z0-9-]{16,128}$/i.test(id);
export async function hasBrowserContext(browser:CdpSessionClient,contextId:string){
  const result=await browser.send('Target.getBrowserContexts') as {browserContextIds?:unknown};
  return Array.isArray(result.browserContextIds)&&result.browserContextIds.includes(contextId);
}
export async function proveBrowserLaunch(child:ChildProcess,ws:string):Promise<BrowserLaunchIdentity|null>{
  const writer=child.stdio[3] as Writable|null,reader=child.stdio[4] as Readable|null;
  if(!writer||!reader||child.exitCode!==null||child.signalCode!==null)return null;
  const command=(id:number,method:string,params:Record<string,unknown>)=>new Promise<Record<string,unknown>>((resolve,reject)=>{
    let buffer='',finished=false;
    const done=(error:Error|null,result?:Record<string,unknown>)=>{
      if(finished)return;finished=true;
      clearTimeout(timer);
      reader.off('data',data);reader.off('error',failed);
      reader.off('end',ended);writer.off('error',failed);
      if(error)reject(error);else resolve(result??{});
    };
    const failed=()=>done(Error('Browser launch pipe unverified'));
    const ended=()=>failed();
    const data=(chunk:Buffer)=>{
      buffer+=chunk.toString('utf8');
      if(buffer.length>200000){failed();return;}
      for(let end;(end=buffer.indexOf('\0'))>=0;){
        const frame=buffer.slice(0,end);buffer=buffer.slice(end+1);
        try{
          const parsed=JSON.parse(frame);
          if(parsed.id===id){if(parsed.error)failed();else done(null,parsed.result);}
        }catch{failed();}
      }
    };
    const timer=setTimeout(failed,2000);
    reader.on('data',data);reader.once('error',failed);
    reader.once('end',ended);writer.once('error',failed);
    writer.write(JSON.stringify({id,method,params})+'\0',error=>{if(error)failed();});
  });
  let targetId:string|undefined,contextId:string|undefined,matched=false;
  const dispose=async()=>{try{
    if(!contextId)return true;
    await command(4,'Target.disposeBrowserContext',{browserContextId:contextId});
    const result=await command(5,'Target.getBrowserContexts',{});
    return Array.isArray(result.browserContextIds)&&!result.browserContextIds.includes(contextId);
  }catch{return false;}};
  try{
    const result=await command(1,'Target.createTarget',{url:'about:blank',background:true});
    if(!validBrowserContextId(result.targetId))return null;
    targetId=result.targetId;
    const browser=await CdpSessionClient.connect(ws);
    try{
      const observed=await browser.send('Target.getTargets') as {targetInfos?:Array<{targetId:string;type:string;url:string}>};
      const seen=Array.isArray(observed.targetInfos)&&observed.targetInfos.some(t=>t.targetId===targetId&&t.type==='page'&&t.url==='about:blank');
      if(!seen)return null;
      // Empty non-secret process marker: no pages, cookies, credentials or Keychain access.
      const marker=await command(3,'Target.createBrowserContext',{disposeOnDetach:false});
      if(!validBrowserContextId(marker.browserContextId))return null;
      contextId=marker.browserContextId;
      matched=await hasBrowserContext(browser,contextId);
    }finally{browser.close();}
  }catch{return null;}
  finally{
    if(targetId)try{const result=await command(2,'Target.closeTarget',{targetId});if(result.success!==true)matched=false;}
    catch{matched=false;}
    if(contextId&&(!matched||child.exitCode!==null||child.signalCode!==null))await dispose();
    // The pipe stays open for the launched browser but must not hold the Kith event loop.
    reader.on('error',()=>{});writer.on('error',()=>{});
    for(const pipe of [reader,writer] as Array<Readable&{unref?:()=>void}>)pipe.unref?.();
  }
  return matched&&contextId&&child.exitCode===null&&child.signalCode===null?{contextId,dispose}:null;
}

/** Only this invocation's ChildProcess is controllable; never use an arbitrary port or saved PID
 * to kill a browser. Failed exit confirmation leaves the durable pending marker in place. */
export async function stopUnprovenBrowser(child:ChildProcess,ownedPosixGroup=false):Promise<boolean>{
  for(const pipe of child.stdio.slice(3)){
    try{(pipe as {destroy?:()=>void}|null)?.destroy?.();}catch{}
  }
  const stopped=()=>!child.pid||child.exitCode!==null||child.signalCode!==null;
  const processTreeStopped=()=>{
    if(!child.pid)return stopped();
    if(!stopped()||!ownedPosixGroup||process.platform==='win32')return false;
    // Probe the exact detached launch group only; never signal a group or a saved PID to kill it.
    try{process.kill(-child.pid,0);return false;}
    catch(error){return (error as NodeJS.ErrnoException).code==='ESRCH';}
  };
  for(const signal of ['SIGTERM','SIGKILL'] as const){
    if(processTreeStopped())return true;
    if(!stopped())try{child.kill(signal);}catch{}
    for(let i=0;i<20&&!processTreeStopped();i++)await new Promise(r=>setTimeout(r,50));
  }
  return processTreeStopped();
}
