import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {SettingsStore} from '../dist/adapters/config/settings-store.js';
import {SecretsStore} from '../dist/adapters/secrets/secrets-store.js';
import {GoalNativeProviderRegistry} from '../dist/wiring/goal-native-provider-registry.js';
import {createGoalControlPlaneRoutes} from '../dist/wiring/goal-control-plane-wiring.js';
import {HttpError} from '../dist/adapters/channels/web-http.js';

function makeContext(pathname,method,body,ownerSessionKey='owner-1'){
  let status=0,payload=null;
  const headers={};
  const ctx={
    url:new URL('http://127.0.0.1:3190'+pathname),
    method,
    ownerSessionKey,
    authenticated:Boolean(ownerSessionKey),
    readJson:async()=>body??{},
    res:{setHeader:(k,v)=>{headers[k]=v;}},
    sendJson:(s,p)=>{status=s;payload=p;},
  };
  return {ctx,get:()=>({status,payload,headers})};
}

test('POST /api/sites/open enforces owner auth, validates siteId, calls openUrlForLogin and surfaces launch failures',async t=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'kith-site-open-'));
  t.after(()=>fs.rmSync(ws,{recursive:true,force:true}));
  const settings=new SettingsStore(ws);
  const secrets=new SecretsStore(ws);
  settings.update({
    sites:[{id:'csdn',name:'CSDN',url:'https://mp.csdn.net/',authMode:'browser',secretPrefix:'CSDN'}],
  });
  const opened=[];
  let nextResult={launched:true,alreadyRunning:false,cdpUrl:'http://127.0.0.1:9222',targetId:'tab-1',message:'ok'};
  const browsers={
    get:name=>({
      openUrlForLogin:async url=>{opened.push({name,url});return nextResult;},
    }),
  };
  const routes=createGoalControlPlaneRoutes({
    workspace:ws,settings,secrets,browsers,
    email:{},emailIdentities:{reserve:()=>{},retire:()=>{},matches:()=>true},
    refresh:()=>{},mcp:()=>[],skillVersions:()=>[],
    nativeProviders:new GoalNativeProviderRegistry({}),
    acpApiBridgeConfigured:false,
    modelStatus:()=>({configured:true,label:'m',status:'ok'}),
    runtimeMode:()=>'active',stopped:()=>false,
  });
  const basic=routes[0];

  // Unauthenticated request rejected with 403.
  const unauth=makeContext('/api/sites/open','POST',{siteId:'csdn'},null);
  await assert.rejects(()=>basic.handle(unauth.ctx),err=>err instanceof HttpError&&err.statusCode===403);

  // Unknown siteId rejected with 404.
  const missing=makeContext('/api/sites/open','POST',{siteId:'unknown-site'});
  await assert.rejects(()=>basic.handle(missing.ctx),err=>err instanceof HttpError&&err.statusCode===404);

  // Configured site invokes openUrlForLogin on default profile and returns 200.
  const ok=makeContext('/api/sites/open','POST',{siteId:'csdn'});
  assert.equal(await basic.handle(ok.ctx),true);
  assert.equal(ok.get().status,200);
  assert.equal(ok.get().payload.ok,true);
  assert.equal(ok.get().payload.launched,true);
  assert.equal(ok.get().payload.siteId,'csdn');
  assert.equal(ok.get().payload.url,'https://mp.csdn.net/');
  assert.deepEqual(opened,[{name:'',url:'https://mp.csdn.net/'}]);

  // Launch failure surfaces 409 with diagnostic message.
  nextResult={launched:false,alreadyRunning:false,cdpUrl:'http://127.0.0.1:9222',message:'浏览器路由未核实'};
  const fail=makeContext('/api/sites/open','POST',{siteId:'csdn'});
  await assert.rejects(()=>basic.handle(fail.ctx),err=>err instanceof HttpError&&err.statusCode===409&&err.message.includes('浏览器路由未核实'));
});

function createMockCdpServer(getCookies){
  const encodeText=text=>{
    const payload=Buffer.from(text,'utf8');
    if(payload.length<126)return Buffer.concat([Buffer.from([0x81,payload.length]),payload]);
    const header=Buffer.alloc(4);header[0]=0x81;header[1]=126;header.writeUInt16BE(payload.length,2);
    return Buffer.concat([header,payload]);
  };
  const server=http.createServer((_req,res)=>{res.writeHead(404);res.end();});
  server.on('upgrade',(req,socket)=>{
    const key=req.headers['sec-websocket-key'];
    const accept=crypto.createHash('sha1').update(String(key)+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buf=Buffer.alloc(0);
    socket.on('data',chunk=>{
      buf=Buffer.concat([buf,chunk]);
      while(buf.length>=2){
        const opcode=buf[0]&0x0f;
        const masked=(buf[1]&0x80)!==0;
        let len=buf[1]&0x7f,offset=2;
        if(len===126){if(buf.length<4)return;len=buf.readUInt16BE(2);offset=4;}
        else if(len===127){if(buf.length<10)return;len=Number(buf.readBigUInt64BE(2));offset=10;}
        const total=offset+(masked?4:0)+len;
        if(buf.length<total)return;
        const mask=masked?buf.subarray(offset,offset+4):null;
        const data=Buffer.from(buf.subarray(offset+(masked?4:0),total));
        buf=buf.subarray(total);
        if(opcode===8){socket.end();return;}
        if(mask)for(let i=0;i<data.length;i++)data[i]^=mask[i&3];
        if(opcode===1){
          const msg=JSON.parse(data.toString('utf8'));
          if(msg.method==='Storage.getCookies'){
            socket.write(encodeText(JSON.stringify({id:msg.id,result:{cookies:getCookies()}})));
          }else{
            socket.write(encodeText(JSON.stringify({id:msg.id,result:{}})));
          }
        }
      }
    });
  });
  return server;
}

test('verify-browser and open immediately persist verified cookies and trigger refresh()',async t=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'kith-site-verify-'));
  let cookies=[{name:'UserToken',domain:'.csdn.net',value:'synthetic-cookie-val',expires:Math.floor(Date.now()/1000)+3600}];
  const server=createMockCdpServer(()=>cookies);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  const wsUrl=`ws://127.0.0.1:${port}/devtools/browser/mock`;
  t.after(()=>{server.close();fs.rmSync(ws,{recursive:true,force:true});});

  const settings=new SettingsStore(ws);
  const secrets=new SecretsStore(ws);
  settings.update({
    sites:[{id:'csdn',name:'CSDN',url:'https://mp.csdn.net/',authMode:'browser',secretPrefix:'CSDN'}],
  });
  let refreshes=0;
  const browsers={
    get:()=>({
      cdpUrl:`http://127.0.0.1:${port}`,
      isRunning:async()=>true,
      verifiedBrowserWs:async()=>wsUrl,
      openUrlForLogin:async()=>({launched:true,alreadyRunning:true,cdpUrl:`http://127.0.0.1:${port}`,targetId:'tab-1',message:'ok'}),
    }),
  };
  const routes=createGoalControlPlaneRoutes({
    workspace:ws,settings,secrets,browsers,
    email:{},emailIdentities:{reserve:()=>{},retire:()=>{},matches:()=>true},
    refresh:()=>{refreshes++;},mcp:()=>[],skillVersions:()=>[],
    nativeProviders:new GoalNativeProviderRegistry({}),
    acpApiBridgeConfigured:false,
    modelStatus:()=>({configured:true,label:'m',status:'ok'}),
    runtimeMode:()=>'active',stopped:()=>false,
  });
  const basic=routes[0];

  // POST /api/sites/open immediately detects already-logged-in session and refreshes runtime.
  const openCtx=makeContext('/api/sites/open','POST',{siteId:'csdn'});
  assert.equal(await basic.handle(openCtx.ctx),true);
  assert.equal(openCtx.get().status,200);
  assert.equal(openCtx.get().payload.verifyReport?.items?.[0]?.loggedIn,true);
  const verifiedAt=settings.get().sites[0].lastVerifiedAt;
  assert.ok(verifiedAt,'lastVerifiedAt should be persisted on open');
  assert.equal(openCtx.get().payload.settings.sites[0].lastVerifiedAt,verifiedAt);
  assert.ok(openCtx.get().payload.revision);
  assert.equal(refreshes,1);

  // Subsequent verify-browser with same cookie succeeds and keeps site verified.
  const verifySame=makeContext('/api/sites/verify-browser','POST',{ensureBrowser:false});
  assert.equal(await basic.handle(verifySame.ctx),true);
  assert.equal(verifySame.get().status,200);
  assert.equal(verifySame.get().payload.items[0].loggedIn,true);
  assert.ok(settings.get().sites[0].lastVerifiedAt);

  // When cookie disappears, verify-browser clears lastVerifiedAt and triggers refresh().
  const refreshesBeforeClear=refreshes;
  cookies=[];
  const verifyClear=makeContext('/api/sites/verify-browser','POST',{ensureBrowser:false});
  assert.equal(await basic.handle(verifyClear.ctx),true);
  assert.equal(verifyClear.get().status,200);
  assert.equal(verifyClear.get().payload.items[0].loggedIn,false);
  assert.equal(settings.get().sites[0].lastVerifiedAt,undefined);
  assert.equal(refreshes,refreshesBeforeClear+1);
});

test('sites-settings UI shows green verified badge when sitesVerify is enabled',()=>{
  const src=fs.readFileSync(path.resolve('web/sites-settings.js'),'utf8');
  assert.ok(src.includes('const verifiedBadge = !features || features.sitesVerify;'));
  assert.ok(src.includes("verifiedBadge ? 'badge-ok' : 'badge-warn'"));
  assert.ok(src.includes('verifiedBadge ? `已登录 · ${formatShortTime(s.lastVerifiedAt)}`'));
  assert.ok(!src.includes('不代表 Goal 沙箱已登录'));
});
