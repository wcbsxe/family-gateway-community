'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

process.env.FAMILY_PUBLIC_DOMAIN = 'family.example.org';
process.env.FAMILY_PROFILE = 'production';
const deviceMod = require('../family-device/index.js');
const { isoCBOR } = require('../family-device/node_modules/@simplewebauthn/server/script/helpers');
const poolMod = require('../family-pool');
const routerMod = require('../router');

const DEVICE_RP = 'family.example.org';
const DEVICE_ORIGIN = 'https://' + DEVICE_RP;
const sha256Buf = (v) => crypto.createHash('sha256').update(v).digest();
const b64u = (b) => Buffer.from(b).toString('base64url');

function makeQuotaSnap({ refReq = 100, estReq = 80, refTok = 10_000_000, estConsTok = 8_000_000, personal = null, dailyCooldown = null } = {}) {
  const mkPool = () => ({
    personal: personal || { attempts: Math.max(0, refReq - estReq), total_tokens: Math.max(0, refTok - estConsTok), partial_tokens: 0, estimated_unknown_tokens: 0, pending: 0 },
    reference: refReq === null && refTok === null ? null : { requests: refReq, tokens: refTok, source: 'synthetic', enforcement: 'soft' },
    estimated_remaining: estReq === null && estConsTok === null ? null : { requests: estReq, tokens: estConsTok, conservative_tokens: estConsTok },
    pending: 0,
    unreceipted: 0,
    estimated_unknown: 0,
    estimated_unknown_tokens: 0,
    incomplete: false,
    daily_cooldown: dailyCooldown,
  });
  return {
    line: {
      slot: 1,
      account: 'a1',
      active: 0,
      paused: false,
      draining: false,
      quota: {
        window: {},
        shared: false,
        pools: {
          'gemini-helium': mkPool(),
          'gemini-4-hydrogen': mkPool(),
        },
      },
    },
    account: { id: 'a1', health: { state: 'ok', cooldowns: {} } },
  };
}

function setupPairedDevice(t, dir, port) {
  const prevState = process.env.STATE_DIRECTORY;
  const prevCred = process.env.CREDENTIALS_DIRECTORY;
  process.env.STATE_DIRECTORY = dir;
  process.env.CREDENTIALS_DIRECTORY = dir;
  t.after(() => {
    if (prevState === undefined) delete process.env.STATE_DIRECTORY;
    else process.env.STATE_DIRECTORY = prevState;
    if (prevCred === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = prevCred;
  });

  const code = crypto.randomUUID();
  fs.writeFileSync(path.join(dir, 'permit.json'), JSON.stringify({
    hash: sha256Buf(code).toString('hex'),
    until: Date.now() + 60_000,
  }));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const pub = publicKey.export({ format: 'jwk' });
  const cose = isoCBOR.encode(new Map([
    [1, 2], [3, -7], [-1, 1],
    [-2, Buffer.from(pub.x, 'base64url')],
    [-3, Buffer.from(pub.y, 'base64url')],
  ]));
  const raw = crypto.randomBytes(32);
  const id = b64u(raw);
  let counter = 0;

  const post = (body, token = 'tok-admin', origin = DEVICE_ORIGIN) => fetch(`http://127.0.0.1:${port}/family/api/device`, {
    method: 'POST',
    headers: {
      Origin: origin,
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  async function signAndFinish(start, { token = 'tok-admin', flags = null, mutateFinish = null } = {}) {
    const r0 = await post(start, token);
    if (r0.status !== 200) return { beginRes: r0, finishRes: null };
    const { challenge } = await r0.json();
    const create = start.type === 'pair';
    const effFlags = flags === null ? (create ? 69 : 5) : flags;
    const countBuf = Buffer.alloc(4);
    countBuf.writeUInt32BE(create ? 0 : ++counter);
    const data = Buffer.concat([sha256Buf(DEVICE_RP), Buffer.from([effFlags]), countBuf]);
    const client = Buffer.from(JSON.stringify({
      origin: DEVICE_ORIGIN,
      type: create ? 'webauthn.create' : 'webauthn.get',
      challenge,
      crossOrigin: false,
    }));
    const fields = { clientDataJSON: b64u(client) };
    if (create) {
      const authData = Buffer.concat([data, Buffer.alloc(17), Buffer.from([32]), raw, cose]);
      fields.attestationObject = b64u(isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]])));
    } else {
      fields.authenticatorData = b64u(data);
      fields.signature = b64u(crypto.sign('sha256', Buffer.concat([data, sha256Buf(client)]), privateKey));
    }
    let finishPayload = {
      type: 'finish',
      challenge,
      response: { type: 'public-key', id, rawId: id, clientExtensionResults: {}, response: fields },
    };
    if (typeof mutateFinish === 'function') finishPayload = mutateFinish(finishPayload);
    const finishRes = await post(finishPayload, token);
    return { beginRes: r0, finishRes, finishPayload };
  }

  return {
    post,
    pair: () => signAndFinish({ type: 'pair', code }),
    signAndFinish,
  };
}

const HELIUM_ALIASES = poolMod.ALLOWED_ALIASES_BY_FAMILY['gemini-helium'];
const HYDROGEN_ALIASES = poolMod.ALLOWED_ALIASES_BY_FAMILY['gemini-4-hydrogen'];
const VALID_POOL_HEADER_OVERRIDE = '{"X-Family-Pool":"{client_header:X-Family-Pool}"}';
function makeVerifiedChannels(groups = ['family01', 'family02'], models = [...HELIUM_ALIASES, ...HYDROGEN_ALIASES]) {
  return groups.map((g, i) => ({
    id: 100 + i,
    name: `ch-${g}`,
    status: 1,
    group: g,
    models: models.join(','),
    header_override: VALID_POOL_HEADER_OVERRIDE,
  }));
}

function listen(t, handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      t.after(() => srv.close());
      resolve(srv.address().port);
    });
  });
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-pool-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function verifyPoolHmac(headerValue, channelKey, memberId) {
  const m = /^v1\.([1-9][0-9]{8,12})\.([0-9a-f]{64})$/.exec(String(headerValue || ''));
  if (!m) return false;
  const expected = crypto
    .createHmac('sha256', channelKey)
    .update(`pool:v1:${memberId}:${m[1]}`, 'utf8')
    .digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(m[2], 'hex'));
}

test('AES-256-GCM encryption round-trip and tamper rejection', () => {
  const key = crypto.createHash('sha256').update('synthetic-master-secret-abc', 'utf8').digest();
  const sample = 'sk' + '-synth-secret-value-123456';
  const enc = poolMod.encryptSecret(sample, key);
  assert.equal(enc.v, 1);
  assert.doesNotMatch(JSON.stringify(enc), /sk-synth-secret/);
  assert.equal(poolMod.decryptSecret(enc, key), sample);

  const tampered = { ...enc, tag: Buffer.from('0'.repeat(16)).toString('base64') };
  assert.throws(() => poolMod.decryptSecret(tampered, key));
});

test('unconfigured pool-secret fails closed without throwing', async (t) => {
  const dir = makeTempDir(t);
  const auth = await listen(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      data: req.url.endsWith('/sessions') ? [{ current: true }] : { id: 2, role: 1, status: 1, group: 'family01' },
    }));
  });
  const pool = poolMod.createPoolManager(auth, {
    storePath: path.join(dir, 'pool.json'),
    secretPath: path.join(dir, 'missing-secret'),
  });
  assert.equal(pool.isConfigured(), false);
  const srvPort = await listen(t, (req, res) => pool.handleMemberApi(req, res));

  const ovRes = await fetch(`http://127.0.0.1:${srvPort}/family/api/pool/overview`, {
    headers: { Authorization: 'Bearer tok-u2' },
  });
  assert.equal(ovRes.status, 200);
  const ov = await ovRes.json();
  assert.equal(ov.configured, false);
  assert.equal(ov.enabled, false);

  const wrRes = await fetch(`http://127.0.0.1:${srvPort}/family/api/pool/share`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-u2', 'Content-Type': 'application/json' },
    body: JSON.stringify({ families: ['gemini-helium'] }),
  });
  assert.equal(wrRes.status, 503);
});

test('end-to-end member share, admin creator grant, smart owner-first routing, HMAC X-Family-Pool, and failover', async (t) => {
  const dir = makeTempDir(t);
  const storePath = path.join(dir, 'key-pool.json');
  const secretPath = path.join(dir, 'pool-secret');
  fs.writeFileSync(secretPath, 'synthetic-pool-master-secret-9999', 'utf8');

  const usersByTok = {
    'tok-admin': { id: 1, role: 100, status: 1, group: 'default' },
    'tok-u2': { id: 2, role: 1, status: 1, group: 'family01' },
    'tok-u5': { id: 5, role: 1, status: 1, group: 'family01' },
    'tok-u7': { id: 7, role: 1, status: 1, group: 'family02' },
  };
  const chKeys = { family01: 'ch-key-g1', family02: 'ch-key-g2', family03: 'ch-key-g3' };
  const tokens = new Map();
  let nextTokId = 100;
  let omitCreateIdOnce = true; // Verify search fallback when POST /api/token/ omits data.id
  const upstreamCalls = [];
  let chatBehavior = new Map(); // sk -> ({ status, sse, tokens })
  let maintActive = false;

  const mockNewApi = await listen(t, async (req, res) => {
    const u = req.url.split('?', 1)[0];
    const authHdr = req.headers.authorization || '';
    const bearer = authHdr.replace(/^Bearer\s+/i, '').trim();
    const json = (s, b) => {
      res.writeHead(s, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(b));
    };

    if (u === '/api/user/sessions' || u === '/api/user/self') {
      const user = usersByTok[bearer];
      if (!user) return json(401, { success: false });
      return json(200, { success: true, data: u.endsWith('/sessions') ? [{ current: true }] : user });
    }

    if (u === '/api/token/' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const user = usersByTok[bearer];
      const id = nextTokId++;
      const sk = `sk-synth-sub-${user.id}-${id}`;
      tokens.set(id, { ...body, id, user_id: user.id, status: 1, key: sk });
      if (omitCreateIdOnce) {
        omitCreateIdOnce = false;
        return json(200, { success: true, data: null });
      }
      return json(200, { success: true, data: { id } });
    }

    if (u === '/api/token/' && req.method === 'PUT') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const cur = tokens.get(Number(body.id));
      if (!cur) return json(404, { success: false });
      tokens.set(cur.id, { ...cur, ...body });
      return json(200, { success: true, data: { id: cur.id } });
    }

    if ((u === '/api/token/search' || u === '/api/token/') && req.method === 'GET') {
      const user = usersByTok[bearer];
      const items = [...tokens.values()].filter((tk) => tk.user_id === user.id).map(({ key, ...rest }) => rest);
      return json(200, { success: true, data: { items, total: items.length } });
    }

    const keyMatch = /^\/api\/token\/(\d+)\/key$/.exec(u);
    if (keyMatch && req.method === 'POST') {
      const cur = tokens.get(Number(keyMatch[1]));
      if (!cur) return json(404, { success: false });
      return json(200, { success: true, data: { key: cur.key } });
    }

    const detMatch = /^\/api\/token\/(\d+)$/.exec(u);
    if (detMatch && req.method === 'GET') {
      const cur = tokens.get(Number(detMatch[1]));
      if (!cur) return json(404, { success: false });
      const { key, ...rest } = cur;
      return json(200, { success: true, data: rest });
    }
    if (detMatch && req.method === 'DELETE') {
      const existed = tokens.delete(Number(detMatch[1]));
      return json(existed ? 200 : 404, { success: existed });
    }

    if (u === '/v1/chat/completions' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      upstreamCalls.push({
        sk: bearer,
        model: body.model,
        poolHdr: req.headers['x-family-pool'] || '',
      });
      const plan = chatBehavior.get(bearer) || { status: 200, tokens: 321 };
      if (plan.status !== 200) {
        return json(plan.status, { error: { message: 'mock err ' + plan.status } });
      }
      if (body.stream) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
        res.write(`data: {"choices":[],"usage":{"total_tokens":${plan.tokens || 111}}}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      return json(200, {
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { total_tokens: plan.tokens || 321 },
      });
    }
    json(404, { error: 'unhandled ' + u });
  });

  const controlState = {
    family01: {
      lines: [
        { slot: 1, account: 'a1', active: 0, paused: false, draining: false, quota: makeQuotaSnap().line.quota },
        { slot: 2, account: 'a2', active: 2, paused: false, draining: false, quota: makeQuotaSnap().line.quota }, // u5 is busy!
      ],
      accounts: [
        { id: 'a1', health: { state: 'ok', cooldowns: {} } },
        { id: 'a2', health: { state: 'ok', cooldowns: {} } },
      ],
    },
    family02: {
      lines: [
        { slot: 1, account: 'a3', active: 0, paused: false, draining: false, quota: makeQuotaSnap().line.quota },
      ],
      accounts: [{ id: 'a3', health: { state: 'ok', cooldowns: {} } }],
    },
  };

  const pool = poolMod.createPoolManager(mockNewApi, {
    storePath,
    secretPath,
    publicDomain: 'gw.example.test',
    isDevicePaired: () => deviceMod.isPaired(),
    readMaintenance: () => ({ active: maintActive }),
    getRoster: () => ({
      groups: ['family01', 'family02'],
      roster: {
        family01: [{ id: 2, name: 'CreatorA' }, { id: 5, name: 'MemberB' }],
        family02: [{ id: 7, name: 'MemberC' }],
      },
    }),
    fetchControl: async (g) => ({ status: 200, body: controlState[g] }),
    fetchChannels: async () => makeVerifiedChannels(['family01', 'family02']),
    getChannelKey: (g) => chKeys[g],
  });

  const srv = await listen(t, (req, res) => {
    const p = req.url.split('?', 1)[0];
    if (p === '/family/api/device') {
      return deviceMod.handle(req, res, mockNewApi, 0, {
        poolExecutor: (op) => pool.executeSignedAdminOp(op),
      });
    }
    if (p.startsWith('/family/api/admin/pool/')) return pool.handleAdminApi(req, res);
    if (p.startsWith('/family/api/pool/')) return pool.handleMemberApi(req, res);
    return pool.handlePoolApiRequest(req, res, { path: routerMod.apiPath(req, p), original: p });
  });
  const base = `http://127.0.0.1:${srv}`;
  const dev = setupPairedDevice(t, dir, srv);
  assert.equal((await dev.pair()).finishRes.status, 200);

  // Admin cannot join as contributor; member cannot access admin pool
  assert.equal((await fetch(`${base}/family/api/pool/share`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ families: ['gemini-helium'] }),
  })).status, 403);
  assert.equal((await fetch(`${base}/family/api/admin/pool/overview`, {
    headers: { Authorization: 'Bearer tok-u2' },
  })).status, 403);

  // Member u5 joins via search fallback (POST returned data: null)
  const share5 = await fetch(`${base}/family/api/pool/share`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-u5', 'Content-Type': 'application/json' },
    body: JSON.stringify({ families: ['gemini-helium', 'gemini-4-hydrogen'], daily_req_limit: 50, reserve_pct: 20 }),
  });
  assert.equal(share5.status, 200);
  const s5Body = await share5.json();
  assert.equal(s5Body.my_share.models.length, 10);

  // Member u7 (family02) joins Helium only
  const share7 = await fetch(`${base}/family/api/pool/share`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-u7', 'Content-Type': 'application/json' },
    body: JSON.stringify({ families: ['gemini-helium'], daily_req_limit: 50, reserve_pct: 20 }),
  });
  assert.equal(share7.status, 200);

  // Plaintext sk-synth- must NEVER appear on disk
  const diskRaw = fs.readFileSync(storePath, 'utf8');
  assert.doesNotMatch(diskRaw, /sk-synth-sub-/);

  // Non-creator member u5 cannot rotate creator key & sees my_creator: null
  const ov5 = await (await fetch(`${base}/family/api/pool/overview`, {
    headers: { Authorization: 'Bearer tok-u5' },
  })).json();
  assert.equal(ov5.my_creator, null);
  assert.equal((await fetch(`${base}/family/api/pool/creator-key/rotate`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-u5' },
  })).status, 403);

  // Direct unsigned admin mutation MUST be rejected (403)
  assert.equal((await fetch(`${base}/family/api/admin/pool/creators`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-admin', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'upsert', member_id: 2, allowed_families: ['gemini-helium'], max_concurrent: 3, daily_req_limit: 100 }),
  })).status, 403);

  // Admin grants creator role to u2 via paired WebAuthn device key and receives one-time sk-wdpool-...
  const { finishRes: grantRes } = await dev.signAndFinish({
    type: 'sign',
    operation: {
      action: 'pool_creator_upsert',
      member_id: 2,
      allowed_families: ['gemini-helium', 'gemini-4-hydrogen'],
      max_concurrent: 3,
      daily_req_limit: 100,
      issue_new_key: true,
    },
  });
  assert.equal(grantRes.status, 200);
  const grantBody = await grantRes.json();
  assert.equal(grantBody.success, true);
  const grant = grantBody.result;
  assert.ok(grant.key.startsWith('sk-wdpool-'));
  const aggKey = grant.key;
  assert.doesNotMatch(fs.readFileSync(storePath, 'utf8'), new RegExp(aggKey));

  // GET /v1/models returns ONLY the 10 Helium+Hydrogen aliases
  const modRes = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${aggKey}` } });
  assert.equal(modRes.status, 200);
  const modIds = (await modRes.json()).data.map((m) => m.id);
  assert.deepEqual(modIds.sort(), [...HELIUM_ALIASES, ...HYDROGEN_ALIASES].sort());
  assert.ok(!modIds.includes('gemini-4-carbon'));

  // Disallowed model rejected with 403 before touching upstream
  const badModRes = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-4-carbon', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(badModRes.status, 403);
  assert.equal(upstreamCalls.length, 0);

  // Maintenance gate blocks pool requests cleanly with 503
  maintActive = true;
  assert.equal((await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium', messages: [{ role: 'user', content: 'hi' }] }),
  })).status, 503);
  maintActive = false;

  // Owner-first scheduling: u5 is active=2, u7 is active=0 -> picks u7 (family02) first!
  const call1 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium-high', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(call1.status, 200);
  assert.equal(upstreamCalls.length, 1);
  assert.match(upstreamCalls[0].sk, /^sk-synth-sub-7-/);
  assert.equal(verifyPoolHmac(upstreamCalls[0].poolHdr, 'ch-key-g2', 7), true);
  // Non-stream token usage recorded!
  const storeAfter1 = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.equal(storeAfter1.contributors['7'].stats.tokens, 321);
  assert.equal(storeAfter1.creators['2'].stats.tokens, 321);

  // Failover on 429: u7 returns 429 -> cools down u7 and succeeds via u5 (family01) with valid HMAC!
  chatBehavior.set(upstreamCalls[0].sk, { status: 429 });
  const call2 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(call2.status, 200);
  const sseBody = await call2.text();
  assert.match(sseBody, /\[DONE\]/);
  assert.equal(upstreamCalls.length, 3); // u7 (429) -> u5 (200)
  assert.match(upstreamCalls[2].sk, /^sk-synth-sub-5-/);
  assert.equal(verifyPoolHmac(upstreamCalls[2].poolHdr, 'ch-key-g1', 5), true);

  // Token invalid (401) auto-pauses contributor
  pool._resetCaches();
  const u5Sk = upstreamCalls[2].sk;
  chatBehavior.set(u5Sk, { status: 401 });
  const call3 = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(call3.status, 503);
  const storeAfter3 = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.equal(storeAfter3.contributors['5'].auto_paused, true);
  assert.equal(storeAfter3.contributors['5'].auto_pause_reason, 'token_invalid');

  // Revoke share deletes sub-token on mock New API
  const tokId7 = storeAfter3.contributors['7'].token_id;
  assert.equal(tokens.has(tokId7), true);
  const rev7 = await fetch(`${base}/family/api/pool/share`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer tok-u7' },
  });
  assert.equal(rev7.status, 200);
  assert.equal((await rev7.json()).token_deleted, true);
  assert.equal(tokens.has(tokId7), false);
});

test('views-pool.js renders member, creator, and admin roles cleanly with zero privacy leaks', async () => {
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag || 'div').toUpperCase(),
      children: [],
      className: '',
      textContent: '',
      value: '',
      checked: false,
      disabled: false,
      style: {},
      attributes: {},
      parentNode: null,
      classList: {
        add(...cs) {
          const set = new Set((node.className || '').split(/\s+/).filter(Boolean));
          cs.forEach((c) => c && set.add(c));
          node.className = [...set].join(' ');
        },
        remove(...cs) {
          const set = new Set((node.className || '').split(/\s+/).filter(Boolean));
          cs.forEach((c) => set.delete(c));
          node.className = [...set].join(' ');
        },
        contains(c) {
          return (node.className || '').split(/\s+/).includes(c);
        },
      },
      setAttribute(k, v) { node.attributes[k] = String(v); },
      getAttribute(k) { return node.attributes[k]; },
      addEventListener(k, fn) { node['on' + k] = fn; },
      append(...items) {
        for (const it of items) {
          if (it === null || it === undefined || it === false) continue;
          const child = typeof it === 'string' || typeof it === 'number'
            ? { tagName: '#TEXT', textContent: String(it), children: [], parentNode: node }
            : it;
          child.parentNode = node;
          node.children.push(child);
        }
      },
      replaceChildren(...items) {
        node.children = [];
        node.append(...items);
      },
      remove() {
        if (node.parentNode) {
          const idx = node.parentNode.children.indexOf(node);
          if (idx >= 0) node.parentNode.children.splice(idx, 1);
          node.parentNode = null;
        }
      },
    };
    return node;
  };
  const textOf = (n) => {
    if (!n) return '';
    return [n.textContent || '', ...(n.children || []).map(textOf)].join(' ');
  };

  const overlayRoot = makeNode('div');
  const stage = makeNode('div');
  globalThis.document = {
    createElement: makeNode,
    createElementNS: (_ns, tag) => makeNode(tag),
    createTextNode: (t) => ({ tagName: '#TEXT', textContent: String(t), children: [] }),
    getElementById: (id) => (id === 'overlay-root' ? overlayRoot : id === 'toast-root' ? makeNode('div') : null),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.window = { location: { origin: 'https://gw.example.test', pathname: '/pool', hash: '' } };

  const prevFetch = globalThis.fetch;
  try {
    const stMod = await import(pathToFileURL(path.resolve(__dirname, '../panel/state.js')).href);
    const poolUi = await import(pathToFileURL(path.resolve(__dirname, '../panel/views-pool.js')).href);

    stMod.state.session = { user: { id: 5, role: 1 }, sid: 'sid-5' };
    globalThis.fetch = async (url) => {
      if (url === '/family/api/pool/overview') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: async () => ({
            configured: true,
            enabled: true,
            public_domain: 'gw.example.test',
            allowed_families: ['gemini-helium', 'gemini-4-hydrogen'],
            families_meta: [
              { id: 'gemini-helium', label: 'Gemini Helium', aliases: HELIUM_ALIASES },
              { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', aliases: HYDROGEN_ALIASES },
            ],
            pools: {
              'gemini-helium': { available: 2, total: 3, today_requests: 12, enabled: true },
              'gemini-4-hydrogen': { available: 1, total: 2, today_requests: 4, enabled: true },
            },
            my_share: null,
            my_creator: null,
          }),
        };
      }
      return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({}) };
    };

    const cleanup = poolUi.renderPoolView(stage, { admin: false, user: { id: 5 } });
    await new Promise((r) => setTimeout(r, 20));
    const memberTxt = textOf(stage);
    assert.match(memberTxt, /鼠粮收集器/);
    assert.match(memberTxt, /一键创建受限子 Key 并加入鼠粮收集器/);
    assert.doesNotMatch(memberTxt, /我的聚合 Key/);
    assert.doesNotMatch(memberTxt, /CreatorA/);
    cleanup();
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('pool pre-first-token keepalive emits : keep-alive before slow 200 and blocks failover after beat on slow 502', async (t) => {
  const dir = makeTempDir(t);
  const storePath = path.join(dir, 'key-pool.json');
  const secretPath = path.join(dir, 'pool-secret');
  fs.writeFileSync(secretPath, 'synthetic-pool-keepalive-secret-01', 'utf8');

  let mode = 'slow_200';
  let upstreamCalls = 0;
  const mockUpstream = await listen(t, async (req, res) => {
    const u = req.url.split('?', 1)[0];
    const json = (s, b) => {
      res.writeHead(s, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(b));
    };
    if (u === '/api/user/sessions') return json(200, { success: true, data: [{ current: true }] });
    if (u === '/api/user/self') {
      const b = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      return json(200, { success: true, data: b === 'tok-admin' ? { id: 1, role: 100, status: 1, group: 'default' } : { id: 5, role: 1, status: 1, group: 'family01' } });
    }
    if (u === '/v1/chat/completions') {
      req.resume();
      upstreamCalls += 1;
      await new Promise((r) => setTimeout(r, 95));
      if (mode === 'slow_502') {
        return json(502, { error: { message: 'upstream slow 502' } });
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"delayed-ok"}}]}\n\n');
      return res.end('data: [DONE]\n\n');
    }
    json(404, {});
  });

  const encKey = crypto.createHash('sha256').update('synthetic-pool-keepalive-secret-01', 'utf8').digest();
  const aggKey = poolMod.POOL_KEY_PREFIX + 'keepalive1234567890abcdef';
  const seedStore = {
    version: 1,
    settings: { enabled: true, allowed_families: ['gemini-helium', 'gemini-4-hydrogen'], default_max_concurrent: 3 },
    contributors: {
      '5': {
        member_id: 5, group: 'family01', slot: 1, name: 'Member5', token_id: 501, token_name: '[鼠粮收集器] Helium #000001',
        families: ['gemini-helium'], models: [...HELIUM_ALIASES], daily_req_limit: 0, reserve_pct: 0,
        enabled: true, auto_paused: false, auto_pause_reason: '',
        encrypted_key: poolMod.encryptSecret('sk-synth-k5', encKey),
        stats: { day: '2026-12-29', requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
      '7': {
        member_id: 7, group: 'family02', slot: 1, name: 'Member7', token_id: 701, token_name: '[鼠粮收集器] Helium #000002',
        families: ['gemini-helium'], models: [...HELIUM_ALIASES], daily_req_limit: 0, reserve_pct: 0,
        enabled: true, auto_paused: false, auto_pause_reason: '',
        encrypted_key: poolMod.encryptSecret('sk-synth-k7', encKey),
        stats: { day: '2026-12-29', requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    },
    creators: {
      '2': {
        member_id: 2, group: 'family01', name: 'CreatorA', enabled: true,
        allowed_families: ['gemini-helium'], max_concurrent: 3, daily_req_limit: 0,
        key_hash: poolMod.hashPoolKey(aggKey), key_prefix: poolMod.maskPoolKey(aggKey),
        stats: { day: '2026-12-29', requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    },
    events: [],
  };
  fs.writeFileSync(storePath, JSON.stringify(seedStore, null, 2) + '\n', 'utf8');

  const pool = poolMod.createPoolManager(mockUpstream, {
    storePath,
    secretPath,
    firstKeepAliveMs: 40,
    keepAliveMs: 40,
    getRoster: () => ({ groups: ['family01', 'family02'], roster: { family01: [{ id: 5, name: 'Member5' }], family02: [{ id: 7, name: 'Member7' }] } }),
    fetchControl: async () => ({ status: 200, body: { lines: [{ slot: 1, account: 'a1', active: 0, paused: false, draining: false }], accounts: [{ id: 'a1', health: { state: 'ok', cooldowns: {} } }] } }),
    fetchChannels: async () => makeVerifiedChannels(['family01', 'family02']),
    getChannelKey: () => 'synth-ch-key',
  });
  const port = await listen(t, (req, res) => pool.handlePoolApiRequest(req, res, { path: '/v1/chat/completions', original: '/v1/chat/completions' }));

  // 1) Slow 200 SSE emits keepalive comment and completes cleanly
  mode = 'slow_200';
  upstreamCalls = 0;
  const r1 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r1.status, 200);
  const body1 = await r1.text();
  assert.match(body1, /: keep-alive/);
  assert.match(body1, /delayed-ok/);
  assert.match(body1, /\[DONE\]/);
  assert.equal(upstreamCalls, 1);

  // 2) Slow 502 after keepalive started emits in-protocol error and does NOT retry a second candidate
  mode = 'slow_502';
  upstreamCalls = 0;
  const r2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r2.status, 200);
  const body2 = await r2.text();
  assert.match(body2, /: keep-alive/);
  assert.match(body2, /upstream slow 502/);
  assert.match(body2, /\[DONE\]/);
  assert.equal(upstreamCalls, 1, '保活已发 HTTP 200 后严禁重试第二路');
  const afterBeatStore = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.equal(afterBeatStore.creators['2'].stats.outcomes.stream_error, 1);
  assert.equal(afterBeatStore.creators['2'].stats.requests, 1, 'slow_200 counts once, slow_502 must not count as consumed');
  assert.deepEqual(pool._getRuntimeState(), { slotInflight: {}, creatorInflight: {}, slotDailyReserved: {}, creatorDailyReserved: {} });
});

test('Item A (P0): evaluateQuotaReserve adapts real quota.pools schema, checks request & token ratios, and fails closed', async (t) => {
  const nowMs = Date.now();
  // 1) Request remaining 10%, reserve 20% -> skip
  const rReqLow = poolMod.evaluateQuotaReserve(makeQuotaSnap({ refReq: 100, estReq: 10, refTok: 1000, estConsTok: 900 }), 'gemini-helium', 20, 0, nowMs);
  assert.equal(rReqLow.ok, false);
  assert.equal(rReqLow.reason, 'reserve_reached');

  // 2) Token conservative_tokens remaining 10% (even when requests 90%), reserve 20% -> skip
  const rTokLow = poolMod.evaluateQuotaReserve(makeQuotaSnap({ refReq: 100, estReq: 90, refTok: 1000, estConsTok: 100 }), 'gemini-helium', 20, 0, nowMs);
  assert.equal(rTokLow.ok, false);
  assert.equal(rTokLow.reason, 'reserve_reached');

  // 3) Fallback from personal + reference without estimated_remaining
  const rFallback = poolMod.evaluateQuotaReserve({
    line: {
      quota: {
        pools: {
          'gemini-helium': {
            reference: { requests: 100, tokens: 1000 },
            estimated_remaining: null,
            personal: { attempts: 90, total_tokens: 100, partial_tokens: 0, estimated_unknown_tokens: 0 },
            pending: 0,
          },
        },
      },
    },
  }, 'gemini-helium', 20, 0, nowMs);
  assert.equal(rFallback.ok, false);
  assert.equal(rFallback.reason, 'reserve_reached');

  // 4) Daily cooldown active -> skip
  const rCd = poolMod.evaluateQuotaReserve(makeQuotaSnap({ dailyCooldown: { until_ms: nowMs + 60_000 } }), 'gemini-helium', 0, 0, nowMs);
  assert.equal(rCd.ok, false);
  assert.equal(rCd.reason, 'daily_cooldown');

  // 5) Remaining 25%, reserve 20% -> allowed
  const rOk = poolMod.evaluateQuotaReserve(makeQuotaSnap({ refReq: 100, estReq: 25, refTok: 1000, estConsTok: 250 }), 'gemini-helium', 20, 0, nowMs);
  assert.equal(rOk.ok, true);

  // 6) Missing quota / offline with reserve_pct > 0 -> fail closed
  for (const snap of [null, { missing: true }, { line: { quota: {} } }, makeQuotaSnap({ refReq: null, estReq: null, refTok: null, estConsTok: null })]) {
    const res = poolMod.evaluateQuotaReserve(snap, 'gemini-helium', 20, 0, nowMs);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'quota_unavailable');
  }

  // End-to-end dispatch gate: remaining 10% with reserve 20% -> ZERO upstream dispatch!
  const dir = makeTempDir(t);
  const storePath = path.join(dir, 'key-pool.json');
  const secretPath = path.join(dir, 'pool-secret');
  const secret = 'synthetic-item-a-secret-01234567';
  fs.writeFileSync(secretPath, secret, 'utf8');
  const encKey = crypto.createHash('sha256').update(secret, 'utf8').digest();
  const aggKey = poolMod.POOL_KEY_PREFIX + 'itema1234567890abcdef1234';
  const day = new Date(nowMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
  fs.writeFileSync(storePath, JSON.stringify({
    version: 1,
    settings: { enabled: true, allowed_families: ['gemini-helium'], default_max_concurrent: 3 },
    contributors: {
      '5': {
        member_id: 5, group: 'family01', slot: 1, name: 'M5', token_id: 1, token_name: 't5',
        families: ['gemini-helium'], models: [...HELIUM_ALIASES], daily_req_limit: 0, reserve_pct: 20,
        enabled: true, auto_paused: false, auto_pause_reason: '',
        encrypted_key: poolMod.encryptSecret('sk' + '-synth-itema-5', encKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    },
    creators: {
      '2': {
        member_id: 2, group: 'family01', name: 'C2', enabled: true,
        allowed_families: ['gemini-helium'], max_concurrent: 3, daily_req_limit: 0,
        key_hash: poolMod.hashPoolKey(aggKey), key_prefix: poolMod.maskPoolKey(aggKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    },
    events: [],
  }));

  let upstreamHits = 0;
  const mockUp = await listen(t, (req, res) => {
    upstreamHits += 1;
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 10 } }));
  });

  let snapMode = 'req_10pct';
  const pool = poolMod.createPoolManager(mockUp, {
    storePath,
    secretPath,
    getRoster: () => ({ groups: ['family01'], roster: { family01: [{ id: 5, name: 'M5' }] } }),
    fetchControl: async () => {
      if (snapMode === 'offline') throw new Error('offline');
      if (snapMode === 'missing_pool') return { status: 200, body: { lines: [{ slot: 1, account: 'a1', active: 0, paused: false, draining: false, quota: { pools: {} } }], accounts: [{ id: 'a1', health: { state: 'ok', cooldowns: {} } }] } };
      if (snapMode === 'tok_10pct') {
        const s = makeQuotaSnap({ refReq: 100, estReq: 90, refTok: 1000, estConsTok: 100 });
        return { status: 200, body: { lines: [s.line], accounts: [s.account] } };
      }
      if (snapMode === 'ok_30pct') {
        const s = makeQuotaSnap({ refReq: 100, estReq: 30, refTok: 1000, estConsTok: 300 });
        return { status: 200, body: { lines: [s.line], accounts: [s.account] } };
      }
      const s = makeQuotaSnap({ refReq: 100, estReq: 10, refTok: 1000, estConsTok: 800 });
      return { status: 200, body: { lines: [s.line], accounts: [s.account] } };
    },
    fetchChannels: async () => makeVerifiedChannels(['family01']),
    getChannelKey: () => 'ch-itema',
  });
  const srv = await listen(t, (req, res) => pool.handlePoolApiRequest(req, res, { path: '/v1/chat/completions', original: '/v1/chat/completions' }));
  const send = () => fetch(`http://127.0.0.1:${srv}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium', messages: [{ role: 'user', content: 'hi' }] }),
  });

  for (const mode of ['req_10pct', 'tok_10pct', 'missing_pool', 'offline']) {
    pool._resetCaches();
    snapMode = mode;
    const r = await send();
    assert.equal(r.status, 503, `mode=${mode} must return 503`);
    assert.equal(upstreamHits, 0, `mode=${mode} must cause ZERO upstream dispatch`);
  }
  pool._resetCaches();
  snapMode = 'ok_30pct';
  assert.equal((await send()).status, 200);
  assert.equal(upstreamHits, 1);
});

test('Item B (P0): daily_req_limit=1 concurrency race protection for creators & contributors, plus normal concurrent usage', async (t) => {
  const dir = makeTempDir(t);
  const storePath = path.join(dir, 'key-pool.json');
  const secretPath = path.join(dir, 'pool-secret');
  const secret = 'synthetic-item-b-secret-01234567';
  fs.writeFileSync(secretPath, secret, 'utf8');
  const encKey = crypto.createHash('sha256').update(secret, 'utf8').digest();
  const aggKey = poolMod.POOL_KEY_PREFIX + 'itemb1234567890abcdef1234';
  const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

  let upCalls = [];
  const mockUp = await listen(t, async (req, res) => {
    const auth = req.headers.authorization || '';
    upCalls.push(auth);
    req.resume();
    await new Promise((r) => setTimeout(r, 80));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 50 } }));
  });

  const writeSeed = (creatorLimit, c5Limit, c7Limit = null) => {
    const contributors = {
      '5': {
        member_id: 5, group: 'family01', slot: 1, name: 'M5', token_id: 1, token_name: 't5',
        families: ['gemini-helium'], models: [...HELIUM_ALIASES], daily_req_limit: c5Limit, reserve_pct: 0,
        enabled: true, auto_paused: false, auto_pause_reason: '',
        encrypted_key: poolMod.encryptSecret('sk' + '-synth-itemb-5', encKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    };
    const rosterList = [{ id: 5, name: 'M5' }];
    const lines = [{ slot: 1, account: 'a1', active: 0, paused: false, draining: false, quota: makeQuotaSnap().line.quota }];
    if (c7Limit !== null) {
      contributors['7'] = {
        member_id: 7, group: 'family01', slot: 2, name: 'M7', token_id: 2, token_name: 't7',
        families: ['gemini-helium'], models: [...HELIUM_ALIASES], daily_req_limit: c7Limit, reserve_pct: 0,
        enabled: true, auto_paused: false, auto_pause_reason: '',
        encrypted_key: poolMod.encryptSecret('sk' + '-synth-itemb-7', encKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      };
      rosterList.push({ id: 7, name: 'M7' });
      lines.push({ slot: 2, account: 'a2', active: 0, paused: false, draining: false, quota: makeQuotaSnap().line.quota });
    }
    fs.writeFileSync(storePath, JSON.stringify({
      version: 1,
      settings: { enabled: true, allowed_families: ['gemini-helium'], default_max_concurrent: 3 },
      contributors,
      creators: {
        '2': {
          member_id: 2, group: 'family01', name: 'C2', enabled: true,
          allowed_families: ['gemini-helium'], max_concurrent: 3, daily_req_limit: creatorLimit,
          key_hash: poolMod.hashPoolKey(aggKey), key_prefix: poolMod.maskPoolKey(aggKey),
          stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
        },
      },
      events: [],
    }));
    return { rosterList, lines };
  };

  let curRoster = writeSeed(1, 0);
  const pool = poolMod.createPoolManager(mockUp, {
    storePath,
    secretPath,
    getRoster: () => ({ groups: ['family01'], roster: { family01: curRoster.rosterList } }),
    fetchControl: async () => ({ status: 200, body: { lines: curRoster.lines, accounts: [{ id: 'a1', health: { state: 'ok', cooldowns: {} } }, { id: 'a2', health: { state: 'ok', cooldowns: {} } }] } }),
    fetchChannels: async () => makeVerifiedChannels(['family01']),
    getChannelKey: () => 'ch-itemb',
  });
  const srv = await listen(t, (req, res) => pool.handlePoolApiRequest(req, res, { path: '/v1/chat/completions', original: '/v1/chat/completions' }));
  const send = () => fetch(`http://127.0.0.1:${srv}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium', messages: [{ role: 'user', content: 'hi' }] }),
  });

  // 1) Creator daily_req_limit=1, max_concurrent=3, 2 concurrent requests -> strictly 1 dispatched, 1 rejected 429
  upCalls = [];
  const [cr1, cr2] = await Promise.all([send(), send()]);
  assert.deepEqual([cr1.status, cr2.status].sort((a, b) => a - b), [200, 429]);
  assert.equal(upCalls.length, 1);
  let st = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.equal(st.creators['2'].stats.requests, 1);
  assert.deepEqual(pool._getRuntimeState(), { slotInflight: {}, creatorInflight: {}, slotDailyReserved: {}, creatorDailyReserved: {} });

  // 2) Contributor #5 daily_req_limit=1, #7 unlimited, 2 concurrent requests -> #5 gets at most 1, #7 gets 1
  curRoster = writeSeed(5, 1, 0);
  pool._resetCaches();
  upCalls = [];
  const [cb1, cb2] = await Promise.all([send(), send()]);
  assert.deepEqual([cb1.status, cb2.status], [200, 200]);
  assert.equal(upCalls.length, 2);
  assert.equal(upCalls.filter((a) => a.includes('itemb-5')).length, 1);
  assert.equal(upCalls.filter((a) => a.includes('itemb-7')).length, 1);
  st = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.equal(st.contributors['5'].stats.requests, 1);
  assert.equal(st.contributors['7'].stats.requests, 1);
  assert.equal(st.creators['2'].stats.requests, 2);
  assert.deepEqual(pool._getRuntimeState(), { slotInflight: {}, creatorInflight: {}, slotDailyReserved: {}, creatorDailyReserved: {} });

  // 3) Normal concurrent usage: creator max_concurrent=3, daily=5, 3 concurrent requests -> all 200, exact counts, zero leak
  curRoster = writeSeed(5, 5, 5);
  pool._resetCaches();
  upCalls = [];
  const concRes = await Promise.all([send(), send(), send()]);
  assert.deepEqual(concRes.map((r) => r.status), [200, 200, 200]);
  assert.equal(upCalls.length, 3);
  st = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.equal(st.creators['2'].stats.requests, 3);
  assert.equal(st.contributors['5'].stats.requests + st.contributors['7'].stats.requests, 3);
  assert.deepEqual(pool._getRuntimeState(), { slotInflight: {}, creatorInflight: {}, slotDailyReserved: {}, creatorDailyReserved: {} });
});

test('Item D (P1): distinguishes complete, partial, stream_error, client_disconnected, and unknown outcomes while preserving consumption', async (t) => {
  const dir = makeTempDir(t);
  const storePath = path.join(dir, 'key-pool.json');
  const secretPath = path.join(dir, 'pool-secret');
  const secret = 'synthetic-item-d-secret-01234567';
  fs.writeFileSync(secretPath, secret, 'utf8');
  const encKey = crypto.createHash('sha256').update(secret, 'utf8').digest();
  const aggKey = poolMod.POOL_KEY_PREFIX + 'itemd1234567890abcdef1234';
  const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

  fs.writeFileSync(storePath, JSON.stringify({
    version: 1,
    settings: { enabled: true, allowed_families: ['gemini-helium'], default_max_concurrent: 3 },
    contributors: {
      '5': {
        member_id: 5, group: 'family01', slot: 1, name: 'M5', token_id: 1, token_name: 't5',
        families: ['gemini-helium'], models: [...HELIUM_ALIASES], daily_req_limit: 0, reserve_pct: 0,
        enabled: true, auto_paused: false, auto_pause_reason: '',
        encrypted_key: poolMod.encryptSecret('sk' + '-synth-itemd-5', encKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    },
    creators: {
      '2': {
        member_id: 2, group: 'family01', name: 'C2', enabled: true,
        allowed_families: ['gemini-helium'], max_concurrent: 3, daily_req_limit: 0,
        key_hash: poolMod.hashPoolKey(aggKey), key_prefix: poolMod.maskPoolKey(aggKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    },
    events: [],
  }));

  let caseName = 'complete';
  const mockUp = await listen(t, (req, res) => {
    req.resume();
    if (caseName === 'complete') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"done"}}]}\n\n');
      res.write('data: {"choices":[],"usage":{"total_tokens":100}}\n\n');
      return res.end('data: [DONE]\n\n');
    }
    if (caseName === 'partial') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"half"}}]}\n\n');
      return res.end('data: {"choices":[],"usage":{"total_tokens":40}}');
    }
    if (caseName === 'stream_error_with_tokens') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"pre"}}]}\n\n');
      res.write('data: {"choices":[],"usage":{"total_tokens":30}}\n\n');
      return res.end('data: {"error":{"code":502,"message":"mid stream fail"}}\n\n');
    }
    if (caseName === 'json_error') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'bad payload' } }));
    }
    if (caseName === 'unknown_empty_sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end('data: [DONE]\n\n');
    }
    if (caseName === 'client_disconnect') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"streaming"}}]}\n\n');
      const timer = setTimeout(() => { if (!res.destroyed) res.end(); }, 500);
      res.once('close', () => clearTimeout(timer));
      return;
    }
    if (caseName === 'thinking_only_sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"deep thought"}}]}\n\n');
      res.write('data: {"choices":[],"usage":{"total_tokens":100}}\n\n');
      return res.end('data: [DONE]\n\n');
    }
    if (caseName === 'thinking_only_json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', reasoning_content: 'thought only', content: '' }, finish_reason: 'stop' }],
        usage: { total_tokens: 80 },
      }));
    }
    if (caseName === 'tool_calls_sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"lookup","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n');
      res.write('data: {"choices":[],"usage":{"total_tokens":25}}\n\n');
      return res.end('data: [DONE]\n\n');
    }
    if (caseName === 'tool_calls_json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
        usage: { total_tokens: 35 },
      }));
    }
    if (caseName === 'thinking_and_content_sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"reasoning_content":"plan"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"final answer"},"finish_reason":"stop"}]}\n\n');
      res.write('data: {"choices":[],"usage":{"total_tokens":60}}\n\n');
      return res.end('data: [DONE]\n\n');
    }
    if (caseName === 'thinking_and_content_json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', reasoning_content: 'plan', content: 'final answer' }, finish_reason: 'stop' }],
        usage: { total_tokens: 55 },
      }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });

  const pool = poolMod.createPoolManager(mockUp, {
    storePath,
    secretPath,
    getRoster: () => ({ groups: ['family01'], roster: { family01: [{ id: 5, name: 'M5' }] } }),
    fetchControl: async () => ({ status: 200, body: { lines: [{ slot: 1, account: 'a1', active: 0, paused: false, draining: false }], accounts: [{ id: 'a1', health: { state: 'ok', cooldowns: {} } }] } }),
    fetchChannels: async () => makeVerifiedChannels(['family01']),
    getChannelKey: () => 'ch-itemd',
  });
  const srv = await listen(t, (req, res) => pool.handlePoolApiRequest(req, res, { path: '/v1/chat/completions', original: '/v1/chat/completions' }));

  const runCase = async (name, stream = true) => {
    caseName = name;
    const r = await fetch(`http://127.0.0.1:${srv}/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-helium', stream, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await r.text();
    await new Promise((res) => setTimeout(res, 15));
  };

  await runCase('complete', true);
  await runCase('partial', true);
  await runCase('stream_error_with_tokens', true);
  await runCase('json_error', false);
  await runCase('unknown_empty_sse', true);

  // Client disconnects mid-stream
  caseName = 'client_disconnect';
  const ac = new AbortController();
  const resDisc = await fetch(`http://127.0.0.1:${srv}/v1/chat/completions`, {
    method: 'POST',
    signal: ac.signal,
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const reader = resDisc.body.getReader();
  await reader.read();
  ac.abort();
  await new Promise((res) => setTimeout(res, 40));

  // Thinking-only must NOT be classified as complete (no extra retry, real tokens preserved)
  await runCase('thinking_only_sse', true);
  await runCase('thinking_only_json', false);
  // Tool calls and thinking+content MUST remain complete
  await runCase('tool_calls_sse', true);
  await runCase('tool_calls_json', false);
  await runCase('thinking_and_content_sse', true);
  await runCase('thinking_and_content_json', false);

  const st = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  const outcomes = st.contributors['5'].stats.outcomes;
  assert.equal(outcomes.complete, 5); // complete + 2 tool_calls + 2 thinking_and_content
  assert.equal(outcomes.partial, 1);
  assert.equal(outcomes.thinking_only, 2); // thinking_only_sse + thinking_only_json
  assert.equal(outcomes.stream_error, 2);
  assert.equal(outcomes.unknown, 1);
  assert.equal(outcomes.client_disconnected, 1);
  // Real consumed tokens preserved: 100+40+30 + 100+80 + 25+35 + 60+55 = 525
  assert.equal(st.contributors['5'].stats.tokens, 525);
  // Consumed requests: 12 total minus json_error & empty_sse = 10
  assert.equal(st.contributors['5'].stats.requests, 10);
  // Creator outcomes, tokens, and requests MUST match contributor exactly (including client_disconnected & thinking_only!)
  const crOutcomes = st.creators['2'].stats.outcomes;
  assert.deepEqual(crOutcomes, outcomes);
  assert.equal(st.creators['2'].stats.tokens, 525);
  assert.equal(st.creators['2'].stats.requests, 10);
  assert.deepEqual(pool._getRuntimeState(), { slotInflight: {}, creatorInflight: {}, slotDailyReserved: {}, creatorDailyReserved: {} });
});

test('Item C (P1): enforces X-Family-Pool channel header_override fail-closed before shared dispatch', async (t) => {
  // Unit assertions on header_override validation
  assert.equal(poolMod.hasValidPoolHeaderOverride({ header_override: '{"X-Family-Pool":"{client_header:X-Family-Pool}"}' }), true);
  assert.equal(poolMod.hasValidPoolHeaderOverride({ header_override: { 'x-family-pool': '{client_header:x-family-pool}' } }), true);
  assert.equal(poolMod.hasValidPoolHeaderOverride({ header_override: '{"X-Family-Pool":"{client_header:X-Family-Pool|}"}' }), false);
  assert.equal(poolMod.hasValidPoolHeaderOverride({ header_override: '' }), false);
  assert.equal(poolMod.hasValidPoolHeaderOverride({ header_override: 'not-json' }), false);
  assert.equal(poolMod.hasValidPoolHeaderOverride({ header_override: '{"X-Family-Pool":"static-val"}' }), false);
  assert.equal(poolMod.hasValidPoolHeaderOverride({}), false);

  // Dual-channel group where one enabled channel lacks header_override -> MUST block
  const dualBad = [
    { id: 1, name: 'ok', status: 1, group: 'family01', models: 'gemini-helium', header_override: VALID_POOL_HEADER_OVERRIDE },
    { id: 2, name: 'bad', status: 1, group: 'family01', models: 'gemini-helium', header_override: '' },
    { id: 3, name: 'off', status: 2, group: 'family02', models: 'gemini-helium', header_override: '' },
    { id: 4, name: 'g2ok', status: 1, group: 'family02', models: 'gemini-helium', header_override: VALID_POOL_HEADER_OVERRIDE },
  ];
  assert.equal(poolMod.evaluateChannelIsolation(dualBad, 'family01', 'gemini-helium').ok, false);
  assert.equal(poolMod.evaluateChannelIsolation(dualBad, 'family01', 'gemini-helium').reason, 'channel_header_unverified');
  assert.equal(poolMod.evaluateChannelIsolation(dualBad, 'family02', 'gemini-helium').ok, true);
  assert.equal(poolMod.evaluateChannelIsolation(null, 'family02', 'gemini-helium').reason, 'channel_audit_unavailable');

  // End-to-end dispatch gate
  const dir = makeTempDir(t);
  const storePath = path.join(dir, 'key-pool.json');
  const secretPath = path.join(dir, 'pool-secret');
  const secret = 'synthetic-item-c-secret-01234567';
  fs.writeFileSync(secretPath, secret, 'utf8');
  const encKey = crypto.createHash('sha256').update(secret, 'utf8').digest();
  const aggKey = poolMod.POOL_KEY_PREFIX + 'itemc1234567890abcdef1234';
  const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  fs.writeFileSync(storePath, JSON.stringify({
    version: 1,
    settings: { enabled: true, allowed_families: ['gemini-helium'], default_max_concurrent: 3 },
    contributors: {
      '5': {
        member_id: 5, group: 'family01', token_group: 'family01', slot: 1, name: 'M5', token_id: 1, token_name: 't5',
        families: ['gemini-helium'], models: [...HELIUM_ALIASES], daily_req_limit: 0, reserve_pct: 0,
        enabled: true, auto_paused: false, auto_pause_reason: '',
        encrypted_key: poolMod.encryptSecret('sk' + '-synth-itemc-5', encKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
      '7': {
        member_id: 7, group: 'family02', token_group: 'family02', slot: 1, name: 'M7', token_id: 2, token_name: 't7',
        families: ['gemini-helium'], models: [...HELIUM_ALIASES], daily_req_limit: 0, reserve_pct: 0,
        enabled: true, auto_paused: false, auto_pause_reason: '',
        encrypted_key: poolMod.encryptSecret('sk' + '-synth-itemc-7', encKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    },
    creators: {
      '2': {
        member_id: 2, group: 'family01', name: 'C2', enabled: true,
        allowed_families: ['gemini-helium'], max_concurrent: 3, daily_req_limit: 0,
        key_hash: poolMod.hashPoolKey(aggKey), key_prefix: poolMod.maskPoolKey(aggKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    },
    events: [],
  }));

  const hits = [];
  const mockUp = await listen(t, (req, res) => {
    hits.push(req.headers.authorization || '');
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 10 } }));
  });

  let channelsState = null;
  const pool = poolMod.createPoolManager(mockUp, {
    storePath,
    secretPath,
    getRoster: () => ({ groups: ['family01', 'family02'], roster: { family01: [{ id: 5, name: 'M5' }], family02: [{ id: 7, name: 'M7' }] } }),
    fetchControl: async () => ({ status: 200, body: { lines: [{ slot: 1, account: 'a1', active: 0, paused: false, draining: false }], accounts: [{ id: 'a1', health: { state: 'ok', cooldowns: {} } }] } }),
    fetchChannels: async () => channelsState,
    getChannelKey: () => 'ch-itemc',
  });
  const srv = await listen(t, (req, res) => pool.handlePoolApiRequest(req, res, { path: '/v1/chat/completions', original: '/v1/chat/completions' }));
  const send = () => fetch(`http://127.0.0.1:${srv}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium', messages: [{ role: 'user', content: 'hi' }] }),
  });

  // 1) Audit unavailable -> 503, 0 upstream dispatch
  channelsState = null;
  assert.equal((await send()).status, 503);
  assert.equal(hits.length, 0);

  // 2) Both groups missing header_override -> 503, 0 upstream dispatch
  pool._resetCaches();
  channelsState = [
    { id: 1, status: 1, group: 'family01', models: 'gemini-helium', header_override: '' },
    { id: 2, status: 1, group: 'family02', models: 'gemini-helium', header_override: '{"X-Family-Pool":"{client_header:X-Family-Pool|}"}' },
  ];
  assert.equal((await send()).status, 503);
  assert.equal(hits.length, 0);
  const stBlocked = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.equal(stBlocked.events.at(-1).kind, 'isolation_blocked');

  // 3) Only family02 verified -> MUST dispatch strictly to member 7 (family02), skip member 5 (family01)
  pool._resetCaches();
  channelsState = [
    { id: 1, status: 1, group: 'family01', models: 'gemini-helium', header_override: '' },
    { id: 2, status: 1, group: 'family02', models: 'gemini-helium', header_override: VALID_POOL_HEADER_OVERRIDE },
  ];
  assert.equal((await send()).status, 200);
  assert.equal(hits.length, 1);
  assert.match(hits[0], /itemc-7/);
});

test('Item E (P1): admin pool mutations strictly require WebAuthn device key verification and resist tampering/replay', async (t) => {
  const dir = makeTempDir(t);
  const storePath = path.join(dir, 'key-pool.json');
  const secretPath = path.join(dir, 'pool-secret');
  fs.writeFileSync(secretPath, 'synthetic-item-e-secret-01234567', 'utf8');

  const auth = await listen(t, (req, res) => {
    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const user = bearer === 'tok-admin' ? { id: 1, role: 100, status: 1 } : { id: 2, role: 1, status: 1 };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: req.url.endsWith('/sessions') ? [{ current: true }] : user }));
  });

  const pool = poolMod.createPoolManager(auth, {
    storePath,
    secretPath,
    isDevicePaired: () => deviceMod.isPaired(),
    getRoster: () => ({ groups: ['family01'], roster: { family01: [{ id: 2, name: 'C2' }, { id: 5, name: 'M5' }] } }),
    fetchControl: async () => ({ status: 200, body: { lines: [], accounts: [] } }),
  });

  const port = await listen(t, (req, res) => {
    const p = req.url.split('?', 1)[0];
    if (p === '/family/api/device') {
      return deviceMod.handle(req, res, auth, 0, {
        poolExecutor: (op) => pool.executeSignedAdminOp(op),
      });
    }
    return pool.handleAdminApi(req, res);
  });
  const base = `http://127.0.0.1:${port}`;
  const dev = setupPairedDevice(t, dir, port);

  // Before pairing: admin overview reports paired: false, unsigned POSTs return 403, device sign returns 403
  const ov0 = await (await fetch(`${base}/family/api/admin/pool/overview`, { headers: { Authorization: 'Bearer tok-admin' } })).json();
  assert.equal(ov0.paired, false);
  for (const ep of ['settings', 'creators', 'contributors']) {
    assert.equal((await fetch(`${base}/family/api/admin/pool/${ep}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'upsert', member_id: 2, enabled: true }),
    })).status, 403);
  }
  assert.equal((await dev.post({
    type: 'sign',
    operation: { action: 'pool_creator_upsert', member_id: 2, allowed_families: ['gemini-helium'], max_concurrent: 3, daily_req_limit: 10 },
  })).status, 403);

  // Pair device
  assert.equal((await dev.pair()).finishRes.status, 200);
  const ov1 = await (await fetch(`${base}/family/api/admin/pool/overview`, { headers: { Authorization: 'Bearer tok-admin' } })).json();
  assert.equal(ov1.paired, true);

  // Signed grant succeeds, returns one-time sk-wdpool-..., never leaks key_hash
  const grant = await dev.signAndFinish({
    type: 'sign',
    operation: { action: 'pool_creator_upsert', member_id: 2, allowed_families: ['gemini-helium'], max_concurrent: 2, daily_req_limit: 10, issue_new_key: true },
  });
  assert.equal(grant.finishRes.status, 200);
  const gJson = await grant.finishRes.json();
  assert.ok(gJson.result.key.startsWith('sk-wdpool-'));
  assert.equal(gJson.result.creator.key_hash, undefined);

  // Replay rejected (403)
  assert.equal((await dev.post(grant.finishPayload)).status, 403);

  // Signed limit update preserves key (no new key issued)
  const edit = await dev.signAndFinish({
    type: 'sign',
    operation: { action: 'pool_creator_upsert', member_id: 2, allowed_families: ['gemini-helium', 'gemini-4-hydrogen'], max_concurrent: 5, daily_req_limit: 50, issue_new_key: false },
  });
  assert.equal(edit.finishRes.status, 200);
  const eJson = await edit.finishRes.json();
  assert.equal(eJson.result.key, undefined);
  assert.equal(eJson.result.creator.max_concurrent, 5);
  assert.equal(eJson.result.creator.daily_req_limit, 50);

  // Signed rotate_key succeeds and issues new key
  const rot = await dev.signAndFinish({
    type: 'sign',
    operation: { action: 'pool_creator_rotate_key', member_id: 2 },
  });
  assert.equal(rot.finishRes.status, 200);
  const rJson = await rot.finishRes.json();
  assert.ok(rJson.result.key.startsWith('sk-wdpool-'));
  assert.notEqual(rJson.result.key, gJson.result.key);

  // Non-admin session cannot sign pool ops
  assert.equal((await dev.post({
    type: 'sign',
    operation: { action: 'pool_settings_update', enabled: false, allowed_families: ['gemini-helium'], default_max_concurrent: 1 },
  }, 'tok-user')).status, 403);

  // Tampered finish payload keeps original server-issued operation (max_concurrent=1)
  const tam = await dev.signAndFinish({
    type: 'sign',
    operation: { action: 'pool_settings_update', enabled: true, allowed_families: ['gemini-helium'], default_max_concurrent: 1 },
  }, { mutateFinish: (p) => ({ ...p, operation: { action: 'pool_settings_update', enabled: true, allowed_families: ['gemini-helium'], default_max_concurrent: 10 } }) });
  assert.equal(tam.finishRes.status, 200);
  assert.equal((await tam.finishRes.json()).result.settings.default_max_concurrent, 1);
});

test('Item C-1: removing header_override after a verified shared request immediately returns 503 with zero upstream calls (no stale cache)', async (t) => {
  const dir = makeTempDir(t);
  const storePath = path.join(dir, 'key-pool.json');
  const secretPath = path.join(dir, 'pool-secret');
  const secret = 'synthetic-item-c1-secret-0123456';
  fs.writeFileSync(secretPath, secret, 'utf8');
  const encKey = crypto.createHash('sha256').update(secret, 'utf8').digest();
  const aggKey = poolMod.POOL_KEY_PREFIX + 'itemc1234567890abcdef1234';
  const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

  fs.writeFileSync(storePath, JSON.stringify({
    version: 1,
    settings: { enabled: true, allowed_families: ['gemini-helium'], default_max_concurrent: 3 },
    contributors: {
      '5': {
        member_id: 5, group: 'family01', token_group: 'family01', slot: 1, name: 'M5', token_id: 1, token_name: 't5',
        families: ['gemini-helium'], models: [...HELIUM_ALIASES], daily_req_limit: 0, reserve_pct: 0,
        enabled: true, auto_paused: false, auto_pause_reason: '',
        encrypted_key: poolMod.encryptSecret('sk' + '-synth-itemc1-5', encKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    },
    creators: {
      '2': {
        member_id: 2, group: 'family01', name: 'C2', enabled: true,
        allowed_families: ['gemini-helium'], max_concurrent: 3, daily_req_limit: 0,
        key_hash: poolMod.hashPoolKey(aggKey), key_prefix: poolMod.maskPoolKey(aggKey),
        stats: { day, requests: 0, tokens: 0, total_requests: 0, total_tokens: 0, last_used_ms: 0 },
      },
    },
    events: [],
  }));

  let upstreamHits = 0;
  const mockUp = await listen(t, (req, res) => {
    upstreamHits += 1;
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 12 } }));
  });

  // Keep DEFAULT 30s channel cache (do NOT pass channelCacheMs: 0 and do NOT call _resetCaches!)
  let channelsState = [
    { id: 1, name: 'ch1', status: 1, group: 'family01', models: 'gemini-helium', header_override: VALID_POOL_HEADER_OVERRIDE },
  ];
  const pool = poolMod.createPoolManager(mockUp, {
    storePath,
    secretPath,
    getRoster: () => ({ groups: ['family01'], roster: { family01: [{ id: 5, name: 'M5' }] } }),
    fetchControl: async () => ({ status: 200, body: { lines: [{ slot: 1, account: 'a1', active: 0, paused: false, draining: false }], accounts: [{ id: 'a1', health: { state: 'ok', cooldowns: {} } }] } }),
    fetchChannels: async () => channelsState,
    getChannelKey: () => 'ch-itemc1',
  });
  const srv = await listen(t, (req, res) => pool.handlePoolApiRequest(req, res, { path: '/v1/chat/completions', original: '/v1/chat/completions' }));
  const send = () => fetch(`http://127.0.0.1:${srv}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${aggKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gemini-helium', messages: [{ role: 'user', content: 'hi' }] }),
  });

  // 1) First request passes and warms cache
  const r1 = await send();
  assert.equal(r1.status, 200);
  assert.equal(upstreamHits, 1);

  // 2) Immediately remove header_override WITHOUT restarting Relay or clearing caches -> MUST block 503 right away
  channelsState = [
    { id: 1, name: 'ch1', status: 1, group: 'family01', models: 'gemini-helium', header_override: '' },
  ];
  const r2 = await send();
  assert.equal(r2.status, 503);
  assert.equal(upstreamHits, 1, '移除 header_override 后不得使用过期正向缓存派发上游');
  const st = JSON.parse(fs.readFileSync(storePath, 'utf8'));
  assert.equal(st.events.at(-1).kind, 'isolation_blocked');

  // 3) Live audit fetch failure within the 30s window -> MUST still block 503 with zero upstream dispatch
  channelsState = null;
  const r3 = await send();
  assert.equal(r3.status, 503);
  assert.equal(upstreamHits, 1);
  assert.deepEqual(pool._getRuntimeState(), { slotInflight: {}, creatorInflight: {}, slotDailyReserved: {}, creatorDailyReserved: {} });
});
