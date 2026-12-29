'use strict';
const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');
const {handler} = require('../family-usage');
const fs=require('node:fs');

test('双组按登录身份分流，拒绝组别错配和伪造身份',async t=>{
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'usage-'));
  const socket=process.platform==='win32'?'\\\\.\\pipe\\usage-'+crypto.randomUUID():dir+'/usage.sock';
  process.env.CREDENTIALS_DIRECTORY=dir;
  process.env.FAMILY_PANEL_SOCKET=socket;
  t.after(()=>{
    delete process.env.FAMILY_PANEL_SOCKET;
    delete process.env.CREDENTIALS_DIRECTORY;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const list=id=>Array.from({length:5},(_,i)=>({id:id+i,name:'member'+(id+i)}));
  fs.writeFileSync(dir+'/family-roster',JSON.stringify({family01:list(2),family02:list(7)}));
  fs.writeFileSync(dir+'/family-channel-02','two');
  const user={id:7,group:'family02',role:1,status:1};
  const auth=await listen(t,(req,res)=>{
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({success:true,data:req.url.endsWith('sessions')?[{current:true}]:user}));
  });
  const seen=[];
  const receive=target=>(req,res)=>{
    seen.push([target,req.headers['x-family-member'],req.headers['x-goog-api-key']]);
    res.writeHead(403);res.end();
  };
  const a=await listen(t,receive('a'));
  const b=http.createServer(receive('b'));
  await new Promise(resolve=>b.listen(socket,resolve));
  t.after(()=>b.close());
  const port=await listen(t,handler(auth,a,'one'));
  const call=(suffix='')=>fetch('http://127.0.0.1:'+port+'/family/api/usage'+suffix,
    {headers:{Authorization:'Bearer member','X-Family-Member':'6','X-Family-Group':'family01'}});
  assert.equal((await call('?group=family01')).status,400);
  assert.equal((await call()).status,403);
  user.group='family01';
  assert.equal((await call()).status,403);
  user.id=3;
  assert.equal((await call()).status,403);
  assert.deepEqual(seen,[['b','7','two'],['a','3','one']]);
});

async function listen(t,callback) {
  const server = http.createServer(callback);
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => {server.close(); server.closeAllConnections()});
  return server.address().port;
}

test('统计代理隔离身份、参数、返回字段及错误', async t => {
  const received = [];
  const auth = await listen(t,(req,res) => {
    const data = req.url.endsWith('/sessions') ? [{current:true}] : {id:4,status:1};
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({success:true,data}));
  });
  let status = 200;
  const usage = await listen(t,(req,res) => {
    received.push(req);
    const totals = {requests:2,not_sent:0,open_requests:0,interrupted:0,attempts:2,retries:0,
      continuations:0,reported:1,unknown:1,pending:0,input_tokens:7,output_tokens:5,
      partial:1,partial_tokens:325178,
      cached_tokens:2,thinking_tokens:1,total_tokens:12,tokens_complete:false,account:'private-value'};
    res.writeHead(status,{'content-type':'application/json',location:'/other'});
    const quota = {window:{start_ms:5,reset_ms:99,source:'pacific_midnight_estimate'},
      pools:{'gemini-4-neon':{personal:totals,incomplete:false,
        reference:{requests:50,tokens:15000000,source:'community',enforcement:'advisory'},
        estimated_remaining:{requests:48,tokens:99,account:'private-value'},
        daily_cooldown:{until_ms:75,scope:'pool',dimension:'request',source:'upstream_retry',reason:'private-value'}}}};
    for (const name of ['gemini-helium','gemini-4-carbon']) {
      quota.pools[name]={personal:totals,incomplete:false,reference:null,estimated_remaining:null,daily_cooldown:null};
    }
    res.end(JSON.stringify({binding:1,shared:true,start_ms:1,end_ms:10,totals,quota,
      health:{state:'expired',internal:'private-value'},
      models:[{model:'flash',...totals}],by_binding:[],secret:'private-value'}));
  });
  const port = await listen(t,handler(auth,usage,'internal'));
  const base = 'http://127.0.0.1:'+port+'/family/api/usage';
  const headers = {Authorization:'Bearer valid','X-Family-Member':'22','X-Goog-Api-Key':'fake',cookie:'secret'};
  assert.equal((await fetch(base)).status,401);
  assert.equal((await fetch(base,{method:'POST',headers})).status,405);
  for (const q of ['?member=2','?start_ms=1&start_ms=2','?start_ms=-1','?end_ms=0']) {
    assert.equal((await fetch(base+q,{headers})).status,400);
  }
  assert.equal(received.length,0);
  const r = await fetch(base+'?start_ms=1&end_ms=10',{headers});
  assert.equal(r.status,200);
  assert.match(r.headers.get('cache-control'),/no-store/);
  const body = await r.json();
  assert.equal(body.models[0].total_tokens,12);
  assert.deepEqual(body.health,{state:'expired',cooldowns:{}});
  assert.equal(body.totals.partial,1);
  assert.equal(body.quota.pools['gemini-helium'].estimated_remaining,null);
  assert.equal(body.quota.pools['gemini-4-carbon'].personal.total_tokens,12);
  assert.equal(body.quota.pools['gemini-4-neon'].personal.partial_tokens,325178);
  assert.equal(body.quota.pools['gemini-4-neon'].estimated_remaining.requests,48);
  assert.equal(body.quota.pools['gemini-4-neon'].daily_cooldown.until_ms,75);
  assert.ok(!JSON.stringify(body).includes('private-value'));
  assert.equal(received[0].url,'/api/family/me/usage?start_ms=1&end_ms=10');
  const sent = received[0].headers;
  assert.equal(sent['x-family-member'],'4');
  assert.equal(sent['x-goog-api-key'],'internal');
  assert.equal(sent.authorization,undefined);
  assert.equal(sent.cookie,undefined);
  for (status of [403,500,302,401]) {
    const result = await fetch(base,{headers});
    assert.equal(result.status,status===403 ? 403 : 503);
    assert.ok(!(await result.text()).includes('private-value'));
  }
  assert.equal(received.length,5);
});

test('双组不对称容量支持一号六人、二号五人',async t=>{
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'usage6-'));
  const socket=process.platform==='win32'?'\\\\.\\pipe\\usage6-'+crypto.randomUUID():dir+'/usage6.sock';
  process.env.CREDENTIALS_DIRECTORY=dir;
  process.env.FAMILY_PANEL_SOCKET=socket;
  t.after(()=>{
    delete process.env.FAMILY_PANEL_SOCKET;
    delete process.env.CREDENTIALS_DIRECTORY;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const list=(id,n)=>Array.from({length:n},(_,i)=>({id:id+i,name:'m'+(id+i)}));
  fs.writeFileSync(dir+'/family-roster',JSON.stringify({family01:list(2,6),family02:list(8,5)}));
  fs.writeFileSync(dir+'/family-channel-02','two');
  const user={id:7,group:'family01',role:1,status:1};
  const auth=await listen(t,(req,res)=>{
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({success:true,data:req.url.endsWith('sessions')?[{current:true}]:user}));
  });
  const seen=[];
  const receive=target=>(req,res)=>{
    seen.push([target,req.headers['x-family-member']]);
    res.writeHead(403);res.end();
  };
  const a=await listen(t,receive('a'));
  const b=http.createServer(receive('b'));
  await new Promise(resolve=>b.listen(socket,resolve));
  t.after(()=>b.close());
  const port=await listen(t,handler(auth,a,'one'));
  const res=await fetch('http://127.0.0.1:'+port+'/family/api/usage',{headers:{Authorization:'Bearer member'}});
  assert.equal(res.status,403);
  assert.deepEqual(seen,[['a','7']]);
});

test('family-roster 单源校验拒绝非法名单并联动 fail-closed', async t => {
  const {validateRoster, groupCapacity} = require('../family-roster');
  const {overview} = require('../family-device/index.js');
  const valid = (n1 = 6, n2 = 5) => ({
    family01: Array.from({length: n1}, (_, i) => ({id: 2 + i, name: 'a' + i})),
    family02: Array.from({length: n2}, (_, i) => ({id: 10 + i, name: 'b' + i})),
  });
  assert.equal(groupCapacity('family01', valid(6, 5)), 6);
  assert.equal(groupCapacity('family02', valid(6, 5)), 5);
  assert.equal(groupCapacity('family01', valid(7, 5)), 7);
  assert.equal(groupCapacity('family01', valid(8, 6)), 8);

  const dup = valid(5, 5);
  dup.family02[0].id = dup.family01[0].id;
  const badAdmin = valid(5, 5);
  badAdmin.family01[0].id = 1;
  const badName = valid(5, 5);
  badName.family02[0].name = '   ';
  for (const bad of [null, [], dup, badAdmin, badName, valid(9, 5), valid(4, 5)]) {
    assert.throws(() => validateRoster(bad));
  }

  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'roster-bad-'));
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\roster-' + crypto.randomUUID() : dir + '/roster.sock';
  process.env.CREDENTIALS_DIRECTORY = dir;
  process.env.FAMILY_PANEL_SOCKET = socket;
  t.after(() => {
    delete process.env.FAMILY_PANEL_SOCKET;
    delete process.env.CREDENTIALS_DIRECTORY;
    fs.rmSync(dir, {recursive: true, force: true});
  });
  fs.writeFileSync(dir + '/family-roster', JSON.stringify(dup));
  await assert.rejects(() => overview(1, AbortSignal.timeout(500), 'family01'), e => e.status === 403);

  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({success: true, data: req.url.endsWith('sessions') ? [{current: true}] : {id: 2, group: 'family01', role: 1, status: 1}}));
  });
  const port = await listen(t, handler(auth, 1, 'one'));
  const res = await fetch('http://127.0.0.1:' + port + '/family/api/usage', {headers: {Authorization: 'Bearer member'}});
  assert.equal(res.status, 503);
});

test('默认关闭，凭据缺失时单独返回 503', async t => {
  const {configure} = require('../family-usage');
  const saved = {...process.env};
  try {
    delete process.env.FAMILY_USAGE_PORT;
    const off = await listen(t,configure(1));
    process.env.FAMILY_USAGE_PORT = '18812';
    delete process.env.CREDENTIALS_DIRECTORY;
    const broken = await listen(t,configure(1));
    for (const [port,status] of [[off,404],[broken,503]]) {
      const response = await fetch('http://127.0.0.1:'+port+'/family/api/usage');
      assert.equal(response.status,status);
    }
  } finally {
    for (const name of ['FAMILY_USAGE_PORT','CREDENTIALS_DIRECTORY']) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

test('自助原号续期按组隔离、限流、校验格式且不泄露内部字段', async t => {
  const {cookiesHandler} = require('../family-usage');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'cookies-'));
  const socket = process.platform === 'win32' ? '\\\\.\\pipe\\cookies-' + crypto.randomUUID() : dir + '/cookies.sock';
  process.env.CREDENTIALS_DIRECTORY = dir;
  process.env.FAMILY_PANEL_SOCKET = socket;
  t.after(() => {
    delete process.env.FAMILY_PANEL_SOCKET;
    delete process.env.CREDENTIALS_DIRECTORY;
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const list = id => Array.from({length: 5}, (_, i) => ({id: id + i, name: 'm' + (id + i)}));
  fs.writeFileSync(dir + '/family-roster', JSON.stringify({family01: list(2), family02: list(7)}));
  fs.writeFileSync(dir + '/family-channel-02', 'two');
  fs.writeFileSync(dir + '/family-control', 'ctrl-one');
  fs.writeFileSync(dir + '/family-control-02', 'ctrl-two');

  const user = {id: 7, group: 'family02', role: 1, status: 1};
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({success: true, data: req.url.endsWith('sessions') ? [{current: true}] : user}));
  });

  const seen = [];
  let replyStatus = 200;
  let replyBody = {ok: true, cookie_count: 3, verified: true, verify_note: '已验证', health: {state: 'ok', cooldowns: {}}, secret: 'hidden'};
  const backend = target => (req, res) => {
    let raw = '';
    req.on('data', d => raw += d);
    req.on('end', () => {
      seen.push([target, req.url, req.headers['x-family-member'], req.headers['x-goog-api-key'], req.headers['x-family-control'], raw]);
      res.writeHead(replyStatus, {'content-type': 'application/json'});
      res.end(JSON.stringify(replyBody));
    });
  };
  const a = await listen(t, backend('a'));
  const b = http.createServer(backend('b'));
  await new Promise(resolve => b.listen(socket, resolve));
  t.after(() => b.close());

  const port = await listen(t, cookiesHandler(auth, a, 'one', {windowMs: 60000, maxAttempts: 3}));
  const url = 'http://127.0.0.1:' + port + '/family/api/cookies';
  const hdr = {'content-type': 'application/json', Authorization: 'Bearer member'};

  assert.equal((await fetch(url, {method: 'GET', headers: hdr})).status, 405);
  assert.equal((await fetch(url, {method: 'POST', headers: {Authorization: 'Bearer member'}})).status, 415);

  // Admin requires valid group & slot, then routes via control secret
  user.id = 1; user.role = 100; user.group = 'default';
  assert.equal((await fetch(url, {method: 'POST', headers: hdr, body: JSON.stringify({cookies: 'demo=fixture'})})).status, 400);
  assert.equal((await fetch(url, {method: 'POST', headers: hdr, body: JSON.stringify({group: 'family02', slot: 9, cookies: 'demo=fixture'})})).status, 400);
  const adminOk2 = await fetch(url, {method: 'POST', headers: hdr, body: JSON.stringify({group: 'family02', slot: 2, cookies: 'demo=fixture-admin'})});
  assert.equal(adminOk2.status, 200);
  assert.deepEqual(await adminOk2.json(), {ok: true, cookie_count: 3, verified: true, verify_note: '已验证', health: {state: 'ok', cooldowns: {}}});
  assert.equal(seen[0][0], 'b');
  assert.equal(seen[0][1], '/api/family/control/2/cookies');
  assert.equal(seen[0][4], 'ctrl-two');
  const adminOk1 = await fetch(url, {method: 'POST', headers: hdr, body: JSON.stringify({group: 'family01', slot: 3, cookies: 'demo=fixture-admin1'})});
  assert.equal(adminOk1.status, 200);
  assert.equal(seen[1][0], 'a');
  assert.equal(seen[1][1], '/api/family/control/3/cookies');
  assert.equal(seen[1][4], 'ctrl-one');
  seen.length = 0;

  // Cross-group blocked
  user.id = 7; user.role = 1; user.group = 'family01';
  assert.equal((await fetch(url, {method: 'POST', headers: hdr, body: JSON.stringify({cookies: 'demo=fixture'})})).status, 403);

  // Valid group 2 renewal -> goes to unix socket/pipe, strips secret
  user.id = 7; user.role = 1; user.group = 'family02';
  const ok = await fetch(url, {method: 'POST', headers: hdr, body: JSON.stringify({cookies: 'demo=fixture1'})});
  assert.equal(ok.status, 200);
  const okBody = await ok.json();
  assert.deepEqual(okBody, {ok: true, cookie_count: 3, verified: true, verify_note: '已验证', health: {state: 'ok', cooldowns: {}}});
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], 'b');
  assert.equal(seen[0][1], '/api/family/me/cookies');
  assert.equal(seen[0][2], '7');
  assert.equal(seen[0][3], 'two');

  // 403 detail passthrough
  replyStatus = 403;
  replyBody = {detail: '该 Cookies 与当前绑定的 Google 账号不一致'};
  const mismatch = await fetch(url, {method: 'POST', headers: hdr, body: JSON.stringify({cookies: 'demo=fixture2'})});
  assert.equal(mismatch.status, 403);
  assert.match((await mismatch.json()).error, /不一致/);

  // 500 -> generic 503
  replyStatus = 500;
  replyBody = {detail: 'internal-secret-error'};
  const err503 = await fetch(url, {method: 'POST', headers: hdr, body: JSON.stringify({cookies: 'demo=fixture3'})});
  assert.equal(err503.status, 503);
  assert.ok(!(await err503.text()).includes('internal-secret-error'));

  // 4th attempt within window -> 429 + Retry-After
  const limited = await fetch(url, {method: 'POST', headers: hdr, body: JSON.stringify({cookies: 'demo=fixture4'})});
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) >= 1);

  // Oversize body rejected with 413 for another member
  user.id = 3; user.group = 'family01';
  const big = await fetch(url, {method: 'POST', headers: hdr, body: JSON.stringify({cookies: 'x'.repeat(260 * 1024)})});
  assert.equal(big.status, 413);
});

test('拥挤感知白名单过滤异常字段，跨组匿名合并且单次或过期不告警', async t => {
  const {mergeCongestion} = require('../family-usage');
  const {congestion} = require('../family-device/index.js');
  const now = 1_800_000_000_000;

  const cleaned = congestion({
    window_min: 15,
    extra: 'secret',
    models: {
      'gemini-4-carbon': {overloaded: 1, succeeded: 2, last_overloaded_ms: now - 30_000, avg_wait_s: 120, member: 'private'},
      'evil-model': {overloaded: 9, succeeded: 0, last_overloaded_ms: now, avg_wait_s: 50},
      'gemini-4-neon': {overloaded: 0, succeeded: 1, last_overloaded_ms: now, avg_wait_s: 10},
      'gemini-3.8-flash': {overloaded: -1, succeeded: 0, last_overloaded_ms: now, avg_wait_s: 10},
    },
  });
  assert.deepEqual(cleaned, {
    window_min: 15,
    models: {
      'gemini-4-carbon': {overloaded: 1, succeeded: 2, last_overloaded_ms: now - 30_000, avg_wait_s: 120},
    },
  });

  const cache = new Map();
  // Single 503 stays suppressed
  assert.deepEqual(mergeCongestion(cache, 'family01', cleaned, now).models, {});
  // Adding 1 503 from family02 reaches threshold=2 with weighted avg_wait_s
  const f2 = congestion({
    window_min: 15,
    models: {
      'gemini-4-carbon': {overloaded: 1, succeeded: 0, last_overloaded_ms: now - 10_000, avg_wait_s: 200},
    },
  });
  const merged = mergeCongestion(cache, 'family02', f2, now);
  assert.deepEqual(merged, {
    window_min: 15,
    models: {
      'gemini-4-carbon': {overloaded: 2, succeeded: 2, last_overloaded_ms: now - 10_000, avg_wait_s: 160},
    },
  });
  // Stale (>10m) is suppressed
  assert.deepEqual(mergeCongestion(cache, null, null, now + 11 * 60_000).models, {});
});

test('续期中继扣除前置认证耗时并传递可信 budget_ms 给后端，忽略客户端伪造值', async t => {
  const {cookiesHandler} = require('../family-usage');
  const auth = await listen(t, (req, res) => {
    setTimeout(() => {
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({success: true, data: req.url.endsWith('sessions') ? [{current: true}] : {id: 2, status: 1}}));
    }, 320);
  });
  let receivedPayload = null;
  const backend = await listen(t, (req, res) => {
    let raw = '';
    req.on('data', d => raw += d);
    req.on('end', () => {
      receivedPayload = JSON.parse(raw);
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true, cookie_count: 1, verified: false, verify_note: '凭据已保存，待验证', health: {state: 'pending', cooldowns: {}}}));
    });
  });
  const port = await listen(t, cookiesHandler(auth, backend, 'one', {timeoutMs: 1500, windowMs: 60000, maxAttempts: 3}));
  const res = await fetch('http://127.0.0.1:' + port + '/family/api/cookies', {
    method: 'POST',
    headers: {'content-type': 'application/json', Authorization: 'Bearer member'},
    body: JSON.stringify({cookies: 'demo=fixture', budget_ms: 999999}),
  });
  assert.equal(res.status, 200);
  assert.ok(receivedPayload && Number.isInteger(receivedPayload.budget_ms), 'relay must forward integer budget_ms');
  assert.ok(receivedPayload.budget_ms >= 500 && receivedPayload.budget_ms < 1000,
    'expected budget_ms to reflect pre-step delay and reserve margin, got ' + receivedPayload.budget_ms);
  const body = await res.json();
  assert.equal(body.verified, false);
  assert.match(body.verify_note, /待验证/);
});

test('排队无回执估算字段白名单校验、缺省兼容与越界拒绝', async t => {
  const auth = await listen(t, (req, res) => {
    const data = req.url.endsWith('/sessions') ? [{current: true}] : {id: 4, status: 1};
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({success: true, data}));
  });
  let payload = null;
  const usage = await listen(t, (req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify(payload));
  });
  const port = await listen(t, handler(auth, usage, 'internal'));
  const base = 'http://127.0.0.1:' + port + '/family/api/usage';
  const headers = {Authorization: 'Bearer valid'};

  const makeRow = (extra = {}) => ({
    requests: 4, not_sent: 0, open_requests: 0, interrupted: 0, attempts: 4, retries: 0,
    continuations: 0, reported: 1, unknown: 3, pending: 0, input_tokens: 10, output_tokens: 5,
    partial: 1, partial_tokens: 100, cached_tokens: 0, thinking_tokens: 0, total_tokens: 15,
    tokens_complete: false, ...extra,
  });

  // Case 1: valid new fields pass through
  const row = makeRow({estimated_unknown: 2, estimated_unknown_tokens: 500});
  payload = {
    binding: 1, shared: false, start_ms: 1, end_ms: 10, totals: row,
    health: {state: 'ok', cooldowns: {}},
    quota: {
      window: {start_ms: 5, reset_ms: 99, source: 'pacific_midnight_estimate'},
      pools: {
        'gemini-4-carbon': {
          personal: row, incomplete: true, unreceipted: 2, pending: 1,
          estimated_unknown: 2, estimated_unknown_tokens: 500,
          reference: {requests: 50, tokens: 2000, source: 'community', enforcement: 'advisory'},
          estimated_remaining: {requests: 46, tokens: 1885, conservative_tokens: 1385},
          daily_cooldown: null,
        },
      },
    },
    models: [{model: 'gemini-4-carbon', ...row}],
    by_binding: [],
  };
  let r = await fetch(base, {headers});
  assert.equal(r.status, 200);
  let body = await r.json();
  assert.equal(body.totals.estimated_unknown, 2);
  assert.equal(body.totals.estimated_unknown_tokens, 500);
  assert.equal(body.quota.pools['gemini-4-carbon'].unreceipted, 2);
  assert.equal(body.quota.pools['gemini-4-carbon'].pending, 1);
  assert.equal(body.quota.pools['gemini-4-carbon'].estimated_unknown, 2);
  assert.equal(body.quota.pools['gemini-4-carbon'].estimated_unknown_tokens, 500);
  assert.equal(body.quota.pools['gemini-4-carbon'].estimated_remaining.conservative_tokens, 1385);

  // Case 2: legacy backend omitting new fields defaults cleanly to 0 / conservative_tokens=tokens
  const oldRow = makeRow();
  payload.totals = oldRow;
  payload.models = [{model: 'gemini-4-carbon', ...oldRow}];
  payload.quota.pools['gemini-4-carbon'] = {
    personal: oldRow, incomplete: true,
    reference: {requests: 50, tokens: 2000, source: 'community', enforcement: 'advisory'},
    estimated_remaining: {requests: 46, tokens: 1885},
    daily_cooldown: null,
  };
  r = await fetch(base, {headers});
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.totals.estimated_unknown, 0);
  assert.equal(body.totals.estimated_unknown_tokens, 0);
  assert.equal(body.quota.pools['gemini-4-carbon'].unreceipted, 0);
  assert.equal(body.quota.pools['gemini-4-carbon'].pending, 0);
  assert.equal(body.quota.pools['gemini-4-carbon'].estimated_unknown, 0);
  assert.equal(body.quota.pools['gemini-4-carbon'].estimated_remaining.conservative_tokens, 1885);

  // Case 3: estimated_unknown > unknown - partial is rejected
  const badRow = makeRow({estimated_unknown: 3, estimated_unknown_tokens: 100}); // unknown=3, partial=1 -> max 2
  payload.totals = badRow;
  r = await fetch(base, {headers});
  assert.equal(r.status, 503);

  // Case 4: pool estimated_unknown > unreceipted is rejected
  payload.totals = row;
  payload.quota.pools['gemini-4-carbon'] = {
    personal: row, incomplete: true, unreceipted: 1, pending: 0,
    estimated_unknown: 2, estimated_unknown_tokens: 500,
    reference: {requests: 50, tokens: 2000, source: 'community', enforcement: 'advisory'},
    estimated_remaining: {requests: 46, tokens: 1885, conservative_tokens: 1385},
    daily_cooldown: null,
  };
  r = await fetch(base, {headers});
  assert.equal(r.status, 503);

  // Case 5: conservative_tokens > tokens is rejected
  payload.totals = row;
  payload.quota.pools['gemini-4-carbon'] = {
    personal: row, incomplete: true, unreceipted: 2, pending: 0,
    estimated_unknown: 2, estimated_unknown_tokens: 500,
    reference: {requests: 50, tokens: 2000, source: 'community', enforcement: 'advisory'},
    estimated_remaining: {requests: 46, tokens: 1885, conservative_tokens: 1900},
    daily_cooldown: null,
  };
  r = await fetch(base, {headers});
  assert.equal(r.status, 503);
});

test('多组 FAMILY_PANEL_SOCKETS 支持三组/五组路由、乱序排序、单组离线隔离与续期路由', async t => {
  const {cookiesHandler} = require('../family-usage');
  const {
    activeGroups,
    getPanelSockets,
    groupCapacity,
    validateRoster,
  } = require('../family-roster');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-multi-'));
  const makeSock = tag => process.platform === 'win32'
    ? '\\\\.\\pipe\\' + tag + '-' + crypto.randomUUID()
    : path.join(dir, tag + '.sock');
  const sock2 = makeSock('fg02');
  const sock3 = makeSock('fg03');
  const sock4 = makeSock('fg04');
  const sock5 = makeSock('fg05');

  const savedEnv = {
    CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY,
    STATE_DIRECTORY: process.env.STATE_DIRECTORY,
    FAMILY_PANEL_SOCKET: process.env.FAMILY_PANEL_SOCKET,
    FAMILY_PANEL_SOCKETS: process.env.FAMILY_PANEL_SOCKETS,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, {recursive: true, force: true});
  });

  // 严格配置校验：非法条目、重复组、冲突 legacy 变量
  delete process.env.FAMILY_PANEL_SOCKET;
  for (const bad of [
    'badentry',
    'family02=/a.sock,',
    'family01=/a.sock',
    'family00=/a.sock',
    'family3=/a.sock',
    'family100=/a.sock',
    'family02=/a.sock,family02=/b.sock',
    'family02=/a.sock,family03=/a.sock',
    'family02=/a.sock;family03=/b.sock',
    'family02=/a.sock family03=/b.sock',
    'family02=http://127.0.0.1:18822',
    'family02=18822',
    '   ',
    'family02=   ',
  ]) {
    process.env.FAMILY_PANEL_SOCKETS = bad;
    assert.throws(() => getPanelSockets(), bad);
  }
  delete process.env.FAMILY_PANEL_SOCKETS;
  process.env.FAMILY_PANEL_SOCKET = '   ';
  assert.throws(() => getPanelSockets());
  process.env.FAMILY_PANEL_SOCKET = '18822';
  assert.throws(() => getPanelSockets());
  process.env.FAMILY_PANEL_SOCKETS = `family03=${sock3},family02=${sock2}`;
  process.env.FAMILY_PANEL_SOCKET = sock3;
  assert.throws(() => getPanelSockets());
  // 匹配 legacy 值时允许平滑迁移
  process.env.FAMILY_PANEL_SOCKET = sock2;
  assert.deepEqual(activeGroups(), ['family01', 'family02', 'family03']);

  // 五组乱序输入应按数字顺序排序
  delete process.env.FAMILY_PANEL_SOCKET;
  process.env.FAMILY_PANEL_SOCKETS = `family05=${sock5},family03=${sock3},family02=${sock2},family04=${sock4}`;
  assert.deepEqual(activeGroups(), ['family01', 'family02', 'family03', 'family04', 'family05']);

  const list = (start, n) => Array.from({length: n}, (_, i) => ({id: start + i, name: 'm' + (start + i)}));
  const roster5 = {
    family01: list(2, 6),
    family02: list(10, 6),
    family03: list(20, 5),
    family04: list(30, 5),
    family05: list(40, 5),
  };
  assert.equal(groupCapacity('family01', roster5), 6);
  assert.equal(groupCapacity('family03', roster5), 5);
  assert.equal(groupCapacity('family05', roster5), 5);

  const dupCross = JSON.parse(JSON.stringify(roster5));
  dupCross.family05[0].id = dupCross.family01[0].id;
  assert.throws(() => validateRoster(dupCross));
  const missingKey = JSON.parse(JSON.stringify(roster5));
  delete missingKey.family05;
  assert.throws(() => validateRoster(missingKey));
  const extraKey = {...roster5, family06: list(50, 5)};
  assert.throws(() => validateRoster(extraKey));

  process.env.CREDENTIALS_DIRECTORY = dir;
  process.env.STATE_DIRECTORY = dir;
  fs.writeFileSync(path.join(dir, 'family-roster'), JSON.stringify(roster5));
  fs.writeFileSync(path.join(dir, 'family-control'), 'ctrl-01');
  for (const s of ['02', '03', '04', '05']) {
    fs.writeFileSync(path.join(dir, 'family-channel-' + s), 'chan-' + s);
    fs.writeFileSync(path.join(dir, 'family-control-' + s), 'ctrl-' + s);
  }

  let currentUser = {id: 20, group: 'family03', role: 1, status: 1};
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({success: true, data: req.url.endsWith('sessions') ? [{current: true}] : currentUser}));
  });

  const seen = [];
  const makeBackend = (label, cap, offline = false) => async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    seen.push({label, url: req.url, member: req.headers['x-family-member'], chan: req.headers['x-goog-api-key'], ctrl: req.headers['x-family-control'], body: raw});
    if (offline) {
      res.writeHead(500, {'content-type': 'application/json'});
      res.end('{}');
      return;
    }
    res.writeHead(200, {'content-type': 'application/json'});
    if (req.url === '/api/family/control') {
      res.end(JSON.stringify({
        accounts: [],
        lines: [],
        capacity: cap,
        allow_shared: false,
        congestion: {window_min: 15, models: {'gemini-4-carbon': {overloaded: 1, succeeded: 1, last_overloaded_ms: Date.now(), avg_wait_s: 60}}},
      }));
      return;
    }
    if (req.url.endsWith('/cookies')) {
      res.end(JSON.stringify({ok: true, cookie_count: 2, verified: true, verify_note: 'ok', health: {state: 'ok', cooldowns: {}}}));
      return;
    }
    const zero = {requests: 0, not_sent: 0, open_requests: 0, interrupted: 0, attempts: 0, retries: 0,
      continuations: 0, reported: 0, unknown: 0, pending: 0, input_tokens: 0, output_tokens: 0,
      cached_tokens: 0, thinking_tokens: 0, total_tokens: 0, tokens_complete: true};
    res.end(JSON.stringify({
      binding: 1, shared: false, start_ms: 1, end_ms: 2, totals: zero, models: [], by_binding: [],
      health: {state: 'ok', cooldowns: {}},
      quota: {window: {start_ms: 1, reset_ms: 2, source: 'pacific_midnight_estimate'}, pools: {}},
    }));
  };
  const listenPipe = async (socketPath, fn) => {
    const s = http.createServer(fn);
    await new Promise(resolve => s.listen(socketPath, resolve));
    t.after(() => { s.close(); s.closeAllConnections(); });
  };
  const b1 = await listen(t, makeBackend('family01', 6));
  await listenPipe(sock2, makeBackend('family02', 6));
  await listenPipe(sock3, makeBackend('family03', 5));
  await listenPipe(sock4, makeBackend('family04', 5, true));
  await listenPipe(sock5, makeBackend('family05', 5));

  const usagePort = await listen(t, handler(auth, b1, 'chan-01'));
  const cookiesPort = await listen(t, cookiesHandler(auth, b1, 'chan-01', {windowMs: 60000, maxAttempts: 5}));

  // 管理员仪表盘按编号排序，family04 离线不影响其余 4 组，拥挤数据跨 4 组自动合并
  currentUser = {id: 1, group: 'default', role: 100, status: 1};
  const dashRes = await fetch('http://127.0.0.1:' + usagePort + '/family/api/usage', {headers: {Authorization: 'Bearer admin'}});
  assert.equal(dashRes.status, 200);
  const dash = await dashRes.json();
  assert.deepEqual(dash.groups.map(g => g.group), ['family01', 'family02', 'family03', 'family04', 'family05']);
  assert.equal(dash.groups[3].offline, true);
  assert.equal(dash.groups[0].capacity, 6);
  assert.equal(dash.groups[1].capacity, 6);
  assert.equal(dash.groups[2].capacity, 5);
  assert.equal(dash.groups[4].capacity, 5);
  assert.equal(dash.congestion.models['gemini-4-carbon'].overloaded, 4);

  // 成员按组路由到 family03 与 family05；未配组被拒
  currentUser = {id: 20, group: 'family03', role: 1, status: 1};
  assert.equal((await fetch('http://127.0.0.1:' + usagePort + '/family/api/usage', {headers: {Authorization: 'Bearer m'}})).status, 200);
  assert.equal(seen.at(-1).label, 'family03');
  assert.equal(seen.at(-1).chan, 'chan-03');

  currentUser = {id: 40, group: 'family05', role: 1, status: 1};
  assert.equal((await fetch('http://127.0.0.1:' + usagePort + '/family/api/usage', {headers: {Authorization: 'Bearer m'}})).status, 200);
  assert.equal(seen.at(-1).label, 'family05');
  assert.equal(seen.at(-1).chan, 'chan-05');

  currentUser = {id: 20, group: 'family05', role: 1, status: 1};
  assert.equal((await fetch('http://127.0.0.1:' + usagePort + '/family/api/usage', {headers: {Authorization: 'Bearer m'}})).status, 403);

  // 三组 cookiesHandler：验证 family03 成员/管理员、拒绝未配置组与超容量槽位
  const sock3List = `family02=${sock2},family03=${sock3}`;
  process.env.FAMILY_PANEL_SOCKETS = sock3List;
  const roster3 = {family01: list(2, 6), family02: list(10, 6), family03: list(20, 5)};
  fs.writeFileSync(path.join(dir, 'family-roster'), JSON.stringify(roster3));
  const cUrl = 'http://127.0.0.1:' + cookiesPort + '/family/api/cookies';
  const cHdr = {'content-type': 'application/json', Authorization: 'Bearer tok'};

  currentUser = {id: 21, group: 'family03', role: 1, status: 1};
  assert.equal((await fetch(cUrl, {method: 'POST', headers: cHdr, body: JSON.stringify({cookies: 'demo=m3'})})).status, 200);
  assert.equal(seen.at(-1).label, 'family03');
  assert.equal(seen.at(-1).chan, 'chan-03');

  currentUser = {id: 1, group: 'default', role: 100, status: 1};
  assert.equal((await fetch(cUrl, {method: 'POST', headers: cHdr, body: JSON.stringify({group: 'family04', slot: 1, cookies: 'demo=m4'})})).status, 400);
  assert.equal((await fetch(cUrl, {method: 'POST', headers: cHdr, body: JSON.stringify({group: 'family03', slot: 6, cookies: 'demo=m3'})})).status, 400);
  assert.equal((await fetch(cUrl, {method: 'POST', headers: cHdr, body: JSON.stringify({group: 'family03', slot: 5, cookies: 'demo=m3'})})).status, 200);
  assert.equal(seen.at(-1).label, 'family03');
  assert.equal(seen.at(-1).url, '/api/family/control/5/cookies');
  assert.equal(seen.at(-1).ctrl, 'ctrl-03');

  // 非法 FAMILY_PANEL_SOCKETS 时 handler 与 cookiesHandler 必须 fail-closed 返回 503
  for (const bad of ['family02=', '   ', 'family02=/a.sock,family03=/a.sock']) {
    process.env.FAMILY_PANEL_SOCKETS = bad;
    assert.equal((await fetch('http://127.0.0.1:' + usagePort + '/family/api/usage', {headers: {Authorization: 'Bearer tok'}})).status, 503);
    assert.equal((await fetch(cUrl, {method: 'POST', headers: cHdr, body: JSON.stringify({group: 'family02', slot: 1, cookies: 'demo=x'})})).status, 503);
  }
});
