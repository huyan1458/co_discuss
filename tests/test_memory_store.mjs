import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { memory_store } from '../runner/memory_store.mjs';
import { owner_documents } from '../runner/discussion_launch.mjs';

function fixture(t) {
  mkdirSync('.test-tmp',{recursive:true});
  const home = mkdtempSync('.test-tmp/memory-');
  t.after(() => rmSync(home,{recursive:true,force:true}));
  return home;
}

test('host memory before first strategy, CAS, source, multiline, query, renewal and removal',async t => {
  const home = fixture(t);
  const run = (operation, input) => owner_documents(home,{action:'memory',operation,...input});
  const {revision} = await run('view');
  await assert.rejects(run('append',{text:'x'}),{http_status:400});
  const source = {room_id:'r',message_id:42};
  let result = await run('append',{revision,text:'one\n中文\n',source});
  const {id,expires_at} = result.items[0];
  assert.ok(expires_at);
  assert.deepEqual(result.items[0],{id,expires_at,source,text:'one\n中文\n'});
  await assert.rejects(run('delete',{revision,id}),{http_status:409});
  assert.equal((await run('view',{query:'ne\n中'})).items.length,1);
  result = await run('edit',{expected_hash:result.revision,id,text:'next',expires_at:'2000-01-01'});
  assert.deepEqual(result.expired_ids,[id]);
  const date = new Date();
  date.setMinutes(date.getMinutes()-date.getTimezoneOffset());
  result = await run('renew',{revision:result.revision,id,expires_at:date.toISOString().slice(0,10)});
  assert.deepEqual(result.resident_ids,[id]);
  assert.deepEqual((await run('delete',{revision:result.revision,id})).items,[]);
  assert.equal((await owner_documents(home)).documents.version,0);
});

test('MOSS migrates once, splits sections losslessly, shares no window and bounds injection',t => {
  const home = fixture(t);
  const old = join(home,'MEMORY.md');
  const body = '## first\r\n'+'界'.repeat(1500)+'\n## second\nok';
  writeFileSync(old,body);
  const snapshot = memory_store(home,'main',{},home);
  assert.equal(snapshot.items.map(row=>row.text).join(''),body);
  assert.equal(snapshot.items.length,2);
  assert.equal(snapshot.migrated,true);
  assert.equal(snapshot.on_demand_ids.length,1);
  assert.ok(Buffer.byteLength(snapshot.resident_text)<=4096);
  assert.equal(readFileSync(join(home,'memories/moss_main.jsonl.legacy'),'utf8'),body);
  assert.equal(readFileSync(old,'utf8'),body);
  assert.equal(memory_store(home,'private').items.length,0);
  const group = memory_store(home,'chat:1');
  memory_store(home,'chat:1',{action:'append',revision:group.revision,text:'group'});
  assert.equal(memory_store(home,'chat:2').items.length,0);
  assert.equal(memory_store(home,'main').revision,snapshot.revision);
});

test('host migration keeps source file and does not resurrect deleted rows',t => {
  const home = fixture(t);
  const path = join(home,'strategies.json');
  const old = JSON.stringify({host_experience:{documents:{memory:'One〔至 2099-01-01〕'}}});
  writeFileSync(path,old);
  const {items,revision} = memory_store(home,'host');
  assert.equal(items[0].text,'One');
  memory_store(home,'host',{action:'delete',id:items[0].id,revision});
  assert.equal(memory_store(home,'host').items.length,0);
  assert.equal(readFileSync(path,'utf8'),old);
});

test('two processes with the same hash cannot both replace the file',async t => {
  const home = fixture(t);
  const {revision} = memory_store(home,'host');
  // Both contenders may observe the dead owner before either claims the lock.
  const {stdout} = await promisify(execFile)(process.execPath,['-p','process.pid']);
  writeFileSync(join(home,'memories','host.jsonl.lock'),stdout.trim());
  const code = "import {memory_store} from './runner/memory_store.mjs';" +
    "try {memory_store(process.argv[1],'host',{action:'append',revision:process.argv[2],text:'one'});console.log(200)}" +
    "catch(error){ console.log(error.http_status) }";
  const run = async () => (await promisify(execFile)(process.execPath,['--input-type=module','-e',code,home,revision])).stdout.trim();
  assert.deepEqual((await Promise.all([run(),run()])).sort(),['200','409']);
  assert.equal(memory_store(home,'host').items.length,1);
});

test('short MOSS legacy file remains one record and an existing store ignores subsequent project changes',t => {
  const home = fixture(t);
  const path = join(home,'MEMORY.md');
  const text = '## First\r\ntext\r\n## Second\r\n';
  writeFileSync(path,text);
  const original = memory_store(home,'private',{},home);
  assert.equal(original.items.length,1);
  assert.equal(original.items[0].text,text);
  assert.equal(original.items[0].expires_at,undefined);
  writeFileSync(path,'unrelated');
  assert.deepEqual(memory_store(home,'private',{},home),original);
});

test('memory lock left by an exited process heals before read and write without taking a live lock',async t => {
  const home = fixture(t);
  const {stdout} = await promisify(execFile)(process.execPath,['-p','process.pid']);
  const path = join(home,'memories','moss_main.jsonl.lock');
  mkdirSync(join(home,'memories'));
  writeFileSync(path,stdout.trim());
  const {revision} = memory_store(home,'main');
  writeFileSync(path,stdout.trim());
  const saved = memory_store(home,'main',{action:'append',revision,text:'recovered'});
  assert.equal(saved.text,'recovered');
  writeFileSync(path,String(process.pid));
  assert.throws(() => memory_store(home,'main',{action:'append',revision:saved.revision,text:'blocked'}),{http_status:409});
  assert.equal(readFileSync(path,'utf8'),String(process.pid));
});

test('main memory group and tier filters, expiry independence and priority within 4096 bytes',t => {
  const home = fixture(t);
  const view = input => memory_store(home,'main',input);
  let s = view();
  const add = (group,text,expires_at) => s = view({action:'append',group,text,expires_at,revision:s.revision});
  add('paused','x'.repeat(4000));
  add('todos','check');
  add('focus','project');
  add('rules','rule');
  add(undefined,'pref');
  add('todos','overdue','2001-01-01');
  assert.equal(s.limit,4096);
  assert.ok(s.resident_bytes <= 4096);
  assert.equal(Buffer.byteLength(s.resident_text),s.resident_bytes);
  assert.match(s.resident_text,/paused × 1.*codiscuss memory view/);
  assert.deepEqual(s.resident_ids,[4,3,2,1].map(i=>s.items[i].id));
  assert.deepEqual(s.on_demand_ids,[s.items[0].id]);
  assert.deepEqual(s.expired_ids,[s.items[5].id]);
  assert.equal(view({tier:'short'}).items.length,4);
  assert.equal(view({group:'todos'}).items.length,2);
  assert.equal(s.items[4].group,'preferences');
  assert.equal(s.items[2].tier,'short');
  assert.equal(s.items[2].expires_at,undefined);
  assert.throws(()=>add('other','invalid'),{http_status:400});
  assert.throws(()=>view({tier:'bad'}),{http_status:400});
  for (const scope of ['private','chat:1','host']) {
    assert.equal(memory_store(home,scope).limit,1024);
    assert.throws(()=>memory_store(home,scope,{group:'rules'}),{http_status:400});
  }
});

test('NOW migration preserves original SHA256, backs up and imports once even with existing main memory',async t => {
  const {createHash} = await import('node:crypto');
  const {resolve} = await import('node:path');
  const home = fixture(t), workspace = resolve(home,'workspace');
  writeFileSync(join(home,'local-settings.json'),JSON.stringify({workspace}));
  const view = input => memory_store(home,'main',input);
  view({action:'append',text:'existing',revision:view().revision});
  mkdirSync(join(workspace,'steward'),{recursive:true});
  const file = join(workspace,'steward','NOW.md');
  writeFileSync(file,'# NOW\n## 正在抓的事\n- First\n  second\n## 随手记与杂事\n- [ ] task\n- [ ]\n## 先放下的事\n- （暂无；略）\n- later\n## 参谋规矩\n- rule');
  const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
  const before = hash(file);
  let s = view();
  assert.deepEqual(s.items.map(row=>row.group),['preferences','focus','todos','paused','rules']);
  assert.equal(s.items[1].text,'First\n  second');
  assert.equal(s.items[2].text,'task');
  assert.equal(view().revision,s.revision);
  for (const {id} of s.items) s = view({action:'delete',id,revision:s.revision});
  assert.deepEqual(view().items,[]);
  assert.equal(hash(file),before);
  assert.equal(hash(join(home,'memories','NOW.md.legacy')),before);
});

test('NOW migration skips blank template combinations but retains partially filled and literal tasks', async t => {
  const {resolve} = await import('node:path');
  const home = fixture(t), workspace = resolve(home,'workspace');
  writeFileSync(join(home,'local-settings.json'),JSON.stringify({workspace}));
  mkdirSync(join(workspace,'steward'),{recursive:true});
  assert.equal(memory_store(home,'main').now_migrated,false);
  writeFileSync(join(workspace,'steward','NOW.md'),[
    '## 正在抓的事',
    '- <项目或主题>：<本周要推进到什么结果，初始化时按实际填写>',
    '- <项目或主题>: <…>',
    '- 发布：<待确认>',
    '## 随手记与杂事',
    '- [ ] <待办事项>（<截止日期或无截止>）',
    '- [ ] <待办事项> (<截止日期>)',
    '- [ ] 发送合同（<截止日期或无截止>）',
    '- [ ] 修复 <input> 键盘导航',
    '- [ ] <待办事项>（周五）',
    '- [ ] <https://example.org>',
    '- [ ] <占位>',
    '- （暂无事项）',
  ].join('\n'));
  const view = memory_store(home,'main');
  assert.equal(view.now_migrated,true);
  assert.deepEqual(view.items.map(row=>row.text),[
    '发布：<待确认>', '发送合同（<截止日期或无截止>）', '修复 <input> 键盘导航',
    '<待办事项>（周五）', '<https://example.org>',
  ]);
});
