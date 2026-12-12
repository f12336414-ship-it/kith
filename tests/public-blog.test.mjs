import test from 'node:test';
import assert from 'node:assert/strict';
import { createInternalToolSpecs, toCapabilityDescriptors } from '../dist/adapters/capabilities/internal-tools.js';
import { classifyDangerousPermission, isL0ChatPermissionAllowed, permissionMayHaveSideEffects } from '../dist/runtime/permission-policy.js';
import { isPublicBlogFetch } from '../dist/runtime/shell-danger-rules.js';

const specs = createInternalToolSpecs({});
const tool = specs.find(s => s.name === 'kith_read_public_page');
const ctx = { lane:'task', taskId:'job' };
const url = 'https://juejin.cn/user/123';
const html = body => new Response(body, {headers:{'content-type':'text/html; charset=utf-8'}});

test('Anonymous public page tool isolates task lane, fixes the request, and extracts only bounded text', async t => {
  assert.equal(tool.lane,'task');
  assert.ok(!toCapabilityDescriptors(specs).some(s=>s.id===tool.name));
  const req = {toolName:tool.name,kind:'other',rawInput:{url},title:tool.name};
  assert.equal(classifyDangerousPermission(req),null);
  assert.equal(permissionMayHaveSideEffects(req),false);
  assert.equal(isL0ChatPermissionAllowed(req,new Set()),false);
  const mock = t.mock.method(globalThis, 'fetch', async () => html(
    '<title>A &amp; B</title><style>secret</style><div hidden><b>secret</b></div><script>alert(1)</script><h1>昵称</h1>'
  ));
  await assert.rejects(tool.execute({url},{lane:'chat'}),/Task/);
  await assert.rejects(tool.execute({url},{lane:'task'}),/Task/);
  for (const link of [url,'https://juejin.cn/post/987','https://www.cnblogs.com/example/p/123.html',
    'https://www.cnblogs.com/example/p/123','https://blog.csdn.net/test_abc/article/details/123']) {
    const result = await tool.execute({url:link,method:'POST',headers:{Authorization:'fake'},body:'fake'},ctx);
    assert.deepEqual(result,{url:link,untrustedPage:{title:'A & B',excerpt:'昵称'},needsBrowser:false});
    const [target,opts] = mock.mock.calls.at(-1).arguments;
    assert.equal(target,link);
    assert.equal(opts.method,'GET');
    assert.equal(opts.credentials,'omit');
    assert.equal(opts.redirect,'error');
    assert.equal(opts.body,undefined);
    assert.deepEqual(Object.keys(opts.headers).sort(),['Accept','User-Agent']);
  }
  assert.equal(mock.mock.callCount(),5);
});

test('Invalid targets never reach fetch and ordinary scripts still require approval', async t => {
  const mock = t.mock.method(globalThis, 'fetch', async () => html('unexpected'));
  for (const invalid of ['http://juejin.cn/post/1','https://127.0.0.1/','https://juejin.cn@localhost/user/1',
    'https://juejin.cn.evil/user/1','https://juejin.cn:443/user/1','https://juejin.cn/login',
    'https://juejin.cn/../user/1',url+'?key=test',url+'#fragment',url+'%2f..',url+'\n',url+'/edit']) {
    await assert.rejects(tool.execute({url:invalid},ctx),/Unsupported/);
  }
  assert.equal(mock.mock.callCount(),0);
  for (const cmd of ['curl -X POST '+url,'curl https://example.org','python3 -c "print(1)"']) {
    assert.equal(isPublicBlogFetch(cmd),false);
    assert.ok(classifyDangerousPermission({toolName:'run_command',kind:'execute',title:'read',rawInput:{CommandLine:cmd}}));
  }
});

test('Redirect, non-HTML, oversized response and script-only page cannot confirm a nickname', async t => {
  const responses = [Response.redirect('https://example.org'),new Response('{}'),
    html('a'.repeat(2*1024*1024+1)),html('<script>user_name="fake"</script>'),html('<p>'+'b'.repeat(9000)+'</p>')];
  t.mock.method(globalThis,'fetch',async()=>responses.shift());
  for (const pattern of [/HTTP 302/,/HTML/,/exceeds/]) await assert.rejects(tool.execute({url},ctx),pattern);
  const empty = await tool.execute({url},ctx);
  assert.equal(empty.needsBrowser,true);
  assert.equal(empty.untrustedPage.excerpt,'');
  assert.ok((await tool.execute({url},ctx)).untrustedPage.excerpt.length<=3500);
});
