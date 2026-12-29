import {spawnSync} from 'node:child_process';
import {mkdtempSync,copyFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const context=mkdtempSync(join(tmpdir(),'kith-native-agy-image-'));
const docker=['--host=unix:///var/run/docker.sock'];
const baseTag='kith-agy-qualification:owner-local-ca2';
const targetTag='kith-goal-native-agy:1.6.2';

function run(args,opts={}){
  const r=spawnSync('docker',[...docker,...args],{encoding:'utf8',env:{...process.env,DOCKER_BUILDKIT:'0'},...opts});
  if(r.status!==0)throw Error('Native AGY image build failed: '+(r.stderr||''));
  return r.stdout?.trim()??'';
}

try{
  copyFileSync('scripts/native-agy/settings.json',join(context,'agy-settings.json'));
  for(const f of ['goal-acp-native-agy-entry','goal-acp-guest-relay','goal-acp-guest-http','goal-acp-guest-proxy','goal-acp-guest-tunnels','goal-acp-relay-frame']){
    copyFileSync('dist/adapters/sandbox/'+f+'.js',join(context,f+'.js'));
  }
  writeFileSync(join(context,'Dockerfile'),[
    'FROM '+baseTag,
    'COPY agy-settings.json /opt/kith/agy-settings.json',
    'COPY goal-acp-*.js /opt/kith/',
    'RUN mv /opt/kith/goal-acp-native-agy-entry.js /opt/kith/acp-entry.mjs && chmod 0444 /opt/kith/agy-settings.json && printf \'{"type":"module"}\' > /opt/kith/package.json',
    'LABEL kith.native.provider="agy" kith.native.version="1.6.2"',
  ].join('\n')+'\n');
  run(['build','--pull=false','-t',targetTag,context],{stdio:['ignore',2,2]});
  const id=run(['image','inspect',targetTag,'--format','{{.Id}}']);
  if(!/^sha256:[a-f0-9]{64}$/.test(id))throw Error('Native AGY image identity unavailable');
  console.log(id);
}finally{
  rmSync(context,{recursive:true,force:true});
}
