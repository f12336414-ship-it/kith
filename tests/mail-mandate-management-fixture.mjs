import {redactSecrets} from '../dist/kernel/dlp.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createSqliteStorage} from '../dist/adapters/storage/sqlite-database.js';
import {WebChannel} from '../dist/adapters/channels/web-channel.js';
import {WebSessions} from '../dist/adapters/channels/web-sessions.js';
import {createMailMandateRoutes} from '../dist/adapters/channels/web-routes-mail-mandates.js';
import {createChatTaskRoutes} from '../dist/adapters/channels/web-routes-chat-tasks.js';
import {createLocalConstraintRoutes} from '../dist/adapters/channels/web-routes-local-constraints.js';
import {LocalConstraintStore} from '../dist/runtime/memory/local-constraint-store.js';
import {SettingsStore} from '../dist/adapters/config/settings-store.js';
import {createAuthSettingsRoutes} from '../dist/adapters/channels/web-routes-auth-settings.js';
import {createGoalPermissionRoutes} from '../dist/adapters/channels/web-routes-goal-permissions.js';
import {EventBus} from '../dist/kernel/event-bus.js';

export async function fixture(t,{browser=false}={}) {
  let now=Date.now();
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'kith-mail-ui-')), store=createSqliteStorage(path.join(root,'state.sqlite'),root,{sanitize:redactSecrets});
  const bound={id:'office',email:'Owner@example.test'}, sessions=new WebSessions(root,path.join(root,'sessions'));
  const workstreams=[{slug:'office',title:'邮件工作台',platforms:['email'],status:'active'},
    {slug:'invoices',title:'财务邮件',platforms:['email'],status:'active'}];
  const local=new LocalConstraintStore(store.localConstraints,{listKnownWorkstreams:()=>workstreams}), issuedTasks=[], chatTurns=[], resolutions=[];
  const settings=new SettingsStore(root,store.localConstraints);
  const auth={setSecret:async()=>{},removeSecret:async()=>{},listMaskedSecrets:()=>[]};
  const policyRoutes=createAuthSettingsRoutes({settings,auth});
  const pending={id:'wait',toolName:'kith_send_email',status:'pending',rawInputJson:JSON.stringify({account:'Owner@example.test',to:['ok@example.test'],bcc:['private@example.test'],text:'private draft'}),explanation:{rule:'mail',scopeId:'main',platform:'email',account:'Owner@example.test',label:'发送邮件',reusable:false,source:'业务委托逐封确认',impact:'外部发信',mailReview:{id:'synthetic-terms',version:1,softCriteria:['检查内容']}}};
  const pendingRows=[pending];
  const bus=new EventBus();
  const routes=[createGoalPermissionRoutes({localConstraints:store.localConstraints,journal:store.journal}),{name:'settings-authority',handle:c=>((c.url.pathname==='/api/settings'&&c.method==='PUT')||(c.url.pathname.startsWith('/api/secrets')&&c.method!=='GET'))?policyRoutes.handle(c):Promise.resolve(false)},createMailMandateRoutes({store:store.mailMandates,actions:store.actions,localConstraints:store.localConstraints,now:()=>now,
    senderIdentity:()=>bound,scopeAvailable:s=>s==='main'||workstreams.some(w=>'ws:'+w.slug===s)}),
    createLocalConstraintRoutes({localConstraints:local}),createChatTaskRoutes({
      chat:{getHistory:()=>[],getScopeContext:()=>null,listScopes:()=>[{scopeId:'main'},...workstreams.map(w=>({scopeId:'ws:'+w.slug}))],sendMessage:async(text,o)=>{chatTurns.push(o);if(o.ownerInput)local.captureFromVerifiedUserTurn(text,{scopeId:o.scopeId,sourceMessageId:o.requestId});
        return {messageId:o.requestId};}},
      tasks:{listTasks:()=>[],listProgressTasks:()=>[],dispatchTask:i=>{issuedTasks.push(i);return {task:{id:'synthetic-task-'+issuedTasks.length},deduplicated:false};}},
      approvals:{listPending:()=>browser?[...pendingRows]:[pending],resolve:async(...r)=>{resolutions.push(r);if(browser){const i=pendingRows.findIndex(p=>p.id===r[0]);if(i>=0)pendingRows.splice(i,1);}return {...pending,status:r[1]};}}
    }),{name:'synthetic-settings-data',async handle(c){
      const data={'/api/settings':{settings:{}},'/api/login-requests':{requests:[]},'/api/scheduler-control':{state:'running',stopGeneration:0},'/api/usage':{},'/api/secrets':{secrets:[]},'/api/mcps':{servers:[]},'/api/tools':{},
        '/api/emails':{accounts:[bound],presets:[]},'/api/workstreams':{workstreams},'/api/goals':{goals:[]},'/api/missions':{missions:[],tempRoles:[]}};
      if(c.method==='GET'&&/^\/api\/workstreams\/[^/]+\/detail$/.test(c.url.pathname)){
        const workstream=workstreams.find(w=>w.slug===c.url.pathname.split('/')[3]);if(!workstream)return false;
        c.sendJson(200,{detail:{workstream,activity:[],monitors:[],subscriptions:[],events:[]}});return true;
      }
      if(c.method!=='GET'||!Object.hasOwn(data,c.url.pathname))return false;
      c.sendJson(200,data[c.url.pathname]);return true;
    }}];
  const web=new WebChannel(fileURLToPath(new URL('../web/',import.meta.url)),routes,bus,{port:0,sessions,getHealthStatus:()=>({online:true})});
  await web.start(); const origin='http://127.0.0.1:'+web.getPort();
  t.after(async()=>{await web.stop();store.close();fs.rmSync(root,{recursive:true,force:true});});
  const token={Authorization:'Bearer '+web.getAuthToken()};
  const call=async(p,b,h={})=>fetch(origin+p,{method:b===undefined?'GET':'POST',headers:{
    ...(b===undefined?{}:{'Content-Type':'application/json',Origin:origin}),...h},...(b===undefined?{}:{body:JSON.stringify(b)})});
  async function pair(){const r=await call('/api/session/pair',{code:sessions.issue()});assert.equal(r.status,200);return {Cookie:r.headers.get('set-cookie').split(';')[0]};}
  const owner=await pair(), send=(p,b)=>call(p,b,owner);
  const offerApproval=id=>{pendingRows.push({...pending,id});bus.emit('task.approval_needed',{approvalId:id,taskId:'synthetic-task',toolName:'kith_send_email',title:'Synthetic approval'});};
  return {offerApproval,store,settings,origin,bound,sessions,local,issuedTasks,chatTurns,resolutions,token,owner,call,pair,send,setNow:n=>{now=n;}};
}
