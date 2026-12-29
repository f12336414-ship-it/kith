import {spawn} from 'node:child_process';
import {Readable,Writable} from 'node:stream';
import type {AcpSettings} from '../../../contracts/model-types.js';
import type {AgentSessionOptions} from '../../../contracts/ports.js';
import type {AcpProcessTransport} from '../../../contracts/acp-transport.js';
import {buildMinimalChildEnv,killProcessTree,resolveLaunch} from './acp-launch.js';

export function openLegacyAcpProcess(cfg:AcpSettings,options:AgentSessionOptions,apiKey?:string,profileHome?:string,proxyUrl?:string,managedHome?:{workspaceDir?:string;connectionId?:string;sourceHomeDir?:string}):AcpProcessTransport{
  const {command,args,authMethod}=resolveLaunch(cfg);
  const child=spawn(command,args,{
    cwd:options.cwd,env:buildMinimalChildEnv(cfg,apiKey,profileHome,proxyUrl,{...managedHome,extraEnv:options.lane==='task'?options.extraEnv:undefined}),
    stdio:['pipe','pipe','pipe'],windowsHide:true,detached:process.platform!=='win32',
  });
  let stderr='';
  child.stderr.on('data',(chunk:Buffer)=>{stderr=(stderr+chunk.toString('utf8')).slice(-2000);});
  const exited=new Promise<Error>(resolve=>{
    child.once('error',err=>resolve(Error('ACP process error ('+(err as NodeJS.ErrnoException).code+').')));
    child.once('exit',(code,signal)=>resolve(Error('ACP process exited (code='+code+', signal='+signal+').')));
  });
  let cleanup:Promise<void>|undefined;
  return {writable:Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,readable:Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
    exited,cwd:options.cwd,mcpServers:options.mcpServers,authMethod,diagnostic:()=>stderr,stop:()=>cleanup??=killProcessTree(child)};
}
