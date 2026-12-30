'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');
const { FamilyError, identity, readLocal } = require('./family-auth');
const {
  PRIMARY_GROUP,
  activeGroups,
  loadRoster,
  resolveGroupRoute,
  readCredential,
} = require('./family-roster');

const POOL_KEY_PREFIX = 'sk-wdpool-';
const POOL_HEADER = 'X-Family-Pool';
const POOL_SIG_VERSION = 'v1';
const MAX_STORE_EVENTS = 100;
const MAX_CHAT_BODY_BYTES = 32 * 1024 * 1024;
const MAX_API_BODY_BYTES = 16 * 1024;
const CONTROL_CACHE_MS = 5000;
const CHANNEL_CACHE_MS = 30_000;
const FAILOVER_MAX_ATTEMPTS = 3;
const FAILOVER_BUDGET_MS = 25_000;
const COOLDOWN_429_MS = 180_000;
const COOLDOWN_5XX_MS = 60_000;
const MAX_SLOT_POOL_INFLIGHT = 2;

const MODEL_FAMILIES = Object.freeze({
  'gemini-helium': Object.freeze({
    id: 'gemini-helium',
    label: 'Gemini Helium',
    dailyRefTokens: 35_000_000,
    dailyRefRequests: 150,
    aliases: Object.freeze([
      'gemini-helium',
      'gemini-helium-high',
      'gemini-helium-low',
      '完整输出-gemini-helium-high',
      '完整输出-gemini-helium-low',
    ]),
  }),
  'gemini-4-hydrogen': Object.freeze({
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    dailyRefTokens: 35_000_000,
    dailyRefRequests: 150,
    aliases: Object.freeze([
      'gemini-4-hydrogen',
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-low',
      '完整输出-gemini-4-hydrogen-high',
      '完整输出-gemini-4-hydrogen-low',
    ]),
  }),
});

const DEFAULT_FAMILY_IDS = Object.freeze(Object.keys(MODEL_FAMILIES));
const ALLOWED_ALIASES_BY_FAMILY = Object.freeze(
  Object.fromEntries(DEFAULT_FAMILY_IDS.map((id) => [id, [...MODEL_FAMILIES[id].aliases]]))
);
const ALIAS_TO_FAMILY = new Map();
const CANONICAL_ALIAS_MAP = new Map();
for (const fid of DEFAULT_FAMILY_IDS) {
  for (const alias of MODEL_FAMILIES[fid].aliases) {
    ALIAS_TO_FAMILY.set(alias, fid);
    ALIAS_TO_FAMILY.set(alias.toLowerCase(), fid);
    CANONICAL_ALIAS_MAP.set(alias, alias);
    CANONICAL_ALIAS_MAP.set(alias.toLowerCase(), alias);
  }
}

function resolveModelFamily(rawModel) {
  if (typeof rawModel !== 'string') return null;
  const trimmed = rawModel.trim().replace(/^models\//i, '');
  if (!trimmed) return null;
  const fid = ALIAS_TO_FAMILY.get(trimmed) || ALIAS_TO_FAMILY.get(trimmed.toLowerCase()) || null;
  if (!fid) return null;
  const canonical = CANONICAL_ALIAS_MAP.get(trimmed) || CANONICAL_ALIAS_MAP.get(trimmed.toLowerCase()) || trimmed;
  return { familyId: fid, model: canonical };
}

function aliasesForFamilies(families) {
  const out = [];
  const seen = new Set();
  for (const fid of families || []) {
    const meta = MODEL_FAMILIES[fid];
    if (!meta) continue;
    for (const alias of meta.aliases) {
      if (!seen.has(alias)) {
        seen.add(alias);
        out.push(alias);
      }
    }
  }
  return out;
}

function cstDayKey(nowMs = Date.now()) {
  const shifted = new Date(nowMs + 8 * 3600 * 1000);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function deriveKey(rawSecret) {
  return crypto.createHash('sha256').update(String(rawSecret), 'utf8').digest();
}

function encryptSecret(plaintext, keyBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  };
}

function decryptSecret(enc, keyBuf) {
  if (!enc || typeof enc !== 'object' || enc.v !== 1) {
    throw new Error('invalid encrypted secret envelope');
  }
  const iv = Buffer.from(String(enc.iv || ''), 'base64');
  const tag = Buffer.from(String(enc.tag || ''), 'base64');
  const ct = Buffer.from(String(enc.ct || ''), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function signPoolBypass(channelKey, memberId, ts = Math.floor(Date.now() / 1000)) {
  const effTs = Math.floor(Number(ts));
  const msg = `pool:${POOL_SIG_VERSION}:${Number(memberId)}:${effTs}`;
  const digest = crypto.createHmac('sha256', String(channelKey)).update(msg, 'utf8').digest('hex');
  return `${POOL_SIG_VERSION}.${effTs}.${digest}`;
}

function hashPoolKey(key) {
  return crypto.createHash('sha256').update(String(key), 'utf8').digest('hex');
}

function maskPoolKey(key) {
  const s = String(key || '');
  if (s.length <= POOL_KEY_PREFIX.length + 8) return POOL_KEY_PREFIX + '****';
  const body = s.slice(POOL_KEY_PREFIX.length);
  return `${POOL_KEY_PREFIX}${body.slice(0, 4)}...${body.slice(-4)}`;
}

function normalizeSk(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  return s.startsWith('sk-') ? s : 'sk-' + s;
}

function isPoolBearer(authHeader) {
  if (typeof authHeader !== 'string') return false;
  const m = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  return m[1].trim().startsWith(POOL_KEY_PREFIX);
}

function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return '';
  const m = authHeader.match(/^Bearer\s+([^\s,]+)$/i);
  return m ? m[1].trim() : '';
}

const OUTCOME_KEYS = Object.freeze([
  'complete',
  'partial',
  'thinking_only',
  'stream_error',
  'client_disconnected',
  'unknown',
]);

function defaultOutcomes() {
  return {
    complete: 0,
    partial: 0,
    thinking_only: 0,
    stream_error: 0,
    client_disconnected: 0,
    unknown: 0,
  };
}

function defaultStats(nowMs) {
  return {
    day: cstDayKey(nowMs),
    requests: 0,
    tokens: 0,
    total_requests: 0,
    total_tokens: 0,
    last_used_ms: 0,
    outcomes: defaultOutcomes(),
  };
}

function rolloverStats(stats, nowMs) {
  const day = cstDayKey(nowMs);
  if (!stats || typeof stats !== 'object') return defaultStats(nowMs);
  const rawOutcomes = stats.outcomes && typeof stats.outcomes === 'object' ? stats.outcomes : {};
  const outcomes = defaultOutcomes();
  for (const k of OUTCOME_KEYS) {
    const v = rawOutcomes[k];
    outcomes[k] = Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  }
  const out = {
    day: typeof stats.day === 'string' ? stats.day : day,
    requests: Number.isFinite(stats.requests) && stats.requests >= 0 ? Math.floor(stats.requests) : 0,
    tokens: Number.isFinite(stats.tokens) && stats.tokens >= 0 ? Math.floor(stats.tokens) : 0,
    total_requests: Number.isFinite(stats.total_requests) && stats.total_requests >= 0 ? Math.floor(stats.total_requests) : 0,
    total_tokens: Number.isFinite(stats.total_tokens) && stats.total_tokens >= 0 ? Math.floor(stats.total_tokens) : 0,
    last_used_ms: Number.isFinite(stats.last_used_ms) && stats.last_used_ms >= 0 ? Math.floor(stats.last_used_ms) : 0,
    outcomes,
  };
  if (out.day !== day) {
    out.day = day;
    out.requests = 0;
    out.tokens = 0;
    out.outcomes = defaultOutcomes();
  }
  return out;
}

function defaultStore() {
  return {
    version: 1,
    settings: {
      enabled: true,
      allowed_families: [...DEFAULT_FAMILY_IDS],
      default_max_concurrent: 3,
    },
    contributors: {},
    creators: {},
    events: [],
  };
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function readJsonBody(req, maxBytes = MAX_API_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let bytes = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        settled = true;
        req.resume();
        return reject(new FamilyError(413, '请求体超出大小限制'));
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (bytes === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
      } catch {
        reject(new FamilyError(400, '请求体 JSON 格式无效'));
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function readRawBody(req, maxBytes = MAX_CHAT_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let bytes = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      bytes += chunk.length;
      if (bytes > maxBytes) {
        settled = true;
        req.resume();
        return reject(new FamilyError(413, '请求体超出大小限制'));
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(parts));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function loopbackNewApi(authPort, method, apiPath, reqHeaders, bodyObj, signal) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj === undefined || bodyObj === null ? null : Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const headers = {
      accept: 'application/json',
    };
    if (reqHeaders?.authorization) headers.authorization = reqHeaders.authorization;
    if (reqHeaders?.['new-api-user']) headers['new-api-user'] = String(reqHeaders['new-api-user']);
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    const req = http.request(
      { host: '127.0.0.1', port: authPort, method, path: apiPath, headers, signal },
      (res) => {
        res.on('error', reject);
        const parts = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > 512 * 1024) {
            return res.destroy(new Error('new-api response too large'));
          }
          parts.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          let body = null;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            body = null;
          }
          resolve({ status: res.statusCode || 0, body });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function normalizeModelList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const s = String(item || '').trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function extractTokenItems(body) {
  if (!body || body.success !== true) return [];
  const d = body.data;
  if (Array.isArray(d)) return d;
  if (d && typeof d === 'object' && Array.isArray(d.items)) return d.items;
  return [];
}

function cleanFamilies(rawFamilies, allowedSet) {
  if (!Array.isArray(rawFamilies)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawFamilies) {
    const fid = String(item || '').trim();
    if (!MODEL_FAMILIES[fid] || seen.has(fid)) continue;
    if (allowedSet && !allowedSet.has(fid)) continue;
    seen.add(fid);
    out.push(fid);
  }
  return out;
}

function familyShortLabel(families) {
  return families
    .map((f) => (f === 'gemini-helium' ? 'Helium' : f === 'gemini-4-hydrogen' ? 'Hydrogen' : f))
    .join('+');
}

function resolveSecretFile(explicit) {
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  const envFile = (process.env.FAMILY_POOL_SECRET_FILE || '').trim();
  if (envFile) return envFile;
  if (process.env.CREDENTIALS_DIRECTORY) {
    return path.join(process.env.CREDENTIALS_DIRECTORY, 'pool-secret');
  }
  return '';
}

function resolveStoreFile(explicit) {
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  const envFile = (process.env.FAMILY_POOL_STORE_FILE || '').trim();
  if (envFile) return envFile;
  if (process.env.STATE_DIRECTORY) {
    return path.join(process.env.STATE_DIRECTORY, 'key-pool.json');
  }
  return '';
}

function resolveChannelAuditTokenFile(explicit) {
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  const envFile = (process.env.FAMILY_POOL_CHANNEL_AUDIT_TOKEN_FILE || '').trim();
  if (envFile) return envFile;
  if (process.env.CREDENTIALS_DIRECTORY) {
    return path.join(process.env.CREDENTIALS_DIRECTORY, 'pool-channel-audit-token');
  }
  return '';
}

function loadChannelAuditToken(tokenPath) {
  if (!tokenPath) return '';
  try {
    const raw = fs.readFileSync(tokenPath, 'utf8').trim();
    return raw.length >= 8 ? raw : '';
  } catch {
    return '';
  }
}

const VALID_POOL_HEADER_EXPR_RE = /^\{client_header:x-family-pool\}$/i;

function hasValidPoolHeaderOverride(channel) {
  const raw = channel?.header_override;
  let obj = null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return false;
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw;
  } else {
    return false;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  for (const [k, v] of Object.entries(obj)) {
    if (/^x-family-pool$/i.test(String(k || '').trim())) {
      return typeof v === 'string' && VALID_POOL_HEADER_EXPR_RE.test(v.trim());
    }
  }
  return false;
}

function evaluateChannelIsolation(channels, channelGroup, model) {
  if (!Array.isArray(channels)) {
    return { ok: false, reason: 'channel_audit_unavailable', checked: 0, unverified: [] };
  }
  const targetGroup = String(channelGroup || '').trim();
  const targetModel = String(model || '').trim().toLowerCase();
  const matching = channels.filter((ch) => {
    if (!ch || typeof ch !== 'object') return false;
    if (Number(ch.status) !== 1) return false;
    const groups = String(ch.group || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!groups.includes(targetGroup)) return false;
    const models = String(ch.models || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    return models.includes(targetModel);
  });
  if (!matching.length) {
    return { ok: false, reason: 'channel_not_found', checked: 0, unverified: [] };
  }
  const unverified = [];
  for (const ch of matching) {
    if (!hasValidPoolHeaderOverride(ch)) {
      unverified.push({ id: Number(ch.id) || 0, name: String(ch.name || '') });
    }
  }
  if (unverified.length) {
    return { ok: false, reason: 'channel_header_unverified', checked: matching.length, unverified };
  }
  return { ok: true, reason: 'ok', checked: matching.length, unverified: [] };
}

function isNonEmptyContent(val) {
  if (typeof val === 'string') return val.length > 0;
  if (Array.isArray(val)) return val.length > 0;
  return false;
}

function isNonEmptyFunctionCall(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length > 0);
}

function inspectResponseSignals(event) {
  let hasContent = false;
  let hasToolCall = false;
  let hasReasoning = false;
  if (!event || typeof event !== 'object' || !Array.isArray(event.choices)) {
    return { hasContent, hasToolCall, hasReasoning };
  }
  for (const c of event.choices) {
    const d = c?.delta;
    const m = c?.message;
    if (isNonEmptyContent(d?.content) || isNonEmptyContent(m?.content)) hasContent = true;
    if (
      (Array.isArray(d?.tool_calls) && d.tool_calls.length > 0) ||
      isNonEmptyFunctionCall(d?.function_call) ||
      (Array.isArray(m?.tool_calls) && m.tool_calls.length > 0) ||
      isNonEmptyFunctionCall(m?.function_call)
    ) {
      hasToolCall = true;
    }
    if (
      isNonEmptyContent(d?.reasoning_content) ||
      isNonEmptyContent(d?.reasoning) ||
      isNonEmptyContent(m?.reasoning_content) ||
      isNonEmptyContent(m?.reasoning)
    ) {
      hasReasoning = true;
    }
  }
  return { hasContent, hasToolCall, hasReasoning };
}

function loadEncryptionKey(secretPath) {
  if (!secretPath) return null;
  try {
    const raw = fs.readFileSync(secretPath, 'utf8').trim();
    if (raw.length < 16) return null;
    return deriveKey(raw);
  } catch {
    return null;
  }
}

function buildFamiliesMeta(allowedFamilies) {
  const allowed = new Set(allowedFamilies || DEFAULT_FAMILY_IDS);
  return DEFAULT_FAMILY_IDS.map((fid) => {
    const m = MODEL_FAMILIES[fid];
    return {
      id: m.id,
      label: m.label,
      enabled: allowed.has(fid),
      daily_ref_tokens: m.dailyRefTokens,
      daily_ref_requests: m.dailyRefRequests,
      aliases: [...m.aliases],
    };
  });
}

function hasVisibleDelta(event) {
  const sig = inspectResponseSignals(event);
  return sig.hasContent || sig.hasToolCall || sig.hasReasoning;
}

function parseUsageTokensFromObject(parsed) {
  const total = Number(parsed?.usage?.total_tokens);
  if (Number.isFinite(total) && total > 0) return Math.floor(total);
  const p = Number(parsed?.usage?.prompt_tokens) || 0;
  const c = Number(parsed?.usage?.completion_tokens) || 0;
  return p + c > 0 ? Math.floor(p + c) : 0;
}

function inspectSseLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return { empty: true };
  if (/^data:\s*\[DONE\]\s*$/.test(trimmed)) {
    return { done: true };
  }
  if (!/^data:\s*\{/.test(trimmed)) return { ignore: true };
  try {
    const parsed = JSON.parse(trimmed.slice(5));
    const tokens = parseUsageTokensFromObject(parsed);
    const hasError = Boolean(parsed && typeof parsed === 'object' && parsed.error);
    let finishReason = null;
    if (Array.isArray(parsed?.choices)) {
      for (const ch of parsed.choices) {
        if (ch && ch.finish_reason !== undefined && ch.finish_reason !== null && ch.finish_reason !== '') {
          finishReason = String(ch.finish_reason);
          break;
        }
      }
    }
    const sig = inspectResponseSignals(parsed);
    return {
      tokens,
      hasError,
      hasContent: sig.hasContent,
      hasToolCall: sig.hasToolCall,
      hasReasoning: sig.hasReasoning,
      hasPayload: sig.hasContent || sig.hasToolCall,
      finishReason,
    };
  } catch {
    return { parseError: true };
  }
}

function parseUsageTokensFromSseLine(line) {
  const res = inspectSseLine(line);
  return res.tokens || 0;
}

function parseUsageTokensFromJsonBody(rawText) {
  try {
    const parsed = JSON.parse(rawText);
    return parseUsageTokensFromObject(parsed);
  } catch {
    return 0;
  }
}

function finiteNonNeg(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function evaluateQuotaReserve(snap, familyId, reservePct = 0, extraReservedReq = 0, nowMs = Date.now()) {
  const effReserve = Number.isFinite(Number(reservePct)) ? Math.max(0, Math.min(99, Number(reservePct))) : 0;
  const extraReq = Number.isFinite(Number(extraReservedReq)) && Number(extraReservedReq) > 0
    ? Number(extraReservedReq)
    : 0;
  const quota = snap?.line?.quota;
  const poolRow = quota && typeof quota === 'object' && quota.pools && typeof quota.pools === 'object'
    ? quota.pools[familyId]
    : null;
  if (!snap || snap.missing || !poolRow || typeof poolRow !== 'object') {
    if (effReserve > 0) {
      return { ok: false, reason: 'quota_unavailable', remainRatio: null, usageRatio: null };
    }
    return { ok: true, remainRatio: null, usageRatio: null };
  }

  const cdUntil = Number(poolRow.daily_cooldown?.until_ms || 0);
  if (Number.isFinite(cdUntil) && cdUntil > nowMs) {
    return { ok: false, reason: 'daily_cooldown', remainRatio: 0, usageRatio: 1 };
  }

  const ref = poolRow.reference && typeof poolRow.reference === 'object' ? poolRow.reference : null;
  const est = poolRow.estimated_remaining && typeof poolRow.estimated_remaining === 'object'
    ? poolRow.estimated_remaining
    : null;
  const personal = poolRow.personal && typeof poolRow.personal === 'object' ? poolRow.personal : null;

  let reqRemainRatio = null;
  const refReq = ref ? finiteNonNeg(ref.requests) : null;
  if (refReq !== null && refReq > 0) {
    const estReq = est ? finiteNonNeg(est.requests) : null;
    if (estReq !== null) {
      reqRemainRatio = Math.max(0, Math.min(1, (estReq - extraReq) / refReq));
    } else if (personal) {
      const attempts = finiteNonNeg(personal.attempts);
      if (attempts !== null) {
        // Backend quota_status counts `attempts` inclusive of `pending`.
        reqRemainRatio = Math.max(0, Math.min(1, (refReq - attempts - extraReq) / refReq));
      }
    }
  }

  let tokRemainRatio = null;
  const refTok = ref ? finiteNonNeg(ref.tokens) : null;
  if (refTok !== null && refTok > 0) {
    const estConsTok = est ? finiteNonNeg(est.conservative_tokens) : null;
    const estTok = est ? finiteNonNeg(est.tokens) : null;
    if (estConsTok !== null) {
      tokRemainRatio = Math.max(0, Math.min(1, estConsTok / refTok));
    } else if (estTok !== null) {
      tokRemainRatio = Math.max(0, Math.min(1, estTok / refTok));
    } else if (personal) {
      const totalTok = finiteNonNeg(personal.total_tokens);
      const partialTok = finiteNonNeg(personal.partial_tokens) ?? 0;
      const estUnknownTok = finiteNonNeg(personal.estimated_unknown_tokens ?? poolRow.estimated_unknown_tokens) ?? 0;
      if (totalTok !== null || partialTok > 0 || estUnknownTok > 0) {
        tokRemainRatio = Math.max(0, Math.min(1, (refTok - (totalTok ?? 0) - partialTok - estUnknownTok) / refTok));
      }
    }
  }

  const ratios = [];
  if (reqRemainRatio !== null) ratios.push(reqRemainRatio);
  if (tokRemainRatio !== null) ratios.push(tokRemainRatio);

  if (ratios.length === 0) {
    if (effReserve > 0) {
      return { ok: false, reason: 'quota_unavailable', remainRatio: null, usageRatio: null };
    }
    return { ok: true, remainRatio: null, usageRatio: null };
  }

  const minRemainRatio = Math.min(...ratios);
  const usageRatio = Math.max(0, Math.min(1, 1 - minRemainRatio));
  if (minRemainRatio <= 0) {
    return { ok: false, reason: 'quota_exhausted', remainRatio: 0, usageRatio: 1 };
  }
  if (effReserve > 0 && minRemainRatio <= (effReserve / 100) + 1e-9) {
    return { ok: false, reason: 'reserve_reached', remainRatio: minRemainRatio, usageRatio };
  }
  return { ok: true, remainRatio: minRemainRatio, usageRatio };
}

function computeQuotaUsageRatio(snap, familyId, extraReservedReq = 0, nowMs = Date.now()) {
  const res = evaluateQuotaReserve(snap, familyId, 0, extraReservedReq, nowMs);
  return res.usageRatio;
}

const OUTCOME_LABELS = Object.freeze({
  complete: '正常完成',
  partial: '部分交付',
  thinking_only: '仅思考无正文',
  stream_error: '流内错误',
  client_disconnected: '客户端断开',
  unknown: '终态未知',
});

function classifyStreamOutcome({
  status,
  isSse,
  sawContent,
  sawToolCall,
  sawReasoning,
  sawPayload,
  sawDone,
  sawFinishReason,
  sawStreamError,
  upstreamEnded,
  upstreamErrored,
  clientDisconnected,
  observedTokens,
  rawBytes,
  jsonText,
  jsonTruncated,
}) {
  const hasTokens = observedTokens > 0;
  const hasDeliverable = Boolean(
    sawContent ||
    sawToolCall ||
    (sawContent === undefined && sawToolCall === undefined && sawPayload)
  );
  const hasAnyOutput = hasDeliverable || Boolean(sawReasoning);
  if (status < 200 || status >= 300) {
    return { outcome: 'stream_error', consumed: hasTokens };
  }
  if (isSse) {
    if (sawStreamError) {
      return { outcome: 'stream_error', consumed: hasAnyOutput || hasTokens };
    }
    if (clientDisconnected && !upstreamEnded) {
      return { outcome: 'client_disconnected', consumed: true };
    }
    if (upstreamErrored) {
      if (hasDeliverable) {
        return { outcome: 'partial', consumed: true };
      }
      if (sawReasoning) {
        return { outcome: 'thinking_only', consumed: true };
      }
      if (hasTokens) {
        return { outcome: 'partial', consumed: true };
      }
      return { outcome: 'stream_error', consumed: false };
    }
    if (hasDeliverable && (sawDone || Boolean(sawFinishReason))) {
      return { outcome: 'complete', consumed: true };
    }
    if (hasDeliverable) {
      return { outcome: 'partial', consumed: true };
    }
    if (sawReasoning) {
      return { outcome: 'thinking_only', consumed: true };
    }
    return { outcome: 'unknown', consumed: hasTokens };
  }

  // Non-streaming JSON response
  if (clientDisconnected && !upstreamEnded) {
    return { outcome: 'client_disconnected', consumed: true };
  }
  if (upstreamErrored) {
    if (rawBytes > 0 || hasTokens) {
      return { outcome: 'partial', consumed: true };
    }
    return { outcome: 'stream_error', consumed: false };
  }
  if (jsonTruncated) {
    const trimmed = String(jsonText || '').trimStart();
    if (trimmed.startsWith('{') && trimmed.includes('"choices"')) {
      return { outcome: 'complete', consumed: true };
    }
    return { outcome: 'unknown', consumed: true };
  }
  if (!rawBytes || !jsonText || !jsonText.trim()) {
    return { outcome: 'unknown', consumed: hasTokens };
  }
  try {
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { outcome: 'unknown', consumed: hasTokens };
    }
    if (parsed.error) {
      return { outcome: 'stream_error', consumed: hasTokens };
    }
    const sig = inspectResponseSignals(parsed);
    if (sig.hasContent || sig.hasToolCall) {
      return { outcome: 'complete', consumed: true };
    }
    if (sig.hasReasoning) {
      return { outcome: 'thinking_only', consumed: true };
    }
    return { outcome: 'unknown', consumed: hasTokens };
  } catch {
    return { outcome: 'partial', consumed: true };
  }
}

function createPoolManager(authPort, opts = {}) {
  const usagePort = opts.usagePort ?? Number(process.env.FAMILY_USAGE_PORT || 0);
  const storePath = resolveStoreFile(opts.storePath);
  const secretPath = resolveSecretFile(opts.secretPath);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const getActiveChats = typeof opts.getActiveChats === 'function' ? opts.getActiveChats : () => 0;
  const readMaintenance = typeof opts.readMaintenance === 'function'
    ? opts.readMaintenance
    : () => ({ active: false });
  const isDevicePaired = typeof opts.isDevicePaired === 'function'
    ? opts.isDevicePaired
    : () => false;
  const getRosterInfo = typeof opts.getRoster === 'function'
    ? opts.getRoster
    : () => {
        const groups = activeGroups();
        if (!groups) return null;
        try {
          return { groups, roster: loadRoster() };
        } catch {
          return null;
        }
      };
  const getRoute = typeof opts.resolveRoute === 'function'
    ? opts.resolveRoute
    : (group) => {
        const multi = Boolean(activeGroups());
        return resolveGroupRoute(multi ? group : undefined, usagePort);
      };
  const getCredential = typeof opts.readCredential === 'function'
    ? opts.readCredential
    : readCredential;
  const fetchControl = typeof opts.fetchControl === 'function'
    ? opts.fetchControl
    : async (group, signal) => {
        const route = getRoute(group);
        const ctrlKey = getCredential(route.controlCredential);
        return readLocal(route.endpoint, '/api/family/control', { 'x-family-control': ctrlKey }, signal);
      };
  const getChannelKey = typeof opts.getChannelKey === 'function'
    ? opts.getChannelKey
    : (group) => {
        const route = getRoute(group);
        return getCredential(route.channelCredential);
      };
  const publicDomain = String(opts.publicDomain ?? process.env.FAMILY_PUBLIC_DOMAIN ?? '').trim();
  const failoverBudgetMs = Number.isFinite(opts.failoverBudgetMs) ? opts.failoverBudgetMs : FAILOVER_BUDGET_MS;
  const cooldown429Ms = Number.isFinite(opts.cooldown429Ms) ? opts.cooldown429Ms : COOLDOWN_429_MS;
  const cooldown5xxMs = Number.isFinite(opts.cooldown5xxMs) ? opts.cooldown5xxMs : COOLDOWN_5XX_MS;
  const newApiCall = typeof opts.newApiCall === 'function' ? opts.newApiCall : loopbackNewApi;
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 10_000;
  const channelAuditTokenFile = resolveChannelAuditTokenFile(opts.channelAuditTokenFile);
  const channelAuditUser = String(opts.channelAuditUser ?? process.env.FAMILY_POOL_CHANNEL_AUDIT_USER ?? '1').trim() || '1';
  const channelCacheMs = Number.isFinite(opts.channelCacheMs) && opts.channelCacheMs >= 0 ? opts.channelCacheMs : CHANNEL_CACHE_MS;
  const customFetchChannels = typeof opts.fetchChannels === 'function' ? opts.fetchChannels : null;

  function resolveChannelAuditToken() {
    if (typeof opts.channelAuditToken === 'string' && opts.channelAuditToken.trim()) {
      return opts.channelAuditToken.trim();
    }
    return loadChannelAuditToken(channelAuditTokenFile);
  }

  let encKey = opts.secretKey instanceof Buffer
    ? opts.secretKey
    : typeof opts.rawSecret === 'string' && opts.rawSecret.length >= 16
      ? deriveKey(opts.rawSecret)
      : loadEncryptionKey(secretPath);

  let storeCache = null;
  let controlCache = { at: 0, byGroup: new Map() };
  let channelCache = { at: 0, list: null };
  const relayCooldowns = new Map(); // memberIdStr -> Map(familyId -> untilMs)
  const slotInflight = new Map(); // memberIdStr -> count
  const creatorInflight = new Map(); // memberIdStr -> count
  const slotDailyReserved = new Map(); // `${memberIdStr}:${day}` -> count
  const creatorDailyReserved = new Map(); // `${memberIdStr}:${day}` -> count

  function dayKey(idKey, day) {
    return `${idKey}:${day}`;
  }
  function getDailyReserved(map, idKey, day) {
    return map.get(dayKey(idKey, day)) || 0;
  }
  function incDailyReserved(map, idKey, day) {
    const k = dayKey(idKey, day);
    map.set(k, (map.get(k) || 0) + 1);
  }
  function decDailyReserved(map, idKey, day) {
    const k = dayKey(idKey, day);
    const cur = map.get(k) || 0;
    if (cur <= 1) map.delete(k);
    else map.set(k, cur - 1);
  }
  function incInflight(map, idKey) {
    map.set(idKey, (map.get(idKey) || 0) + 1);
  }
  function decInflight(map, idKey) {
    const cur = map.get(idKey) || 0;
    if (cur <= 1) map.delete(idKey);
    else map.set(idKey, cur - 1);
  }

  function isConfigured() {
    if (!encKey) encKey = loadEncryptionKey(secretPath);
    return Boolean(encKey && storePath);
  }

  function ensureConfigured() {
    if (!isConfigured()) {
      throw new FamilyError(503, '鼠粮收集器尚未配置加密主密钥，请联系管理员');
    }
  }

  function loadStore() {
    if (storeCache) return storeCache;
    if (!storePath) {
      storeCache = defaultStore();
      return storeCache;
    }
    try {
      const raw = fs.readFileSync(storePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        storeCache = defaultStore();
        return storeCache;
      }
      const settings = parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {};
      const allowed = cleanFamilies(settings.allowed_families, null);
      const defConc = Number.isInteger(settings.default_max_concurrent) && settings.default_max_concurrent >= 1 && settings.default_max_concurrent <= 10
        ? settings.default_max_concurrent
        : 3;
      storeCache = {
        version: 1,
        settings: {
          enabled: settings.enabled !== false,
          allowed_families: allowed.length ? allowed : [...DEFAULT_FAMILY_IDS],
          default_max_concurrent: defConc,
        },
        contributors: parsed.contributors && typeof parsed.contributors === 'object' && !Array.isArray(parsed.contributors)
          ? parsed.contributors
          : {},
        creators: parsed.creators && typeof parsed.creators === 'object' && !Array.isArray(parsed.creators)
          ? parsed.creators
          : {},
        events: Array.isArray(parsed.events) ? parsed.events.slice(-MAX_STORE_EVENTS) : [],
      };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        storeCache = defaultStore();
      } else {
        throw new FamilyError(503, '鼠粮收集器存储读取失败');
      }
    }
    return storeCache;
  }

  function saveStore(store) {
    if (!storePath) throw new FamilyError(503, '鼠粮收集器存储路径未配置');
    const dir = path.dirname(storePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(storePath)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    const data = JSON.stringify(store, null, 2) + '\n';
    try {
      fs.writeFileSync(tmp, data, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(tmp, 0o600); } catch {}
      fs.renameSync(tmp, storePath);
      storeCache = store;
    } catch (err) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  }

  function pushEvent(store, evt) {
    const row = {
      ts_ms: nowFn(),
      kind: String(evt.kind || 'info').slice(0, 32),
      model: String(evt.model || '').slice(0, 80),
      family: String(evt.family || '').slice(0, 40),
      status: Number.isInteger(evt.status) ? evt.status : 0,
      attempts: Number.isInteger(evt.attempts) ? evt.attempts : 0,
      note: String(evt.note || '').replace(/[\r\n\0]+/g, ' ').slice(0, 120),
    };
    if (typeof evt.outcome === 'string' && evt.outcome) {
      row.outcome = evt.outcome.slice(0, 32);
    }
    if (Number.isFinite(evt.tokens) && evt.tokens >= 0) {
      row.tokens = Math.floor(evt.tokens);
    }
    if (typeof evt.consumed === 'boolean') {
      row.consumed = evt.consumed;
    }
    store.events.push(row);
    if (store.events.length > MAX_STORE_EVENTS) {
      store.events.splice(0, store.events.length - MAX_STORE_EVENTS);
    }
  }

  function getRosterMemberMap() {
    const info = getRosterInfo();
    if (!info) return null;
    const map = new Map();
    for (const g of info.groups) {
      const list = info.roster[g] || [];
      for (let i = 0; i < list.length; i++) {
        const entry = list[i];
        if (!entry) continue;
        map.set(Number(entry.id), { id: Number(entry.id), name: String(entry.name || ''), group: g, slot: i + 1 });
      }
    }
    return map;
  }

  function listRosterMembers() {
    const map = getRosterMemberMap();
    if (!map) return [];
    // Skip reserved placeholder IDs (90xxx convention) if unbound or simply keep visible cleanly
    return [...map.values()].sort((a, b) => a.group.localeCompare(b.group) || a.slot - b.slot);
  }

  function isMemberInActiveRoster(memberId) {
    const map = getRosterMemberMap();
    if (!map) return true; // single-group fallback
    return map.has(Number(memberId));
  }

  function getRelayCooldownUntil(memberKey, familyId, nowMs) {
    const byFam = relayCooldowns.get(String(memberKey));
    if (!byFam) return 0;
    const until = byFam.get(familyId) || 0;
    if (until <= nowMs) {
      byFam.delete(familyId);
      return 0;
    }
    return until;
  }

  function setRelayCooldown(memberKey, familyId, durationMs, nowMs) {
    const k = String(memberKey);
    let byFam = relayCooldowns.get(k);
    if (!byFam) {
      byFam = new Map();
      relayCooldowns.set(k, byFam);
    }
    byFam.set(familyId, nowMs + Math.max(1000, durationMs));
  }

  function clearRelayCooldown(memberKey) {
    relayCooldowns.delete(String(memberKey));
  }

  async function getControlSnapshots(signal) {
    const nowMs = nowFn();
    if (nowMs - controlCache.at < CONTROL_CACHE_MS && controlCache.byGroup.size > 0) {
      return controlCache.byGroup;
    }
    const info = getRosterInfo();
    const groups = info ? info.groups : [PRIMARY_GROUP];
    const nextMap = new Map();
    await Promise.all(
      groups.map(async (g) => {
        try {
          const sig = signal
            ? AbortSignal.any([signal, AbortSignal.timeout(2500)])
            : AbortSignal.timeout(2500);
          const r = await fetchControl(g, sig);
          if (r && r.status === 200 && r.body && typeof r.body === 'object') {
            nextMap.set(g, r.body);
          }
        } catch {
          // Graceful degradation if a group control socket is temporarily offline
        }
      })
    );
    controlCache = { at: nowMs, byGroup: nextMap };
    return nextMap;
  }

  async function fetchChannelsFromNewApi(headers, signal) {
    const out = [];
    const seenIds = new Set();
    try {
      for (let page = 1; page <= 10; page += 1) {
        const sig = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(3000)])
          : AbortSignal.timeout(3000);
        const r = await newApiCall(authPort, 'GET', `/api/channel/?p=${page}&page_size=100`, headers, null, sig);
        if (!r || r.status !== 200 || r.body?.success !== true) return null;
        const d = r.body.data;
        const items = Array.isArray(d) ? d : (d && typeof d === 'object' && Array.isArray(d.items) ? d.items : null);
        if (!items) return null;
        let added = 0;
        for (const ch of items) {
          if (!ch || typeof ch !== 'object') continue;
          const id = Number(ch.id);
          if (Number.isSafeInteger(id) && id > 0) {
            if (seenIds.has(id)) continue;
            seenIds.add(id);
          }
          out.push(ch);
          added += 1;
        }
        if (items.length < 100 || added === 0) break;
      }
      return out;
    } catch {
      return null;
    }
  }

  async function getChannelSnapshots(signal, { fallbackHeaders = null, forceFresh = false } = {}) {
    const nowMs = nowFn();
    if (!forceFresh && Array.isArray(channelCache.list) && nowMs - channelCache.at < channelCacheMs) {
      return channelCache.list;
    }
    let list = null;
    if (customFetchChannels) {
      try {
        const res = await customFetchChannels(signal);
        list = Array.isArray(res) ? res : null;
      } catch {
        list = null;
      }
    } else {
      const auditTok = resolveChannelAuditToken();
      if (auditTok) {
        list = await fetchChannelsFromNewApi(
          { authorization: `Bearer ${auditTok}`, 'new-api-user': channelAuditUser },
          signal
        );
      }
      if (!Array.isArray(list) && fallbackHeaders) {
        list = await fetchChannelsFromNewApi(fallbackHeaders, signal);
      }
    }
    if (Array.isArray(list) && !fallbackHeaders) {
      channelCache = { at: nowMs, list };
    } else if (Array.isArray(list) && (customFetchChannels || resolveChannelAuditToken())) {
      channelCache = { at: nowMs, list };
    } else if (forceFresh) {
      channelCache = { at: 0, list: null };
    }
    return list;
  }

  function buildChannelIsolationSummary(store, channels) {
    const auditConfigured = Boolean(customFetchChannels || resolveChannelAuditToken());
    const info = getRosterInfo();
    const groupsSet = new Set(info ? info.groups : [PRIMARY_GROUP]);
    for (const c of Object.values(store.contributors || {})) {
      const g = String(c?.token_group || c?.group || '').trim();
      if (g) groupsSet.add(g);
    }
    const groups = {};
    const checkFamilies = store.settings.allowed_families?.length
      ? store.settings.allowed_families
      : DEFAULT_FAMILY_IDS;
    for (const g of [...groupsSet].sort()) {
      const modelResults = {};
      let allOk = true;
      for (const fid of checkFamilies) {
        const repModel = MODEL_FAMILIES[fid]?.aliases?.[0];
        if (!repModel) continue;
        const iso = evaluateChannelIsolation(channels, g, repModel);
        modelResults[fid] = { ok: iso.ok, reason: iso.reason, checked: iso.checked, unverified: iso.unverified };
        if (!iso.ok) allOk = false;
      }
      groups[g] = { ok: allOk, families: modelResults };
    }
    return {
      audit_configured: auditConfigured,
      checked: Array.isArray(channels) ? channels.length : 0,
      groups,
    };
  }

  function resolveMemberSlotSnapshot(contrib, controlByGroup) {
    const ctrl = controlByGroup.get(contrib.group);
    if (!ctrl) return null;
    const lines = Array.isArray(ctrl.lines) ? ctrl.lines : [];
    const accounts = Array.isArray(ctrl.accounts) ? ctrl.accounts : [];
    let line = null;
    if (contrib.slot) {
      line = lines.find((l) => l && Number(l.slot) === Number(contrib.slot)) || null;
    }
    if (!line) {
      const rMap = getRosterMemberMap();
      const rm = rMap ? rMap.get(Number(contrib.member_id)) : null;
      if (rm) {
        line = lines.find((l) => l && Number(l.slot) === rm.slot) || null;
      }
    }
    if (!line) return { missing: true };
    const acc = accounts.find((a) => a && a.id === line.account) || null;
    return { missing: false, line, account: acc };
  }

  function isContributorEligible(contrib, familyId, model, controlByGroup, nowMs, channels) {
    if (!contrib || !contrib.enabled || contrib.auto_paused) return { ok: false, reason: 'paused' };
    if (!isMemberInActiveRoster(contrib.member_id)) return { ok: false, reason: 'not_in_roster' };
    if (!Array.isArray(contrib.families) || !contrib.families.includes(familyId)) {
      return { ok: false, reason: 'family_disabled' };
    }
    if (!Array.isArray(contrib.models) || !contrib.models.includes(model)) {
      return { ok: false, reason: 'model_not_allowed' };
    }
    if (getRelayCooldownUntil(contrib.member_id, familyId, nowMs) > 0) {
      return { ok: false, reason: 'relay_cooldown' };
    }
    const channelGroup = String(contrib.token_group || contrib.group || PRIMARY_GROUP).trim();
    const iso = evaluateChannelIsolation(channels, channelGroup, model);
    if (!iso.ok) {
      return { ok: false, reason: iso.reason };
    }
    const mKey = String(contrib.member_id);
    const stats = rolloverStats(contrib.stats, nowMs);
    const reservedToday = getDailyReserved(slotDailyReserved, mKey, stats.day);
    if (contrib.daily_req_limit > 0 && stats.requests + reservedToday >= contrib.daily_req_limit) {
      return { ok: false, reason: 'daily_limit' };
    }
    const curPoolInflight = slotInflight.get(mKey) || 0;
    if (curPoolInflight >= MAX_SLOT_POOL_INFLIGHT) {
      return { ok: false, reason: 'busy' };
    }

    const snap = resolveMemberSlotSnapshot(contrib, controlByGroup);
    let slotActive = 0;
    if (snap) {
      if (snap.missing) return { ok: false, reason: 'unbound' };
      if (snap.line.paused || snap.line.draining) return { ok: false, reason: 'slot_paused' };
      const healthState = snap.account?.health?.state;
      if (healthState && healthState !== 'ok') return { ok: false, reason: 'account_' + healthState };
      const cdUntil = Number(snap.account?.health?.cooldowns?.[familyId] || 0);
      if (cdUntil > nowMs) return { ok: false, reason: 'backend_cooldown' };
      slotActive = Number(snap.line.active) || 0;
    }

    const reservePct = Number(contrib.reserve_pct) || 0;
    const quotaCheck = evaluateQuotaReserve(snap, familyId, reservePct, reservedToday, nowMs);
    if (!quotaCheck.ok) {
      return { ok: false, reason: quotaCheck.reason };
    }
    const usageRatio = quotaCheck.usageRatio;

    // Fallback usageRatio from daily share stats when backend quota ratio isn't available
    const effectiveRatio = usageRatio !== null
      ? usageRatio
      : Math.min(1, (stats.requests + reservedToday) / (contrib.daily_req_limit > 0 ? contrib.daily_req_limit : (MODEL_FAMILIES[familyId]?.dailyRefRequests || 150)));
    const tier = (slotActive === 0 && curPoolInflight === 0)
      ? 0
      : curPoolInflight === 0
        ? 1
        : 2;
    return {
      ok: true,
      tier,
      usageRatio: effectiveRatio,
      lastUsedMs: stats.last_used_ms,
      slotActive,
      poolInflight: curPoolInflight,
    };
  }

  function applyStatsSettlement(entity, tokens, outcome, consumed, nowMs) {
    const safeTok = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
    const st = rolloverStats(entity.stats, nowMs);
    if (consumed) {
      st.requests += 1;
      st.total_requests += 1;
      st.tokens += safeTok;
      st.total_tokens += safeTok;
      st.last_used_ms = nowMs;
    }
    if (outcome && Object.prototype.hasOwnProperty.call(st.outcomes, outcome)) {
      st.outcomes[outcome] += 1;
    }
    entity.stats = st;
  }

  function tryAcquireCreatorReservation(creator, nowMs, onChatStart, onChatEnd) {
    const crKey = String(creator.member_id);
    const maxConc = creator.max_concurrent || 3;
    const curConc = creatorInflight.get(crKey) || 0;
    if (curConc >= maxConc) {
      return { ok: false, status: 429, message: `已达到并发上限（${maxConc}），请等待当前请求完成后再试` };
    }
    const crStats = rolloverStats(creator.stats, nowMs);
    const day = crStats.day;
    const reservedToday = getDailyReserved(creatorDailyReserved, crKey, day);
    if (creator.daily_req_limit > 0 && crStats.requests + reservedToday >= creator.daily_req_limit) {
      return { ok: false, status: 429, message: `今日鼠粮收集器请求次数已达上限（${creator.daily_req_limit} 次）` };
    }
    incInflight(creatorInflight, crKey);
    incDailyReserved(creatorDailyReserved, crKey, day);
    if (typeof onChatStart === 'function') onChatStart();

    let settled = false;
    let released = false;
    return {
      ok: true,
      day,
      commitUsage(tokens, outcome, consumed) {
        if (settled) return false;
        settled = true;
        decDailyReserved(creatorDailyReserved, crKey, day);
        applyStatsSettlement(creator, tokens, outcome, Boolean(consumed), nowFn());
        return true;
      },
      release() {
        if (released) return;
        released = true;
        decInflight(creatorInflight, crKey);
        if (!settled) {
          settled = true;
          decDailyReserved(creatorDailyReserved, crKey, day);
        }
        if (typeof onChatEnd === 'function') onChatEnd();
      },
    };
  }

  function tryAcquireContributorReservation(store, familyId, model, controlByGroup, nowMs, excludeIds, channels) {
    const ranked = rankCandidates(store, familyId, model, controlByGroup, nowMs, excludeIds, channels);
    if (!ranked.length) return null;
    const chosen = ranked[0];
    const contrib = chosen.contrib;
    const mKey = String(contrib.member_id);
    const day = cstDayKey(nowMs);
    incInflight(slotInflight, mKey);
    incDailyReserved(slotDailyReserved, mKey, day);

    let settled = false;
    let released = false;
    return {
      contrib,
      mKey,
      day,
      settle(tokens, outcome, consumed) {
        if (settled) return false;
        settled = true;
        if (!released) {
          released = true;
          decInflight(slotInflight, mKey);
        }
        decDailyReserved(slotDailyReserved, mKey, day);
        applyStatsSettlement(contrib, tokens, outcome, Boolean(consumed), nowFn());
        return true;
      },
      release() {
        if (released) return;
        released = true;
        decInflight(slotInflight, mKey);
        if (!settled) {
          settled = true;
          decDailyReserved(slotDailyReserved, mKey, day);
        }
      },
    };
  }

  function rankCandidates(store, familyId, model, controlByGroup, nowMs, excludeIds = new Set(), channels = null) {
    const out = [];
    for (const contrib of Object.values(store.contributors)) {
      const mKey = String(contrib.member_id);
      if (excludeIds.has(mKey)) continue;
      const check = isContributorEligible(contrib, familyId, model, controlByGroup, nowMs, channels);
      if (check.ok) {
        out.push({ contrib, ...check });
      }
    }
    out.sort((a, b) =>
      (a.tier - b.tier) ||
      (a.usageRatio - b.usageRatio) ||
      (a.lastUsedMs - b.lastUsedMs) ||
      (a.contrib.member_id - b.contrib.member_id)
    );
    return out;
  }

  function verifyTokenObject(tok, expectedUserId, allowedModels) {
    if (!tok || typeof tok !== 'object') {
      throw new FamilyError(502, '无法核验受限子令牌配置，请稍后重试');
    }
    if (Number(tok.status) !== 1) {
      throw new FamilyError(400, '该子令牌未处于启用状态');
    }
    if (tok.user_id !== undefined && tok.user_id !== null && Number(tok.user_id) !== Number(expectedUserId)) {
      throw new FamilyError(403, '令牌归属与当前登录账号不一致');
    }
    if (tok.model_limits_enabled !== true) {
      throw new FamilyError(400, '出于安全保护，鼠粮收集器仅接受已开启模型白名单的受限子令牌');
    }
    const actualModels = normalizeModelList(tok.model_limits);
    if (!actualModels.length) {
      throw new FamilyError(400, '受限子令牌的模型白名单不能为空');
    }
    const allowSet = new Set(allowedModels);
    for (const m of actualModels) {
      if (!allowSet.has(m)) {
        throw new FamilyError(400, `受限子令牌包含未授权模型「${m}」，已拒绝加入鼠粮收集器`);
      }
    }
    return actualModels;
  }

  async function findTokenIdByName(reqHeaders, tokenName, signal) {
    const encoded = encodeURIComponent(tokenName);
    const searchPaths = [
      `/api/token/search?keyword=${encoded}&p=0&size=20`,
      `/api/token/search?keyword=${encoded}&p=1&size=20`,
      '/api/token/?p=0&size=50',
      '/api/token/?p=1&size=50',
    ];
    for (const p of searchPaths) {
      try {
        const res = await newApiCall(authPort, 'GET', p, reqHeaders, null, signal);
        if (res.status !== 200) continue;
        const items = extractTokenItems(res.body);
        const match = items.find((t) => t && t.name === tokenName && Number.isSafeInteger(Number(t.id)) && Number(t.id) > 0);
        if (match) return Number(match.id);
      } catch {
        // continue fallback path
      }
    }
    return 0;
  }

  async function createVerifiedSubToken(user, reqHeaders, families, allowedModels, signal) {
    const tag = crypto.randomBytes(3).toString('hex');
    const name = `[鼠粮收集器] ${familyShortLabel(families)} #${tag}`;
    const createPayload = {
      name,
      remain_quota: 0,
      expired_time: -1,
      unlimited_quota: true,
      model_limits_enabled: true,
      model_limits: allowedModels.join(','),
      allow_ips: '',
      group: user.group || '',
    };
    const created = await newApiCall(authPort, 'POST', '/api/token/', reqHeaders, createPayload, signal);
    if (created.status !== 200 || created.body?.success !== true) {
      throw new FamilyError(502, created.body?.message || '自动创建受限子令牌失败，请稍后重试');
    }
    let tokenId = Number(created.body?.data?.id || 0);
    if (!Number.isSafeInteger(tokenId) || tokenId <= 0) {
      tokenId = await findTokenIdByName(reqHeaders, name, signal);
    }
    if (!Number.isSafeInteger(tokenId) || tokenId <= 0) {
      throw new FamilyError(502, '受限子令牌已创建但暂无法定位编号，请刷新重试');
    }

    const detail = await newApiCall(authPort, 'GET', `/api/token/${encodeURIComponent(String(tokenId))}`, reqHeaders, null, signal);
    if (detail.status !== 200 || detail.body?.success !== true) {
      throw new FamilyError(502, '无法读取新建子令牌详情以完成安全校验');
    }
    const verifiedModels = verifyTokenObject(detail.body.data, user.member, allowedModels);

    const keyRes = await newApiCall(authPort, 'POST', `/api/token/${encodeURIComponent(String(tokenId))}/key`, reqHeaders, {}, signal);
    const rawKey = keyRes.body?.data?.key ?? (typeof keyRes.body?.data === 'string' ? keyRes.body.data : '');
    const sk = normalizeSk(rawKey);
    if (keyRes.status !== 200 || keyRes.body?.success !== true || !sk.startsWith('sk-') || sk.length < 10) {
      throw new FamilyError(502, '无法获取受限子令牌密钥，请稍后重试');
    }
    const tokenGroup = typeof detail.body.data.group === 'string' ? detail.body.data.group.trim() : '';
    return { tokenId, tokenName: detail.body.data.name || name, models: verifiedModels, group: tokenGroup, sk };
  }

  async function updateExistingSubToken(user, reqHeaders, existingTokenId, families, allowedModels, signal) {
    const det = await newApiCall(authPort, 'GET', `/api/token/${encodeURIComponent(String(existingTokenId))}`, reqHeaders, null, signal);
    if (det.status === 404 || det.body?.success === false) return null; // deleted upstream -> caller recreates
    if (det.status !== 200 || !det.body?.data) {
      throw new FamilyError(502, '暂时无法读取现有受限子令牌');
    }
    const cur = det.body.data;
    if (cur.user_id !== undefined && Number(cur.user_id) !== Number(user.member)) {
      return null;
    }
    const tagMatch = String(cur.name || '').match(/#[0-9a-f]{6}$/);
    const suffix = tagMatch ? tagMatch[0] : `#${crypto.randomBytes(3).toString('hex')}`;
    const newName = `[鼠粮收集器] ${familyShortLabel(families)} ${suffix}`;
    const putPayload = {
      id: Number(cur.id),
      name: newName,
      expired_time: Number.isFinite(cur.expired_time) ? cur.expired_time : -1,
      remain_quota: Number.isFinite(cur.remain_quota) ? cur.remain_quota : 0,
      unlimited_quota: cur.unlimited_quota !== false,
      model_limits_enabled: true,
      model_limits: allowedModels.join(','),
      allow_ips: typeof cur.allow_ips === 'string' ? cur.allow_ips : '',
      group: typeof cur.group === 'string' ? cur.group : (user.group || ''),
      cross_group_retry: false,
    };
    const upd = await newApiCall(authPort, 'PUT', '/api/token/', reqHeaders, putPayload, signal);
    if (upd.status !== 200 || upd.body?.success !== true) {
      throw new FamilyError(502, upd.body?.message || '更新受限子令牌白名单失败');
    }
    const recheck = await newApiCall(authPort, 'GET', `/api/token/${encodeURIComponent(String(existingTokenId))}`, reqHeaders, null, signal);
    if (recheck.status !== 200 || recheck.body?.success !== true) {
      throw new FamilyError(502, '更新后无法复核受限子令牌');
    }
    const verifiedModels = verifyTokenObject(recheck.body.data, user.member, allowedModels);
    const tokenGroup = typeof recheck.body.data.group === 'string' ? recheck.body.data.group.trim() : '';
    return { tokenId: Number(cur.id), tokenName: newName, models: verifiedModels, group: tokenGroup };
  }

  function sanitizeContributorForMember(contrib, nowMs) {
    if (!contrib) return null;
    const stats = rolloverStats(contrib.stats, nowMs);
    return {
      token_id: contrib.token_id,
      token_name: contrib.token_name || '',
      families: [...(contrib.families || [])],
      models: [...(contrib.models || [])],
      daily_req_limit: contrib.daily_req_limit || 0,
      reserve_pct: contrib.reserve_pct ?? 20,
      enabled: Boolean(contrib.enabled),
      auto_paused: Boolean(contrib.auto_paused),
      auto_pause_reason: contrib.auto_pause_reason || '',
      stats,
      updated_ms: contrib.updated_ms || 0,
    };
  }

  function sanitizeCreatorView(creator, nowMs, { authorized = true } = {}) {
    if (!creator) return null;
    const stats = rolloverStats(creator.stats, nowMs);
    return {
      authorized,
      member_id: creator.member_id,
      group: creator.group || '',
      name: creator.name || '',
      enabled: Boolean(creator.enabled),
      allowed_families: [...(creator.allowed_families || [])],
      allowed_models: aliasesForFamilies(creator.allowed_families || []),
      max_concurrent: creator.max_concurrent || 3,
      daily_req_limit: creator.daily_req_limit || 0,
      has_key: Boolean(creator.key_hash),
      key_prefix: creator.key_prefix || '',
      stats,
      updated_ms: creator.updated_ms || 0,
    };
  }

  async function buildPoolSummary(store, controlByGroup, nowMs, channels) {
    const pools = {};
    for (const fid of DEFAULT_FAMILY_IDS) {
      let available = 0;
      let total = 0;
      let todayRequests = 0;
      for (const contrib of Object.values(store.contributors)) {
        if (!Array.isArray(contrib.families) || !contrib.families.includes(fid)) continue;
        total += 1;
        const st = rolloverStats(contrib.stats, nowMs);
        todayRequests += st.requests;
        const repModel = MODEL_FAMILIES[fid].aliases[0];
        if (isContributorEligible(contrib, fid, repModel, controlByGroup, nowMs, channels).ok) {
          available += 1;
        }
      }
      pools[fid] = {
        id: fid,
        label: MODEL_FAMILIES[fid].label,
        enabled: store.settings.allowed_families.includes(fid),
        available,
        total,
        today_requests: todayRequests,
      };
    }
    return pools;
  }

  function findCreatorByBearer(store, token) {
    if (!token || !token.startsWith(POOL_KEY_PREFIX)) return null;
    const hashBuf = Buffer.from(hashPoolKey(token), 'hex');
    for (const creator of Object.values(store.creators)) {
      if (!creator || !creator.key_hash) continue;
      const storedBuf = Buffer.from(String(creator.key_hash), 'hex');
      if (storedBuf.length === hashBuf.length && crypto.timingSafeEqual(storedBuf, hashBuf)) {
        return creator;
      }
    }
    return null;
  }

  async function handleMemberApi(req, res) {
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
      return sendJson(res, 403, { error: '请从本站访问' });
    }
    const pathname = req.url.split('?', 1)[0];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    res.once('close', () => controller.abort());
    try {
      const user = await identity(req, authPort, controller.signal);
      const nowMs = nowFn();

      if (pathname === '/family/api/pool/overview') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: '只支持 GET' });
        if (!isConfigured()) {
          return sendJson(res, 200, {
            configured: false,
            enabled: false,
            public_domain: publicDomain,
            allowed_families: [...DEFAULT_FAMILY_IDS],
            families_meta: buildFamiliesMeta(DEFAULT_FAMILY_IDS),
            pools: {},
            my_share: null,
            my_creator: null,
          });
        }
        const store = loadStore();
        const [controlByGroup, channels] = await Promise.all([
          getControlSnapshots(controller.signal),
          getChannelSnapshots(controller.signal),
        ]);
        const pools = await buildPoolSummary(store, controlByGroup, nowMs, channels);
        const mKey = String(user.member);
        const myShare = user.admin ? null : sanitizeContributorForMember(store.contributors[mKey], nowMs);
        const myCreator = sanitizeCreatorView(store.creators[mKey], nowMs, { authorized: true });
        return sendJson(res, 200, {
          configured: true,
          enabled: Boolean(store.settings.enabled),
          public_domain: publicDomain,
          allowed_families: [...store.settings.allowed_families],
          families_meta: buildFamiliesMeta(store.settings.allowed_families),
          pools,
          my_share: myShare,
          my_creator: myCreator,
        });
      }

      if (pathname === '/family/api/pool/share') {
        if (req.method === 'POST') {
          ensureConfigured();
          if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
            return sendJson(res, 415, { error: '仅支持 JSON 请求' });
          }
          if (user.admin) {
            throw new FamilyError(403, '管理员账号未分配上游槽位，无法加入鼠粮收集器');
          }
          if (!isMemberInActiveRoster(user.member)) {
            throw new FamilyError(403, '当前账号不在活跃家庭组名单中');
          }
          const body = await readJsonBody(req);
          const store = loadStore();
          const allowedSet = new Set(store.settings.allowed_families);
          const families = cleanFamilies(body?.families, allowedSet);
          if (!families.length) {
            throw new FamilyError(400, '请至少选择一个当前开放的共享模型家族');
          }
          const dailyLimit = body?.daily_req_limit === undefined ? 0 : Number(body.daily_req_limit);
          if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 0 || dailyLimit > 5000) {
            throw new FamilyError(400, '每日借出上限须为 0 至 5000 的整数（0 表示不限）');
          }
          const reservePct = body?.reserve_pct === undefined ? 20 : Number(body.reserve_pct);
          if (!Number.isSafeInteger(reservePct) || reservePct < 0 || reservePct > 90) {
            throw new FamilyError(400, '预留比例须为 0 至 90 的整数百分比');
          }
          const enabled = body?.enabled === undefined ? true : Boolean(body.enabled);
          const allowedModels = aliasesForFamilies(families);
          const mKey = String(user.member);
          const existing = store.contributors[mKey] || null;
          const rMap = getRosterMemberMap();
          const rm = rMap ? rMap.get(Number(user.member)) : null;

          let tokenInfo = null;
          let encEnvelope = existing?.encrypted_key || null;
          const needsRecreate = !existing || !encEnvelope || existing.auto_pause_reason === 'token_invalid';
          if (!needsRecreate && existing.token_id) {
            tokenInfo = await updateExistingSubToken(user, req.headers, existing.token_id, families, allowedModels, controller.signal);
          }
          if (!tokenInfo) {
            const fresh = await createVerifiedSubToken(user, req.headers, families, allowedModels, controller.signal);
            tokenInfo = { tokenId: fresh.tokenId, tokenName: fresh.tokenName, models: fresh.models, group: fresh.group };
            encEnvelope = encryptSecret(fresh.sk, encKey);
          }

          store.contributors[mKey] = {
            member_id: Number(user.member),
            group: rm?.group || user.group || PRIMARY_GROUP,
            token_group: tokenInfo.group || user.group || rm?.group || PRIMARY_GROUP,
            slot: rm?.slot || existing?.slot || null,
            name: rm?.name || existing?.name || `成员#${user.member}`,
            token_id: tokenInfo.tokenId,
            token_name: tokenInfo.tokenName,
            families,
            models: tokenInfo.models,
            daily_req_limit: dailyLimit,
            reserve_pct: reservePct,
            enabled,
            auto_paused: false,
            auto_pause_reason: '',
            encrypted_key: encEnvelope,
            stats: rolloverStats(existing?.stats, nowMs),
            created_ms: existing?.created_ms || nowMs,
            updated_ms: nowMs,
          };
          clearRelayCooldown(mKey);
          pushEvent(store, {
            kind: existing ? 'share_updated' : 'share_joined',
            family: families.join(','),
            status: 200,
            note: existing ? '成员更新共享配置' : '成员创建受限子令牌并加入鼠粮收集器',
          });
          saveStore(store);
          return sendJson(res, 200, { ok: true, my_share: sanitizeContributorForMember(store.contributors[mKey], nowMs) });
        }

        if (req.method === 'DELETE') {
          ensureConfigured();
          const store = loadStore();
          const mKey = String(user.member);
          const existing = store.contributors[mKey];
          if (!existing) {
            return sendJson(res, 200, { ok: true, token_deleted: false });
          }
          delete store.contributors[mKey];
          clearRelayCooldown(mKey);
          pushEvent(store, { kind: 'share_revoked', status: 200, note: '成员退出鼠粮收集器并撤销托管' });
          saveStore(store);

          let tokenDeleted = false;
          if (existing.token_id) {
            try {
              const del = await newApiCall(
                authPort,
                'DELETE',
                `/api/token/${encodeURIComponent(String(existing.token_id))}`,
                req.headers,
                null,
                controller.signal
              );
              tokenDeleted = del.status === 200 && del.body?.success !== false;
            } catch {
              tokenDeleted = false;
            }
          }
          return sendJson(res, 200, { ok: true, token_deleted: tokenDeleted });
        }

        return sendJson(res, 405, { error: '只支持 POST 或 DELETE' });
      }

      if (pathname === '/family/api/pool/share/toggle') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: '只支持 POST' });
        ensureConfigured();
        const body = await readJsonBody(req);
        if (typeof body?.enabled !== 'boolean') {
          throw new FamilyError(400, 'enabled 必须是布尔值');
        }
        const store = loadStore();
        const mKey = String(user.member);
        const existing = store.contributors[mKey];
        if (!existing) {
          throw new FamilyError(404, '尚未加入鼠粮收集器');
        }
        if (body.enabled && existing.auto_paused && existing.auto_pause_reason === 'token_invalid') {
          throw new FamilyError(409, '原受限子令牌已失效，请重新保存以重建子令牌');
        }
        existing.enabled = body.enabled;
        existing.updated_ms = nowMs;
        if (body.enabled) {
          existing.auto_paused = false;
          existing.auto_pause_reason = '';
        }
        saveStore(store);
        return sendJson(res, 200, { ok: true, my_share: sanitizeContributorForMember(existing, nowMs) });
      }

      if (pathname === '/family/api/pool/creator-key/rotate') {
        if (req.method !== 'POST') return sendJson(res, 405, { error: '只支持 POST' });
        ensureConfigured();
        const store = loadStore();
        const mKey = String(user.member);
        const creator = store.creators[mKey];
        if (!creator) {
          throw new FamilyError(403, '当前账号未获授权使用聚合共享 Key');
        }
        const newKey = POOL_KEY_PREFIX + crypto.randomBytes(16).toString('hex');
        creator.key_hash = hashPoolKey(newKey);
        creator.key_prefix = maskPoolKey(newKey);
        creator.updated_ms = nowMs;
        pushEvent(store, { kind: 'creator_key_rotated', status: 200, note: '授权创作者轮换聚合 Key' });
        saveStore(store);
        return sendJson(res, 200, {
          ok: true,
          key: newKey,
          creator: sanitizeCreatorView(creator, nowMs, { authorized: true }),
        });
      }

      return sendJson(res, 404, { error: '未找到鼠粮收集器接口' });
    } catch (err) {
      if (err instanceof FamilyError) return sendJson(res, err.status, { error: err.message });
      return sendJson(res, 503, { error: '鼠粮收集器服务暂不可用，请稍后重试' });
    } finally {
      clearTimeout(timer);
    }
  }

  async function executeSignedAdminOp(op) {
    ensureConfigured();
    if (!op || typeof op !== 'object' || Array.isArray(op)) {
      throw new FamilyError(400, '管理操作参数无效');
    }
    const action = String(op.action || '').trim();
    const nowMs = nowFn();
    const store = loadStore();

    if (action === 'pool_settings_update') {
      if (typeof op.enabled !== 'boolean') {
        throw new FamilyError(400, 'enabled 必须是布尔值');
      }
      const allowed = cleanFamilies(op.allowed_families, null);
      if (!allowed.length) {
        throw new FamilyError(400, '请至少保留一个可共享模型家族');
      }
      const defConc = Number(op.default_max_concurrent ?? store.settings.default_max_concurrent);
      if (!Number.isSafeInteger(defConc) || defConc < 1 || defConc > 10) {
        throw new FamilyError(400, '默认最大并发须为 1 至 10 的整数');
      }
      store.settings = { enabled: op.enabled, allowed_families: allowed, default_max_concurrent: defConc };
      pushEvent(store, {
        kind: 'settings_updated',
        status: 200,
        note: op.enabled ? '管理员已验签更新鼠粮收集器设置' : '管理员已验签暂停鼠粮收集器总开关',
      });
      saveStore(store);
      return { ok: true, settings: { ...store.settings, allowed_families: [...store.settings.allowed_families] } };
    }

    const memberId = Number(op.member_id);
    if (!Number.isSafeInteger(memberId) || memberId <= 1) {
      throw new FamilyError(400, '成员 ID 无效');
    }
    const mKey = String(memberId);

    if (action === 'pool_creator_revoke') {
      delete store.creators[mKey];
      pushEvent(store, { kind: 'creator_revoked', status: 200, note: '管理员已验签撤销创作者授权' });
      saveStore(store);
      return { ok: true };
    }

    if (action === 'pool_creator_toggle') {
      const existing = store.creators[mKey];
      if (!existing) throw new FamilyError(404, '未找到该授权创作者');
      if (typeof op.enabled !== 'boolean') throw new FamilyError(400, 'enabled 必须是布尔值');
      existing.enabled = op.enabled;
      existing.updated_ms = nowMs;
      pushEvent(store, {
        kind: 'creator_updated',
        status: 200,
        note: op.enabled ? '管理员已验签启用创作者' : '管理员已验签暂停创作者',
      });
      saveStore(store);
      return { ok: true, creator: sanitizeCreatorView(existing, nowMs) };
    }

    if (action === 'pool_creator_rotate_key') {
      const existing = store.creators[mKey];
      if (!existing) throw new FamilyError(404, '未找到该授权创作者');
      const newKey = POOL_KEY_PREFIX + crypto.randomBytes(16).toString('hex');
      existing.key_hash = hashPoolKey(newKey);
      existing.key_prefix = maskPoolKey(newKey);
      existing.updated_ms = nowMs;
      pushEvent(store, { kind: 'creator_key_rotated', status: 200, note: '管理员已验签重置创作者聚合 Key' });
      saveStore(store);
      return { ok: true, key: newKey, creator: sanitizeCreatorView(existing, nowMs) };
    }

    if (action === 'pool_creator_upsert') {
      const existing = store.creators[mKey] || null;
      const rMap = getRosterMemberMap();
      const rm = rMap ? rMap.get(memberId) : null;
      const allowed = cleanFamilies(
        op.allowed_families ?? existing?.allowed_families ?? store.settings.allowed_families,
        null
      );
      if (!allowed.length) throw new FamilyError(400, '请至少授权一个模型家族');
      const maxConc = Number(op.max_concurrent ?? existing?.max_concurrent ?? store.settings.default_max_concurrent);
      if (!Number.isSafeInteger(maxConc) || maxConc < 1 || maxConc > 10) {
        throw new FamilyError(400, '最大并发须为 1 至 10 的整数');
      }
      const dailyLimit = Number(op.daily_req_limit ?? existing?.daily_req_limit ?? 0);
      if (!Number.isSafeInteger(dailyLimit) || dailyLimit < 0 || dailyLimit > 10000) {
        throw new FamilyError(400, '每日请求上限须为 0 至 10000 的整数');
      }
      let issuedKey = null;
      let keyHash = existing?.key_hash || '';
      let keyPrefix = existing?.key_prefix || '';
      if (!keyHash || op.issue_new_key === true) {
        issuedKey = POOL_KEY_PREFIX + crypto.randomBytes(16).toString('hex');
        keyHash = hashPoolKey(issuedKey);
        keyPrefix = maskPoolKey(issuedKey);
      }
      store.creators[mKey] = {
        member_id: memberId,
        group: rm?.group || existing?.group || String(op.group || PRIMARY_GROUP).slice(0, 32),
        name: rm?.name || existing?.name || String(op.name || `成员#${memberId}`).slice(0, 64),
        enabled: op.enabled === undefined ? (existing ? Boolean(existing.enabled) : true) : Boolean(op.enabled),
        allowed_families: allowed,
        max_concurrent: maxConc,
        daily_req_limit: dailyLimit,
        key_hash: keyHash,
        key_prefix: keyPrefix,
        stats: rolloverStats(existing?.stats, nowMs),
        created_ms: existing?.created_ms || nowMs,
        updated_ms: nowMs,
      };
      pushEvent(store, {
        kind: existing ? 'creator_updated' : 'creator_granted',
        family: allowed.join(','),
        status: 200,
        note: existing ? '管理员已验签更新创作者权限' : '管理员已验签新增授权创作者',
      });
      saveStore(store);
      return {
        ok: true,
        ...(issuedKey ? { key: issuedKey } : {}),
        creator: sanitizeCreatorView(store.creators[mKey], nowMs),
      };
    }

    if (action === 'pool_contributor_action') {
      const subAction = String(op.sub_action || '').trim();
      const contrib = store.contributors[mKey];
      if (!contrib) throw new FamilyError(404, '未找到该贡献者');
      if (subAction === 'toggle') {
        if (typeof op.enabled !== 'boolean') throw new FamilyError(400, 'enabled 必须是布尔值');
        contrib.enabled = op.enabled;
        contrib.updated_ms = nowMs;
        if (op.enabled && contrib.auto_pause_reason !== 'token_invalid') {
          contrib.auto_paused = false;
          contrib.auto_pause_reason = '';
        }
        saveStore(store);
        return { ok: true };
      }
      if (subAction === 'clear_cooldown') {
        clearRelayCooldown(mKey);
        if (contrib.auto_pause_reason !== 'token_invalid') {
          contrib.auto_paused = false;
          contrib.auto_pause_reason = '';
        }
        saveStore(store);
        return { ok: true };
      }
      if (subAction === 'remove') {
        delete store.contributors[mKey];
        clearRelayCooldown(mKey);
        pushEvent(store, { kind: 'contributor_removed', status: 200, note: '管理员已验签移出鼠粮收集器贡献者' });
        saveStore(store);
        return { ok: true };
      }
      throw new FamilyError(400, '不支持的贡献者操作');
    }

    throw new FamilyError(400, '不支持的鼠粮收集器管理操作');
  }

  async function handleAdminApi(req, res) {
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
      return sendJson(res, 403, { error: '请从本站访问' });
    }
    const pathname = req.url.split('?', 1)[0];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    res.once('close', () => controller.abort());
    try {
      const user = await identity(req, authPort, controller.signal);
      if (!user.admin) throw new FamilyError(403, '需要管理员权限');
      const nowMs = nowFn();

      if (pathname === '/family/api/admin/pool/overview') {
        if (req.method !== 'GET') return sendJson(res, 405, { error: '只支持 GET' });
        const paired = Boolean(isDevicePaired());
        if (!isConfigured()) {
          return sendJson(res, 200, {
            configured: false,
            paired,
            public_domain: publicDomain,
            settings: defaultStore().settings,
            families_meta: buildFamiliesMeta(DEFAULT_FAMILY_IDS),
            pools: {},
            contributors: [],
            creators: [],
            roster: listRosterMembers(),
            events: [],
          });
        }
        const store = loadStore();
        const [controlByGroup, channels] = await Promise.all([
          getControlSnapshots(controller.signal),
          getChannelSnapshots(controller.signal, { fallbackHeaders: req.headers, forceFresh: true }),
        ]);
        const channelIsolation = buildChannelIsolationSummary(store, channels);
        const pools = await buildPoolSummary(store, controlByGroup, nowMs, channels);
        const contributors = Object.values(store.contributors)
          .map((c) => {
            const stats = rolloverStats(c.stats, nowMs);
            const snap = resolveMemberSlotSnapshot(c, controlByGroup);
            const cdMap = {};
            for (const fid of c.families || []) {
              const until = getRelayCooldownUntil(c.member_id, fid, nowMs);
              if (until > 0) cdMap[fid] = until;
            }
            return {
              member_id: c.member_id,
              group: c.group || '',
              slot: c.slot || null,
              name: c.name || '',
              token_id: c.token_id,
              token_name: c.token_name || '',
              families: [...(c.families || [])],
              daily_req_limit: c.daily_req_limit || 0,
              reserve_pct: c.reserve_pct ?? 20,
              enabled: Boolean(c.enabled),
              auto_paused: Boolean(c.auto_paused),
              auto_pause_reason: c.auto_pause_reason || '',
              slot_active: Number(snap?.line?.active) || 0,
              slot_paused: Boolean(snap?.line?.paused),
              account_state: snap?.account?.health?.state || 'unknown',
              relay_cooldowns: cdMap,
              stats,
              updated_ms: c.updated_ms || 0,
            };
          })
          .sort((a, b) => a.group.localeCompare(b.group) || a.member_id - b.member_id);
        const creators = Object.values(store.creators)
          .map((cr) => sanitizeCreatorView(cr, nowMs, { authorized: true }))
          .sort((a, b) => a.member_id - b.member_id);

        return sendJson(res, 200, {
          configured: true,
          paired,
          channel_isolation: channelIsolation,
          public_domain: publicDomain,
          settings: { ...store.settings, allowed_families: [...store.settings.allowed_families] },
          families_meta: buildFamiliesMeta(store.settings.allowed_families),
          pools,
          contributors,
          creators,
          roster: listRosterMembers(),
          events: [...store.events].reverse().slice(0, 50),
        });
      }

      if (
        pathname === '/family/api/admin/pool/settings' ||
        pathname === '/family/api/admin/pool/creators' ||
        pathname === '/family/api/admin/pool/contributors'
      ) {
        if (req.method !== 'POST') return sendJson(res, 405, { error: '只支持 POST' });
        return sendJson(res, 403, {
          error: '鼠粮收集器敏感管理操作需要通过管理员设备密钥验证（/family/api/device）',
        });
      }

      return sendJson(res, 404, { error: '未找到管理员鼠粮收集器接口' });
    } catch (err) {
      if (err instanceof FamilyError) return sendJson(res, err.status, { error: err.message });
      return sendJson(res, 503, { error: '鼠粮收集器管理服务暂不可用' });
    } finally {
      clearTimeout(timer);
    }
  }

  function decodeBodyForInspect(rawBuf, contentEncoding) {
    const enc = String(contentEncoding || '').trim().toLowerCase();
    let buf = rawBuf;
    if (enc === 'gzip') {
      buf = zlib.gunzipSync(rawBuf, { maxOutputLength: MAX_CHAT_BODY_BYTES });
    } else if (enc === 'deflate') {
      buf = zlib.inflateSync(rawBuf, { maxOutputLength: MAX_CHAT_BODY_BYTES });
    } else if (enc && enc !== 'identity') {
      throw new FamilyError(415, '暂不支持该请求体压缩格式');
    }
    try {
      const parsed = JSON.parse(buf.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('not object');
      }
      return parsed;
    } catch {
      throw new FamilyError(400, '请求体 JSON 格式无效');
    }
  }

  function dispatchPoolCandidate(req, origUrl, rawBody, subKey, poolSig, signal) {
    return new Promise((resolve, reject) => {
      const headers = { ...req.headers };
      delete headers['x-relay-trace'];
      delete headers['x-audit-receipt'];
      delete headers['x-family-member'];
      delete headers['x-family-control'];
      delete headers['x-family-pool'];
      delete headers.host;
      headers.authorization = `Bearer ${subKey}`;
      headers['accept-encoding'] = 'identity';
      headers['content-length'] = String(rawBody.length);
      headers[POOL_HEADER] = poolSig;

      const up = http.request(
        { host: '127.0.0.1', port: authPort, method: 'POST', path: origUrl, headers, signal },
        (reply) => resolve({ req: up, reply })
      );
      up.on('error', reject);
      up.end(rawBody);
    });
  }

  async function handlePoolApiRequest(req, res, ctx = {}) {
    const {
      path: normPath,
      original,
      streamFilter,
      sseNoticeChunk,
      firstKeepAliveMs: ctxFirstBeatMs,
      keepAliveMs: ctxBeatMs,
      apiError,
      onChatStart,
      onChatEnd,
    } = ctx;

    const effFirstBeatMs = (() => {
      const raw = Number(opts.firstKeepAliveMs ?? ctxFirstBeatMs);
      return Number.isFinite(raw) && raw > 0 ? raw : 5000;
    })();
    const effBeatMs = (() => {
      const raw = Number(opts.keepAliveMs ?? ctxBeatMs);
      return Number.isFinite(raw) && raw > 0 ? raw : 15000;
    })();

    const respondErr = (code, msg) => {
      if (typeof apiError === 'function') return apiError(res, code, msg);
      return sendJson(res, code, { error: { message: msg, type: 'gateway_error', code } });
    };

    if (!isConfigured()) {
      return respondErr(503, '鼠粮收集器尚未配置加密主密钥');
    }

    const token = extractBearerToken(req.headers.authorization);
    const store = loadStore();
    const creator = findCreatorByBearer(store, token);
    if (!creator) {
      return respondErr(401, '聚合共享 Key 无效或已吊销');
    }
    if (!store.settings.enabled) {
      return respondErr(503, '管理员当前已暂停鼠粮收集器');
    }
    if (!creator.enabled) {
      return respondErr(403, '你的聚合共享 Key 已被暂停，请联系管理员');
    }

    const effectiveFamilies = creator.allowed_families.filter((f) => store.settings.allowed_families.includes(f));

    if (normPath === '/v1/models' && req.method === 'GET') {
      const models = aliasesForFamilies(effectiveFamilies);
      return sendJson(res, 200, {
        object: 'list',
        data: models.map((id) => ({
          id,
          object: 'model',
          created: 0,
          owned_by: 'whitedragon-pool',
        })),
      });
    }

    if (normPath !== '/v1/chat/completions' || req.method !== 'POST') {
      return respondErr(403, '聚合共享 Key 仅支持 /v1/models 与 /v1/chat/completions');
    }

    const maint = readMaintenance();
    if (maint && maint.active) {
      return sendJson(res, 503, {
        error: {
          message: '系统正在更新维护中，请稍后重试。',
          type: 'maintenance',
          code: 503,
        },
      }, { 'Retry-After': '15' });
    }

    // Synchronously reserve creator concurrency + daily quota BEFORE any await (e.g. readRawBody)
    const creatorRes = tryAcquireCreatorReservation(creator, nowFn(), onChatStart, onChatEnd);
    if (!creatorRes.ok) {
      return respondErr(creatorRes.status, creatorRes.message);
    }
    const releaseChat = () => creatorRes.release();
    res.once('finish', releaseChat);
    res.once('close', releaseChat);

    let rawBody;
    let parsedBody;
    try {
      rawBody = await readRawBody(req, MAX_CHAT_BODY_BYTES);
      parsedBody = decodeBodyForInspect(rawBody, req.headers['content-encoding']);
    } catch (err) {
      releaseChat();
      if (err instanceof FamilyError) return respondErr(err.status, err.message);
      return respondErr(400, '请求体读取失败');
    }

    const resolved = resolveModelFamily(parsedBody.model);
    if (!resolved || !effectiveFamilies.includes(resolved.familyId)) {
      releaseChat();
      const reqLabel = String(parsedBody.model || '').slice(0, 64) || '未指定';
      return respondErr(
        403,
        `当前鼠粮收集器未开放模型「${reqLabel}」，仅允许 Gemini Helium 与 Gemini 4 Hydrogen 系列`
      );
    }

    const isStream = parsedBody.stream === true;
    const origUrl = normPath + req.url.slice((original || normPath).length);
    const abortCtrl = new AbortController();
    let clientClosed = false;
    res.once('close', () => {
      if (!res.writableFinished) {
        clientClosed = true;
        abortCtrl.abort();
      }
    });

    // Pre-first-token keepalive matching router.js behavior; disables failover once started.
    let beatStarted = false;
    let beatClosed = false;
    let firstBeatTimer = null;
    let intervalBeatTimer = null;
    const stopBeat = () => {
      beatClosed = true;
      if (firstBeatTimer) { clearTimeout(firstBeatTimer); firstBeatTimer = null; }
      if (intervalBeatTimer) { clearInterval(intervalBeatTimer); intervalBeatTimer = null; }
    };
    const emitBeat = () => {
      if (beatClosed || res.destroyed || res.writableEnded) return stopBeat();
      if (!beatStarted) {
        if (res.headersSent) return stopBeat();
        beatStarted = true;
        res.writeHead(200, {
          'Content-Type': isStream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          'X-Accel-Buffering': 'no',
          'X-Content-Type-Options': 'nosniff',
        });
      }
      if (!res.writableNeedDrain) res.write(isStream ? ': keep-alive\n\n' : ' \n');
    };
    const failAfterBeat = (code, message) => {
      stopBeat();
      if (res.destroyed || res.writableEnded) return;
      const errMsg = typeof message === 'string' && message.trim() ? message.trim().slice(0, 1024) : '上游响应异常，请稍后重试。';
      const payload = JSON.stringify({ error: { message: errMsg, type: 'gateway_error', code } });
      if (isStream) {
        const notice = typeof sseNoticeChunk === 'function'
          ? sseNoticeChunk(code, errMsg, resolved.model)
          : `data: ${JSON.stringify({ id: 'gw-err-' + nowFn(), object: 'chat.completion.chunk', created: Math.floor(nowFn() / 1000), model: resolved.model, choices: [{ index: 0, delta: { role: 'assistant', content: `\n\n⚠️ [网关提示 ${code}] ${errMsg}` }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
        res.end(`data: ${payload}\n\n${notice}`);
      } else {
        res.end(payload);
      }
    };
    res.once('close', stopBeat);
    firstBeatTimer = setTimeout(() => {
      firstBeatTimer = null;
      emitBeat();
      if (beatClosed || !beatStarted || res.destroyed || res.writableEnded) return;
      intervalBeatTimer = setInterval(emitBeat, effBeatMs);
      intervalBeatTimer.unref();
    }, effFirstBeatMs);
    firstBeatTimer.unref();

    const triedIds = new Set();
    const beginMs = nowFn();
    let attempts = 0;
    let lastCode = 503;

    try {
      const [controlByGroup, channels] = await Promise.all([
        getControlSnapshots(abortCtrl.signal),
        getChannelSnapshots(abortCtrl.signal, { forceFresh: true }),
      ]);

      while (attempts < FAILOVER_MAX_ATTEMPTS && !clientClosed) {
        if (attempts > 0 && (beatStarted || res.headersSent || nowFn() - beginMs >= failoverBudgetMs)) break;
        const slotRes = tryAcquireContributorReservation(store, resolved.familyId, resolved.model, controlByGroup, nowFn(), triedIds, channels);
        if (!slotRes) break;

        const contrib = slotRes.contrib;
        const mKey = slotRes.mKey;
        triedIds.add(mKey);
        attempts += 1;

        let subKey;
        let poolSig;
        try {
          subKey = decryptSecret(contrib.encrypted_key, encKey);
          const chKey = getChannelKey(contrib.group);
          poolSig = signPoolBypass(chKey, contrib.member_id, Math.floor(nowFn() / 1000));
        } catch {
          slotRes.release();
          contrib.auto_paused = true;
          contrib.auto_pause_reason = 'decrypt_error';
          pushEvent(store, { kind: 'decrypt_error', model: resolved.model, family: resolved.familyId, status: 500, attempts, note: '受限子密钥解密或签名失败' });
          try { saveStore(store); } catch {}
          continue;
        }

        let dispatchRes;
        try {
          dispatchRes = await dispatchPoolCandidate(req, origUrl, rawBody, subKey, poolSig, abortCtrl.signal);
        } catch {
          slotRes.release();
          if (clientClosed) { stopBeat(); releaseChat(); return; }
          setRelayCooldown(mKey, resolved.familyId, cooldown5xxMs, nowFn());
          lastCode = 502;
          pushEvent(store, {
            kind: beatStarted ? 'stream_error' : 'failover',
            outcome: beatStarted ? 'stream_error' : undefined,
            consumed: false,
            model: resolved.model,
            family: resolved.familyId,
            status: 502,
            attempts,
            note: beatStarted ? '保活后上游连接中断' : '候选上游连接失败，切换下一路',
          });
          if (beatStarted) {
            creatorRes.commitUsage(0, 'stream_error', false);
          }
          try { saveStore(store); } catch {}
          if (beatStarted || res.headersSent) {
            failAfterBeat(502, '上游连接中断。');
            return;
          }
          continue;
        }

        const { reply } = dispatchRes;
        const status = reply.statusCode || 502;

        // If keepalive already committed HTTP 200, NEVER retry another candidate
        if (beatStarted) {
          stopBeat();
          const ct = String(reply.headers['content-type'] || '');
          const sseOk = /^text\/event-stream/i.test(ct);
          const jsonOk = /^application\/json/i.test(ct);
          if (status !== 200 || reply.headers['content-encoding'] || !(isStream ? sseOk : jsonOk)) {
            res.off('close', releaseChat);
            res.off('finish', releaseChat);
            let errBody = '';
            let errSettled = false;
            const settleBeatErr = (code, message) => {
              if (errSettled) return;
              errSettled = true;
              slotRes.settle(0, 'stream_error', false);
              creatorRes.commitUsage(0, 'stream_error', false);
              releaseChat();
              if (status === 401 || status === 403) {
                contrib.auto_paused = true;
                contrib.auto_pause_reason = 'token_invalid';
              } else if (status === 429 || status >= 500) {
                setRelayCooldown(mKey, resolved.familyId, status === 429 ? cooldown429Ms : cooldown5xxMs, nowFn());
              }
              pushEvent(store, {
                kind: 'stream_error',
                outcome: 'stream_error',
                tokens: 0,
                consumed: false,
                model: resolved.model,
                family: resolved.familyId,
                status: code,
                attempts,
                note: `保活后上游返回 ${code}`,
              });
              try { saveStore(store); } catch {}
              failAfterBeat(code, message);
            };
            reply.setEncoding('utf8');
            reply.on('data', (part) => { if (errBody.length < 8192) errBody += part.slice(0, 8192); });
            reply.once('error', () => settleBeatErr(502, '上游连接中断。'));
            reply.once('end', () => {
              const code = status >= 400 ? status : 502;
              let message = '上游响应异常，请稍后重试。';
              try {
                const parsed = JSON.parse(errBody);
                const detail = parsed?.error?.message || parsed?.detail;
                if (typeof detail === 'string' && detail.trim()) message = detail.slice(0, 1024);
              } catch {}
              settleBeatErr(code, message);
            });
            res.once('close', () => {
              if (!errSettled) {
                errSettled = true;
                slotRes.settle(0, 'client_disconnected', false);
                creatorRes.commitUsage(0, 'client_disconnected', false);
                releaseChat();
                reply.destroy();
              }
            });
            return;
          }
        } else if ((status === 401 || status === 403 || status === 429 || status === 502 || status === 503 || status === 504) && !res.headersSent) {
          // Pre-header failover ONLY before any response headers/bytes are sent to client
          reply.on('error', () => {}).resume();
          slotRes.release();
          lastCode = status;
          if (status === 401 || status === 403) {
            contrib.auto_paused = true;
            contrib.auto_pause_reason = 'token_invalid';
            pushEvent(store, { kind: 'token_invalid', model: resolved.model, family: resolved.familyId, status, attempts, note: '子令牌失效已自动暂停，切换下一路' });
          } else {
            setRelayCooldown(mKey, resolved.familyId, status === 429 ? cooldown429Ms : cooldown5xxMs, nowFn());
            pushEvent(store, { kind: 'failover', model: resolved.model, family: resolved.familyId, status, attempts, note: `上游返回 ${status}，自动冷却并切换下一路` });
          }
          try { saveStore(store); } catch {}
          continue;
        }

        // Committed response! Stop keepalive, detach early fallback releaseChat, and never retry past this point.
        stopBeat();
        res.off('close', releaseChat);
        res.off('finish', releaseChat);
        const outHeaders = { ...reply.headers };
        const isSse = isStream && /^text\/event-stream/i.test(outHeaders['content-type'] || '') && !outHeaders['content-encoding'];
        if (isSse) delete outHeaders['content-length'];
        if (!beatStarted && !res.headersSent) res.writeHead(status, outHeaders);

        let observedTokens = 0;
        let sawContent = false;
        let sawToolCall = false;
        let sawReasoning = false;
        let sawDone = false;
        let sawFinishReason = null;
        let sawStreamError = false;
        let upstreamEnded = false;
        let upstreamErrored = false;
        let clientDisconnected = false;
        let finalized = false;
        let sseLineBuf = '';
        const jsonParts = [];
        let jsonLen = 0;
        let rawBytes = 0;
        let jsonTruncated = false;

        const processSseLine = (rawLine) => {
          const info = inspectSseLine(rawLine);
          if (info.done) sawDone = true;
          if (info.hasError) sawStreamError = true;
          if (info.hasContent) sawContent = true;
          if (info.hasToolCall) sawToolCall = true;
          if (info.hasReasoning) sawReasoning = true;
          if (info.finishReason && !sawFinishReason) sawFinishReason = info.finishReason;
          if (info.tokens && info.tokens > observedTokens) observedTokens = info.tokens;
        };

        const finalize = () => {
          if (finalized) return;
          finalized = true;
          if (isSse && sseLineBuf.trim()) {
            processSseLine(sseLineBuf);
            sseLineBuf = '';
          }
          let jsonText = '';
          if (!isSse && jsonParts.length) {
            jsonText = Buffer.concat(jsonParts).toString('utf8');
            const t = parseUsageTokensFromJsonBody(jsonText);
            if (t > observedTokens) observedTokens = t;
          }
          const { outcome, consumed } = classifyStreamOutcome({
            status,
            isSse,
            sawContent,
            sawToolCall,
            sawReasoning,
            sawDone,
            sawFinishReason,
            sawStreamError,
            upstreamEnded,
            upstreamErrored,
            clientDisconnected,
            observedTokens,
            rawBytes,
            jsonText,
            jsonTruncated,
          });
          slotRes.settle(observedTokens, outcome, consumed);
          creatorRes.commitUsage(observedTokens, outcome, consumed);
          releaseChat();
          const label = OUTCOME_LABELS[outcome] || outcome;
          const note = outcome === 'complete' && attempts > 1
            ? `故障切换第 ${attempts} 路${label}`
            : label;
          pushEvent(store, {
            kind: outcome,
            outcome,
            tokens: observedTokens,
            consumed,
            model: resolved.model,
            family: resolved.familyId,
            status,
            attempts,
            note,
          });
          try { saveStore(store); } catch {}
        };

        reply.on('error', () => {
          upstreamErrored = true;
          finalize();
          res.destroy();
        });
        res.once('close', () => {
          if (!res.writableFinished && !upstreamEnded) {
            clientDisconnected = true;
          }
          finalize();
          releaseChat();
          reply.destroy();
        });
        res.once('finish', () => {
          finalize();
          releaseChat();
        });

        if (isSse) {
          reply.on('data', (chunk) => {
            rawBytes += chunk.length;
            sseLineBuf += chunk.toString('utf8');
            let idx;
            while ((idx = sseLineBuf.indexOf('\n')) >= 0) {
              const ln = sseLineBuf.slice(0, idx);
              sseLineBuf = sseLineBuf.slice(idx + 1);
              processSseLine(ln);
            }
          });
          reply.once('end', () => {
            upstreamEnded = true;
            finalize();
          });
          if (typeof streamFilter === 'function') {
            reply.pipe(streamFilter({ bytes: rawBody.length }, res, resolved.model)).pipe(res);
          } else {
            reply.pipe(res);
          }
        } else {
          reply.on('data', (chunk) => {
            rawBytes += chunk.length;
            if (jsonLen < 1024 * 1024) {
              const remain = 1024 * 1024 - jsonLen;
              if (chunk.length <= remain) {
                jsonParts.push(chunk);
                jsonLen += chunk.length;
              } else {
                jsonParts.push(chunk.subarray(0, remain));
                jsonLen += remain;
                jsonTruncated = true;
              }
            } else {
              jsonTruncated = true;
            }
          });
          reply.once('end', () => {
            upstreamEnded = true;
            finalize();
          });
          reply.pipe(res);
        }
        return;
      }

      stopBeat();
      if (clientClosed) {
        releaseChat();
        return;
      }
      let isolationBlockedReason = '';
      if (attempts === 0) {
        const reasons = Object.values(store.contributors)
          .map((c) => isContributorEligible(c, resolved.familyId, resolved.model, controlByGroup, nowFn(), channels).reason)
          .filter((r) => r === 'channel_audit_unavailable' || r === 'channel_header_unverified' || r === 'channel_not_found');
        if (reasons.length) {
          isolationBlockedReason = reasons[0];
        }
      }
      if (isolationBlockedReason) {
        const note = isolationBlockedReason === 'channel_audit_unavailable'
          ? '未配置或无法读取共享渠道巡检结果，已阻断共享派发'
          : isolationBlockedReason === 'channel_header_unverified'
            ? '存在未配置 X-Family-Pool 转发的共享渠道，已阻断派发'
            : '未找到匹配的已启用共享渠道，已阻断派发';
        pushEvent(store, { kind: 'isolation_blocked', model: resolved.model, family: resolved.familyId, status: 503, attempts: 0, note });
        try { saveStore(store); } catch {}
        const msg = `${note}，请联系管理员核对 New API 渠道 header_override 配置。`;
        if (beatStarted || res.headersSent) {
          failAfterBeat(503, msg);
          releaseChat();
          return;
        }
        releaseChat();
        return respondErr(503, msg);
      }
      pushEvent(store, { kind: 'exhausted', model: resolved.model, family: resolved.familyId, status: 503, attempts, note: attempts ? `连续 ${attempts} 路均不可用` : '当前无可用鼠粮线路' });
      try { saveStore(store); } catch {}
      const msg = attempts === 0
        ? '当前鼠粮收集器暂无可用线路（可能全部在忙碌、冷却、触发额度预留或已达每日限额），请稍后再试。'
        : `鼠粮收集器尝试 ${attempts} 路均暂不可用（最后状态 ${lastCode}），请稍后再试。`;
      if (beatStarted || res.headersSent) {
        failAfterBeat(503, msg);
        releaseChat();
        return;
      }
      releaseChat();
      return respondErr(503, msg);
    } catch {
      stopBeat();
      releaseChat();
      if (!clientClosed && !res.headersSent) {
        return respondErr(503, '鼠粮收集器调度失败，请稍后重试。');
      }
      if (!clientClosed && beatStarted) {
        failAfterBeat(503, '鼠粮收集器调度失败，请稍后重试。');
      }
    }
  }

  return {
    isConfigured,
    isPoolBearer,
    handleMemberApi,
    handleAdminApi,
    handlePoolApiRequest,
    executeSignedAdminOp,
    _loadStore: loadStore,
    _getRelayCooldowns: () => relayCooldowns,
    _getRuntimeState: () => ({
      slotInflight: Object.fromEntries(slotInflight),
      creatorInflight: Object.fromEntries(creatorInflight),
      slotDailyReserved: Object.fromEntries(slotDailyReserved),
      creatorDailyReserved: Object.fromEntries(creatorDailyReserved),
    }),
    _resetCaches: () => {
      storeCache = null;
      controlCache = { at: 0, byGroup: new Map() };
      channelCache = { at: 0, list: null };
      relayCooldowns.clear();
      slotInflight.clear();
      creatorInflight.clear();
      slotDailyReserved.clear();
      creatorDailyReserved.clear();
    },
  };
}

function configurePool(authPort, opts = {}) {
  return createPoolManager(authPort, opts);
}

module.exports = {
  POOL_KEY_PREFIX,
  POOL_HEADER,
  MODEL_FAMILIES,
  DEFAULT_FAMILY_IDS,
  ALLOWED_ALIASES_BY_FAMILY,
  OUTCOME_KEYS,
  resolveModelFamily,
  aliasesForFamilies,
  signPoolBypass,
  encryptSecret,
  decryptSecret,
  hashPoolKey,
  maskPoolKey,
  isPoolBearer,
  evaluateQuotaReserve,
  computeQuotaUsageRatio,
  hasValidPoolHeaderOverride,
  evaluateChannelIsolation,
  inspectResponseSignals,
  classifyStreamOutcome,
  createPoolManager,
  configurePool,
};
