import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { reading_task_access } from '../runner/discussion_launch.mjs';
import { member_runtime } from '../runner/free_runner.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { receive_reading, receive_reading_with_log, reading_cli, reading_count, reading_batch, reading_step_event, topic_result } from '../runner/reading.mjs';
import { DEFAULT_READING_DUTY_TEXT, READING_DIGEST_DUTY, revise_proactive_list, steward_proactive_tick } from '../runner/steward_proactive.mjs';
import { launch_settings } from '../runner/launch_settings.mjs';
import { steward_task_catalog, steward_task_skills } from '../runner/steward.mjs';
import { participant_tools } from '../runner/adapters/api.mjs';

const owner = { reading_enabled: true, steward: true };
const start = +new Date(2026,11,20,9,1);
const url = 'https://www.xiaohongshu.com/explore/0123456789abcdef01234567?xsec_token=secret';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'reading-'));
  t.after(() => rmSync(root,{recursive:true, force:true}));
  const home = join(root,'private');
  const cli = (...args) => reading_cli(home,args,owner,start);
  const send = (message_id,text=url,offset=0,extra={}) =>
    receive_reading(home,{message_id,account_id:'a',chat_id:'b',text,...extra},start+offset);
  const save = (version,markdown='body',extra={}) => cli('save','R1',version,
    JSON.stringify({title:'title',summary:'summary',markdown,status:'done',...extra}));
  return {home,cli,send,save};
}

test('replay, revised note and stale result across database reopen', t => {
  const {home,cli,send,save} = fixture(t);
  assert.equal(send('1',url+' 初读'),'');
  save(cli('claim','R1').version,'first');
  cli('retry','R1');
  const old = cli('claim','R1');
  send('2',url+' 只看成本');
  send('1',url+' 初读');
  send('2',url+' 只看成本');
  assert.equal(reading_count(home),1);
  const next = cli('claim','R1');
  assert.equal(next.summary,'summary');
  assert.deepEqual(next.comments,['初读','只看成本']);
  save(next.version,'cost '+url);
  assert.throws(()=>save(old.version,'stale'));
  assert.equal(readFileSync(join(home+'-workspace','reading','notes','R1.md'),'utf8'),'cost');
  assert.equal(cli('search','cost')[0].id,'R1');
  assert.equal(cli('view','R1').markdown,'cost');
  assert.doesNotMatch(JSON.stringify(cli('view','R1')), /secret|https:/);
});

test('only one recent share, no quote and no unrelated conversation', t => {
  const {send,cli} = fixture(t);
  send(1);
  assert.equal(send(2,'a',15000),'');
  assert.equal(send(3,'b',15001),null);
  assert.equal(send(4,'c',12000,{quoted:[{id:'3'}]}),null);
  assert.equal(send(5,'d',11000,{chat_id:'other'}),null);
  send(6,'https://x.com/a/status/12',1000);
  assert.ok(send(7,'e',11000));
  assert.deepEqual(cli('view','R1').comments,['a']);
  assert.deepEqual(cli('view','R2').comments,[]);
  assert.ok(send(8,'',0,{reading_card:true}));
});

test('timeout backs off twice and login fails immediately', t => {
  const {send,home,cli,save} = fixture(t);
  send(1);
  let now = start;
  for(let i=1;i<=3;i++){
    const item = reading_cli(home,['claim','R1'],owner,now);
    const result = reading_cli(home,['save','R1',item.version,'{"status":"timeout"}'],owner,now);
    assert.equal(result.status,i===3?'failed':'pending');
    assert.deepEqual(reading_cli(home,['pending'],owner,now),[]);
    if(i<3) assert.ok(result.next_retry_at>now);
    now=result.next_retry_at;
  }
  cli('retry','R1');
  assert.equal(save(cli('claim','R1').version,'',{status:'login'}).status,'failed');
});

test('no empty wake, one Sunday digest across two polls, no repeat after report',async t=>{
  const {home,send,cli,save}=fixture(t);
  const calls=[];
  const reading_duty = {
    id: READING_DIGEST_DUTY, title: '阅读晨报', text: DEFAULT_READING_DUTY_TEXT,
    created_at: new Date(2026, 11, 1).toISOString(), schedule: { at: '09:00' },
    deliver: 'channel', channel: 'onebot', when: 'reading_due',
  };
  const tick=()=>steward_proactive_tick(home,{room:'m'},{duties:[reading_duty],enabled:false},
    {now:new Date(start),send:async(_,batch)=>{calls.push(batch);return {message:{id:1}};},skip:async()=>{}});
  await tick();
  assert.equal(calls.length,0);
  send(1);
  // Without a configured duty, nothing ever auto-fires or resurrects.
  await steward_proactive_tick(home,{room:'m'},{duties:[],enabled:false},
    {now:new Date(start),send:async(_,batch)=>{calls.push(batch);return {message:{id:1}};},skip:async()=>{}});
  assert.equal(calls.length,0);
  await tick(); await tick();
  assert.equal(calls.length,1);
  assert.equal(calls[0].duty.id,READING_DIGEST_DUTY);
  assert.equal(calls[0].duty.text,DEFAULT_READING_DUTY_TEXT);
  assert.equal(calls[0].duty.channel,'onebot');
  assert.match(calls[0].duty.text,/^\/reading-digest\b/);
  save(cli('claim','R1').version);
  cli('reported','R1');
  assert.equal(cli('batch'),null);
  const sunday = new Date(2026,11,27,9,1);
  assert.deepEqual(reading_batch(home,sunday).review,['R1']);
  cli('dismiss','R1');
  assert.equal(reading_batch(home,sunday),null);
  cli('review','R1');
  send(2,'https://x.com/a/status/42');
  assert.deepEqual(reading_batch(home,sunday),{pending:['R2'],review:['R1'],fresh:[]});
});

test('reading-digest duty is ordinary, removable forever, migrated once, and preloaded by slash command', async t => {
  const { home, send } = fixture(t);
  let duties = revise_proactive_list({ duties: [] }, 'duties', 'add', {
    title: '自定义阅读', schedule: { at: '10:30' }, deliver: 'channel', channel: 'onebot',
    when: 'reading_due', text: '/reading-digest\n\n自定义晨报',
  }).map(item => ({ ...item, created_at: new Date(2026, 11, 1).toISOString() }));
  const duty_id = duties[0].id;
  assert.equal(duties[0].title, '自定义阅读');
  assert.equal(duties[0].channel, 'onebot');
  assert.equal(duties[0].when, 'reading_due');
  const calls = [];
  const tickAt = (hour, minute) => steward_proactive_tick(home, { room: 'm' }, { duties, enabled: false },
    { now: new Date(2026, 11, 20, hour, minute), send: async (_, batch) => { calls.push(batch); return { message: { id: calls.length } }; }, skip: async () => {} });
  // Empty batch never wakes even at the custom time.
  await tickAt(10, 31);
  assert.equal(calls.length, 0);
  send(1);
  await tickAt(10, 31);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].duty.id, duty_id);
  // Toggling off suppresses the scheduled run even with pending items.
  duties = revise_proactive_list({ duties }, 'duties', 'toggle', { id: duty_id, enabled: false });
  await tickAt(10, 32);
  assert.equal(calls.length, 1);
  // Removing removes permanently (never resurrects).
  duties = revise_proactive_list({ duties }, 'duties', 'remove', { id: duty_id });
  assert.deepEqual(duties, []);
  await tickAt(9, 1);
  assert.equal(calls.length, 1);
  // One-time migration seeds an ordinary duty when reading.sqlite3 has items and never re-adds after deletion.
  writeFileSync(join(home, 'launch-settings.json'), JSON.stringify({ participants: {}, steward: { adapter: 'codex_cli', proactive: { enabled: false, duties: [] } } }));
  const migrated = launch_settings(home);
  assert.equal(migrated.steward.proactive.reading_duty_migrated, true);
  assert.equal(migrated.steward.proactive.duties.length, 1);
  assert.equal(migrated.steward.proactive.duties[0].id, READING_DIGEST_DUTY);
  writeFileSync(join(home, 'launch-settings.json'), JSON.stringify({
    ...migrated, steward: { ...migrated.steward, proactive: { ...migrated.steward.proactive, duties: [] } },
  }));
  assert.deepEqual(launch_settings(home).steward.proactive.duties, []);
  // Scheduled report prefix still auto-preloads the referenced slash skill with zero duty-ID special cases.
  const catalog = steward_task_catalog({ steward_skills: ['reading-digest'], project: process.cwd() }, 'main', '');
  assert.ok(catalog.some(item => item.id === 'reading-digest'));
  const preloaded = steward_task_skills({ steward_skills: ['reading-digest'], project: process.cwd() }, ['定时汇报：' + DEFAULT_READING_DUTY_TEXT], catalog);
  assert.ok(preloaded.some(path => path.endsWith('reading-digest\\SKILL.md') || path.endsWith('reading-digest/SKILL.md')));
});

test('only granted contexts can search, room hosts are read-only',t=>{
  const {home,send}=fixture(t);
  send(1);
  const tools = ctx=>participant_tools({...ctx,role:'host',mode:'free'}).some(tool=>tool.name==='search_reading');
  assert.ok(tools(owner));
  for (const restriction of [{transport:'external'},{window:'group'},{service_room:true},{protection:{level:'conservative'}},{reading_enabled:false}]) {
    const access={...owner,...restriction};
    assert.throws(()=>reading_cli(home,['search','test'],access));
    assert.ok(!tools(access));
  }
  assert.throws(()=>reading_cli(home,['retry','R1'],{reading_enabled:true}));
});

test('reading CLI refuses unregistered access files and unbound calls', async t => {
  const { home, send } = fixture(t);
  send(1);
  const file = join(home, 'fake.json');
  writeFileSync(file, JSON.stringify({ ...owner, token:'fixture', execution_id:1, room:'unknown',
    member:'Test', site:'http://127.0.0.1' }));
  const env = { ...process.env, DISCUSS_SERVICE_HOME:home };
  delete env.DISCUSS_ACCESS_FILE;
  for (const args of [['--access-file',file], []]) {
    await assert.rejects(promisify(execFile)(process.execPath,
      ['runner/codiscuss.mjs','reading','view','R1',...args], { env }), error =>
      error.code === 1 && !error.stdout && /无权|not authorized|not allowed|cannot|permission/i.test(error.stderr));
  }
});

test('registered seat and execution determine reading access independently of submitted flags', async t => {
  const {home,send} = fixture(t);
  send(1);
  const seat = { name:'Test', role:'host', status:'active', access:'runner' };
  const run = { member:'Test', status:'started', lease_until:Date.now()/1000+600 };
  const guest = {phase:'inactive'};
  const server = createServer((req,res) => {
    const data = req.url.endsWith('/guest') ? guest : req.url.endsWith('/executions/7') ? run : { free:{ members:[seat] } };
    res.end(JSON.stringify(data));
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => server.close());
  const site = 'http://127.0.0.1:' + server.address().port;
  const access = { site, room:'fixture', member:'Test', token:'m'.repeat(32), execution_id:7, ...owner };
  const path = join(home,'fixture.json');
  const config = { site, room:access.room, token:'r'.repeat(32), members:{ Test:{ token:access.token } },
    participants:{ Test:{ adapter:'codex' } }, data_directory:home };
  writeFileSync(join(home,'rooms.json'), JSON.stringify({configs:[path]}));
  writeFileSync(path,JSON.stringify(config));
  const base = join(member_runtime({directory:home},'Test'),'free-7');
  const file = base+'.access.json';
  writeFileSync(file,JSON.stringify(access));
  writeFileSync(base+'.task.json',JSON.stringify({execution_id:7,member:'Test',role:'host'}));
  const check = () => reading_task_access(home,file,access);
  assert.deepEqual(await check(),{reading_enabled:true});
  await assert.rejects(reading_task_access(home,file,{...access,token:'wrong'}));
  await assert.rejects(reading_task_access(home,path,access));
  seat.role='member';
  await assert.rejects(check());
  seat.role='host';
  run.restricted_origin=true;
  await assert.rejects(check());
  run.restricted_origin=false;
  Object.assign(guest,{phase:'active',mode:'conservative'});
  await assert.rejects(check());
  guest.phase='inactive';
  writeFileSync(path,JSON.stringify({...config,steward_private:true}));
  assert.deepEqual(await check(),{reading_enabled:true,window:'private'});
  writeFileSync(path,JSON.stringify({...config,steward:true}));
  assert.deepEqual(await check(),owner);
  for (const flags of [{service_room:true},{moss_window:{channel:'onebot'}}]) {
    writeFileSync(path,JSON.stringify({...config,...flags}));
    await assert.rejects(check());
  }
});

test('reader separates login, cooldown and dependency failures from network timeouts', () => {
  const error = new Error('reader failed');
  assert.deepEqual(topic_result(null,'{"ok":false,"error":"unavailable"}',''),{status:'failed'});
  for (const message of ['所选会话没有登录凭据','NoAccountError','凭据失效']) {
    assert.equal(topic_result(error,JSON.stringify({ok:false,error:message}),'').status,'login');
  }
  for (const message of ['风控冷却','安全验证','captcha','ModuleNotFoundError','cooldown']) {
    const failed = topic_result(error,'',message);
    assert.equal(failed.status,'failed');
    assert.ok(failed.reason);
  }
  const ssrf = topic_result(error,'','拒绝访问解析到内网或保留地址的主机：xhslink.com');
  assert.equal(ssrf.status,'failed');
  assert.match(ssrf.reason, /内网或保留地址|private or reserved/i);
  assert.doesNotMatch(ssrf.reason, /xhslink\.com/);
  assert.equal(topic_result(error,'','request timed out').status,'timeout');
  assert.deepEqual(topic_result(null,'{"ok":true,"text":"登录教程","url":"private"}',''),{ok:true,text:'登录教程'});
});

test('resolved short link joins canonical entry',t=>{
  const {home,send,cli,save}=fixture(t);
  send(1,'https://xhslink.com/a/xyz');
  send(2,url);
  const result=save(cli('claim','R1').version,'note',{post_id:'0123456789abcdef01234567'});
  assert.equal(result.id,'R2');
  assert.equal(reading_count(home),1);
});

test('note markdown keeps clean public links while stripping token and short links', t => {
  const { send, cli, save } = fixture(t);
  send(1, 'https://github.com/org/repo');
  const claimed = cli('claim', 'R1');
  save(claimed.version, '参考 https://github.com/org/repo 短链 https://xhslink.com/a/xyz 私链 ' + url);
  const md = cli('view', 'R1').markdown;
  assert.match(md, /https:\/\/github\.com\/org\/repo/);
  assert.doesNotMatch(md, /xhslink\.com|xsec_token|secret/);
});

test('silent ingest and execution steps emit human-readable MOSS private log events', t => {
  const { home } = fixture(t);
  const first = receive_reading_with_log(home, { account_id: 'a', chat_id: 'c', message_id: '10', text: url + ' 好帖' });
  assert.equal(first.receipt, '');
  assert.equal(first.events.length, 2);
  assert.equal(first.events[0].role, 'user');
  assert.match(first.events[1].text, /R1.*好帖/);
  const note = receive_reading_with_log(home, { account_id: 'a', chat_id: 'c', message_id: '11', text: '记录一下' });
  assert.equal(note.receipt, '');
  assert.equal(note.events[0].role, 'user');
  assert.match(note.events[1].text, /R1.*记录一下/);
  const bad = receive_reading_with_log(home, { account_id: 'a', chat_id: 'c', message_id: '12', text: '', reading_card: true });
  assert.ok(bad.receipt);
  assert.match(bad.events[0].text, /没拿到帖子链接|missing post link/i);
  const claimEvent = reading_step_event('claim', { id: 'R1', version: 2, attempts: 1 });
  assert.match(claimEvent.text, /R1.*(第 1 次|attempt 1)/i);
  const doneEvent = reading_step_event('save', { id: 'R1', version: 3, status: 'done', title: '测试', summary: '结论' });
  assert.match(doneEvent.text, /((R1.*读完了)|(Finished reading R1)).*notes\/R1\.md/);
  const failEvent = reading_step_event('save', { id: 'R1', version: 3, status: 'failed', summary: '登录失效' });
  assert.match(failEvent.text, /R1.*(待补料|needs follow-up).*登录失效/);
});
