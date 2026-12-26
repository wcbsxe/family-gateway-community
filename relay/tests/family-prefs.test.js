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
  });
  assert.deepEqual(
    device.memberPrefsSummary({
      retry_mode: 'aggressive',
      inject_enabled: true,
      inject_position: 'system_suffix',
      inject_chars: 120,
      inject_skip_non_stream: false,
      inject_text: 'TOP_SECRET',
    }),
    {
      retry_mode: 'aggressive',
      inject_enabled: true,
      inject_position: 'system_suffix',
      inject_chars: 120,
      inject_skip_non_stream: false,
    }
  );
  assert.deepEqual(device.memberPrefsSummary({retry_mode: 'bad', inject_chars: -1}), {
    retry_mode: 'off',
    inject_enabled: false,
    inject_position: 'user_tail',
    inject_chars: 0,
    inject_skip_non_stream: true,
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
      res.end(JSON.stringify({ok: true, group_prefs: {retry_enabled: raw ? JSON.parse(raw).retry_enabled : true, inject_enabled: raw ? JSON.parse(raw).inject_enabled : true}}));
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
    body: JSON.stringify({group: 'family02', retry_enabled: false, inject_enabled: true}),
  });
  assert.equal(rAdm.status, 200);
  assert.deepEqual(await rAdm.json(), {ok: true, group_prefs: {retry_enabled: false, inject_enabled: true}});
  assert.equal(calls.at(-1).label, 'fg2');
  assert.equal(calls.at(-1).url, '/api/family/control/prefs');
  assert.equal(calls.at(-1).headers['x-family-control'], 'ctrl2');

  // Invalid group rejected for admin
  assert.equal((await fetch(url, {
    method: 'POST', headers: h,
    body: JSON.stringify({group: 'bad', retry_enabled: false, inject_enabled: true}),
  })).status, 400);
});
