'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const test = require('node:test');
const assert = require('node:assert/strict');

process.env.FAMILY_PUBLIC_DOMAIN = 'family.example.org';
process.env.FAMILY_PROFILE = 'production';
const device = require('../family-device/index.js');
const {prefsHandler} = require('../family-usage');

async function listen(t, fn) {
  const s = http.createServer(fn);
  await new Promise(done => s.listen(0, '127.0.0.1', done));
  t.after(() => { s.close(); s.closeAllConnections(); });
  return s.address().port;
}

test('device prefs sanitizers strip unknown fields and never expose inject_text', () => {
  assert.deepEqual(device.groupPrefs({retry_enabled: false, inject_enabled: true, extra: 1}), {
    retry_enabled: false,
    inject_enabled: true,
    first_token_redraw_enabled: true,
    auto_continue_enabled: true,
  });
  assert.deepEqual(
    device.groupPrefs({
      retry_enabled: true,
      inject_enabled: false,
      first_token_redraw_enabled: false,
      auto_continue_enabled: false,
    }),
    {
      retry_enabled: true,
      inject_enabled: false,
      first_token_redraw_enabled: false,
      auto_continue_enabled: false,
    }
  );
  assert.deepEqual(
    device.memberPrefsSummary({
      retry_mode: 'aggressive',
      inject_enabled: true,
      inject_position: 'system_suffix',
      inject_chars: 120,
      inject_skip_non_stream: false,
      first_token_redraw_enabled: false,
      auto_continue_enabled: true,
      inject_text: 'TOP_SECRET',
    }),
    {
      retry_mode: 'aggressive',
      inject_enabled: true,
      inject_position: 'system_suffix',
      inject_chars: 120,
      inject_skip_non_stream: false,
      first_token_redraw_enabled: false,
      auto_continue_enabled: true,
    }
  );
  assert.deepEqual(device.memberPrefsSummary({retry_mode: 'bad', inject_chars: -1}), {
    retry_mode: 'off',
    inject_enabled: false,
    inject_position: 'user_tail',
    inject_chars: 0,
    inject_skip_non_stream: true,
    first_token_redraw_enabled: true,
    auto_continue_enabled: false,
  });
});

test('prefsHandler routes dual-group member prefs and admin group switches safely', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-'));
  const socket = process.platform === 'win32'
    ? '\\\\.\\pipe\\prefs-' + crypto.randomUUID()
    : path.join(dir, 'fg02.sock');
  process.env.CREDENTIALS_DIRECTORY = dir;
  process.env.FAMILY_PANEL_SOCKET = socket;
  t.after(() => {
    delete process.env.FAMILY_PANEL_SOCKET;
    delete process.env.CREDENTIALS_DIRECTORY;
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const list = start => Array.from({length: 5}, (_, i) => ({id: start + i, name: 'm' + (start + i)}));
  fs.writeFileSync(path.join(dir, 'family-roster'), JSON.stringify({family01: list(2), family02: list(7)}));
  fs.writeFileSync(path.join(dir, 'family-channel-02'), 'chan2');
  fs.writeFileSync(path.join(dir, 'family-control'), 'ctrl1');
  fs.writeFileSync(path.join(dir, 'family-control-02'), 'ctrl2');

  let currentUser = {id: 7, group: 'family02', role: 1, status: 1};
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({
      success: true,
      data: req.url.endsWith('/sessions') ? [{current: true}] : currentUser,
    }));
  });

  const calls = [];
  const backend = label => async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    calls.push({label, method: req.method, url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null});
    res.writeHead(200, {'content-type': 'application/json'});
    if (req.url === '/api/family/control/prefs') {
      const b = raw ? JSON.parse(raw) : {};
      res.end(JSON.stringify({
        ok: true,
        group_prefs: {
          retry_enabled: b.retry_enabled ?? true,
          inject_enabled: b.inject_enabled ?? true,
          first_token_redraw_enabled: b.first_token_redraw_enabled ?? true,
          auto_continue_enabled: b.auto_continue_enabled ?? true,
        },
      }));
      return;
    }
    res.end(JSON.stringify({
      retry_mode: 'safe',
      inject_enabled: true,
      inject_position: 'user_tail',
      inject_text: 'MY_PROMPT',
      inject_skip_non_stream: true,
      group_retry_enabled: true,
      group_inject_enabled: true,
      extra_secret: 'drop-me',
    }));
  };

  const fg1 = await listen(t, backend('fg1'));
  const fg2Server = http.createServer(backend('fg2'));
  await new Promise(resolve => fg2Server.listen(socket, resolve));
  t.after(() => fg2Server.close());

  const port = await listen(t, prefsHandler(auth, fg1, 'chan1', {maxAttempts: 5}));
  const url = 'http://127.0.0.1:' + port + '/family/api/prefs';
  const h = {'Authorization': 'Bearer tok', 'Content-Type': 'application/json'};

  // Cross-site blocked
  assert.equal((await fetch(url, {headers: {...h, 'sec-fetch-site': 'cross-site'}})).status, 403);

  // Member 7 (family02) GET routes to unix socket
  const rGet = await fetch(url, {headers: {Authorization: 'Bearer tok'}});
  assert.equal(rGet.status, 200);
  const got = await rGet.json();
  assert.equal(got.inject_text, 'MY_PROMPT');
  assert.equal('extra_secret' in got, false);
  assert.equal(got.auto_continue_enabled, false);
  assert.equal(got.first_token_redraw_enabled, true);
  assert.equal(got.group_auto_continue_enabled, true);
  assert.equal(calls.at(-1).label, 'fg2');
  assert.equal(calls.at(-1).headers['x-goog-api-key'], 'chan2');

  // Empty text when inject_enabled=true rejected with 400
  const rBad = await fetch(url, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({
      retry_mode: 'safe', inject_enabled: true, inject_position: 'user_tail',
      inject_text: '   ', inject_skip_non_stream: true,
    }),
  });
  assert.equal(rBad.status, 400);

  // Member 3 (family01) POST routes to fg1 HTTP
  currentUser = {id: 3, group: 'family01', role: 1, status: 1};
  const rSave = await fetch(url, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({
      retry_mode: 'aggressive', inject_enabled: true, inject_position: 'system_suffix',
      inject_text: 'HELLO', inject_skip_non_stream: false,
    }),
  });
  assert.equal(rSave.status, 200);
  assert.equal(calls.at(-1).label, 'fg1');
  assert.equal(calls.at(-1).headers['x-goog-api-key'], 'chan1');

  // Admin cannot GET member prefs
  currentUser = {id: 1, group: 'default', role: 100, status: 1};
  assert.equal((await fetch(url, {headers: {Authorization: 'Bearer tok'}})).status, 403);

  // Admin POST toggles family02 group switch with control key
  const rAdm = await fetch(url, {
    method: 'POST',
    headers: h,
    body: JSON.stringify({
      group: 'family02',
      retry_enabled: false,
      inject_enabled: true,
      first_token_redraw_enabled: false,
      auto_continue_enabled: false,
    }),
  });
  assert.equal(rAdm.status, 200);
  assert.deepEqual(await rAdm.json(), {
    ok: true,
    group_prefs: {
      retry_enabled: false,
      inject_enabled: true,
      first_token_redraw_enabled: false,
      auto_continue_enabled: false,
    },
  });
  assert.equal(calls.at(-1).label, 'fg2');
  assert.equal(calls.at(-1).url, '/api/family/control/prefs');
  assert.equal(calls.at(-1).headers['x-family-control'], 'ctrl2');

  // Non-boolean new switches rejected with 400
  assert.equal((await fetch(url, {
    method: 'POST', headers: h,
    body: JSON.stringify({group: 'family02', retry_enabled: true, inject_enabled: true, first_token_redraw_enabled: 'yes'}),
  })).status, 400);
  assert.equal((await fetch(url, {
    method: 'POST', headers: h,
    body: JSON.stringify({group: 'family02', retry_enabled: true, inject_enabled: true, auto_continue_enabled: 0}),
  })).status, 400);

  // Invalid group rejected for admin
  assert.equal((await fetch(url, {
    method: 'POST', headers: h,
    body: JSON.stringify({group: 'bad', retry_enabled: false, inject_enabled: true}),
  })).status, 400);
});

test('prefsHandler routes 3-group FAMILY_PANEL_SOCKETS and fails closed on invalid config', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prefs3-'));
  const makeSock = tag => process.platform === 'win32'
    ? '\\\\.\\pipe\\' + tag + '-' + crypto.randomUUID()
    : path.join(dir, tag + '.sock');
  const sock2 = makeSock('pfg02');
  const sock3 = makeSock('pfg03');
  const prev = {
    CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY,
    FAMILY_PANEL_SOCKET: process.env.FAMILY_PANEL_SOCKET,
    FAMILY_PANEL_SOCKETS: process.env.FAMILY_PANEL_SOCKETS,
  };
  process.env.CREDENTIALS_DIRECTORY = dir;
  delete process.env.FAMILY_PANEL_SOCKET;
  process.env.FAMILY_PANEL_SOCKETS = `family03=${sock3},family02=${sock2}`;
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const list = (start, n) => Array.from({length: n}, (_, i) => ({id: start + i, name: 'm' + (start + i)}));
  fs.writeFileSync(path.join(dir, 'family-roster'), JSON.stringify({family01: list(2, 6), family02: list(10, 6), family03: list(20, 5)}));
  fs.writeFileSync(path.join(dir, 'family-channel-02'), 'chan2');
  fs.writeFileSync(path.join(dir, 'family-channel-03'), 'chan3');
  fs.writeFileSync(path.join(dir, 'family-control'), 'ctrl1');
  fs.writeFileSync(path.join(dir, 'family-control-02'), 'ctrl2');
  fs.writeFileSync(path.join(dir, 'family-control-03'), 'ctrl3');

  let currentUser = {id: 20, group: 'family03', role: 1, status: 1};
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({success: true, data: req.url.endsWith('/sessions') ? [{current: true}] : currentUser}));
  });

  const calls = [];
  const backend = label => async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    calls.push({label, method: req.method, url: req.url, headers: req.headers});
    res.writeHead(200, {'content-type': 'application/json'});
    if (req.url === '/api/family/control/prefs') {
      const b = JSON.parse(raw);
      res.end(JSON.stringify({ok: true, group_prefs: {retry_enabled: b.retry_enabled, inject_enabled: b.inject_enabled}}));
      return;
    }
    res.end(JSON.stringify({
      retry_mode: 'safe', inject_enabled: false, inject_position: 'user_tail',
      inject_text: '', inject_skip_non_stream: true,
      group_retry_enabled: true, group_inject_enabled: true,
    }));
  };
  const fg1 = await listen(t, backend('fg1'));
  const s2 = http.createServer(backend('fg2'));
  const s3 = http.createServer(backend('fg3'));
  await new Promise(resolve => s2.listen(sock2, resolve));
  await new Promise(resolve => s3.listen(sock3, resolve));
  t.after(() => { s2.close(); s2.closeAllConnections(); s3.close(); s3.closeAllConnections(); });

  const port = await listen(t, prefsHandler(auth, fg1, 'chan1', {maxAttempts: 10}));
  const url = 'http://127.0.0.1:' + port + '/family/api/prefs';
  const h = {Authorization: 'Bearer tok', 'Content-Type': 'application/json'};

  // family03 member GET/POST
  assert.equal((await fetch(url, {headers: {Authorization: 'Bearer tok'}})).status, 200);
  assert.equal(calls.at(-1).label, 'fg3');
  assert.equal(calls.at(-1).headers['x-goog-api-key'], 'chan3');
  assert.equal((await fetch(url, {
    method: 'POST', headers: h,
    body: JSON.stringify({retry_mode: 'safe', inject_enabled: false, inject_position: 'user_tail', inject_text: '', inject_skip_non_stream: true, first_token_redraw_enabled: false, auto_continue_enabled: false}),
  })).status, 200);
  assert.equal(calls.at(-1).label, 'fg3');
  assert.equal(calls.at(-1).headers['x-goog-api-key'], 'chan3');
  assert.equal((await fetch(url, {
    method: 'POST', headers: h,
    body: JSON.stringify({retry_mode: 'safe', inject_enabled: false, inject_position: 'user_tail', inject_text: '', inject_skip_non_stream: true, auto_continue_enabled: 'no'}),
  })).status, 400);

  // Unconfigured family04 rejected for member
  currentUser = {id: 30, group: 'family04', role: 1, status: 1};
  assert.equal((await fetch(url, {headers: {Authorization: 'Bearer tok'}})).status, 403);

  // Admin POST toggles family03 switch with ctrl3, rejects unconfigured family04
  currentUser = {id: 1, group: 'default', role: 100, status: 1};
  const rAdm = await fetch(url, {
    method: 'POST', headers: h,
    body: JSON.stringify({group: 'family03', retry_enabled: true, inject_enabled: false}),
  });
  assert.equal(rAdm.status, 200);
  assert.equal(calls.at(-1).label, 'fg3');
  assert.equal(calls.at(-1).headers['x-family-control'], 'ctrl3');
  assert.equal((await fetch(url, {
    method: 'POST', headers: h,
    body: JSON.stringify({group: 'family04', retry_enabled: true, inject_enabled: false}),
  })).status, 400);

  // Malformed FAMILY_PANEL_SOCKETS fails closed with 503
  process.env.FAMILY_PANEL_SOCKETS = 'family01=/bad.sock';
  assert.equal((await fetch(url, {
    method: 'POST', headers: h,
    body: JSON.stringify({group: 'family02', retry_enabled: true, inject_enabled: false}),
  })).status, 503);
});

test('prefsHandler defaults member auto_continue_enabled to false and preserves explicit true', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prefs-ac-'));
  process.env.CREDENTIALS_DIRECTORY = dir;
  delete process.env.FAMILY_PANEL_SOCKET;
  delete process.env.FAMILY_PANEL_SOCKETS;
  t.after(() => {
    delete process.env.CREDENTIALS_DIRECTORY;
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify({
      success: true,
      data: req.url.endsWith('/sessions') ? [{current: true}] : {id: 3, group: 'family01', role: 1, status: 1},
    }));
  });

  let nextResponse = {};
  const fg1 = await listen(t, async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify(nextResponse));
  });

  const port = await listen(t, prefsHandler(auth, fg1, 'chan1', {maxAttempts: 20}));
  const url = 'http://127.0.0.1:' + port + '/family/api/prefs';
  const h = {Authorization: 'Bearer tok', 'Content-Type': 'application/json'};

  const base = {
    retry_mode: 'safe',
    inject_enabled: false,
    inject_position: 'user_tail',
    inject_text: '',
    inject_skip_non_stream: true,
    group_retry_enabled: true,
    group_inject_enabled: true,
  };

  // Omitted -> false (group switch & redraw remain default true)
  nextResponse = {...base};
  let r = await fetch(url, {headers: {Authorization: 'Bearer tok'}});
  assert.equal(r.status, 200);
  let body = await r.json();
  assert.equal(body.auto_continue_enabled, false);
  assert.equal(body.first_token_redraw_enabled, true);
  assert.equal(body.group_auto_continue_enabled, true);

  // Explicit true -> true (preserves existing opted-in members)
  nextResponse = {...base, auto_continue_enabled: true};
  r = await fetch(url, {headers: {Authorization: 'Bearer tok'}});
  assert.equal(r.status, 200);
  assert.equal((await r.json()).auto_continue_enabled, true);

  // Explicit false -> false
  nextResponse = {...base, auto_continue_enabled: false};
  r = await fetch(url, {headers: {Authorization: 'Bearer tok'}});
  assert.equal(r.status, 200);
  assert.equal((await r.json()).auto_continue_enabled, false);

  // Non-boolean truthy values -> false (strict === true)
  for (const val of [1, 'yes']) {
    nextResponse = {...base, auto_continue_enabled: val};
    r = await fetch(url, {headers: {Authorization: 'Bearer tok'}});
    assert.equal(r.status, 200);
    assert.equal((await r.json()).auto_continue_enabled, false);
  }

  // POST echoing explicit true / false
  const postBase = {
    retry_mode: 'safe',
    inject_enabled: false,
    inject_position: 'user_tail',
    inject_text: '',
    inject_skip_non_stream: true,
  };
  nextResponse = {...base, auto_continue_enabled: true};
  r = await fetch(url, {method: 'POST', headers: h, body: JSON.stringify({...postBase, auto_continue_enabled: true})});
  assert.equal(r.status, 200);
  assert.equal((await r.json()).auto_continue_enabled, true);

  nextResponse = {...base, auto_continue_enabled: false};
  r = await fetch(url, {method: 'POST', headers: h, body: JSON.stringify({...postBase, auto_continue_enabled: false})});
  assert.equal(r.status, 200);
  assert.equal((await r.json()).auto_continue_enabled, false);
});
