// Offline preparation only: never fetch, build, install, spawn AGY/Docker, or load user credentials.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {agyArtifact,agyQualificationPlan} from '../dist/wiring/goal-native-agy-qualification.js';
const repo=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const maxArchiveBytes=1024*1024*1024;
const modules=['goal-agy-qualification-entry','goal-agy-qualification-protocol','goal-acp-guest-relay','goal-acp-guest-proxy','goal-acp-guest-tunnels','goal-acp-relay-frame'];
export async function copyVerifiedArchive(source,dest,expectedSha,limit=maxArchiveBytes){
  if(!/^[a-f0-9]{64}$/.test(expectedSha)||!Number.isSafeInteger(limit)||limit<=0||limit>maxArchiveBytes)throw Error('Invalid pinned archive policy');
  const fd=fs.openSync(source,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  let outFd;
  try{
    const f=fs.fstatSync(fd);
    if(!f.isFile()||f.size<=0||f.size>limit)throw Error('Not an accepted local archive file');
    outFd=fs.openSync(dest,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL,0o600);
    const hash=createHash('sha256');let size=0;
    const digest=new Transform({transform(chunk,_encoding,done){
      size+=chunk.byteLength;
      if(size>limit)return done(Error('Archive exceeds bound'));
      hash.update(chunk);done(null,chunk);
    }});
    await pipeline(fs.createReadStream(null,{fd,autoClose:false}),digest,fs.createWriteStream(null,{fd:outFd,autoClose:false}));
    if(size!==f.size||hash.digest('hex')!==expectedSha)throw Error('Official AGY archive integrity mismatch');
    return size;
  }catch(e){
    if(outFd!==undefined){fs.closeSync(outFd);outFd=undefined;fs.rmSync(dest,{force:true});}
    throw e;
  }finally{if(outFd!==undefined)fs.closeSync(outFd);fs.closeSync(fd);}
}
const sha=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
export async function prepareAgyContext({archive,destination,platform,baseImageId}){
  const artifact=agyArtifact(platform),base=baseImageId?.replace(/^sha256:/,'');
  if(!/^[a-f0-9]{64}$/.test(base??''))throw Error('Require reviewed local immutable Node Linux base image ID');
  const dir=resolve(destination);
  // Deliberately never overwrite or remove an existing user directory.
  fs.mkdirSync(dir,{mode:0o700});
  try{
    const bytes=await copyVerifiedArchive(archive,join(dir,'agy.tar.gz'),artifact.sha256);
    const files={};
    for(const name of modules){
      const file=name+'.js';
      fs.copyFileSync(join(repo,'dist','adapters','sandbox',file),join(dir,file),fs.constants.COPYFILE_EXCL);
      files[file]=sha(join(dir,file));
    }
    fs.copyFileSync(join(repo,'scripts','native-agy-qualification','policy.json'),join(dir,'qualification-policy.json'),fs.constants.COPYFILE_EXCL);
    files['qualification-policy.json']=sha(join(dir,'qualification-policy.json'));
    const dockerfile=[
      'FROM --platform='+platform+' sha256:'+base,
      'RUN mkdir -p /etc/ssl/certs && /usr/local/bin/node -e "const fs=require(\'node:fs\'),tls=require(\'node:tls\');fs.writeFileSync(\'/etc/ssl/certs/ca-certificates.crt\',tls.rootCertificates.join(\'\\n\')+\'\\n\',{mode:0o644})"',
      'WORKDIR /opt/kith/native',
      'COPY agy.tar.gz /opt/kith/agy.tar.gz',
      'RUN echo "'+artifact.sha256+'  /opt/kith/agy.tar.gz" | sha256sum -c - && tar --no-same-owner --no-same-permissions -xzf /opt/kith/agy.tar.gz -C /opt/kith/native && test -f /opt/kith/native/antigravity && test ! -L /opt/kith/native/antigravity && test -x /opt/kith/native/antigravity && rm /opt/kith/agy.tar.gz',
      'COPY '+modules.map(n=>n+'.js').join(' ')+' /opt/kith/',
      'COPY qualification-policy.json /opt/kith/qualification-policy.json',
      'RUN mv /opt/kith/goal-agy-qualification-entry.js /opt/kith/acp-entry.mjs && printf \'{"type":"module"}\' > /opt/kith/package.json',
      'LABEL kith.qualification-only="agy" kith.qualification-artifact-sha256="'+artifact.sha256+'"',
    ].join('\n')+'\n';
    fs.writeFileSync(join(dir,'Dockerfile'),dockerfile,{flag:'wx',mode:0o600});
    files.Dockerfile=sha(join(dir,'Dockerfile'));
    const manifest={...agyQualificationPlan(platform),baseImageId:'sha256:'+base,archiveBytes:bytes,files,
      proof:'archive_bytes_verified_offline',candidateOnly:true,productionReady:false,reviewedImageId:null};
    fs.writeFileSync(join(dir,'qualification-manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o600});
    return manifest;
  }catch(e){fs.rmSync(dir,{recursive:true,force:true});throw e;}
}
function usage(){
  throw Error('Usage: prepare-goal-native-agy.mjs --plan linux/arm64|linux/amd64 [connectionId [profileId]] | --prepare-context PLATFORM BASE_IMAGE_ID LOCAL_ARCHIVE NEW_DIRECTORY');
}
async function main(args){
  const [mode,platform,a,b,c]=args;
  if(mode==='--plan'&&platform&&args.length<=4)return console.log(JSON.stringify(agyQualificationPlan(platform,a,b),null,2));
  if(mode==='--prepare-context'&&platform&&a&&b&&c&&args.length===5){
    const manifest=await prepareAgyContext({platform,baseImageId:a,archive:b,destination:c});
    return console.log(JSON.stringify({proof:manifest.proof,version:manifest.version,platform:manifest.platform,artifactSha256:manifest.artifact.sha256,productionReady:false,actualLoginAllowed:false}));
  }
  usage();
}
if(process.argv[1]&&import.meta.url===pathToFileURL(fs.realpathSync(process.argv[1])).href)await main(process.argv.slice(2));
