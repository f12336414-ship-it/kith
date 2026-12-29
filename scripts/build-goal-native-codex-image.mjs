import {spawnSync} from 'node:child_process';
import {mkdtempSync,copyFileSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
const context=mkdtempSync(join(tmpdir(),'kith-native-codex-image-'));
const docker=['--host=unix:///var/run/docker.sock'];
function run(args,opts={}){
  const r=spawnSync('docker',[...docker,...args],{encoding:'utf8',...opts});
  if(r.status!==0)throw Error('Native Codex image build failed');
  return r.stdout?.trim()??'';
}
try{
  for(const f of ['package.json','package-lock.json','config.toml','requirements.toml'])copyFileSync('scripts/native-codex/'+f,join(context,f));
  for(const f of ['goal-acp-native-codex-entry','goal-acp-guest-relay','goal-acp-guest-http','goal-acp-guest-proxy','goal-acp-guest-tunnels','goal-acp-relay-frame'])copyFileSync('dist/adapters/sandbox/'+f+'.js',join(context,f+'.js'));
  writeFileSync(join(context,'Dockerfile'),[
    'FROM node:24-bookworm-slim',
    'RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap && rm -rf /var/lib/apt/lists/*',
    'WORKDIR /opt/kith/native',
    'COPY package.json package-lock.json ./',
    'RUN npm ci --ignore-scripts --no-audit --no-fund && groupadd -g 65532 kith && useradd -M -d /home/kith -u 65532 -g 65532 kith',
    'COPY goal-acp-*.js /opt/kith/',
    'COPY config.toml /opt/kith/native-config.toml',
    'COPY requirements.toml /etc/codex/requirements.toml',
    'RUN mv /opt/kith/goal-acp-native-codex-entry.js /opt/kith/acp-entry.mjs && printf \'{"type":"module"}\' > /opt/kith/package.json',
  ].join('\n')+'\n');
  run(['build','-t','kith-goal-native-codex:0.180.0',context],{stdio:['ignore',2,2]});
  const id=run(['image','inspect','kith-goal-native-codex:0.180.0','--format','{{.Id}}']);
  if(!/^sha256:[a-f0-9]{64}$/.test(id))throw Error('Native image identity unavailable');
  console.log(id);
}finally{rmSync(context,{recursive:true,force:true});}
