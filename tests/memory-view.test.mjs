import test from 'node:test';
import assert from 'node:assert/strict';
import { documents, initDocuments, saveDocument } from '../web/memory-documents.js';
import { searchResults } from '../web/memory-library.js';

const names = new Map([['ws:writing','文章整理']]);
const snapshot = {
  core:'长期共识', inbox:'只读', projects:['writing.md','archive.md'],
  lessons:[
    {id:'find', scope:'ws:writing', summary:'保留回执', detail:'整理回执'},
    {id:'old', status:'retired', summary:'整理草稿'},
    {id:'hidden', supersededBy:'forgotten', summary:'整理索引'},
  ],
  skills:[{id:'week',name:'周报',description:'整理工作',scope:'general'}],
};
const [core,inbox,project,archived] = documents(snapshot,names);

test('directory uses scope titles without changing the filename or raw workstream identity', () => {
  assert.equal(project.title,'文章整理');
  assert.equal(project.slug,'writing');
  assert.equal(project.file,'writing.md');
  assert.equal(archived.title,'archive');
  assert.equal(inbox.readOnly,true);
});

test('memory search unifies document, lesson and skill hits and binds only known paths', () => {
  const hits = { memories:[
    {path:'memory/projects/writing.md',snippet:'整理摘要'},
    {path:'memory/projects/other.md',snippet:'未加载的笔记'},
  ], lessons:snapshot.lessons };
  const results = searchResults('整理',hits,snapshot,names);
  assert.deepEqual(results.map(row=>row.doc || row.lesson || row.skill), [project.id,undefined,'find','week']);
  assert.equal(results[0].snippet,'整理摘要');
  const none = {memories:[],lessons:[]};
  assert.equal(searchResults('共识',none,snapshot,names)[0].doc,core.id);
  assert.equal(searchResults('文章',none,snapshot,names)[0].doc,project.id);
  assert.deepEqual(searchResults('不存在',none,snapshot,names),[]);
});

test('memory search binds independent memory:<id> and event:<id> hits without breaking local documents', () => {
  const hits = {
    memories: [
      { path: 'memory:mem_42', title: 'preference', snippet: '喜欢简洁风格' },
      { path: 'event:evt_99', title: 'message', snippet: '昨天的发布确认' },
      { path: 'memory/projects/writing.md', snippet: '整理摘要' },
    ],
    lessons: [],
  };
  const results = searchResults('不存在', hits, snapshot, names);
  assert.deepEqual(results, [
    { type: '记忆', sourceKind: 'memory', sourceId: 'mem_42', title: 'preference', snippet: '喜欢简洁风格' },
    { type: '事件', sourceKind: 'event', sourceId: 'evt_99', title: 'message', snippet: '昨天的发布确认' },
    { type: '文档', doc: project.id, title: project.title, snippet: '整理摘要' },
  ]);
});

test('core writes compare the current snapshot and surface failed saves', async () => {
  const calls = [];
  const api = async (path,options) => {
    calls.push({path,options});
    return options ? {ok:true} : snapshot;
  };
  await assert.rejects(saveDocument(api,{...core,content:'过期'},'修改'),/已更新/);
  assert.equal(calls.length,1);
  await saveDocument(api,core,'修改');
  assert.deepEqual(calls.at(-1),{
    path:'/api/memory/core',options:{method:'PUT',body:JSON.stringify({content:'修改',reason:'web ui edit'})},
  });
  await assert.rejects(saveDocument(async()=>snapshot,core,'修改'),/保存失败/);
});

test('project saves require their own revision and never send inbox or loading placeholders', async () => {
  const calls = [];
  const api = async (path,options)=>calls.push([path,options.method,JSON.parse(options.body)]);
  await assert.rejects(saveDocument(api,inbox,'ignored'),/只读/);
  await assert.rejects(saveDocument(api,project,'ignored'),/版本/);
  await saveDocument(api,{...project,revision:'work-rev'},'正文');
  assert.deepEqual(calls,[['/api/workstreams/writing','PATCH',{revision:'work-rev',content:'正文'}]]);
});

// The document controller uses just these DOM surfaces. Keep the race tests independent of a browser installation.
function setup(t,api) {
  const nodes = new Map();
  const get = id => {
    if (!nodes.has(id)) nodes.set(id,{
      classList:{ toggle() {} }, setAttribute() {}, focus() {}, value:'', hidden:false,
    });
    return nodes.get(id);
  };
  globalThis.document = {getElementById:get};
  globalThis.window = {addEventListener(){}};
  globalThis.confirm = () => true;
  t.after(()=>{ delete globalThis.document; delete globalThis.window; delete globalThis.confirm; });
  const docs = initDocuments({api,workBody:w=>w.rawContent,showToast(){},refresh:()=>docs.update(snapshot,names)});
  return {docs,get};
}

test('switching notes keeps the draft and cancelling after an external update shows the new original', async t => {
  const {docs,get} = setup(t);
  await docs.update(snapshot,names);
  get('mem-edit').onclick();
  get('mem-editor').value='未保存的草稿';
  get('mem-editor').oninput();
  assert.ok(docs.dirty());
  docs.openDocument('inbox');
  assert.ok(get('mem-edit').hidden);
  docs.openDocument('core');
  assert.equal(get('mem-editor').value,'未保存的草稿');
  await docs.update({...snapshot,core:'后台最新内容'},names);
  assert.equal(get('mem-editor').value,'未保存的草稿');
  assert.ok(get('mem-save').disabled);
  get('mem-cancel').onclick();
  assert.match(get('mem-reading').innerHTML,/后台最新内容/);
  assert.equal(docs.dirty(),false);
});

test('a late project response cannot replace a different selected document', async t => {
  let resolve;
  const wait = new Promise(done=>{resolve=done;});
  const {docs,get} = setup(t,()=>wait);
  await docs.update(snapshot,names);
  docs.openDocument(project.id);
  assert.ok(get('mem-edit').hidden);
  docs.openDocument('inbox');
  resolve({detail:{workstream:{rawContent:'迟到的项目正文',revision:'old'}}});
  await wait;
  assert.equal(get('mem-title').textContent,'灵感草稿箱');
  assert.match(get('mem-reading').innerHTML,/只读/);
  assert.ok(get('mem-edit').hidden);
});

test('save errors keep the editor open and blank or missing documents have explicit empty states', async t => {
  const {docs,get} = setup(t,async()=>{ throw Error('服务暂不可用'); });
  await docs.update(snapshot,names);
  get('mem-edit').onclick();
  get('mem-editor').value='未保存';
  get('mem-editor').oninput();
  await get('mem-save').onclick();
  assert.match(get('mem-status').textContent,/服务暂不可用/);
  assert.equal(get('mem-editor').hidden,false);
  assert.equal(get('mem-save').disabled,false);
  get('mem-cancel').onclick();
  docs.openDocument(project.id);
  await docs.update({...snapshot,core:'  ',projects:[]},names);
  assert.match(get('mem-reading').innerHTML,/暂无内容/);
  assert.equal(get('mem-title').textContent,core.title);
});
