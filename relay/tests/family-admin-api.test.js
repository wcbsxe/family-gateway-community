'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

process.env.FAMILY_PUBLIC_DOMAIN = 'family.example.org';
process.env.FAMILY_PROFILE = 'production';
const {adminHandler} = require('../family-admin-api');

async function listen(t, fn) {
  const s = http.createServer(fn);
  await new Promise(done => s.listen(0, '127.0.0.1', done));
  t.after(() => { s.close(); s.closeAllConnections(); });
  return s.address().port;
}

function setupDualGroup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-api-'));
  const socket = process.platform === 'win32'
    ? '\\\\.\\pipe\\admin-' + crypto.randomUUID()
    : path.join(dir, 'fg02.sock');
  process.env.CREDENTIALS_DIRECTORY = dir;
  process.env.STATE_DIRECTORY = dir;
  process.env.FAMILY_PANEL_SOCKET = socket;
  t.after(() => {
    delete process.env.FAMILY_PANEL_SOCKET;
    delete process.env.CREDENTIALS_DIRECTORY;
    delete process.env.STATE_DIRECTORY;
    fs.rmSync(dir, {recursive: true, force: true});
  });
  const roster = {
    family01: Array.from({length: 5}, (_, i) => ({id: 2 + i, name: 'u' + (2 + i)})),
    family02: Array.from({length: 5}, (_, i) => ({id: 7 + i, name: 'u' + (7 + i)})),
  };
  fs.writeFileSync(path.join(dir, 'family-roster'), JSON.stringify(roster));
  fs.writeFileSync(path.join(dir, 'family-control'), 'ctrl-one');
  fs.writeFileSync(path.join(dir, 'family-control-02'), 'ctrl-two');
  fs.writeFileSync(path.join(dir, 'device.json'), JSON.stringify({id: 'dev'}));
  return {dir, socket, roster};
}

test('admin API enforces admin-only auth, same-origin, and security headers', async t => {
  setupDualGroup(t);
  let user = {id: 2, role: 1, status: 1, group: 'family01'};
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({
      success: true,
      data: req.url.endsWith('/sessions') ? [{current: true}] : user,
    }));
  });
  const back = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({accounts: []}));
  });
  const port = await listen(t, adminHandler(auth, back, 'chan1'));
  const base = 'http://127.0.0.1:' + port + '/family/api/admin/';

  // No auth -> 401
  const r401 = await fetch(base + 'accounts?group=family01');
  assert.equal(r401.status, 401);
  assert.equal(r401.headers.get('cache-control'), 'private, no-store');
  assert.equal(r401.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r401.headers.get('cross-origin-resource-policy'), 'same-origin');

  // Non-admin -> 403
  assert.equal((await fetch(base + 'accounts?group=family01', {headers: {Authorization: 'Bearer member'}})).status, 403);

  // Cross-site -> 403
  user = {id: 1, role: 100, status: 1, group: 'default'};
  assert.equal((await fetch(base + 'accounts?group=family01', {
    headers: {Authorization: 'Bearer admin', 'sec-fetch-site': 'cross-site'},
  })).status, 403);

  // Disabled or unconfigured -> 404 / 503
  const offPort = await listen(t, adminHandler(auth));
  assert.equal((await fetch('http://127.0.0.1:' + offPort + '/family/api/admin/accounts')).status, 404);
  const brokenPort = await listen(t, adminHandler(auth, back, null));
  assert.equal((await fetch('http://127.0.0.1:' + brokenPort + '/family/api/admin/accounts')).status, 503);

  // Unknown endpoint -> 404
  assert.equal((await fetch(base + 'nonexistent', {headers: {Authorization: 'Bearer admin'}})).status, 404);
});

test('admin API dual-group routing, analytics group=all merge, enrichment, and validation', async t => {
  const {socket} = setupDualGroup(t);
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({
      success: true,
      data: req.url.endsWith('/sessions') ? [{current: true}] : {id: 1, role: 100, status: 1, group: 'default'},
    }));
  });

  const calls = [];
  const makeHandler = label => async (req, res) => {
    calls.push({label, method: req.method, url: req.url, ctrl: req.headers['x-family-control']});
    res.writeHead(200, {'Content-Type': 'application/json'});
    if (req.url.startsWith('/api/family/control/accounts')) {
      return res.end(JSON.stringify({
        accounts: [{
          id: label === 'fg1' ? 'aaaa000000000001' : 'bbbb000000000002',
          name: 'secret-raw-email@example.net',
          email_masked: 'a***@example.net',
          tier: 'Pro',
          enabled: true,
          ready: true,
          auth_user: '0',
          notes: 'note-' + label,
          last_used: '2026-12-26T08:00:00Z',
          health: {state: 'ok', cooldowns: {}, internal: 'drop'},
          bound_slots: [1, {slot: 2, paused: true}],
          can_delete: false,
        }],
      }));
    }
    if (req.url.startsWith('/api/family/control/analytics')) {
      const n = label === 'fg1' ? 10 : 5;
      return res.end(JSON.stringify({
        bucket: 'hour',
        start_ms: label === 'fg1' ? 1000 : 1200,
        end_ms: label === 'fg1' ? 5000 : 6000,
        totals: {requests: n, total_tokens: n * 100, tokens_complete: label === 'fg1'},
        buckets: [
          {label: '10:00', start_ms: 1000, requests: n, total_tokens: n * 100},
          {label: '11:00', start_ms: 4600, requests: 2, total_tokens: 200},
        ],
        by_model: [
          {model: 'gemini-4-neon', requests: n, total_tokens: n * 100, tokens_complete: true},
        ],
        by_slot: [
          {slot: 1, requests: n, total_tokens: n * 100},
        ],
        outcomes: {ok: n - 1, error: 1},
        deliveries: {stream: n},
      }));
    }
    if (req.url.startsWith('/api/family/control/requests')) {
      return res.end(JSON.stringify({
        requests: [{id: label + '-r1', slot: 2, model: 'gemini-4-neon', outcome: 'ok', cookie: 'LEAK'}],
        total: 1,
      }));
    }
    if (req.url.startsWith('/api/family/control/history')) {
      return res.end(JSON.stringify({
        bindings: [{slot: 3, version: 2}],
        daily_limits: [{slot: 1, total_tokens: 999}],
      }));
    }
    if (req.url.startsWith('/api/family/control/audit')) {
      return res.end(JSON.stringify({
        entries: [{id: 1, action: 'bind', secret: 'LEAK', max_output_tokens: 4096}],
        total: 1,
      }));
    }
    if (req.url.startsWith('/api/family/control/channel-rules')) {
      return res.end(JSON.stringify({
        param_override: {thinking: true},
        api_key: 'LEAK_KEY',
      }));
    }
    res.end(JSON.stringify({ok: true}));
  };

  const fg1 = await listen(t, makeHandler('fg1'));
  const fg2Server = http.createServer(makeHandler('fg2'));
  await new Promise(resolve => fg2Server.listen(socket, resolve));
  t.after(() => fg2Server.close());

  const port = await listen(t, adminHandler(auth, fg1, 'chan1'));
  const base = 'http://127.0.0.1:' + port + '/family/api/admin/';
  const h = {Authorization: 'Bearer admin'};

  // Accounts routing + roster enrichment + no raw name leak
  const acc2 = await (await fetch(base + 'accounts?group=family02', {headers: h})).json();
  assert.equal(acc2.supported, true);
  assert.equal(acc2.group, 'family02');
  assert.equal(calls.at(-1).label, 'fg2');
  assert.equal(calls.at(-1).ctrl, 'ctrl-two');
  assert.equal(acc2.accounts[0].bound_slots[0].member_name, 'u7');
  assert.equal(acc2.accounts[0].bound_slots[1].member_name, 'u8');
  assert.ok(!JSON.stringify(acc2).includes('secret-raw-email'));
  assert.ok(!JSON.stringify(acc2).includes('"drop"'));

  // Analytics group=all merge
  const merged = await (await fetch(base + 'analytics?group=all&start_ms=1000&end_ms=9000&bucket=hour', {headers: h})).json();
  assert.equal(merged.group, 'all');
  assert.equal(merged.supported, true);
  assert.deepEqual(merged.offline_groups, []);
  assert.equal(merged.start_ms, 1000);
  assert.equal(merged.end_ms, 6000);
  assert.equal(merged.totals.requests, 15);
  assert.equal(merged.totals.total_tokens, 1500);
  assert.equal(merged.totals.tokens_complete, false);
  assert.equal(merged.buckets.length, 2);
  assert.equal(merged.buckets[0].requests, 15);
  assert.equal(merged.buckets[1].requests, 4);
  assert.equal(merged.by_model[0].requests, 15);
  assert.equal(merged.by_slot.length, 2);
  assert.deepEqual(merged.by_slot.map(r => [r.group, r.member_name]), [['family01', 'u2'], ['family02', 'u7']]);
  assert.deepEqual(merged.outcomes, {ok: 13, error: 2});
  assert.deepEqual(merged.deliveries, {stream: 15});

  // Requests enrichment + secret stripping
  const reqs = await (await fetch(base + 'requests?group=family02&limit=20&slot=2&model=gemini-4-neon', {headers: h})).json();
  assert.equal(reqs.requests[0].member_name, 'u8');
  assert.ok(!JSON.stringify(reqs).includes('LEAK'));

  // History enrichment
  const hist = await (await fetch(base + 'history?group=family01&limit=10', {headers: h})).json();
  assert.equal(hist.bindings[0].member_name, 'u4');
  assert.equal(hist.daily_limits[0].member_name, 'u2');

  // Audit secret stripping while preserving max_output_tokens
  const audit = await (await fetch(base + 'audit?group=family01&action=bind', {headers: h})).json();
  assert.equal(audit.entries[0].max_output_tokens, 4096);
  assert.ok(!JSON.stringify(audit).includes('LEAK'));

  // System metadata & fg02 allowlist snippet
  const sys = await (await fetch(base + 'system?group=family01', {headers: h})).json();
  assert.equal(sys.dual_group, true);
  assert.equal(sys.paired, true);
  assert.equal(sys.channel_rules_supported, true);
  assert.ok(!JSON.stringify(sys.channel_rules).includes('LEAK_KEY'));
  for (const needle of [
    '/api/family/control/accounts',
    '/api/family/control/accounts/import',
    '/action',
    '/api/family/control/analytics',
    '/api/family/control/requests',
    '/api/family/control/history',
    '/api/family/control/audit',
    '/api/family/control/channel-rules',
    '/api/family/control/registry',
    '/api/family/control/prefs',
    '/api/family/control/[1-8]',
    '/cookies',
    '/api/family/me/usage',
    '/api/family/me/prefs',
    '/api/family/me/cookies',
  ]) {
    assert.ok(sys.fg02_nginx_snippet.includes(needle), 'missing snippet endpoint: ' + needle);
  }

  // Query validation rejects bad inputs
  for (const bad of [
    'accounts?group=bad',
    'accounts?extra=1',
    'analytics?group=family01&start_ms=5000&end_ms=1000',
    'analytics?group=family01&bucket=year',
    'analytics?group=family01&start_ms=-1',
    'requests?group=family01&limit=999',
    'requests?group=family01&model=bad/model',
    'requests?group=family01&slot=99',
    'history?group=family01&limit=0',
    'audit?group=family01&action=bad;drop',
  ]) {
    assert.equal((await fetch(base + bad, {headers: h})).status, 400, 'expected 400 for ' + bad);
  }
});

test('admin API registry routes member_profiles to target group and infra ops to primary, with rate limiting', async t => {
  const {socket} = setupDualGroup(t);
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({
      success: true,
      data: req.url.endsWith('/sessions') ? [{current: true}] : {id: 1, role: 100, status: 1, group: 'default'},
    }));
  });

  const sent = [];
  const makeBack = label => async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    sent.push({label, method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null});
    res.writeHead(200, {'Content-Type': 'application/json'});
    if (req.method === 'GET') {
      return res.end(JSON.stringify({
        member_profiles: [{member_id: label === 'fg1' ? 2 : 8, display_name: label + '-member'}],
        nodes: [{id: 'node-from-' + label, name: label}],
        links: [{id: 'link-from-' + label, source_id: 'a', target_id: 'b'}],
        health_meta: {
          checked_at: '2026-12-26 18:00:00 CST',
          updated_ms: 1700000000000,
          public: [{name: 'main_family', status: 200, expected: 200, latency_s: 0.21, ok: true, secret: 'DROP'}],
        },
      }));
    }
    res.end(JSON.stringify({ok: true, target: label}));
  };

  const fg1 = await listen(t, makeBack('fg1'));
  const fg2Server = http.createServer(makeBack('fg2'));
  await new Promise(resolve => fg2Server.listen(socket, resolve));
  t.after(() => fg2Server.close());

  const port = await listen(t, adminHandler(auth, fg1, 'chan1', {maxRegistryAttempts: 4, windowMs: 60000}));
  const base = 'http://127.0.0.1:' + port + '/family/api/admin/registry';
  const h = {Authorization: 'Bearer admin', 'Content-Type': 'application/json'};

  // GET for family02 fetches member_profiles from fg2 and nodes/links from fg1
  const reg2 = await (await fetch(base + '?group=family02', {headers: {Authorization: 'Bearer admin'}})).json();
  assert.equal(reg2.supported, true);
  assert.equal(reg2.member_profiles[0].display_name, 'fg2-member');
  assert.equal(reg2.member_profiles[0].slot, 2);
  assert.equal(reg2.member_profiles[0].roster_name, 'u8');
  assert.equal(reg2.nodes[0].id, 'node-from-fg1');
  assert.equal(reg2.links[0].id, 'link-from-fg1');
  assert.equal(reg2.all_member_profiles.length, 2);
  assert.deepEqual(reg2.all_member_profiles.map(p => [p.group, p.display_name]), [
    ['family01', 'fg1-member'],
    ['family02', 'fg2-member'],
  ]);
  assert.equal(reg2.health_meta.checked_at, '2026-12-26 18:00:00 CST');
  assert.equal(reg2.health_meta.public[0].name, 'main_family');
  assert.equal('secret' in reg2.health_meta.public[0], false);

  // POST member_profile_upsert -> family02
  const r1 = await fetch(base, {
    method: 'POST', headers: h,
    body: JSON.stringify({action: 'member_profile_upsert', group: 'family02', member_id: 8, display_name: 'Alice'}),
  });
  assert.equal(r1.status, 200);
  assert.equal(sent.at(-1).label, 'fg2');
  assert.equal('group' in sent.at(-1).body, false);

  // POST node_upsert even with group=family02 -> primary fg1
  const r2 = await fetch(base, {
    method: 'POST', headers: h,
    body: JSON.stringify({action: 'node_upsert', group: 'family02', id: 'n1', name: 'SG'}),
  });
  assert.equal(r2.status, 200);
  assert.equal(sent.at(-1).label, 'fg1');

  // POST layout_save -> primary fg1
  assert.equal((await fetch(base, {
    method: 'POST', headers: h,
    body: JSON.stringify({action: 'layout_save', positions: []}),
  })).status, 200);
  assert.equal(sent.at(-1).label, 'fg1');

  // POST health_snapshot_import -> primary fg1
  assert.equal((await fetch(base, {
    method: 'POST', headers: h,
    body: JSON.stringify({action: 'health_snapshot_import', snapshot: {}}),
  })).status, 200);
  assert.equal(sent.at(-1).label, 'fg1');

  // 5th POST hits rate limit (maxRegistryAttempts: 4) -> 429
  const r429 = await fetch(base, {
    method: 'POST', headers: h,
    body: JSON.stringify({action: 'node_delete', id: 'n1'}),
  });
  assert.equal(r429.status, 429);
  assert.ok(Number(r429.headers.get('retry-after')) >= 1);
});

test('admin API degrades gracefully on backend 404/405', async t => {
  const {socket} = setupDualGroup(t);
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({
      success: true,
      data: req.url.endsWith('/sessions') ? [{current: true}] : {id: 1, role: 100, status: 1, group: 'default'},
    }));
  });
  const back404 = (req, res) => { res.writeHead(404); res.end('not found'); };
  const fg1 = await listen(t, back404);
  const fg2 = http.createServer(back404);
  await new Promise(resolve => fg2.listen(socket, resolve));
  t.after(() => fg2.close());

  const port = await listen(t, adminHandler(auth, fg1, 'chan1'));
  const base = 'http://127.0.0.1:' + port + '/family/api/admin/';
  const h = {Authorization: 'Bearer admin'};

  assert.deepEqual(await (await fetch(base + 'accounts?group=family01', {headers: h})).json(),
    {group: 'family01', supported: false, accounts: []});
  assert.equal((await (await fetch(base + 'analytics?group=all', {headers: h})).json()).supported, false);
  assert.equal((await (await fetch(base + 'requests?group=family01', {headers: h})).json()).supported, false);
  assert.equal((await (await fetch(base + 'history?group=family01', {headers: h})).json()).supported, false);
  assert.equal((await (await fetch(base + 'audit?group=family01', {headers: h})).json()).supported, false);
  assert.equal((await (await fetch(base + 'system?group=family01', {headers: h})).json()).channel_rules_supported, false);
  assert.deepEqual(await (await fetch(base + 'registry?group=family02', {headers: h})).json(),
    {
      group: 'family02',
      supported: false,
      member_profiles: [],
      all_member_profiles: [],
      nodes: [],
      links: [],
      health_meta: {checked_at: '', public: [], updated_ms: 0},
    });
});

test('admin API newapi/summary strictly strips secrets and detects roster/channel drift', async t => {
  const {socket} = setupDualGroup(t);
  const fakeChannelKey = ['sk', 'synthetic_channel_test_0001'].join('-');
  const fakeUserKey = ['sk', 'synthetic_user_token_test_0002'].join('-');
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    if (req.url.endsWith('/sessions')) {
      return res.end(JSON.stringify({success: true, data: [{current: true}]}));
    }
    if (req.url.endsWith('/self')) {
      return res.end(JSON.stringify({success: true, data: {id: 1, role: 100, status: 1, group: 'default'}}));
    }
    assert.equal(req.headers['new-api-user'], '1');
    if (req.url.startsWith('/api/user/')) {
      return res.end(JSON.stringify({
        success: true,
        data: {
          total: 2,
          items: [
            {
              id: 2, username: 'alice', display_name: 'Alice', role: 1, status: 1, group: 'family01',
              quota: 100, used_quota: 10, request_count: 3,
              password: 'SECRET_PASSWORD_HASH', access_token: 'SECRET_ACCESS_TOKEN',
              email: 'alice@example.net', aff_code: 'SECRET_AFF',
            },
            {
              id: 3, username: 'bob', display_name: 'Bob', role: 1, status: 2, group: 'family02',
              quota: 0, used_quota: 0, request_count: 0,
              password: 'DEMO_PASS2',
            },
            {
              id: 99, username: 'stranger', display_name: 'Stranger', role: 1, status: 1, group: 'family01',
              quota: 0, used_quota: 0, request_count: 0,
            },
          ],
        },
      }));
    }
    if (req.url.startsWith('/api/channel/')) {
      return res.end(JSON.stringify({
        success: true,
        data: {
          total: 1,
          items: [{
            id: 10, name: 'FG1 Channel', type: 1, status: 1, group: 'family01',
            models: 'gemini-4-neon', priority: 1, weight: 1, used_quota: 50,
            response_time: 120, test_time: 1700000000,
            key: fakeChannelKey,
            base_url: 'http://127.0.0.1:8812/v1',
            param_override: '{"thinking_budget":1024}',
          }],
        },
      }));
    }
    if (req.url.startsWith('/api/token/')) {
      return res.end(JSON.stringify({
        success: true,
        data: {
          total: 1,
          items: [{
            id: 20, user_id: 2, name: 'Alice Key', status: 1, group: 'family01',
            key: fakeUserKey,
            used_quota: 5, remain_quota: 95, unlimited_quota: false,
            expired_time: -1, accessed_time: 1700000000, model_limits_enabled: false,
          }],
        },
      }));
    }
    res.end(JSON.stringify({success: false}));
  });

  const backCtrl = (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({accounts: [], lines: [{slot: 1}], capacity: 5, allow_shared: false}));
  };
  const fg1 = await listen(t, backCtrl);
  const fg2 = http.createServer(backCtrl);
  await new Promise(resolve => fg2.listen(socket, resolve));
  t.after(() => fg2.close());

  const port = await listen(t, adminHandler(auth, fg1, 'chan1'));
  const r = await fetch('http://127.0.0.1:' + port + '/family/api/admin/newapi/summary', {
    headers: {Authorization: 'Bearer admin'},
  });
  assert.equal(r.status, 200);
  const raw = await r.text();
  for (const secret of [
    'SECRET_PASSWORD_HASH',
    'DEMO_PASS2',
    'SECRET_ACCESS_TOKEN',
    'alice@example.net',
    'SECRET_AFF',
    fakeChannelKey,
    fakeUserKey,
  ]) {
    assert.ok(!raw.includes(secret), 'secret leaked: ' + secret);
  }
  const data = JSON.parse(raw);
  assert.equal(data.channels.items[0].base_url_host, '127.0.0.1:8812');
  assert.equal(data.channels.items[0].has_family_rules, true);
  // Drift checks detect bob's wrong group, disabled status, missing roster users, stranger, missing family02 channel, unbound slots
  assert.ok(data.checks.some(c => c.level === 'error' && c.message.includes('ID 3') && c.message.includes('family02')));
  assert.ok(data.checks.some(c => c.level === 'warn' && c.message.includes('ID 3') && c.message.includes('禁用')));
  assert.ok(data.checks.some(c => c.level === 'warn' && c.message.includes('ID 99')));
  assert.ok(data.checks.some(c => c.level === 'error' && c.scope === 'family02' && c.message.includes('渠道')));
  assert.ok(data.checks.some(c => c.level === 'ok' && c.scope === 'family01' && c.message.includes('已启用渠道')));
  assert.ok(data.checks.some(c => c.level === 'warn' && c.scope === 'family01' && c.message.includes('待绑定')));
});

test('admin API supports dynamic 3-group analytics, registry, system, and newapi/summary', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-admin3-'));
  const sock2 = process.platform === 'win32'
    ? '\\\\.\\pipe\\fg-admin3-02-' + crypto.randomUUID()
    : path.join(dir, 'fg02.sock');
  const sock3 = process.platform === 'win32'
    ? '\\\\.\\pipe\\fg-admin3-03-' + crypto.randomUUID()
    : path.join(dir, 'fg03.sock');
  const oldCred = process.env.CREDENTIALS_DIRECTORY;
  const oldSock2 = process.env.FAMILY_PANEL_SOCKET;
  const oldSockets = process.env.FAMILY_PANEL_SOCKETS;
  const oldState = process.env.STATE_DIRECTORY;
  process.env.CREDENTIALS_DIRECTORY = dir;
  process.env.STATE_DIRECTORY = dir;
  delete process.env.FAMILY_PANEL_SOCKET;
  process.env.FAMILY_PANEL_SOCKETS = `family02=${sock2},family03=${sock3}`;

  const mk = start => Array.from({length: 5}, (_, i) => ({id: start + i, name: 'm' + (start + i)}));
  const roster = {family01: mk(2), family02: mk(10), family03: mk(20)};
  fs.writeFileSync(path.join(dir, 'family-roster'), JSON.stringify(roster));
  fs.writeFileSync(path.join(dir, 'family-control'), 'ctrl1');
  fs.writeFileSync(path.join(dir, 'family-control-02'), 'ctrl2');
  fs.writeFileSync(path.join(dir, 'family-control-03'), 'ctrl3');
  t.after(() => {
    if (oldCred === undefined) delete process.env.CREDENTIALS_DIRECTORY; else process.env.CREDENTIALS_DIRECTORY = oldCred;
    if (oldSock2 === undefined) delete process.env.FAMILY_PANEL_SOCKET; else process.env.FAMILY_PANEL_SOCKET = oldSock2;
    if (oldSockets === undefined) delete process.env.FAMILY_PANEL_SOCKETS; else process.env.FAMILY_PANEL_SOCKETS = oldSockets;
    if (oldState === undefined) delete process.env.STATE_DIRECTORY; else process.env.STATE_DIRECTORY = oldState;
    fs.rmSync(dir, {recursive: true, force: true});
  });

  const makeBackend = (grp, memberId, reqs) => (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    if (req.url.startsWith('/api/family/control/analytics')) {
      return res.end(JSON.stringify({
        bucket: 'day',
        totals: {requests: reqs, total_tokens: reqs * 100},
        buckets: [{label: '12-26', start_ms: 1000, requests: reqs, total_tokens: reqs * 100}],
        by_model: [{model: 'gemini-4-carbon', requests: reqs, total_tokens: reqs * 100}],
        by_slot: [{slot: 1, requests: reqs, total_tokens: reqs * 100}],
      }));
    }
    if (req.url === '/api/family/control/registry') {
      return res.end(JSON.stringify({
        member_profiles: [{member_id: memberId, slot: 1, display_name: grp + '-lead'}],
        nodes: grp === 'family01' ? [{id: 'fg-backend-03', name: '三号组后端', group_scope: 'family03'}] : [],
        links: [],
        health_meta: {checked_at: '', public: [], updated_ms: 0},
      }));
    }
    if (req.url === '/api/family/control') {
      return res.end(JSON.stringify({capacity: 5, lines: [], accounts: []}));
    }
    if (req.url === '/api/family/control/channel-rules') {
      return res.end(JSON.stringify({rules: []}));
    }
    res.writeHead(404);
    res.end();
  };

  const p1 = await listen(t, makeBackend('family01', 2, 1));
  const s2 = http.createServer(makeBackend('family02', 10, 2));
  const s3 = http.createServer(makeBackend('family03', 20, 3));
  await new Promise(resolve => s2.listen(sock2, resolve));
  await new Promise(resolve => s3.listen(sock3, resolve));
  t.after(() => { s2.close(); s3.close(); });

  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    if (req.url.endsWith('/sessions')) return res.end(JSON.stringify({success: true, data: [{current: true}]}));
    if (req.url.endsWith('/self')) return res.end(JSON.stringify({success: true, data: {id: 1, role: 100, status: 1, group: 'default'}}));
    if (req.url.startsWith('/api/user/')) return res.end(JSON.stringify({success: true, data: {total: 0, items: []}}));
    if (req.url.startsWith('/api/channel/')) return res.end(JSON.stringify({success: true, data: {total: 0, items: []}}));
    if (req.url.startsWith('/api/token/')) return res.end(JSON.stringify({success: true, data: {total: 0, items: []}}));
    res.end(JSON.stringify({success: false}));
  });

  const port = await listen(t, adminHandler(auth, p1, 'chan1'));
  const base = 'http://127.0.0.1:' + port + '/family/api/admin/';
  const h = {Authorization: 'Bearer admin'};

  const analytics = await (await fetch(base + 'analytics?group=all', {headers: h})).json();
  assert.equal(analytics.totals.requests, 6);
  assert.equal(analytics.by_slot.length, 3);
  assert.equal(analytics.by_slot[2].group, 'family03');

  const reg = await (await fetch(base + 'registry?group=family03', {headers: h})).json();
  assert.equal(reg.member_profiles[0].member_id, 20);
  assert.deepEqual(reg.all_member_profiles.map(p => p.group), ['family01', 'family02', 'family03']);
  assert.equal(reg.nodes[0].id, 'fg-backend-03');

  const sys = await (await fetch(base + 'system?group=family03', {headers: h})).json();
  assert.deepEqual(sys.groups, ['family01', 'family02', 'family03']);
  assert.equal(sys.multi_group, true);
  assert.equal(Object.keys(sys.roster).length, 3);

  const summary = await (await fetch(base + 'newapi/summary', {headers: h})).json();
  assert.equal(summary.checks.some(c => c.scope === 'family03'), true);

  // Invalid FAMILY_PANEL_SOCKETS returns 503 fail-closed
  process.env.FAMILY_PANEL_SOCKETS = 'invalid';
  const badRes = await fetch(base + 'system?group=family01', {headers: h});
  assert.equal(badRes.status, 503);
});

test('admin API karing-menu serves admin-only disk JSON safely and never leaks paths', async t => {
  const {dir} = setupDualGroup(t);
  let user = {id: 1, role: 100, status: 1, group: 'default'};
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({
      success: true,
      data: req.url.endsWith('/sessions') ? [{current: true}] : user,
    }));
  });
  const back = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({}));
  });
  const port = await listen(t, adminHandler(auth, back, 'chan1'));
  const url = 'http://127.0.0.1:' + port + '/family/api/admin/karing-menu';
  const adminHeaders = {Authorization: 'Bearer admin'};

  delete process.env.FAMILY_KARING_MENU_FILE;
  t.after(() => { delete process.env.FAMILY_KARING_MENU_FILE; });

  // Unconfigured -> 200 configured:false
  const unconf = await fetch(url, {headers: adminHeaders});
  assert.equal(unconf.status, 200);
  assert.equal(unconf.headers.get('cache-control'), 'private, no-store');
  assert.equal(unconf.headers.get('cross-origin-resource-policy'), 'same-origin');
  const unconfBody = await unconf.json();
  assert.equal(unconfBody.configured, false);
  assert.deepEqual(unconfBody.nodes, []);

  // Auth / method / cross-site checks
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, {method: 'POST', headers: adminHeaders})).status, 405);
  assert.equal((await fetch(url, {headers: {...adminHeaders, 'sec-fetch-site': 'cross-site'}})).status, 403);
  user = {id: 2, role: 1, status: 1, group: 'family01'};
  assert.equal((await fetch(url, {headers: {Authorization: 'Bearer member'}})).status, 403);
  user = {id: 1, role: 100, status: 1, group: 'default'};

  // Valid synthetic JSON (also verifies preset.key preserved and invalid URI/IDs stripped)
  const menuPath = path.join(dir, 'synthetic-karing-menu.json');
  fs.writeFileSync(menuPath, JSON.stringify({
    generated_at: '2026-12-27 12:00 CST',
    groups: [{id: 'g1', short: '① 示例组', title: '① 合成示例组', warn: '仅供测试', vps_id: 'vps-g1'}],
    presets: [
      {key: 'demo-all', label: '示例合集', ids: ['n1', 'n-bad', 'ghost'], warn: true},
      {key: 'empty-preset', label: '空套菜', ids: ['ghost'], warn: false},
    ],
    nodes: [
      {id: 'n1', group: 'g1', title: '合成节点 A', protocol: 'Hysteria2', hop: '直连', endpoint: 'example.net:443/udp', note: 'Synthetic', tag: '演示', vps_id: 'vps-n1', uri: 'hysteria2://synth-token@example.net:443#DemoA'},
      {id: 'n-bad', group: 'g1', title: '非法协议', protocol: 'Other', hop: '直连', endpoint: 'bad', note: '', tag: '', uri: 'javascript:alert(1)'},
      {id: 'n-crlf', group: 'g1', title: '注入换行', protocol: 'VLESS-Reality', hop: '直连', endpoint: 'bad', note: '', tag: '', uri: 'vless://synth@example.net:443\ninjected'},
    ],
  }));
  process.env.FAMILY_KARING_MENU_FILE = menuPath;

  const okRes = await fetch(url, {headers: adminHeaders});
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.configured, true);
  assert.equal(okBody.nodes.length, 1);
  assert.equal(okBody.nodes[0].id, 'n1');
  assert.equal(okBody.nodes[0].vps_id, 'vps-n1');
  assert.equal(okBody.groups[0].vps_id, 'vps-g1');
  assert.equal(okBody.presets.length, 1);
  assert.equal(okBody.presets[0].key, 'demo-all');
  assert.deepEqual(okBody.presets[0].ids, ['n1']);

  // Malformed JSON -> 503 without leaking file path
  fs.writeFileSync(menuPath, '{broken json');
  const errRes = await fetch(url, {headers: adminHeaders});
  assert.equal(errRes.status, 503);
  const errText = await errRes.text();
  assert.doesNotMatch(errText, /synthetic-karing-menu\.json/);

  // Non-object JSON ([] / null), oversized (>256KB), directory path -> 503 without leaking path
  for (const badContent of ['[]', 'null', JSON.stringify({nodes: [], filler: 'x'.repeat(270 * 1024)})]) {
    fs.writeFileSync(menuPath, badContent);
    const badJsonRes = await fetch(url, {headers: adminHeaders});
    assert.equal(badJsonRes.status, 503);
    assert.doesNotMatch(await badJsonRes.text(), /synthetic-karing-menu\.json/);
  }
  process.env.FAMILY_KARING_MENU_FILE = dir;
  const dirRes = await fetch(url, {headers: adminHeaders});
  assert.equal(dirRes.status, 503);
  assert.doesNotMatch(await dirRes.text(), /admin-api-/);

  // Unexpected query param -> 400
  delete process.env.FAMILY_KARING_MENU_FILE;
  assert.equal((await fetch(url + '?extra=1', {headers: adminHeaders})).status, 400);

  // Fallback to $CREDENTIALS_DIRECTORY/karing-menu when env var is unset
  const credMenuPath = path.join(dir, 'karing-menu');
  fs.writeFileSync(credMenuPath, JSON.stringify({
    generated_at: '2026-12-27 14:10 CST',
    groups: [{id: 'cg', short: '凭据组', title: '凭据组', warn: ''}],
    presets: [],
    nodes: [{id: 'cn1', group: 'cg', title: '凭据节点', protocol: 'Hysteria2', hop: '直连', endpoint: 'cred.example.net:443', note: '', tag: '', uri: 'hysteria2://synth-cred@cred.example.net:443#C'}],
  }));
  const credRes = await fetch(url, {headers: adminHeaders});
  assert.equal(credRes.status, 200);
  const credBody = await credRes.json();
  assert.equal(credBody.configured, true);
  assert.equal(credBody.nodes[0].id, 'cn1');
});

test('admin API maintenance enforces auth, validates body, and switches state atomically', async t => {
  const {dir} = setupDualGroup(t);
  let user = {id: 1, role: 100, status: 1, group: 'default'};
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({
      success: true,
      data: req.url.endsWith('/sessions') ? [{current: true}] : user,
    }));
  });
  const back = await listen(t, (req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({}));
  });
  let chats = 2;
  const port = await listen(t, adminHandler(auth, back, 'chan1', {getActiveChats: () => chats}));
  const url = 'http://127.0.0.1:' + port + '/family/api/admin/maintenance';
  const adminHeaders = {Authorization: 'Bearer admin'};
  process.env.FAMILY_MAINTENANCE_FILE = path.join(dir, 'maintenance.json');
  t.after(() => { delete process.env.FAMILY_MAINTENANCE_FILE; });

  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, {method: 'DELETE', headers: adminHeaders})).status, 405);
  assert.equal((await fetch(url, {method: 'POST', headers: adminHeaders, body: '{}'})).status, 415);
  user = {id: 2, role: 1, status: 1, group: 'family01'};
  assert.equal((await fetch(url, {headers: {Authorization: 'Bearer member'}})).status, 403);
  user = {id: 1, role: 100, status: 1, group: 'default'};

  // Bad payload rejected
  assert.equal((await fetch(url, {
    method: 'POST',
    headers: {...adminHeaders, 'Content-Type': 'application/json'},
    body: JSON.stringify({active: 'yes'}),
  })).status, 400);

  // Enable while 2 chats active -> draining
  const onRes = await fetch(url, {
    method: 'POST',
    headers: {...adminHeaders, 'Content-Type': 'application/json'},
    body: JSON.stringify({active: true, message: '例行更新'}),
  });
  assert.equal(onRes.status, 200);
  const onBody = await onRes.json();
  assert.equal(onBody.active, true);
  assert.equal(onBody.phase, 'draining');
  assert.equal(onBody.active_chats, 2);
  assert.equal(onBody.writable, true);

  // Active chats drain to 0 -> GET switches to updating
  chats = 0;
  const updBody = await (await fetch(url, {headers: adminHeaders})).json();
  assert.equal(updBody.phase, 'updating');
  assert.equal(updBody.active_chats, 0);

  // Disable -> idle with finished_ms
  const offBody = await (await fetch(url, {
    method: 'POST',
    headers: {...adminHeaders, 'Content-Type': 'application/json'},
    body: JSON.stringify({active: false, message: ''}),
  })).json();
  assert.equal(offBody.active, false);
  assert.ok(offBody.finished_ms > 0);
});
