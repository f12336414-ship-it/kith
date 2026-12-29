import {openSync,writeSync,closeSync} from 'node:fs';
import {ReadStream,isatty} from 'node:tty';
import {agyAuthorizationCode,agyAuthorizationUrl} from './goal-agy-qualification-protocol.js';
export interface AgyOwnerTerminal{
  confirm(signal:AbortSignal):Promise<boolean>;
  code(url:string,signal:AbortSignal):Promise<string>;
}
/** Call only when the owner personally runs the reviewed command in their own local terminal.
 * A TTY is not a proof of human identity or absence of screen recording. Never run under an
 * assistant/browser tool, multiplexed remote terminal or captured transcript. */
export class GoalAgyPrivateTerminal implements AgyOwnerTerminal{
  constructor(){
    if(process.platform!=='darwin'||!process.stdin.isTTY||!process.stdout.isTTY||!process.stderr.isTTY||
      process.env.SSH_CONNECTION||process.env.SSH_TTY||process.env.TMUX||process.env.STY)throw Error('Private local Mac terminal required');
  }
  async confirm(signal:AbortSignal){
    return await this.readPrivate('仅授权本次 AGY 沙箱登录，不允许模型、工具或生产执行。输入 LOGIN 确认，Ctrl-C 取消。\n',16,signal)==='LOGIN';
  }
  async code(url:string,signal:AbortSignal){
    if(agyAuthorizationUrl(url)!==url)throw Error('Unreviewed authorization route');
    const code=await this.readPrivate('请仅在自己的浏览器打开以下 Google 官方认证地址，不要转发该地址。\n'+url+'\n完成后在此粘贴一次官方授权码（输入不回显）。\n',4096,signal);
    if(!agyAuthorizationCode(code))throw Error('Invalid authorization code');
    return code;
  }
  private async readPrivate(prompt:string,limit:number,signal:AbortSignal):Promise<string>{
    signal.throwIfAborted();
    const fd=openSync('/dev/tty','r+');
    if(!isatty(fd)){closeSync(fd);throw Error('Private controlling terminal unavailable');}
    const input=new ReadStream(fd),previous=input.isRaw;
    const bytes=Buffer.alloc(limit);let used=0;
    try{
      input.setRawMode(true);
      writeSync(fd,prompt);
      return await new Promise<string>((resolve,reject)=>{
        const abort=()=>finish(Error('Owner terminal cancelled'));
        const end=()=>finish(Error('Owner terminal closed'));
        const finish=(error?:Error)=>{
          input.pause();input.removeListener('data',onData);
          input.removeListener('end',end);input.removeListener('error',end);
          signal.removeEventListener('abort',abort);
          if(error)reject(error);else resolve(bytes.subarray(0,used).toString('ascii'));
        };
        const onData=(chunk:Buffer)=>{
          for(let i=0;i<chunk.length;i++){
            const value=chunk[i];
            if(value===3||value===4||value===27){finish(Error('Owner terminal cancelled'));return;}
            if(value===10||value===13){
              if(chunk.subarray(i+1).some(v=>v!==10&&v!==13)){finish(Error('Only one line accepted'));return;}
              finish();return;
            }
            if(value===127||value===8){if(used)bytes[--used]=0;continue;}
            if(value<32||value>126||used===limit){finish(Error('Owner input invalid'));return;}
            bytes[used++]=value;
          }
        };
        input.on('data',onData);input.once('end',end);
        input.once('error',end);
        signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
        else input.resume();
      });
    }finally{
      bytes.fill(0);
      try{input.setRawMode(previous);writeSync(fd,'\n');}finally{input.destroy();}
    }
  }
}
