import {test} from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {GoalNativeEgress,publicNativeAddress} from '../dist/adapters/sandbox/goal-native-egress.js';
import {connectGoalAcpRelay} from '../dist/adapters/sandbox/goal-acp-host-relay.js';
import {startGoalAcpGuestRelay} from '../dist/adapters/sandbox/goal-acp-guest-relay.js';
import {startGoalGuestProxy} from '../dist/adapters/sandbox/goal-acp-guest-proxy.js';
test('native egress allows only exact reviewed TLS host, denies private DNS before any dial',async()=>{
  for(const address of ['127.0.0.1','10.0.0.1','192.168.1.1','169.254.169.254','100.64.0.1','::1','fc00::1','::ffff:127.0.0.1'])assert.equal(publicNativeAddress(address,net.isIP(address)),false);
  assert.equal(publicNativeAddress('8.8.8.8',4),true);
  let dialed=0;
  const egress=new GoalNativeEgress(['provider.example'],async()=>[{address:'127.0.0.1',family:4}],async()=>{dialed++;throw Error('must not dial');});
  await assert.rejects(egress.open('provider.example.evil',443,AbortSignal.timeout(100)),/target denied/);
  await assert.rejects(egress.open('provider.example',80,AbortSignal.timeout(100)),/target denied/);
  await assert.rejects(egress.open('provider.example',443,AbortSignal.timeout(100)),/DNS address denied/);
  assert.equal(dialed,0);
});
test('actual local CONNECT proxy uses bounded multiplexed host tunnel, preserves bytes and rejects another hostname',{timeout:10000},async t=>{
  const toGuest=new TransformStream(),toHost=new TransformStream();
  let closed=0,opened=0;
  const guest=startGoalAcpGuestRelay(toGuest.readable,toHost.writable,async()=>{},()=>{});
  const host=connectGoalAcpRelay({readable:toHost.readable,writable:toGuest.writable,exited:new Promise(()=>{}),cwd:'/work',mcpServers:[],authMethod:'',diagnostic:()=>'',stop:async()=>guest.close()},
    {active:()=>true,model:async()=>{},mcp:async()=>{},tunnel:async(host,port)=>{
      if(host!=='provider.example'||port!==443)throw Error('denied');opened++;
      const pipe=new TransformStream();return {readable:pipe.readable,writable:pipe.writable,close:()=>closed++};
    }});
  const proxy=await startGoalGuestProxy(guest,0),port=proxy.address().port;
  t.after(async()=>{await host.stop();proxy.closeAllConnections?.();await new Promise(r=>proxy.close(r));});
  const client=net.createConnection(port,'127.0.0.1'),data=[];
  t.after(()=>client.destroy());
  const recv=new Promise((resolve,reject)=>{client.on('data',chunk=>{data.push(chunk);const all=Buffer.concat(data).toString();if(all.includes('hello relay'))resolve(all);else if(all.includes('502 Bad Gateway'))reject(Error(all));else if(all.includes('200 Connection Established'))client.write('hello relay');});client.on('error',reject);});
  client.on('connect',()=>client.write('CONNECT provider.example:443 HTTP/1.1\r\nHost: provider.example:443\r\n\r\n'));
  assert.match(await recv,/hello relay/);assert.equal(opened,1);
  client.destroy();
  const denied=net.createConnection(port,'127.0.0.1');
  const rejected=new Promise(r=>denied.once('data',x=>r(String(x))));
  denied.on('connect',()=>denied.write('CONNECT unknown.example:443 HTTP/1.1\r\nHost: unknown.example:443\r\n\r\n'));
  assert.match(await rejected,/502 Bad Gateway/);denied.destroy();
  await host.stop();
  assert.equal(closed,1);
});
test('configured HTTP and SOCKS proxy negotiate only the reviewed provider target',{timeout:10000},async t=>{
  const {dialConfiguredNativeProxy}=await import('../dist/adapters/sandbox/goal-native-proxy-dial.js');
  const sockets=new Set();let httpTarget='',socksTarget='';
  const http=net.createServer(s=>{
    sockets.add(s);s.on('close',()=>sockets.delete(s));
    s.once('data',b=>{httpTarget=b.toString().split('\r\n')[0];s.write('HTTP/1.1 200 Connection Established\r\n\r\n');s.on('data',b=>s.write(b));});
  });
  const socks=net.createServer(s=>{
    sockets.add(s);s.on('close',()=>sockets.delete(s));
    s.once('data',b=>{assert.deepEqual([...b],[5,1,0]);s.write(Buffer.from([5,0]));
      s.once('data',request=>{socksTarget=request.subarray(5,5+request[4]).toString()+':'+request.readUInt16BE(5+request[4]);s.write(Buffer.from([5,0,0,1,127,0,0,1,0,0]));s.on('data',b=>s.write(b));});
    });
  });
  await Promise.all([http,socks].map(s=>new Promise(r=>s.listen(0,'127.0.0.1',r))));
  t.after(async()=>{for(const s of sockets)s.destroy();await Promise.all([http,socks].map(s=>new Promise(r=>s.close(r))));});
  for(const [protocol,server] of [['http',http],['socks5h',socks]]){
    const socket=await dialConfiguredNativeProxy(protocol+'://127.0.0.1:'+server.address().port,'provider.example',AbortSignal.timeout(4000));
    const echo=new Promise((resolve,reject)=>{socket.once('data',b=>resolve(String(b)));socket.once('error',reject);});
    socket.resume();socket.write('fixture');assert.equal(await echo,'fixture');socket.destroy();
  }
  assert.equal(httpTarget,'CONNECT provider.example:443 HTTP/1.1');assert.equal(socksTarget,'provider.example:443');
});
test('native credential volume is stable, distinct per connection and auth profile, and never a host path',async()=>{
  const {nativeCodexConfig}=await import('../dist/wiring/goal-native-config.js');
  const a=nativeCodexConfig('a'.repeat(64),'connection','profile');
  const b=nativeCodexConfig('b'.repeat(64),'connection','profile');
  assert.deepEqual(a.volume,b.volume);assert.match(a.volume.name,/^kith-native-auth-[a-f0-9]{32}$/);
  assert.notDeepEqual(a.volume,nativeCodexConfig('a'.repeat(64),'connection','other').volume);
  assert.notDeepEqual(a.volume,nativeCodexConfig('a'.repeat(64),'other','profile').volume);
  assert.throws(()=>nativeCodexConfig('latest','connection','profile'));
  assert.equal(a.requiredMode,'permission-profile:kith_native');
});
