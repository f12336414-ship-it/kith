import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInternalToolSpecs, toCapabilityDescriptors } from '../dist/adapters/capabilities/internal-tools.js';
import { TaskApprovalGate } from '../dist/runtime/task-approval-gate.js';
import { classifyDangerousPermission, isL0ChatPermissionAllowed } from '../dist/runtime/permission-policy.js';
import { shellAlternative } from '../dist/runtime/task-shell.js';

const ctx = { lane:'task', taskId:'task-demo' };
const shell = (CommandLine, toolName='run_command') => ({
  title:'lookup', toolName, kind:'execute', rawInput:{CommandLine},
  options:['allow_once','reject_once'].map(kind=>({kind,name:kind,optionId:kind})),
});

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'kith-utilities-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const effects = [], notifications = [];
  const gate = new TaskApprovalGate({getById:()=>({status:'running'}),markSideEffect:id=>effects.push(id)},
    {create(){throw Error('unexpected approval')}}, {}, {notify:async(...args)=>notifications.push(args)}, {},dir);
  const controller = new AbortController();
  const active = {task:{id:ctx.taskId,kind:'research',payloadJson:'{}'},signal:controller.signal,acceptingTools:true};
  gate.bindActiveTaskLookup(id=>id===ctx.taskId ? active : undefined);
  const specs = createInternalToolSpecs({},{
    workspaceDir:dir,localTools:{inspect:async()=>({cliTools:[{name:'test-cli',path:'secret-path',detail:'secret-detail'}]})},
    run:(id,connect,fn)=>gate.runTaskUtility(id,connect,fn),proxyUrl:()=>undefined,
    notifier:{notify:async()=>assert.fail('unexpected notification')},browser:{openUrl:async()=>assert.fail('unexpected login')},
  });
  const execute = (name, input, context=ctx) => specs.find(s=>s.name===name).execute(input,context);
  return {dir,controller,active,effects,notifications,gate,specs,execute};
}

test('Shell inspections, scripts and helper cleanup are refused quietly on all task types', async t => {
  const {active,effects,notifications,gate}=fixture(t);
  const commands = [
    ['python3 -c "import urllib.request; print(urllib.request.urlopen(https://huggingface.co/api/models/a/b))"','hf_files'],
    ['for i in colab rclone hf; do which "$i"; done; df -h .','environment'],
    ['cat ~/.config/gcloud/application_default_credentials.json','environment'],
    ['cat ~/.config/colab-cli/sessions.json','environment'],
    ['ss -ltnp | grep 53682; pgrep -af rclone','environment'],
    ['chmod +x /tmp/rclone_gdrive_auth_helper.py; nohup setsid python3 /tmp/rclone_gdrive_auth_helper.py >/dev/null 2>&1 &','drive_connect'],
    ["pkill -f 'rclone_gdrive_auth_helper|rclone authorize' || true; ss -ltnp | grep 53682",'drive_connect'],
    ['curl https://juejin.cn/post/789012','read_public_page'],
    ['node -e "process.exit(1)"','只读浏览器'],
  ];
  for (const task of [active.task,{...active.task,kind:'workstream-step',payloadJson:'{"autonomy":"full"}'}]) {
    for (const [command,expected] of commands) {
      const trace = [];
      const decision = await gate.requestPermission(task,[],shell(command),trace,()=>assert.fail('unexpected pause'));
      assert.equal(decision.optionId,'reject_once',command);
      assert.equal(trace[0].step,'permission_auto_denied');
      assert.ok(trace[0].alternative.includes(expected),command);
      assert.ok(!JSON.stringify(trace).includes(command));
    }
  }
  assert.deepEqual(effects,[]);
  assert.deepEqual(notifications,[]);
});

test('Known risks, managed operations and unrelated CLI mutations keep their own approval',()=>{
  for (const req of [shell('sudo python3 -c "print(1)"'),shell('git push origin master'),shell('rm -rf /etc/demo'),
    shell('touch /etc/sample'), shell('rclone copy local drive:bucket'),shell('npm install test'),shell('curl -X POST https://site.example/form'),shell('pkill -f other'),
    shell('node /tmp/example.js','mcp__foreign__run_command'),shell('python3 x.py','kith_sandbox_exec'),
    shell('echo','kith_send_email'),shell('echo','kith_register_l2_tool')]) {
    const reason = classifyDangerousPermission(req);
    assert.ok(reason,req.toolName);
    assert.equal(shellAlternative(req,reason),undefined,req.rawInput.CommandLine);
  }
  const disguised = {...shell('python3 test.py'),kind:'read'};
  assert.ok(classifyDangerousPermission(disguised));
  assert.equal(isL0ChatPermissionAllowed(disguised),false);
  for(const file of ['.config/gcloud/application_default_credentials.json','.config/rclone/rclone.conf',
    '.config/colab-cli/sessions.json','.cache/huggingface/token','auth-profiles/drive/rclone.conf']){
    const req={kind:'read',toolName:'read_file',title:'view',rawInput:{path:file}};
    assert.match(classifyDangerousPermission(req),/敏感/);
    assert.equal(isL0ChatPermissionAllowed(req),false);
  }
});

test('Utility calls are task-only, require an active token and expose no CLI or credential contents', async t=>{
  const {active,effects,specs,execute}=fixture(t);
  for (const name of ['kith_task_environment','kith_hf_files','kith_drive_connect']) {
    const input = name==='kith_hf_files'?{repo:'demo/model'}:{};
    assert.equal(specs.find(s=>s.name===name).lane,'task');
    assert.ok(!toCapabilityDescriptors(specs).some(s=>s.id===name));
    const req={title:'private',toolName:'mcp__kith-core__'+name,kind:'other',rawInput:input};
    assert.equal(isL0ChatPermissionAllowed(req),false);
    assert.equal(classifyDangerousPermission(req),null);
    await assert.rejects(execute(name,input,{...ctx,lane:'chat'}),/Task required/);
    await assert.rejects(execute(name,input,{...ctx,taskId:'expired'}),/active task/);
  }
  const env=await execute('kith_task_environment',{cmd:'echo secret'});
  assert.deepEqual(env.installed,['test-cli']);
  assert.doesNotMatch(JSON.stringify(env),/secret/);
  assert.ok(env.workspaceAvailableBytes>0);
  for(const value of Object.values(env.configPresent)) assert.equal(typeof value,'boolean');
  active.acceptingTools=false;
  await assert.rejects(execute('kith_drive_connect',{}),/active task/);
  assert.deepEqual(effects,[]);
});

test('Public HF metadata totals are independent of pagination and partial sizes are explicit', async t=>{
  const {execute,effects}=fixture(t);
  const siblings=[{rfilename:'unrelated.txt',size:10},{rfilename:'root.gguf',lfs:{size:40}},
    {rfilename:'unknown.gguf'},...Array.from({length:42},(_,i)=>({rfilename:'shards/'+i+'.gguf',size:100}))];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'https://huggingface.co/api/models/demo/model?blobs=true');
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    assert.deepEqual(options.headers,{Accept:'application/json'});
    return Response.json({siblings});
  });
  const get = params=>execute('kith_hf_files',{repo:'demo/model',suffix:'.gguf',...params});
  const page=await get({});
  assert.equal(page.count,44);
  assert.equal(page.unknownSizes,1);
  assert.equal(page.knownBytes,4240);
  assert.deepEqual(page.untrustedTopDirectories,[{name:'shards',count:42,knownBytes:4200,unknownSizes:0}]);
  assert.equal(page.nextOffset,40);
  assert.equal((await get({offset:page.nextOffset})).untrustedFiles.length,4);
  assert.equal((await get({rootOnly:true})).knownBytes,40);
  assert.equal((await get({prefix:'shards/'})).count,42);
  assert.deepEqual(effects,[]);
});

test('Public metadata rejects arbitrary hosts, redirects, oversized content and cancelled requests',async t=>{
  const {execute,controller}=fixture(t);
  const request=repo=>execute('kith_hf_files',{repo});
  const fetch=t.mock.method(globalThis,'fetch',async()=>new Response(null,{status:302}));
  for (const repo of ['https://host/demo','../model','org/a?x','org/a#x','a/b/c','a/%2f','a/b\n']) {
    await assert.rejects(request(repo));
  }
  assert.equal(fetch.mock.callCount(),0);
  await assert.rejects(request('demo/model'),/HTTP 302/);
  fetch.mock.mockImplementation(async()=>new Response(new Uint8Array(8*1024*1024+1),{headers:{'Content-Type':'application/json'}}));
  await assert.rejects(request('demo/model'),/8 MiB/);
  controller.abort();
  await assert.rejects(request('demo/model'),/active task/);
  assert.equal(fetch.mock.callCount(),2);
});
