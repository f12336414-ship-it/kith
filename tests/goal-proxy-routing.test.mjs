import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import net from 'node:net';
import tls from 'node:tls';
import {execFile,execFileSync,spawnSync} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fetch as undiciFetch} from 'undici';
import {createProviderProxy} from '../dist/adapters/engines/llm/model-provider-client.js';
import {dialConfiguredNativeProxy} from '../dist/adapters/sandbox/goal-native-proxy-dial.js';
import {GoalNativeEgress} from '../dist/adapters/sandbox/goal-native-egress.js';
import {GoalAcpModelService} from '../dist/adapters/engines/acp/goal-acp-model-service.js';
import {defaultEmailClientFactory} from '../dist/adapters/email/email-client-factory.js';
import {buildBrowserLaunchArgs} from '../dist/adapters/browser/browser-launch-config.js';
import {fetchPublicDiscoveryPage} from '../dist/adapters/capabilities/discovery-fetch.js';

async function readN(s,n){
  if(!n)return Buffer.alloc(0);
  for(;;){const b=s.read(n);if(b)return b;await once(s,'readable');}
}
async function listener(t,connection){
  const sockets=new Set(),errors=[];
  const server=net.createServer(s=>{
    sockets.add(s);s.on('error',()=>{});s.on('close',()=>sockets.delete(s));
    Promise.resolve(connection(s)).catch(e=>{errors.push(e);s.destroy();});
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));assert.deepEqual(errors,[]);});
  return server.address().port;
}
test('both SOCKS spellings feed the actual native, model, IMAP and SMTP drivers a remote hostname; no direct DNS fallback',{timeout:20000},async t=>{
  const seen=[];
  const port=await listener(t,async s=>{
    const greeting=await readN(s,2);assert.equal(greeting[0],5);
    const methods=await readN(s,greeting[1]);assert.ok(methods.includes(2));s.write(Buffer.from([5,2]));
    const auth=await readN(s,2);assert.equal(auth[0],1);
    const user=await readN(s,auth[1]);assert.equal(user.toString(),'fixture');
    const passLength=await readN(s,1),pass=await readN(s,passLength[0]);assert.equal(pass.toString(),'demo@only');s.write(Buffer.from([1,0]));
    const cmd=await readN(s,4);assert.deepEqual([...cmd.subarray(0,3)],[5,1,0]);
    assert.ok(cmd[3]===1||cmd[3]===3);
    const host=cmd[3]===1?[...await readN(s,4)].join('.'):(await readN(s,(await readN(s,1))[0])).toString();
    const targetPort=(await readN(s,2)).readUInt16BE();
    seen.push([host,targetPort]);
    // No external forward. Mail clients should receive an ordinary proxy refusal before any mailbox data.
    if(host.startsWith('mail.')){s.end(Buffer.from([5,5,0,1,127,0,0,1,0,0]));return;}
    s.write(Buffer.from([5,0,0,1,127,0,0,1,0,0]));
    if(host==='native.example.invalid')return;
    let req='';while(!req.includes('\r\n\r\n'))req+=(await readN(s,1)).toString();
    assert.doesNotMatch(req,/Proxy-Authorization:|demo@only/i);
    const body=JSON.stringify({choices:[{message:{role:'assistant',content:'synthetic'}}]});
    s.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: '+Buffer.byteLength(body)+'\r\n\r\n'+body);
  });
  for(const scheme of ['socks5','socks5h']){
    const route=scheme+'://fixture:demo%40only@127.0.0.1:'+port;
    const direct=await dialConfiguredNativeProxy(route,'native.example.invalid',AbortSignal.timeout(1500));direct.destroy();
    const dispatcher=createProviderProxy(route);
    try{const response=await undiciFetch('http://api.example.invalid/test',{dispatcher,signal:AbortSignal.timeout(5000)});assert.equal((await response.json()).choices[0].message.content,'synthetic');}
    finally{await dispatcher.destroy();}
    // A local model URL is an accepted, fixed destination; only this synthetic host is sent to the proxy.
    const bridge=new GoalAcpModelService({model:'synthetic'},'http://127.0.0.1:12345/v1','dummy-model-token',{steps:1,outputTokens:4},()=>true,route);
    try{const x=await bridge.call({messages:[{role:'user',content:'fixture'}]},AbortSignal.timeout(5000));assert.equal(x.choices[0].message.content,'synthetic');}
    finally{await bridge.stop();}
    const account={email:'fixture@example.invalid',imapHost:'mail.example.invalid',imapPort:993,imapSecure:true,smtpHost:'mail.example.invalid',smtpPort:465,smtpSecure:true};
    const imap=defaultEmailClientFactory.createImapClient(account,'fixture-mail-password',route);
    try{await assert.rejects(imap.connect());}finally{imap.close();}
    const smtp=defaultEmailClientFactory.createSmtpTransport(account,'fixture-mail-password',route);
    try{await assert.rejects(smtp.verify());}finally{smtp.close();}
    assert.deepEqual(seen.splice(0),[['native.example.invalid',443],['api.example.invalid',80],['127.0.0.1',12345],['mail.example.invalid',993],['mail.example.invalid',465]]);
  }
});
test('unreviewed public discovery refuses local DNS for all proxy routes instead of dropping public IP checks',async()=>{
  for(const scheme of ['http','https','socks5','socks5h']){
    const opts={lane:'task',taskId:'synthetic'},route=scheme+'://127.0.0.1:9';
    await assert.rejects(fetchPublicDiscoveryPage('https://not-resolved.invalid/',opts,route),/prevalidated public IP/);
    await assert.rejects(fetchPublicDiscoveryPage('https://127.0.0.1/',opts,route),/Private or reserved IP/);
  }
});
test('browser never embeds proxy credentials in launch arguments and names both SOCKS routes for Chromium',()=>{
  const args={cdpPort:1111,profileDir:'synthetic',url:'about:blank'};
  assert.throws(()=>buildBrowserLaunchArgs({...args,proxyUrl:'socks5h://u:dummy-value@127.0.0.1:1080'}),e=>!e.message.includes('dummy-value'));
  assert.ok(buildBrowserLaunchArgs({...args,proxyUrl:'socks5h://127.0.0.1:1080'}).includes('--proxy-server=socks5://127.0.0.1:1080'));
});
test('TLS route preflight checks server and proxy identity through local HTTP and HTTPS CONNECT, sends no application data and never trusts an unverified certificate',{timeout:20000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'kith-tls-fixture-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=join(dir,'key'),cert=join(dir,'cert');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=provider.invalid','-addext','subjectAltName=DNS:provider.invalid,IP:127.0.0.1'],{stdio:'ignore'});
  const sni=[],connect=[];let bytes=0;
  const keys={key:readFileSync(key),cert:readFileSync(cert)},context=tls.createSecureContext(keys);
  const target=tls.createServer({...keys,SNICallback:(name,cb)=>{sni.push(name);cb(null,context);}},s=>s.on('data',b=>{bytes+=b.length;}));
  target.on('tlsClientError',()=>{});
  const serveProxy=async s=>{
    let req='';while(!req.includes('\r\n\r\n'))req+=(await readN(s,1)).toString();
    connect.push(req.split('\r\n')[0]);s.write('HTTP/1.1 200 Connection established\r\n\r\n');target.emit('connection',s);
  };
  const port=await listener(t,serveProxy),outerErrors=[];
  const outer=tls.createServer(keys,s=>{serveProxy(s).catch(e=>{outerErrors.push(e);s.destroy();});});
  outer.on('tlsClientError',()=>{});
  const securePort=await listener(t,s=>{outer.emit('connection',s);});
  const proxy='http://127.0.0.1:'+port,httpsProxy='https://127.0.0.1:'+securePort;
  const egress=new GoalNativeEgress(['provider.invalid'],undefined,undefined,proxy);
  await assert.rejects(egress.verifyTls('provider.invalid',AbortSignal.timeout(3000)));
  await assert.rejects(egress.verifyTls('unlisted.invalid',AbortSignal.timeout(3000)),/target denied/);
  // Trust ONLY this generated test cert in a child that never dials outside the local fixture.
  const script="import {GoalNativeEgress} from "+JSON.stringify(new URL('../dist/adapters/sandbox/goal-native-egress.js',import.meta.url).href)+";const e=new GoalNativeEgress(['provider.invalid','wrong.invalid'],undefined,undefined,process.argv[1]);await e.verifyTls('provider.invalid',AbortSignal.timeout(3000));let denied=false;try{await e.verifyTls('wrong.invalid',AbortSignal.timeout(3000))}catch{denied=true}if(!denied)process.exitCode=1;";
  await assert.rejects(new GoalNativeEgress(['provider.invalid'],undefined,undefined,httpsProxy).verifyTls('provider.invalid',AbortSignal.timeout(3000)));
  for(const route of [proxy,httpsProxy])await promisify(execFile)(process.execPath,['--input-type=module','-e',script,route],{env:{...process.env,NODE_EXTRA_CA_CERTS:cert},timeout:10000});
  assert.deepEqual(connect,['provider','provider','wrong','provider','wrong'].map(s=>'CONNECT '+s+'.invalid:443 HTTP/1.1'));assert.equal(bytes,0);
  assert.deepEqual(outerErrors,[]);
  assert.ok(sni.includes('provider.invalid'));
});

test('all supported schemes reject half-filled credentials before opening any consumer',async()=>{
  const {configuredProxyUrl}=await import('../dist/contracts/configured-proxy.js');
  for(const scheme of ['http','https','socks5','socks5h']){
    for(const raw of [scheme+'://only-user@127.0.0.1:1080',scheme+'://:only-password@127.0.0.1:1080']){
      assert.throws(()=>configuredProxyUrl(raw),e=>/both credentials/.test(e.message)&&!e.message.includes('only-'));
      assert.throws(()=>createProviderProxy(raw),e=>/both credentials/.test(e.message)&&!e.message.includes('only-'));
    }
  }
});
test('legacy network probe uses the configured route without argv or UI credential leakage',async t=>{
  const {probeUpstreamNetwork}=await import('../dist/adapters/config/auth-inspector.js');
  let connection=0;
  const port=await listener(t,async s=>{
    let req='';while(!req.includes('\r\n\r\n'))req+=(await readN(s,1)).toString();
    assert.match(req,/CONNECT oauth2.googleapis.com:443 HTTP\/1.1/);
    assert.ok(req.toLowerCase().includes('proxy-authorization: basic '+Buffer.from('fixture:dummy-only').toString('base64').toLowerCase()));
    connection++;s.end('HTTP/1.1 502 Rejected\r\nContent-Length: 0\r\n\r\n');
  });
  const result=await probeUpstreamNetwork('http://fixture:dummy-only@127.0.0.1:'+port);
  assert.equal(result.ok,false);assert.equal(connection,1);
  assert.doesNotMatch(JSON.stringify(result),/dummy-only|fixture|127.0.0.1/);
});
test('browser container rejects embedded proxy credentials before invoking Docker or starting display services',()=>{
  const opts={env:{...process.env,KITH_CONTAINER_BROWSER_PROXY:'http://fixture:do-not-print@127.0.0.1:1080'},encoding:'utf8',timeout:5000};
  const host=spawnSync('bash',['scripts/browser-container.sh','up'],opts);
  assert.equal(host.status,1);assert.match(host.stderr,/no container started/);assert.doesNotMatch(host.stderr+host.stdout,/do-not-print/);
  const guest=spawnSync('sh',['scripts/browser-container/entrypoint.sh'],{...opts,env:{...opts.env,BROWSER_PROXY_URL:opts.env.KITH_CONTAINER_BROWSER_PROXY}});
  assert.equal(guest.status,1);assert.match(guest.stderr,/Invalid browser proxy/);assert.doesNotMatch(guest.stderr+guest.stdout,/do-not-print/);
});

test('IPv6 SOCKS address is refused by the shared contract and all drivers before loopback proxy traffic',async t=>{
  let connections=0;
  const server=net.createServer(s=>{connections++;s.destroy();});
  try{await new Promise((r,j)=>{server.once('error',j);server.listen(0,'::1',r);});}
  catch(error){if(['EADDRNOTAVAIL','EAFNOSUPPORT'].includes(error?.code)){t.skip('no IPv6 loopback on platform');return;}throw error;}
  t.after(()=>new Promise(r=>server.close(r)));
  for(const scheme of ['socks5','socks5h']){
    const route=scheme+'://[::1]:'+server.address().port;
    await assert.rejects(dialConfiguredNativeProxy(route,'fixture.invalid',AbortSignal.timeout(1000)),/IPv6/);
    assert.throws(()=>createProviderProxy(route),/IPv6/);
    assert.throws(()=>new GoalAcpModelService({model:'fixture'},'http://127.0.0.1:1/v1','dummy',{steps:1,outputTokens:1},()=>true,route),/IPv6/);
  }
  assert.equal(connections,0);
});
test('legacy ACP child env rejects SOCKS even via host env; explicit empty setting has no inherited proxy',async()=>{
  const {buildMinimalChildEnv}=await import('../dist/adapters/engines/acp/acp-launch.js');
  for(const scheme of ['socks5','socks5h']){
    const route=scheme+'://127.0.0.1:1080';
    assert.throws(()=>buildMinimalChildEnv({preset:'opencode'},undefined,undefined,route),/未核实 SOCKS/);
    assert.throws(()=>buildMinimalChildEnv({preset:'opencode'},undefined,undefined,undefined,{baseEnv:{HTTPS_PROXY:route}}),/未核实 SOCKS/);
    assert.equal(buildMinimalChildEnv({preset:'opencode'},undefined,undefined,'',{baseEnv:{HTTPS_PROXY:route}}).HTTPS_PROXY,undefined);
  }
});


test('dynamically added Goal browser origins never resolve locally under any configured proxy; fixed reviews and direct public address checks remain',async()=>{
  const {reviewGoalBrowserOrigin,assertGoalBrowserOriginRoute}=await import('../dist/wiring/goal-browser-origin-review.js');
  const origin='https://owner-browser-fixture.invalid';
  let route='',calls=0;
  const proxy=()=>route,publicAddress=async host=>{assert.equal(host,'owner-browser-fixture.invalid');calls++;return [{address:'8.8.8.8',family:4}];};
  for(const scheme of ['http','https','socks5','socks5h']){
    route=scheme+'://127.0.0.1:1080';
    await assert.rejects(reviewGoalBrowserOrigin(origin,true,proxy,publicAddress),/须先审核浏览器来源/);
    assert.equal(calls,0,'must not resolve an unreviewed target via local DNS');
    await reviewGoalBrowserOrigin('https://x.com',false,proxy,publicAddress);
    assert.equal(calls,0,'fixed reviewed origin does not perform this dynamic preflight');
  }
  route='';
  await reviewGoalBrowserOrigin(origin,true,proxy,publicAddress);
  assert.equal(calls,1);
  for(const addresses of [[],[{address:'127.0.0.1',family:4}],[{address:'8.8.8.8',family:4},{address:'10.0.0.1',family:4}]])
    await assert.rejects(reviewGoalBrowserOrigin(origin,true,proxy,async()=>addresses),/outside public network/);
  let finish;
  const pending=reviewGoalBrowserOrigin(origin,true,proxy,()=>new Promise(r=>{finish=r;}));
  route='socks5h://127.0.0.1:1080';finish([{address:'8.8.8.8',family:4}]);
  await assert.rejects(pending,/须先审核浏览器来源/,'route changing during direct public preflight fences navigation');
  assert.throws(()=>assertGoalBrowserOriginRoute(true,proxy),/须先审核浏览器来源/,'check again after the browser route proof');
  assert.doesNotThrow(()=>assertGoalBrowserOriginRoute(false,proxy));
});
