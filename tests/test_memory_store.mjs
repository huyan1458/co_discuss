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
  assert.match(help.stdout, /--kind work\|rule\|none/);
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

  // CLI --kind set / filter / clear.
  state = await ok_json('replace', '--id', child_id, '--kind', 'rule', '--revision', state.revision);
  assert.equal(state.items.find(r => r.id === child_id).kind, 'rule');
  assert.deepEqual((await ok_json('view', '--kind', 'rule')).items.map(r => r.id), [child_id]);
  assert.ok((await ok_json('view', '--kind', 'work')).items.every(r => r.id !== child_id));
  state = await ok_json('replace', '--id', child_id, '--kind', 'none', '--revision', state.revision);
  assert.equal('kind' in state.items.find(r => r.id === child_id), false);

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

test('main memory kind and decoupled pinned/parent_id invariants, cleanup, bytes and relay gate', t => {
  const home = fixture(t);
  const run = (input = {}, detail_only = false) => memory_store(home, 'main', input, undefined, undefined, detail_only);

  let s = run();
  // Unmarked legacy items stay without kind on disk and show under kind:'work' filter.
  s = run({ action: 'append', pinned: false, text: 'work A', revision: s.revision });
  const dir_a = s.items[0].id;
  assert.equal('kind' in s.items[0], false);
  s = run({ action: 'append', pinned: true, kind: 'work', text: 'work B', revision: s.revision });
  const dir_b = s.items[1].id;
  s = run({ action: 'append', pinned: true, kind: 'rule', text: 'rule R', revision: s.revision });
  const rule_r = s.items.find(r => r.text === 'rule R').id;

  // Invalid kind or non-main kind returns 400.
  assert.throws(() => run({ action: 'append', kind: 'invalid', text: 'bad', revision: s.revision }), { http_status: 400, code: 'invalid_memory' });
  assert.throws(() => memory_store(home, 'host', { action: 'append', kind: 'work', text: 'x', revision: memory_store(home, 'host').revision }), { http_status: 400, code: 'invalid_memory' });
  assert.throws(() => memory_store(home, 'host', { action: 'append', text: 'x', parent_id: dir_a, revision: memory_store(home, 'host').revision }), { http_status: 400, code: 'invalid_memory' });

  // 1) Attach pinned child to unpinned parent: allowed, @parent_id emitted and resident_bytes exact.
  s = run({ action: 'append', pinned: true, parent_id: dir_a, text: 'pinned child under unpinned A', revision: s.revision });
  const child = s.items.find(r => r.text === 'pinned child under unpinned A');
  assert.equal(child.pinned, true);
  assert.equal(child.parent_id, dir_a);
  assert.ok(s.resident_text.includes(`[memory:${child.id} @${dir_a}] pinned child under unpinned A`));
  assert.equal(s.resident_bytes, Buffer.byteLength(s.resident_text));

  // 2) Single-level & rule invariants (400).
  assert.throws(() => run({ action: 'append', text: 'bad1', parent_id: 'mdeadbeef', revision: s.revision }), { http_status: 400, code: 'invalid_memory' });
  assert.throws(() => run({ action: 'append', text: 'bad2', parent_id: child.id, revision: s.revision }), { http_status: 400, code: 'invalid_memory' });
  assert.throws(() => run({ action: 'append', text: 'bad3', parent_id: rule_r, revision: s.revision }), { http_status: 400, code: 'invalid_memory' });
  assert.throws(() => run({ action: 'append', kind: 'rule', parent_id: dir_a, text: 'bad4', revision: s.revision }), { http_status: 400, code: 'invalid_memory' });
  assert.throws(() => run({ action: 'edit', id: child.id, parent_id: child.id, revision: s.revision }), { http_status: 400, code: 'invalid_memory' });
  // Cannot attach a parent that already has children under another parent (prevents 2 levels).
  assert.throws(() => run({ action: 'edit', id: dir_a, parent_id: dir_b, revision: s.revision }), { http_status: 400, code: 'invalid_memory' });

  // 3) Toggling pinned on child or parent PRESERVES parent_id.
  s = run({ action: 'edit', id: child.id, pinned: false, revision: s.revision });
  assert.equal(s.items.find(r => r.id === child.id).parent_id, dir_a);
  s = run({ action: 'edit', id: dir_a, pinned: true, revision: s.revision });
  assert.equal(s.items.find(r => r.id === child.id).parent_id, dir_a);
  s = run({ action: 'edit', id: dir_a, pinned: false, revision: s.revision });
  assert.equal(s.items.find(r => r.id === child.id).parent_id, dir_a);

  // 4) Private relay may change kind/parent_id on unpinned items, still 403 on pinned items.
  s = run({ action: 'edit', id: child.id, parent_id: dir_b, revision: s.revision }, true);
  assert.equal(s.items.find(r => r.id === child.id).parent_id, dir_b);
  assert.throws(() => run({ action: 'edit', id: dir_b, kind: 'rule', revision: s.revision }, true), { http_status: 403 });
  assert.throws(() => run({ action: 'edit', id: dir_b, text: 'hacked', revision: s.revision }, true), { http_status: 403 });
  assert.throws(() => run({ action: 'delete', id: dir_b, revision: s.revision }, true), { http_status: 403 });
  assert.throws(() => run({ action: 'edit', id: child.id, pinned: true, revision: s.revision }, true), { http_status: 403 });

  // 5) Moving an item to 'rule' clears BOTH its own parent_id and children's parent_id.
  s = run({ action: 'append', parent_id: dir_a, text: 'sub of A', revision: s.revision });
  const sub_a = s.items.find(r => r.text === 'sub of A').id;
  s = run({ action: 'edit', id: child.id, kind: 'rule', revision: s.revision });
  assert.equal('parent_id' in s.items.find(r => r.id === child.id), false);
  s = run({ action: 'edit', id: dir_a, kind: 'rule', revision: s.revision });
  assert.equal('parent_id' in s.items.find(r => r.id === sub_a), false);

  // 6) Deleting a parent clears children's parent_id.
  s = run({ action: 'append', parent_id: dir_b, text: 'sub of B', revision: s.revision });
  const sub_b = s.items.find(r => r.text === 'sub of B').id;
  s = run({ action: 'delete', id: dir_b, revision: s.revision });
  assert.equal('parent_id' in s.items.find(r => r.id === sub_b), false);

  // 7) Filter by kind ('work' includes untagged legacy items, 'rule' only rules).
  assert.ok(run({ kind: 'work' }).items.every(r => r.kind !== 'rule'));
  assert.ok(run({ kind: 'rule' }).items.every(r => r.kind === 'rule'));
  assert.ok(run({ kind: 'rule' }).items.some(r => r.id === dir_a));

  // 8) Reading a legacy file with dangling/rule/self/expired parent_id strips it in snapshot and on write.
  const file = join(home, 'memories', 'moss_main.jsonl');
  writeFileSync(file, [
    JSON.stringify({ id: 'm100', text: 'expired work', pinned: false, expires_at: '2020-01-01' }),
    JSON.stringify({ id: 'm101', text: 'rule item', pinned: true, kind: 'rule' }),
    JSON.stringify({ id: 'm102', text: 'active work', pinned: false }),
    JSON.stringify({ id: 'm200', text: 'dangling', pinned: false, parent_id: 'm999' }),
    JSON.stringify({ id: 'm201', text: 'to expired', pinned: false, parent_id: 'm100' }),
    JSON.stringify({ id: 'm202', text: 'to rule', pinned: false, parent_id: 'm101' }),
    JSON.stringify({ id: 'm203', text: 'self ref', pinned: false, parent_id: 'm203' }),
    JSON.stringify({ id: 'm204', text: 'valid child', pinned: true, parent_id: 'm102' }),
  ].join('\n') + '\n');
  const loaded = run();
  for (const id of ['m200', 'm201', 'm202', 'm203']) {
    assert.equal('parent_id' in loaded.items.find(r => r.id === id), false);
  }
  assert.equal(loaded.items.find(r => r.id === 'm204').parent_id, 'm102');
  assert.doesNotMatch(loaded.resident_text, /@m100|@m101|@m999|@m203/);
  assert.ok(loaded.resident_text.includes('[memory:m204 @m102] valid child'));
  assert.equal(loaded.resident_bytes, Buffer.byteLength(loaded.resident_text));
  assert.throws(() => run({ action: 'append', text: 'link expired', parent_id: 'm100', revision: loaded.revision }), { http_status: 400, code: 'invalid_memory' });
  run({ action: 'append', text: 'unrelated', revision: loaded.revision });
  const disk = readFileSync(file, 'utf8');
  assert.doesNotMatch(disk, /"parent_id":"(m999|m100|m101|m203)"/);
  assert.match(disk, /"parent_id":"m102"/);

  // 9) Private relay (detail_only) cannot indirectly strip a pinned child's parent_id
  //    by moving its unpinned parent to 'rule', deleting it, or expiring it (Blocker #1).
  writeFileSync(file, [
    JSON.stringify({ id: 'm400', text: 'unpinned parent', pinned: false }),
    JSON.stringify({ id: 'm401', text: 'pinned child', pinned: true, parent_id: 'm400' }),
    JSON.stringify({ id: 'm402', text: 'other unpinned', pinned: false }),
  ].join('\n') + '\n');
  const guard_view = run();
  const guard_rev = guard_view.revision;
  assert.throws(() => run({ action: 'edit', id: 'm400', kind: 'rule', revision: guard_rev }, true), { http_status: 403, code: 'owner_required' });
  assert.throws(() => run({ action: 'delete', id: 'm400', revision: guard_rev }, true), { http_status: 403, code: 'owner_required' });
  assert.throws(() => run({ action: 'edit', id: 'm400', expires_at: '2020-01-01', revision: guard_rev }, true), { http_status: 403, code: 'owner_required' });
  assert.equal(run().revision, guard_rev);
  assert.equal(run().items.find(r => r.id === 'm401').parent_id, 'm400');
  // Normal unpinned relay edit (linking unpinned item to existing parent) still succeeds.
  const relay_ok = run({ action: 'edit', id: 'm402', parent_id: 'm400', revision: guard_rev }, true);
  assert.equal(relay_ok.items.find(r => r.id === 'm402').parent_id, 'm400');

  // 10) Renewing an already-expired parent does NOT resurrect detached children, and
  //     a parent with ONLY expired children may attach to another top-level work item (#2).
  writeFileSync(file, [
    JSON.stringify({ id: 'm500', text: 'expired parent', pinned: false, expires_at: '2020-01-01' }),
    JSON.stringify({ id: 'm501', text: 'old child', pinned: false, parent_id: 'm500' }),
    JSON.stringify({ id: 'm502', text: 'parent with expired child only', pinned: false }),
    JSON.stringify({ id: 'm503', text: 'expired child', pinned: false, parent_id: 'm502', expires_at: '2020-01-01' }),
    JSON.stringify({ id: 'm504', text: 'new top parent', pinned: false }),
  ].join('\n') + '\n');
  const renew_before = run();
  const renewed = run({ action: 'renew', id: 'm500', expires_at: '2099-01-01', revision: renew_before.revision });
  assert.equal('parent_id' in renewed.items.find(r => r.id === 'm501'), false);
  const reparented = run({ action: 'edit', id: 'm502', parent_id: 'm504', revision: renewed.revision });
  assert.equal(reparented.items.find(r => r.id === 'm502').parent_id, 'm504');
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
  await assert.rejects(
    steward_task_memory(home, access_path, 'view', { kind: 'work' }),
    { http_status: 400, code: 'invalid_memory' },
  );
  // Normal host view without parent_id/kind still succeeds.
  const ok = await steward_task_memory(home, access_path, 'view', {});
  assert.ok(Array.isArray(ok.items));
});

test('steward and steward_private share moss_main.jsonl with lossless idempotent legacy merge and group isolation', async t => {
  const { createHash } = await import('node:crypto');
  const { existsSync } = await import('node:fs');
  const { steward_command } = await import('../runner/discussion_launch.mjs');
  const home = resolve(fixture(t));
  const workspace = join(home, 'workspace');
  const priv_cwd = join(home, 'private-ws');
  const group_cwd = join(home, 'group-ws');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(priv_cwd, { recursive: true });
  mkdirSync(group_cwd, { recursive: true });
  const dir = join(home, 'memories');
  mkdirSync(dir, { recursive: true });

  // 1) Empty moss_private.jsonl does not touch moss_main.jsonl or create .legacy.
  const main_path = join(dir, 'moss_main.jsonl');
  const priv_path = join(dir, 'moss_private.jsonl');
  writeFileSync(main_path, JSON.stringify({ id: 'm1', text: 'main pinned', pinned: true }) + '\n');
  writeFileSync(priv_path, '');
  const main_before = readFileSync(main_path, 'utf8');
  const after_empty = memory_store(home, 'main');
  assert.equal(after_empty.items.length, 1);
  assert.equal(readFileSync(main_path, 'utf8'), main_before);
  assert.equal(existsSync(priv_path + '.legacy'), false);
  assert.equal(existsSync(join(dir, 'moss_private.merged')), false);

  // 2) Non-empty legacy moss_private.jsonl merges once losslessly with .legacy backup and pinned: false.
  const priv_raw = [
    JSON.stringify({ id: 'm1', text: 'duplicate id ignored' }),
    JSON.stringify({ id: 'm2', text: 'legacy private note', pinned: true, expires_at: '2099-01-01' }),
    JSON.stringify({ id: 'm3', text: 'legacy private rule', kind: 'rule' }),
  ].join('\n') + '\n';
  writeFileSync(priv_path, priv_raw);
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const merged = memory_store(home, 'main');
  assert.deepEqual(merged.items.map(r => r.id), ['m1', 'm2', 'm3']);
  assert.equal(merged.items.find(r => r.id === 'm1').text, 'main pinned');
  assert.equal(merged.items.find(r => r.id === 'm1').pinned, true);
  assert.equal(merged.items.find(r => r.id === 'm2').text, 'legacy private note');
  assert.equal(merged.items.find(r => r.id === 'm2').pinned, false);
  assert.equal(merged.items.find(r => r.id === 'm2').expires_at, '2099-01-01');
  assert.equal(merged.items.find(r => r.id === 'm3').pinned, false);
  assert.equal(merged.items.find(r => r.id === 'm3').kind, 'rule');
  assert.equal(sha(readFileSync(priv_path + '.legacy')), sha(Buffer.from(priv_raw, 'utf8')));
  assert.equal(existsSync(join(dir, 'moss_private.merged')), true);

  // Idempotent: deleting a merged entry does NOT resurrect it on subsequent reads.
  const after_del = memory_store(home, 'main', { action: 'delete', id: 'm2', revision: merged.revision });
  assert.deepEqual(memory_store(home, 'main').items.map(r => r.id), ['m1', 'm3']);
  assert.equal(after_del.revision, memory_store(home, 'main').revision);

  // 3) steward-memory window 'main' and 'private' share the same store and support kind/parent_id.
  writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ workspace }));
  writeFileSync(join(home, 'launch-settings.json'), JSON.stringify({
    steward: { room_id: 'r-main', private: { room_id: 'r-priv', cwd: priv_cwd } },
  }));
  const priv_view = await steward_command(home, 'steward-memory', { window: 'private', action: 'view' });
  assert.deepEqual(priv_view.items.map(r => r.id), ['m1', 'm3']);
  const added = await steward_command(home, 'steward-memory', {
    window: 'private',
    action: 'append',
    kind: 'work',
    parent_id: 'm1',
    text: 'from private linked to m1',
    revision: priv_view.revision,
  });
  const main_view = await steward_command(home, 'steward-memory', { window: 'main', action: 'view' });
  assert.equal(main_view.revision, added.revision);
  const child = main_view.items.find(r => r.text === 'from private linked to m1');
  assert.equal(child.kind, 'work');
  assert.equal(child.parent_id, 'm1');

  // 4) Group window remains completely isolated.
  const grp = memory_store(home, 'onebot:group-999', {}, group_cwd);
  const grp_added = memory_store(home, 'onebot:group-999', { action: 'append', text: 'group only', revision: grp.revision }, group_cwd);
  assert.deepEqual(grp_added.items.map(r => r.text), ['group only']);
  assert.ok(memory_store(home, 'main').items.every(r => r.text !== 'group only'));
});

test('first migration always uses main cwd regardless of open order, and merge_private is deterministic and validates backups', async t => {
  const { existsSync, unlinkSync } = await import('node:fs');
  const { steward_command } = await import('../runner/discussion_launch.mjs');

  // Both opening orders: private-first and main-first.
  for (const first_window of ['private', 'main']) {
    const home = resolve(fixture(t));
    const ws = join(home, 'ws');
    const main_cwd = join(ws, 'steward');
    const priv_cwd = join(ws, 'steward-private');
    mkdirSync(main_cwd, { recursive: true });
    mkdirSync(priv_cwd, { recursive: true });
    writeFileSync(join(main_cwd, 'MEMORY.md'), 'main legacy rule');
    writeFileSync(join(priv_cwd, 'MEMORY.md'), 'private legacy note');
    writeFileSync(join(home, 'local-settings.json'), JSON.stringify({ workspace: ws }));
    writeFileSync(join(home, 'launch-settings.json'), JSON.stringify({
      steward: { room_id: 'r-main', private: { room_id: 'r-priv' } },
    }));
    const first = await steward_command(home, 'steward-memory', { window: first_window, action: 'view' });
    const main_item = first.items.find(r => r.text === 'main legacy rule');
    const priv_item = first.items.find(r => r.text === 'private legacy note');
    assert.ok(main_item, `${first_window}: main MEMORY.md missing`);
    assert.ok(priv_item, `${first_window}: private MEMORY.md missing`);
    assert.equal(main_item.pinned, true);
    assert.equal(priv_item.pinned, false);
    assert.equal(existsSync(join(home, 'memories', 'moss_private.md.legacy')), true);
    assert.equal(existsSync(join(home, 'memories', 'moss_private.merged')), true);
  }

  // Deterministic IDs for rows without id (crash before .merged marker) + private internal dedupe + backup mismatch guard.
  const home = resolve(fixture(t));
  const dir = join(home, 'memories');
  mkdirSync(dir, { recursive: true });
  const priv_path = join(dir, 'moss_private.jsonl');
  const raw = [
    JSON.stringify({ text: 'no id row' }),
    JSON.stringify({ id: 'mdup', text: 'first dup' }),
    JSON.stringify({ id: 'mdup', text: 'second dup ignored' }),
  ].join('\n') + '\n';
  writeFileSync(priv_path, raw);
  const first_merge = memory_store(home, 'main');
  assert.equal(first_merge.items.length, 2);
  assert.equal(first_merge.items.find(r => r.id === 'mdup').text, 'first dup');
  // Simulate crash after moss_main.jsonl rename but before moss_private.merged exists.
  unlinkSync(join(dir, 'moss_private.merged'));
  const retry_merge = memory_store(home, 'main');
  assert.equal(retry_merge.items.length, 2);
  assert.deepEqual(retry_merge.items.map(r => r.id), first_merge.items.map(r => r.id));

  // Mismatched existing .legacy backup refuses merge, preserves source and does not write .merged marker.
  const home2 = resolve(fixture(t));
  const dir2 = join(home2, 'memories');
  mkdirSync(dir2, { recursive: true });
  writeFileSync(join(dir2, 'moss_private.jsonl'), JSON.stringify({ id: 'm1', text: 'new source' }) + '\n');
  writeFileSync(join(dir2, 'moss_private.jsonl.legacy'), JSON.stringify({ id: 'm1', text: 'different backup' }) + '\n');
  assert.throws(() => memory_store(home2, 'main'), { http_status: 409, code: 'memory_conflict' });
  assert.equal(existsSync(join(dir2, 'moss_private.merged')), false);
  assert.match(readFileSync(join(dir2, 'moss_private.jsonl'), 'utf8'), /new source/);
});
