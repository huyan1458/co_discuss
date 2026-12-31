import test from 'node:test';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { memory_store } from '../runner/memory_store.mjs';
import { owner_documents } from '../runner/discussion_launch.mjs';
import { register_room } from '../runner/discussion_service.mjs';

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

test('main memory prioritizes pinned entries, filters independently of expiry and never truncates',t => {
  const home = fixture(t);
  const view = input => memory_store(home,'main',input);
  let s = view();
  const add = (pinned,text,expires_at) => s = view({action:'append',pinned,text,expires_at,revision:s.revision});
  add(false,'界'.repeat(1340));
  add(undefined,'check');
  add(true,'project');
  add(true,'rule');
  add(true,'overdue','2001-01-01');
  assert.equal(s.limit,4096);
  assert.ok(s.resident_bytes <= 4096);
  assert.equal(Buffer.byteLength(s.resident_text),s.resident_bytes);
  assert.match(s.resident_text,/codiscuss memory view/);
  assert.ok(!s.resident_text.includes('界'));
  assert.deepEqual(s.resident_ids,[2,3,1].map(i=>s.items[i].id));
  assert.deepEqual(s.on_demand_ids,[s.items[0].id]);
  assert.deepEqual(s.expired_ids,[s.items[4].id]);
  assert.equal(view({pinned:false}).items.length,2);
  assert.equal(view({pinned:true}).items.length,3);
  assert.equal(s.items[1].pinned,false);
  assert.throws(()=>add('false','invalid'),{http_status:400});
  for (const scope of ['private','chat:1','host']) {
    assert.equal(memory_store(home,scope).limit,1024);
    assert.throws(()=>memory_store(home,scope,{pinned:true}),{http_status:400});
  }
});

test('legacy main records retain source, text and expiry and normalize on the next write',t => {
  const home = fixture(t);
  const view = input => memory_store(home,'main',input);
  view();
  const file = join(home,'memories','moss_main.jsonl');
  const source = {room_id:'r',message_id:1};
  const raw = ['preferences','rules','focus','todos','paused',undefined,'custom'].map((group,i) =>
    JSON.stringify({id:'m'+i,text:'中文\n'+i,group,tier:'short',source,expires_at:'2099-01-01'})).join('\n');
  writeFileSync(file,raw);
  const s = view();
  assert.deepEqual(s.items.map(row=>row.pinned),[true,true,true,false,false,true,false]);
  assert.equal(readFileSync(file,'utf8'),raw);
  assert.throws(()=>memory_store(home,'main',{action:'delete',id:'m2',revision:s.revision},undefined,undefined,true),{http_status:403});
  const changed = view({action:'edit',id:'m3',pinned:true,revision:s.revision});
  assert.deepEqual(changed.items[3],{id:'m3',pinned:true,text:'中文\n3',source,expires_at:'2099-01-01'});
  assert.doesNotMatch(readFileSync(file,'utf8'),/"(group|tier)":/);
  assert.throws(()=>view({action:'delete',id:'m3',revision:s.revision}),{http_status:409});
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
  assert.deepEqual(s.items.map(row=>row.pinned),[false,true,false,false,false,true]);
  assert.equal(s.items[1].text,'First\n  second');
  assert.equal(s.items[2].text,'task');
  assert.equal(view().revision,s.revision);
  for (const {id} of s.items) s = view({action:'delete',id,revision:s.revision});
  assert.deepEqual(view().items,[]);
  assert.equal(hash(file),before);
  assert.equal(hash(join(home,'memories','NOW.md.legacy')),before);
});

test('NOW migration preserves template-like entries and literal tasks', async t => {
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
    '<项目或主题>：<本周要推进到什么结果，初始化时按实际填写>', '<项目或主题>: <…>',
    '发布：<待确认>', '<待办事项>（<截止日期或无截止>）', '<待办事项> (<截止日期>)', '发送合同（<截止日期或无截止>）', '修复 <input> 键盘导航',
    '<待办事项>（周五）', '<https://example.org>', '<占位>', '（暂无事项）',
  ]);
});

test('codiscuss memory CLI supports --pinned/--detail/--details, rejects conflicts and retired flags', async t => {
  const home = resolve(fixture(t));
  const workspace = join(home, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/rooms/r1') {
      res.end(JSON.stringify({
        id: 'r1',
        archived: false,
        free: {
          members: [{ name: 'MOSS', execution: { id: 1, status: 'started' } }],
          requests: [{ id: 1, execution_id: 1, message_id: 1, status: 'delivering' }],
        },
      }));
      return;
    }
    if (req.url === '/api/rooms/r1/messages/1') {
      res.end(JSON.stringify({ id: 1, author: '用户', text: 'remember', source: 'web', withdrawn: '', texts: {} }));
      return;
    }
    if (req.url === '/api/rooms/r1/executions/1') {
      res.end(JSON.stringify({
        id: 1,
        member: 'MOSS',
        lease_until: Date.now() / 1000 + 300,
        read_lower_window: false,
        restricted_group_report: false,
        paused_at: null,
      }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const port = server.address().port;
  const site = `http://127.0.0.1:${port}`;
  writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ port, workspace }));
  writeFileSync(join(home, 'launch-settings.json'), JSON.stringify({
    steward: { room_id: 'r1' },
  }));
  const config_path = join(home, 'room-r1.json');
  writeFileSync(config_path, JSON.stringify({
    site,
    room: 'r1',
    mode: 'free',
    cwd: workspace,
    token: 't'.repeat(32),
    participants: {},
    steward: true,
    members: { MOSS: { adapter: 'codex_cli', token: 'tok-moss' } },
  }));
  register_room(home, config_path);
  const access_path = join(home, 'access.json');
  writeFileSync(access_path, JSON.stringify({
    site,
    room: 'r1',
    member: 'MOSS',
    token: 'tok-moss',
    execution_id: 1,
  }));

  const exec = promisify(execFile);
  const run_cli = async (...args) => {
    try {
      const { stdout, stderr } = await exec(process.execPath, ['runner/codiscuss.mjs', 'memory', ...args], {
        env: { ...process.env, DISCUSS_SERVICE_HOME: home, DISCUSS_ACCESS_FILE: access_path },
        windowsHide: true,
        encoding: 'utf8',
      });
      return { status: 0, stdout, stderr };
    } catch (error) {
      return { status: typeof error.code === 'number' ? error.code : 1, stdout: error.stdout || '', stderr: error.stderr || error.message };
    }
  };
  const ok_json = async (...args) => {
    const res = await run_cli(...args);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    return JSON.parse(res.stdout);
  };

  // Help mentions new flags and drops old ones.
  const help = await run_cli('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--pinned \| --detail/);
  assert.match(help.stdout, /--parent ID\|none/);
  assert.doesNotMatch(help.stdout, /--group|--tier/);

  // Initial empty view, append --pinned, append default (unpinned).
  let state = await ok_json('view');
  assert.equal(state.items.length, 0);
  state = await ok_json('append', '--pinned', '--text', 'top rule', '--revision', state.revision);
  assert.equal(state.items[0].pinned, true);
  state = await ok_json('append', '--text', 'detail note', '--revision', state.revision);
  assert.equal(state.items[1].pinned, false);

  // Filter with --pinned and --details.
  assert.deepEqual((await ok_json('view', '--pinned')).items.map(r => r.text), ['top rule']);
  assert.deepEqual((await ok_json('view', '--details')).items.map(r => r.text), ['detail note']);
  assert.equal((await ok_json('view')).items.length, 2);

  // Replace without pin flag preserves pinned state; replace --detail unpins.
  const pinned_id = state.items[0].id;
  state = await ok_json('replace', '--id', pinned_id, '--text', 'top rule v2', '--revision', state.revision);
  assert.equal(state.items.find(r => r.id === pinned_id).pinned, true);

  // CLI --parent attaches detail to pinned direction, then --parent none detaches.
  const detail_id = state.items[1].id;
  state = await ok_json('replace', '--id', detail_id, '--parent', pinned_id, '--revision', state.revision);
  assert.equal(state.items.find(r => r.id === detail_id).parent_id, pinned_id);
  assert.ok(state.resident_text.includes(`[memory:${detail_id} @${pinned_id}] detail note`));
  assert.equal(state.resident_bytes, Buffer.byteLength(state.resident_text));
  state = await ok_json('replace', '--id', detail_id, '--parent', 'none', '--revision', state.revision);
  assert.equal('parent_id' in state.items.find(r => r.id === detail_id), false);

  // Attach via append --parent and detach with --parent "".
  state = await ok_json('append', '--parent', pinned_id, '--text', 'child via append', '--revision', state.revision);
  const child_id = state.items.find(r => r.text === 'child via append').id;
  assert.equal(state.items.find(r => r.id === child_id).parent_id, pinned_id);
  state = await ok_json('replace', '--id', child_id, '--parent', '', '--revision', state.revision);
  assert.equal('parent_id' in state.items.find(r => r.id === child_id), false);

  state = await ok_json('replace', '--id', pinned_id, '--detail', '--text', 'now detail', '--revision', state.revision);
  assert.equal(state.items.find(r => r.id === pinned_id).pinned, false);

  // Conflicting flags exit non-zero.
  const conflict1 = await run_cli('append', '--pinned', '--detail', '--text', 'x', '--revision', state.revision);
  assert.notEqual(conflict1.status, 0);
  assert.match(conflict1.stderr, /--pinned.*--detail/);
  const conflict2 = await run_cli('view', '--pinned', '--details');
  assert.notEqual(conflict2.status, 0);
  assert.match(conflict2.stderr, /--pinned.*--detail/);

  // Retired flags are rejected as unknown options.
  assert.notEqual((await run_cli('view', '--group', 'todos')).status, 0);
  assert.notEqual((await run_cli('view', '--tier', 'long')).status, 0);
});

test('main memory single-level parent_id invariants, orphan cleanup, resident bytes and relay gate', t => {
  const home = fixture(t);
  const run = (input = {}, detail_only = false) => memory_store(home, 'main', input, undefined, undefined, detail_only);

  let s = run();
  s = run({ action: 'append', pinned: true, text: 'direction A', revision: s.revision });
  const dir_a = s.items[0].id;
  s = run({ action: 'append', pinned: true, text: 'direction B', revision: s.revision });
  const dir_b = s.items[1].id;

  // 1) Attach detail to direction succeeds and updates resident_text & resident_bytes.
  s = run({ action: 'append', pinned: false, parent_id: dir_a, text: 'detail under A', revision: s.revision });
  const child = s.items.find(r => r.text === 'detail under A');
  assert.equal(child.parent_id, dir_a);
  assert.ok(s.resident_text.includes(`[memory:${child.id} @${dir_a}] detail under A`));
  assert.equal(s.resident_bytes, Buffer.byteLength(s.resident_text));

  // 2) Invalid parent_id targets return 400 (non-existent, unpinned, self, pinned child).
  assert.throws(() => run({ action: 'append', text: 'bad1', parent_id: 'mdeadbeef', revision: s.revision }), { http_status: 400, code: 'invalid_memory' });
  assert.throws(() => run({ action: 'append', text: 'bad2', parent_id: child.id, revision: s.revision }), { http_status: 400, code: 'invalid_memory' });
  assert.throws(() => run({ action: 'edit', id: child.id, parent_id: child.id, revision: s.revision }), { http_status: 400, code: 'invalid_memory' });
  assert.throws(() => run({ action: 'append', pinned: true, text: 'bad3', parent_id: dir_a, revision: s.revision }), { http_status: 400, code: 'invalid_memory' });
  assert.throws(() => memory_store(home, 'host', { action: 'append', text: 'x', parent_id: dir_a, revision: memory_store(home, 'host').revision }), { http_status: 400, code: 'invalid_memory' });

  // 3) Private relay may attach detail to existing pinned direction, still 403 on pinned direction mutations.
  s = run({ action: 'edit', id: child.id, parent_id: dir_b, revision: s.revision }, true);
  assert.equal(s.items.find(r => r.id === child.id).parent_id, dir_b);
  assert.throws(() => run({ action: 'edit', id: dir_b, text: 'hacked', revision: s.revision }, true), { http_status: 403 });
  assert.throws(() => run({ action: 'delete', id: dir_b, revision: s.revision }, true), { http_status: 403 });
  assert.throws(() => run({ action: 'edit', id: child.id, pinned: true, revision: s.revision }, true), { http_status: 403 });

  // 4) Pinning a detail automatically clears its parent_id.
  s = run({ action: 'edit', id: child.id, pinned: true, revision: s.revision });
  const promoted = s.items.find(r => r.id === child.id);
  assert.equal(promoted.pinned, true);
  assert.equal('parent_id' in promoted, false);

  // 5) Deleting or unpinning a parent direction clears children's parent_id.
  s = run({ action: 'append', parent_id: dir_a, text: 'child of A', revision: s.revision });
  s = run({ action: 'append', parent_id: dir_b, text: 'child of B', revision: s.revision });
  const c_a = s.items.find(r => r.text === 'child of A').id;
  const c_b = s.items.find(r => r.text === 'child of B').id;
  s = run({ action: 'delete', id: dir_a, revision: s.revision });
  assert.equal('parent_id' in s.items.find(r => r.id === c_a), false);
  s = run({ action: 'edit', id: dir_b, pinned: false, revision: s.revision });
  assert.equal('parent_id' in s.items.find(r => r.id === c_b), false);

  // 6) Reading a legacy file with dangling/non-pinned/self parent_id strips it cleanly without error,
  //    and writing an unrelated row persists the cleanup on disk (N2).
  const file = join(home, 'memories', 'moss_main.jsonl');
  writeFileSync(file, [
    JSON.stringify({ id: 'm100', text: 'pinned', pinned: true }),
    JSON.stringify({ id: 'm200', text: 'dangling', pinned: false, parent_id: 'm999' }),
    JSON.stringify({ id: 'm201', text: 'to detail', pinned: false, parent_id: 'm200' }),
    JSON.stringify({ id: 'm202', text: 'self ref', pinned: false, parent_id: 'm202' }),
  ].join('\n') + '\n');
  const loaded = run();
  assert.equal('parent_id' in loaded.items.find(r => r.id === 'm200'), false);
  assert.equal('parent_id' in loaded.items.find(r => r.id === 'm201'), false);
  assert.equal('parent_id' in loaded.items.find(r => r.id === 'm202'), false);
  const after_write = run({ action: 'append', text: 'unrelated', revision: loaded.revision });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /"parent_id":/);

  // 7) Expired parent directions cannot accept new links, are stripped from view & resident_text,
  //    and cleaned from disk on write (N3).
  writeFileSync(file, [
    JSON.stringify({ id: 'm300', text: 'expired dir', pinned: true, expires_at: '2020-01-01' }),
    JSON.stringify({ id: 'm301', text: 'child of expired', pinned: false, parent_id: 'm300' }),
    JSON.stringify({ id: 'm302', text: 'active dir', pinned: true }),
  ].join('\n') + '\n');
  const exp_view = run();
  assert.equal('parent_id' in exp_view.items.find(r => r.id === 'm301'), false);
  assert.doesNotMatch(exp_view.resident_text, /@m300/);
  assert.equal(exp_view.resident_bytes, Buffer.byteLength(exp_view.resident_text));
  assert.throws(() => run({ action: 'append', text: 'link expired', parent_id: 'm300', revision: exp_view.revision }), { http_status: 400, code: 'invalid_memory' });
  run({ action: 'append', text: 'keep clean', parent_id: 'm302', revision: exp_view.revision });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /"parent_id":"m300"/);
  assert.match(readFileSync(file, 'utf8'), /"parent_id":"m302"/);
  assert.ok(after_write.items.length >= 1);
});

test('non-main host view explicitly rejects parent_id with 400 (N4)', async t => {
  const { steward_task_memory } = await import('../runner/discussion_launch.mjs');
  const { register_room } = await import('../runner/discussion_service.mjs');
  const home = resolve(fixture(t));
  const workspace = join(home, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/rooms/rhost') {
      res.end(JSON.stringify({
        id: 'rhost',
        host: 'HostAI',
        archived: false,
        free: {
          members: [{ name: 'HostAI', role: 'host', status: 'active', execution: { id: 7, status: 'started' } }],
          requests: [{ id: 1, execution_id: 7, message_id: 1, status: 'delivering' }],
        },
      }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const port = server.address().port;
  const site = `http://127.0.0.1:${port}`;
  writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ port, workspace }));
  const config_path = join(home, 'room-rhost.json');
  writeFileSync(config_path, JSON.stringify({
    site,
    room: 'rhost',
    mode: 'free',
    cwd: workspace,
    token: 't'.repeat(32),
    participants: {},
    members: { HostAI: { adapter: 'codex_cli', token: 'tok-host' } },
  }));
  register_room(home, config_path);
  const access_path = join(home, 'host-access.json');
  writeFileSync(access_path, JSON.stringify({
    site,
    room: 'rhost',
    member: 'HostAI',
    token: 'tok-host',
    execution_id: 7,
  }));
  const prev = process.env.DISCUSS_ACCESS_FILE;
  process.env.DISCUSS_ACCESS_FILE = access_path;
  t.after(() => {
    if (prev === undefined) delete process.env.DISCUSS_ACCESS_FILE;
    else process.env.DISCUSS_ACCESS_FILE = prev;
  });
  await assert.rejects(
    steward_task_memory(home, access_path, 'view', { parent_id: 'm100' }),
    { http_status: 400, code: 'invalid_memory' },
  );
  // Normal host view without parent_id still succeeds.
  const ok = await steward_task_memory(home, access_path, 'view', {});
  assert.ok(Array.isArray(ok.items));
});
