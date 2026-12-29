'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');

const maintenance = require('../family-maintenance');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('family-maintenance unit: atomic write, phase derivation, corrupt fallback, and payload copy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-maint-'));
  const file = path.join(dir, 'maintenance.json');
  const prevEnv = process.env.FAMILY_MAINTENANCE_FILE;
  process.env.FAMILY_MAINTENANCE_FILE = file;
  try {
    // Missing file -> idle
    assert.deepEqual(maintenance.readMaintenance({activeChats: 3}), {
      active: false, phase: 'idle', message: '', started_ms: 0, updated_ms: 0, finished_ms: 0,
    });

    // Enable maintenance -> draining when activeChats > 0, updating when 0
    maintenance.writeMaintenance({active: true, message: '修复长文超时\n第二行', nowMs: 1000});
    const d1 = maintenance.readMaintenance({activeChats: 2});
    assert.equal(d1.active, true);
    assert.equal(d1.phase, 'draining');
    assert.equal(d1.started_ms, 1000);
    assert.doesNotMatch(d1.message, /\n/);
    assert.equal(maintenance.maintenanceErrorPayload(d1).error.code, 503);
    assert.match(maintenance.maintenanceErrorPayload(d1).error.message, /自然收尾/);
    assert.match(maintenance.maintenanceErrorPayload(d1).error.message, /\/family/);

    // Updating message preserves started_ms
    maintenance.writeMaintenance({active: true, message: '新说明', nowMs: 2500});
    const d2 = maintenance.readMaintenance({activeChats: 0});
    assert.equal(d2.phase, 'updating');
    assert.equal(d2.started_ms, 1000);
    assert.match(maintenance.maintenanceErrorPayload(d2).error.message, /切换新版本/);

    // Finish maintenance sets finished_ms
    maintenance.writeMaintenance({active: false, message: '', nowMs: 5000});
    const done = maintenance.readMaintenance({activeChats: 0});
    assert.equal(done.active, false);
    assert.equal(done.phase, 'idle');
    assert.equal(done.finished_ms, 5000);

    // Corrupt file -> safe idle fallback
    fs.writeFileSync(file, '{broken');
    assert.equal(maintenance.readMaintenance({activeChats: 0}).active, false);
  } finally {
    if (prevEnv === undefined) delete process.env.FAMILY_MAINTENANCE_FILE;
    else process.env.FAMILY_MAINTENANCE_FILE = prevEnv;
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

test('router.js e2e: maintenance intercepts new chats, keeps inflight alive, and flips phases live', {timeout: 15000}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-maint-e2e-'));
  const maintFile = path.join(dir, 'maintenance.json');
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));

  let releaseSlow;
  let slowStarted;
  const slowStartedPromise = new Promise((r) => { slowStarted = r; });
  let upstreamChats = 0;

  const origin = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/v1/models') {
      res.writeHead(200, {'Content-Type': 'application/json'});
      return res.end(JSON.stringify({data: []}));
    }
    if (req.url === '/v1/chat/completions') {
      upstreamChats += 1;
      if (req.headers['x-slow'] === '1') {
        slowStarted();
        releaseSlow = () => {
          res.writeHead(200, {'Content-Type': 'application/json'});
          res.end(JSON.stringify({ok: 'slow-done'}));
        };
        return;
      }
      res.writeHead(200, {'Content-Type': 'application/json'});
      return res.end(JSON.stringify({ok: 'fast'}));
    }
    res.writeHead(404);
    res.end();
  });
  const dest = await listen(origin);
  t.after(() => {
    if (releaseSlow) releaseSlow();
    origin.close();
  });

  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));

  const child = spawn(process.execPath, [require.resolve('../router.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      DEST: String(dest),
      FAMILY_PUBLIC_DOMAIN: 'family.example.test',
      FAMILY_MAINTENANCE_FILE: maintFile,
    },
  });
  t.after(() => child.kill());

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(base + '/family/api/status');
      if (r.status === 200) break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  // 1) Start an inflight slow chat request
  const slowPromise = fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'x-slow': '1'},
    body: JSON.stringify({stream: false}),
  });
  await slowStartedPromise;

  // 2) Turn maintenance ON while slow request is still running
  const prevEnv = process.env.FAMILY_MAINTENANCE_FILE;
  process.env.FAMILY_MAINTENANCE_FILE = maintFile;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.FAMILY_MAINTENANCE_FILE;
    else process.env.FAMILY_MAINTENANCE_FILE = prevEnv;
  });
  maintenance.writeMaintenance({active: true, message: '测试发布', nowMs: Date.now()});

  // 3) Status reports draining (without exposing exact count)
  const stDrain = await (await fetch(base + '/family/api/status')).json();
  assert.equal(stDrain.active, true);
  assert.equal(stDrain.phase, 'draining');
  assert.equal('active_chats' in stDrain, false);

  // Method / cross-site checks on /family/api/status
  assert.equal((await fetch(base + '/family/api/status', {method: 'POST'})).status, 405);
  assert.equal((await fetch(base + '/family/api/status', {headers: {'sec-fetch-site': 'cross-site'}})).status, 403);

  // 4) New chat request gets blocked with Chinese 503 and does NOT hit upstream
  const blocked = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({stream: false}),
  });
  assert.equal(blocked.status, 503);
  assert.equal(blocked.headers.get('retry-after'), '15');
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.error.type, 'maintenance_mode');
  assert.match(blockedBody.error.message, /自然收尾/);
  assert.equal(upstreamChats, 1);

  // 5) /family and GET /v1/models remain accessible during maintenance
  assert.equal((await fetch(base + '/family')).status, 200);
  assert.equal((await fetch(base + '/v1/models')).status, 200);

  // 6) Release the slow inflight request -> finishes 200 cleanly -> status flips to updating
  releaseSlow();
  releaseSlow = null;
  const slowRes = await slowPromise;
  assert.equal(slowRes.status, 200);
  assert.equal((await slowRes.json()).ok, 'slow-done');

  await new Promise((r) => setTimeout(r, 80));
  const stUpdating = await (await fetch(base + '/family/api/status')).json();
  assert.equal(stUpdating.active, true);
  assert.equal(stUpdating.phase, 'updating');

  // 7) Finish maintenance -> status returns idle with finished_ms, new chat resumes 200
  maintenance.writeMaintenance({active: false, message: '', nowMs: Date.now()});
  const stDone = await (await fetch(base + '/family/api/status')).json();
  assert.equal(stDone.active, false);
  assert.ok(stDone.finished_ms > 0);

  const resumed = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({stream: false}),
  });
  assert.equal(resumed.status, 200);
  assert.equal(upstreamChats, 2);
});
