import {readFileSync,readlinkSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
export interface GoalHostIdentity{platform:string;boot:string;namespace:string;pid:number;start:string;machine?:string}
function linuxStart(pid:number):string|null{
  try{
    const stat=readFileSync('/proc/'+pid+'/stat','utf8'),p=stat.slice(stat.lastIndexOf(')')+2).split(' ');
    return /^\d+$/.test(p[19]??'')?p[19]:null;
  }catch{return null;}
}
function command(file:string,args:string[]){
  try{return execFileSync(file,args,{encoding:'utf8',timeout:1500,maxBuffer:8192,env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LC_ALL:'C'}}).trim();}
  catch{return '';}
}
function darwinStart(pid:number):string|null{
  if(!Number.isSafeInteger(pid)||pid<1)return null;
  const value=command('/bin/ps',['-p',String(pid),'-o','lstart=']);
  return /^[A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4}$/.test(value)?value:null;
}
const hash=(value:string)=>value?createHash('sha256').update(value).digest('hex'):undefined;
export function currentGoalHostIdentity():GoalHostIdentity{
  try{
    if(process.platform==='linux'){
      const boot=readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),namespace=readlinkSync('/proc/self/ns/pid'),identity=linuxStart(process.pid);
      if(!boot||!namespace||!identity)throw Error('unverified');
      let machine:string|undefined;
      try{machine=hash(readFileSync('/etc/machine-id','utf8').trim());}catch{}
      return {platform:'linux',boot,namespace,pid:process.pid,start:identity,machine};
    }
    if(process.platform==='darwin'){
      const boot=command('/usr/sbin/sysctl',['-n','kern.bootsessionuuid']),identity=darwinStart(process.pid),machine=hash(command('/usr/sbin/sysctl',['-n','kern.hostuuid']));
      if(!boot||!identity)throw Error('unverified');
      return {platform:'darwin',boot,namespace:'darwin:'+boot,pid:process.pid,start:identity,machine};
    }
    throw Error('unsupported');
  }catch{return {platform:'unverified',boot:'',namespace:'',pid:process.pid,start:''};}
}
/** A boot change is proof only on the same audited machine (Linux initial PID namespace or Darwin host UUID). */
export function hostProcessGone(previous:GoalHostIdentity,current=currentGoalHostIdentity(),observe:(pid:number)=>string|null=pid=>current.platform==='darwin'?darwinStart(pid):linuxStart(pid),missing:(pid:number)=>boolean=pid=>{
  try{process.kill(pid,0);return false;}catch(e){return (e as NodeJS.ErrnoException).code==='ESRCH';}
}){
  if(!['linux','darwin'].includes(previous.platform)||previous.platform!==current.platform||!previous.start||!current.start||!previous.boot||!current.boot)return false;
  if(previous.boot!==current.boot)return !!previous.machine&&previous.machine===current.machine&&(current.platform==='darwin'||previous.namespace==='pid:[4026531836]'&&current.namespace===previous.namespace);
  if(previous.namespace!==current.namespace)return false;
  if(previous.pid===current.pid&&previous.start===current.start)return false;
  const observed=observe(previous.pid);
  if(observed)return observed!==previous.start;
  return missing(previous.pid);
}
