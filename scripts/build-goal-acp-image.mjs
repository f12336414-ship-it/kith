import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream,copyFileSync,mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const versions={
  x64:{package:'@opencode/cli-linux-x64@2.6.7',sha:'4pfpm0qmYurFPWJe30ev/hw6BTub0mgdLkBgqukTsQxwOh/DIF0erJsB0mSbT6VSMJS8i/ZyHlMOQVAvSfbvRA=='},
  arm64:{package:'@opencode/cli-linux-arm64@2.6.7',sha:'AorHS/AjYMOe28JI/EWBVpNLf7eQSMpU8sGf8rK8SENixtiKGtYxPRGdwPvNUVtyf+5tuVgiwmmOiZdiS4K1Ug=='},
};
const spec=versions[process.arch];
if(!spec)throw Error('Unsupported ACP platform');
const context=mkdtempSync(join(tmpdir(),'kith-opencode-image-'));
function cmd(program,args,opts={}){
  const r=spawnSync(program,args,{encoding:'utf8',maxBuffer:4*1024*1024,...opts});
  if(r.status!==0)throw Error(program+' failed');
  return r.stdout?.trim()??'';
}
try{
  const pkg=JSON.parse(cmd('npm',['pack',spec.package,'--json','--ignore-scripts'],{cwd:context}))[0];
  if(!/^opencode-cli-linux-(?:x64|arm64)-2\.6\.7\.tgz$/.test(pkg.filename))throw Error('Invalid package name');
  const hash=createHash('sha512');
  for await(const chunk of createReadStream(join(context,pkg.filename)))hash.update(chunk);
  if(hash.digest('base64')!==spec.sha)throw Error('ACP package integrity mismatch');
  cmd('tar',['-xf',pkg.filename,'package/bin/opencode'],{cwd:context});
  rmSync(join(context,pkg.filename));
  for(const file of ['goal-acp-guest-entry','goal-acp-guest-http','goal-acp-guest-relay','goal-acp-relay-frame','goal-acp-guest-tunnels'])copyFileSync('dist/adapters/sandbox/'+file+'.js',join(context,file+'.js'));
  writeFileSync(join(context,'package.json'),JSON.stringify({type:'module'}));
  writeFileSync(join(context,'Dockerfile'),[
    'FROM node:24-bookworm-slim',
    'COPY --chmod=0755 package/bin/opencode /usr/local/bin/opencode',
    'COPY goal-acp-guest-*.js goal-acp-relay-frame.js /opt/kith/',
    'COPY package.json /opt/kith/package.json',
    'RUN mv /opt/kith/goal-acp-guest-entry.js /opt/kith/acp-entry.mjs',
  ].join('\n')+'\n');
  const docker=['--host=unix:///var/run/docker.sock'];
  console.error('Building pinned OpenCode 2.6.7 isolated image');
  cmd('docker',[...docker,'build','-t','kith-goal-opencode:2.6.7',context],{stdio:['ignore',2,2]});
  const id=cmd('docker',[...docker,'image','inspect','kith-goal-opencode:2.6.7','--format','{{.Id}}']);
  if(!/^sha256:[a-f0-9]{64}$/.test(id))throw Error('Image identity unavailable');
  console.log(id);
}finally{rmSync(context,{recursive:true,force:true});}
