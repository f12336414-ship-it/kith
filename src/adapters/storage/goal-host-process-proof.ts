import {readFileSync,readlinkSync} from 'node:fs';
export interface GoalHostIdentity{platform:string;boot:string;namespace:string;pid:number;start:string}
function start(pid:number):string|null{
  try{
    const stat=readFileSync('/proc/'+pid+'/stat','utf8');
    const p=stat.slice(stat.lastIndexOf(')')+2).split(' ');
    return /^\d+$/.test(p[19]??'')?p[19]:null;
  }catch{return null;}
}
export function currentGoalHostIdentity():GoalHostIdentity{
  try{
    if(process.platform!=='linux')throw Error('unsupported');
    const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),namespace=readlinkSync('/proc/self/ns/pid'),identity=start(process.pid);
    if(!boot||!namespace||!identity)throw Error('unverified');
    return {platform:'linux',boot,namespace,pid:process.pid,start:identity};
  }catch{return {platform:'unverified',boot:'',namespace:'',pid:process.pid,start:''};}
}
/** No proof across unrelated PID namespaces, boots or unsupported hosts. */
export function hostProcessGone(previous:GoalHostIdentity,current=currentGoalHostIdentity()){
  if(previous.platform!=='linux'||current.platform!=='linux'||previous.boot!==current.boot||previous.namespace!==current.namespace||!previous.start)return false;
  const observed=start(previous.pid);
  if(observed)return observed!==previous.start;
  try{process.kill(previous.pid,0);return false;}catch(e){return (e as NodeJS.ErrnoException).code==='ESRCH';}
}
