'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {FamilyError, identity, readLocal} = require('./family-auth');
const maintenance = require('./family-maintenance');
const {
  PRIMARY_GROUP,
  activeGroups,
  loadRoster,
  resolveGroupRoute,
  readCredential,
} = require('./family-roster');
const device = require('./family-device/index.js');
const {MODEL_FAMILIES, hasValidPoolHeaderOverride} = require('./family-pool');
const POOL_MODEL_NAMES = new Set(
  Object.values(MODEL_FAMILIES)
    .flatMap(m => m.aliases || [])
    .map(a => String(a).toLowerCase())
);

const MAX_TIME_MS = 9223372036854;
const MAX_REGISTRY_BYTES = 128 * 1024;
const MAX_KARING_MENU_BYTES = 256 * 1024;
const ALLOWED_NODE_URI_RE = /^(?:hysteria2|hy2|vless|vmess|trojan|ss|tuic|socks|socks5|http|https|wireguard|wg):\/\//i;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const REGISTRY_MEMBER_ACTIONS = ['member_profile_upsert', 'member_profile_delete'];
const REGISTRY_INFRA_ACTIONS = [
  'node_upsert',
  'node_delete',
  'link_upsert',
  'link_delete',
  'layout_save',
  'topology_seed',
  'health_snapshot_import',
  'registry_import',
];
const ALL_REGISTRY_ACTIONS = [...REGISTRY_MEMBER_ACTIONS, ...REGISTRY_INFRA_ACTIONS];

const SAFE_KEY_EXCEPTIONS = new Set([
  'cookie_count',
  'email_masked',
  'total_tokens',
  'input_tokens',
  'output_tokens',
  'cached_tokens',
  'thinking_tokens',
  'tokens_complete',
  'partial_tokens',
  'estimated_unknown_tokens',
  'conservative_tokens',
  'tokens',
  'prompt_tokens',
  'completion_tokens',
  'token_count',
  'max_tokens',
  'max_output_tokens',
  'max_input_tokens',
  'has_key',
]);
const FORBIDDEN_KEY_RE = /cookie|secret|password|token|key|email|aff_code|inject_text/i;

function sanitizeAny(value, depth = 0) {
  if (depth > 10) return undefined;
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (Array.isArray(value)) {
    return value.map(item => sanitizeAny(item, depth + 1)).filter(v => v !== undefined);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!SAFE_KEY_EXCEPTIONS.has(k) && FORBIDDEN_KEY_RE.test(k)) continue;
      const cleaned = sanitizeAny(v, depth + 1);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return undefined;
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let bytes = 0;
    let settled = false;
    req.on('data', chunk => {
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
      try {
        resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
      } catch {
        reject(new FamilyError(400, '请求体 JSON 格式无效'));
      }
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function parseQueryParams(rawUrl, allowedNames) {
  const idx = rawUrl.indexOf('?');
  const params = new URLSearchParams(idx >= 0 ? rawUrl.slice(idx + 1) : '');
  for (const [name] of params) {
    if (!allowedNames.includes(name) || params.getAll(name).length !== 1) {
      throw new FamilyError(400, '包含无效或重复的查询参数');
    }
  }
  return params;
}

function parseMs(params, name) {
  if (!params.has(name) || params.get(name) === '') return null;
  const val = params.get(name);
  if (!/^\d{1,13}$/.test(val)) throw new FamilyError(400, '时间参数无效');
  const num = Number(val);
  if (!Number.isSafeInteger(num) || num > MAX_TIME_MS) throw new FamilyError(400, '时间参数超出范围');
  return num;
}

function parseIntParam(params, name, min, max) {
  if (!params.has(name) || params.get(name) === '') return null;
  const val = params.get(name);
  if (!/^\d{1,6}$/.test(val)) throw new FamilyError(400, `参数 ${name} 无效`);
  const num = Number(val);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    throw new FamilyError(400, `参数 ${name} 超出范围`);
  }
  return num;
}

function parseSafeStringParam(params, name, re) {
  if (!params.has(name) || params.get(name) === '') return null;
  const val = params.get(name);
  if (!re.test(val)) throw new FamilyError(400, `参数 ${name} 格式无效`);
  return val;
}

function resolveBackend(group, members, usagePort) {
  if (members) {
    const groups = activeGroups();
    if (!groups || !groups.includes(group)) throw new FamilyError(400, '请指定有效的家庭组');
    const route = resolveGroupRoute(group, usagePort);
    const ctrlKey = readCredential(route.controlCredential);
    return {
      group: route.group,
      endpoint: route.endpoint,
      headers: {'x-family-control': ctrlKey},
    };
  }
  if (group !== undefined && group !== null && group !== '' && group !== PRIMARY_GROUP) {
    throw new FamilyError(400, '当前为单组模式，家庭组参数无效');
  }
  const route = resolveGroupRoute(undefined, usagePort);
  const ctrlKey = readCredential(route.controlCredential);
  return {
    group: PRIMARY_GROUP,
    endpoint: route.endpoint,
    headers: {'x-family-control': ctrlKey},
  };
}

function rosterName(members, group, slot) {
  if (!members || !members[group] || !Number.isInteger(slot)) return '';
  const entry = members[group][slot - 1];
  return entry ? entry.name : '';
}

function rosterSlotByMemberId(members, group, memberId) {
  if (!members || !members[group] || !Number.isSafeInteger(memberId)) return null;
  const idx = members[group].findIndex(m => m.id === memberId);
  return idx >= 0 ? {slot: idx + 1, name: members[group][idx].name} : null;
}

function isPaired() {
  try {
    if (!process.env.STATE_DIRECTORY) return false;
    return fs.existsSync(process.env.STATE_DIRECTORY + '/device.json');
  } catch {
    return false;
  }
}

function buildFg02NginxSnippet() {
  return [
    '# Family Gateway independent group panel allowlist (fg02-panel / fg03-panel, etc.)',
    '# Adapt upstream port per group (e.g. 18822 for fg02, 18832 for fg03); deny everything else.',
    'location = /api/family/control { proxy_pass http://fg02_backend; }',
    'location = /api/family/control/accounts { proxy_pass http://fg02_backend; }',
    'location = /api/family/control/accounts/import { client_max_body_size 264k; proxy_pass http://fg02_backend; }',
    'location ~ ^/api/family/control/accounts/[0-9a-f]{16}/action$ { proxy_pass http://fg02_backend; }',
    'location = /api/family/control/analytics { proxy_pass http://fg02_backend; }',
    'location = /api/family/control/requests { proxy_pass http://fg02_backend; }',
    'location = /api/family/control/history { proxy_pass http://fg02_backend; }',
    'location = /api/family/control/audit { proxy_pass http://fg02_backend; }',
    'location = /api/family/control/channel-rules { proxy_pass http://fg02_backend; }',
    'location = /api/family/control/registry { client_max_body_size 128k; proxy_pass http://fg02_backend; }',
    'location = /api/family/control/prefs { proxy_pass http://fg02_backend; }',
    'location ~ ^/api/family/control/[1-8]$ { proxy_pass http://fg02_backend; }',
    'location ~ ^/api/family/control/[1-8]/cookies$ { client_max_body_size 264k; proxy_pass http://fg02_backend; }',
    'location = /api/family/me/usage { proxy_pass http://fg02_backend; }',
    'location = /api/family/me/prefs { proxy_pass http://fg02_backend; }',
    'location = /api/family/me/cookies { client_max_body_size 264k; proxy_pass http://fg02_backend; }',
    'location / { return 404; }',
  ].join('\n');
}

function sumNumericMap(target, source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return;
  for (const [k, v] of Object.entries(source)) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      target[k] = (target[k] || 0) + v;
    } else if (k === 'tokens_complete' && typeof v === 'boolean') {
      target[k] = target[k] === undefined ? v : (target[k] && v);
    }
  }
}

function mergeAnalytics(groupResults, bucket, members) {
  const online = [];
  const offlineGroups = [];
  const unsupportedGroups = [];
  for (const item of groupResults) {
    if (item.unsupported) unsupportedGroups.push(item.group);
    else if (item.ok) online.push(item);
    else offlineGroups.push(item.group);
  }
  if (online.length === 0 && unsupportedGroups.length === groupResults.length) {
    return {
      group: 'all',
      supported: false,
      offline_groups: [],
      unsupported_groups: unsupportedGroups,
      bucket,
      totals: {},
      buckets: [],
      by_model: [],
      by_slot: [],
      outcomes: {},
      deliveries: {},
    };
  }
  if (online.length === 0) {
    throw new FamilyError(503, '两组统计服务均暂不可用');
  }

  const totals = {};
  const bucketMap = new Map();
  const modelMap = new Map();
  const bySlot = [];
  const outcomes = {};
  const deliveries = {};
  let startMs = null;
  let endMs = null;
  let resolvedBucket = bucket;

  for (const {group, body} of online) {
    if (typeof body.bucket === 'string') resolvedBucket = body.bucket;
    if (Number.isSafeInteger(body.start_ms)) {
      startMs = startMs === null ? body.start_ms : Math.min(startMs, body.start_ms);
    }
    if (Number.isSafeInteger(body.end_ms)) {
      endMs = endMs === null ? body.end_ms : Math.max(endMs, body.end_ms);
    }
    sumNumericMap(totals, body.totals);
    sumNumericMap(outcomes, body.outcomes);
    sumNumericMap(deliveries, body.deliveries);

    const series = Array.isArray(body.buckets) ? body.buckets : (Array.isArray(body.series) ? body.series : []);
    for (const row of series) {
      if (!row || typeof row !== 'object') continue;
      const key = typeof row.label === 'string' && row.label
        ? row.label
        : String(row.start_ms ?? row.ts ?? '');
      let acc = bucketMap.get(key);
      if (!acc) {
        acc = {label: key};
        if (Number.isSafeInteger(row.start_ms)) acc.start_ms = row.start_ms;
        if (Number.isSafeInteger(row.ts)) acc.ts = row.ts;
        bucketMap.set(key, acc);
      }
      for (const [k, v] of Object.entries(row)) {
        if (k === 'label' || k === 'start_ms' || k === 'ts') continue;
        if (typeof v === 'number' && Number.isFinite(v)) acc[k] = (acc[k] || 0) + v;
        else if (k === 'tokens_complete' && typeof v === 'boolean') {
          acc[k] = acc[k] === undefined ? v : (acc[k] && v);
        }
      }
    }

    if (Array.isArray(body.by_model)) {
      for (const row of body.by_model) {
        if (!row || typeof row !== 'object' || typeof row.model !== 'string') continue;
        let acc = modelMap.get(row.model);
        if (!acc) {
          acc = {model: row.model};
          modelMap.set(row.model, acc);
        }
        sumNumericMap(acc, row);
      }
    }

    if (Array.isArray(body.by_slot)) {
      for (const row of body.by_slot) {
        if (!row || typeof row !== 'object') continue;
        const clean = sanitizeAny(row);
        bySlot.push({
          ...clean,
          group,
          member_name: rosterName(members, group, row.slot) || clean.member_name || '',
        });
      }
    }
  }

  const buckets = [...bucketMap.values()].sort((a, b) => {
    if (Number.isSafeInteger(a.start_ms) && Number.isSafeInteger(b.start_ms)) return a.start_ms - b.start_ms;
    if (Number.isSafeInteger(a.ts) && Number.isSafeInteger(b.ts)) return a.ts - b.ts;
    return String(a.label).localeCompare(String(b.label));
  });
  const byModel = [...modelMap.values()].sort((a, b) =>
    ((b.total_tokens || 0) - (a.total_tokens || 0)) || ((b.requests || 0) - (a.requests || 0))
  );

  const out = {
    group: 'all',
    supported: true,
    offline_groups: offlineGroups,
    unsupported_groups: unsupportedGroups,
    bucket: resolvedBucket,
    totals,
    buckets,
    by_model: byModel,
    by_slot: bySlot,
    outcomes,
    deliveries,
  };
  if (startMs !== null) out.start_ms = startMs;
  if (endMs !== null) out.end_ms = endMs;
  return out;
}

function enrichBoundSlots(rawSlots, members, group) {
  if (!Array.isArray(rawSlots)) return [];
  return rawSlots.map(item => {
    if (Number.isInteger(item)) {
      return {slot: item, member_name: rosterName(members, group, item)};
    }
    if (item && typeof item === 'object') {
      const clean = sanitizeAny(item);
      return {
        ...clean,
        member_name: rosterName(members, group, clean.slot) || clean.member_name || '',
      };
    }
    return null;
  }).filter(Boolean);
}

function extractBaseUrlHost(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    const parsed = new URL(raw.trim());
    return parsed.host || '';
  } catch {
    return '';
  }
}

function detectFamilyRules(channel) {
  const po = channel?.param_override;
  if (typeof po === 'string' && po.trim()) {
    try {
      const parsed = JSON.parse(po);
      if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) return true;
    } catch {
      if (/family|safety|thinking|temperature/i.test(po)) return true;
    }
  } else if (po && typeof po === 'object' && Object.keys(po).length > 0) {
    return true;
  }
  const ho = channel?.header_override;
  if (typeof ho === 'string' && /x-family/i.test(ho)) return true;
  if (ho && typeof ho === 'object' && Object.keys(ho).some(k => /x-family/i.test(k))) return true;
  return false;
}

function extractNewApiItems(body) {
  if (!body || body.success !== true) return null;
  const data = body.data;
  if (Array.isArray(data)) return {items: data, total: data.length};
  if (data && typeof data === 'object' && Array.isArray(data.items)) {
    return {
      items: data.items,
      total: Number.isSafeInteger(data.total) ? data.total : data.items.length,
    };
  }
  return null;
}

function safeNewApiUser(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    id: Number.isSafeInteger(raw.id) ? raw.id : 0,
    username: typeof raw.username === 'string' ? raw.username.slice(0, 64) : '',
    display_name: typeof raw.display_name === 'string' ? raw.display_name.slice(0, 64) : '',
    role: Number.isSafeInteger(raw.role) ? raw.role : 0,
    status: Number.isSafeInteger(raw.status) ? raw.status : 0,
    group: typeof raw.group === 'string' ? raw.group.slice(0, 64) : '',
    quota: typeof raw.quota === 'number' && Number.isFinite(raw.quota) ? raw.quota : 0,
    used_quota: typeof raw.used_quota === 'number' && Number.isFinite(raw.used_quota) ? raw.used_quota : 0,
    request_count: typeof raw.request_count === 'number' && Number.isFinite(raw.request_count) ? raw.request_count : 0,
  };
}

function safeNewApiChannel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    id: Number.isSafeInteger(raw.id) ? raw.id : 0,
    name: typeof raw.name === 'string' ? raw.name.slice(0, 120) : '',
    type: Number.isSafeInteger(raw.type) ? raw.type : 0,
    status: Number.isSafeInteger(raw.status) ? raw.status : 0,
    group: typeof raw.group === 'string' ? raw.group.slice(0, 120) : '',
    models: typeof raw.models === 'string' ? raw.models.slice(0, 2000) : '',
    priority: typeof raw.priority === 'number' && Number.isFinite(raw.priority) ? raw.priority : 0,
    weight: typeof raw.weight === 'number' && Number.isFinite(raw.weight) ? raw.weight : 0,
    used_quota: typeof raw.used_quota === 'number' && Number.isFinite(raw.used_quota) ? raw.used_quota : 0,
    response_time: typeof raw.response_time === 'number' && Number.isFinite(raw.response_time) ? raw.response_time : 0,
    test_time: typeof raw.test_time === 'number' && Number.isFinite(raw.test_time) ? raw.test_time : 0,
    base_url_host: extractBaseUrlHost(raw.base_url),
    has_family_rules: detectFamilyRules(raw),
    has_pool_header_override: hasValidPoolHeaderOverride(raw),
  };
}

function safeNewApiToken(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    id: Number.isSafeInteger(raw.id) ? raw.id : 0,
    user_id: Number.isSafeInteger(raw.user_id) ? raw.user_id : 0,
    name: typeof raw.name === 'string' ? raw.name.slice(0, 120) : '',
    status: Number.isSafeInteger(raw.status) ? raw.status : 0,
    group: typeof raw.group === 'string' ? raw.group.slice(0, 64) : '',
    used_quota: typeof raw.used_quota === 'number' && Number.isFinite(raw.used_quota) ? raw.used_quota : 0,
    remain_quota: typeof raw.remain_quota === 'number' && Number.isFinite(raw.remain_quota) ? raw.remain_quota : 0,
    unlimited_quota: raw.unlimited_quota === true,
    expired_time: typeof raw.expired_time === 'number' && Number.isFinite(raw.expired_time) ? raw.expired_time : -1,
    accessed_time: typeof raw.accessed_time === 'number' && Number.isFinite(raw.accessed_time) ? raw.accessed_time : 0,
    model_limits_enabled: raw.model_limits_enabled === true,
  };
}

function backendDetail(status, body, fallback) {
  if (typeof body?.detail === 'string' && body.detail.trim()) {
    return body.detail.trim().slice(0, 200);
  }
  return fallback;
}

function cleanMenuStr(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\0]+/g, ' ').trim().slice(0, maxLen);
}

function normalizeKaringMenu(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid karing menu payload');
  }
  const generated_at = cleanMenuStr(raw.generated_at, 64);

  const rawGroups = Array.isArray(raw.groups) ? raw.groups : [];
  const groups = [];
  const groupIds = new Set();
  for (const g of rawGroups) {
    if (groups.length >= 32) break;
    if (!g || typeof g !== 'object' || Array.isArray(g)) continue;
    const id = cleanMenuStr(g.id, 64);
    if (!id || groupIds.has(id)) continue;
    groupIds.add(id);
    groups.push({
      id,
      short: cleanMenuStr(g.short, 48) || id,
      title: cleanMenuStr(g.title, 120) || cleanMenuStr(g.short, 48) || id,
      warn: cleanMenuStr(g.warn, 80),
      vps_id: cleanMenuStr(g.vps_id, 64),
    });
  }

  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const nodes = [];
  const nodeIds = new Set();
  for (const n of rawNodes) {
    if (nodes.length >= 200) break;
    if (!n || typeof n !== 'object' || Array.isArray(n)) continue;
    const id = cleanMenuStr(n.id, 64);
    if (!id || nodeIds.has(id)) continue;
    if (typeof n.uri !== 'string') continue;
    const uri = n.uri.trim();
    if (!uri || uri.length > 4096 || CONTROL_CHAR_RE.test(uri) || !ALLOWED_NODE_URI_RE.test(uri)) continue;
    nodeIds.add(id);
    nodes.push({
      id,
      group: cleanMenuStr(n.group, 64),
      title: cleanMenuStr(n.title, 120) || id,
      protocol: cleanMenuStr(n.protocol, 40),
      hop: cleanMenuStr(n.hop, 40),
      endpoint: cleanMenuStr(n.endpoint, 200),
      note: cleanMenuStr(n.note, 240),
      tag: cleanMenuStr(n.tag, 60),
      vps_id: cleanMenuStr(n.vps_id, 64),
      uri,
    });
  }

  const rawPresets = Array.isArray(raw.presets) ? raw.presets : [];
  const presets = [];
  const presetKeys = new Set();
  for (const p of rawPresets) {
    if (presets.length >= 32) break;
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const key = cleanMenuStr(p.key, 64);
    if (!key || presetKeys.has(key)) continue;
    const ids = [];
    const seenIds = new Set();
    if (Array.isArray(p.ids)) {
      for (const rawId of p.ids) {
        const nid = cleanMenuStr(rawId, 64);
        if (nid && nodeIds.has(nid) && !seenIds.has(nid)) {
          seenIds.add(nid);
          ids.push(nid);
        }
      }
    }
    if (!ids.length) continue;
    presetKeys.add(key);
    presets.push({
      key,
      label: cleanMenuStr(p.label, 80) || key,
      ids,
      warn: Boolean(p.warn),
    });
  }

  return {
    configured: true,
    generated_at,
    groups,
    presets,
    nodes,
  };
}

function loadKaringMenuFromDisk() {
  const empty = {configured: false, generated_at: '', groups: [], presets: [], nodes: []};
  const explicit = (process.env.FAMILY_KARING_MENU_FILE || '').trim();
  const filePath = explicit || (
    process.env.CREDENTIALS_DIRECTORY
      ? path.join(process.env.CREDENTIALS_DIRECTORY, 'karing-menu')
      : ''
  );
  if (!filePath) return empty;

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return empty;
    throw new FamilyError(503, '节点导入菜单配置无效，请检查服务端 JSON 文件');
  }
  if (!stat.isFile() || stat.size > MAX_KARING_MENU_BYTES) {
    throw new FamilyError(503, '节点导入菜单配置无效，请检查服务端 JSON 文件');
  }
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    return normalizeKaringMenu(JSON.parse(text));
  } catch {
    throw new FamilyError(503, '节点导入菜单配置无效，请检查服务端 JSON 文件');
  }
}

function adminHandler(authPort, usagePort, key, opts = {}) {
  const windowMs = opts.windowMs ?? 300000;
  const maxRegistryAttempts = opts.maxRegistryAttempts ?? 60;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const getActiveChats = typeof opts.getActiveChats === 'function' ? opts.getActiveChats : () => 0;
  const registryAttempts = new Map();

  return async (req, res) => {
    function send(status, data, extraHeaders = {}) {
      if (res.destroyed) return;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Cross-Origin-Resource-Policy': 'same-origin',
        ...extraHeaders,
      });
      res.end(JSON.stringify(data));
    }

    if (key === null) return send(503, {error: '管理接口配置不可用'});
    if (!key) return send(404, {error: '接口未启用'});
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
      return send(403, {error: '请从本站访问'});
    }

    const pathname = req.url.split('?', 1)[0];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    res.once('close', () => controller.abort());

    try {
      const user = await identity(req, authPort, controller.signal);
      if (!user.admin) throw new FamilyError(403, '需要管理员权限');
      let groups;
      try {
        groups = activeGroups();
      } catch {
        throw new FamilyError(503, '家庭组配置无效，请检查服务环境变量');
      }
      const members = groups ? loadRoster() : null;

      // ── GET /family/api/admin/accounts ──
      if (pathname === '/family/api/admin/accounts') {
        if (req.method !== 'GET') return send(405, {error: '只支持 GET'});
        const params = parseQueryParams(req.url, ['group']);
        const target = resolveBackend(params.get('group') ?? (members ? 'family01' : undefined), members, usagePort);
        const {status, body} = await readLocal(
          target.endpoint, '/api/family/control/accounts', target.headers, controller.signal, undefined, true
        );
        if (status === 404 || status === 405) {
          return send(200, {group: target.group, supported: false, accounts: []});
        }
        if (status !== 200) throw new FamilyError(503, '暂时无法读取账号池');
        const list = Array.isArray(body?.accounts) ? body.accounts : (Array.isArray(body) ? body : []);
        const accounts = list.map(raw => ({
          id: typeof raw.id === 'string' ? raw.id : '',
          email_masked: device.sanitizeText(raw.email_masked, 120),
          tier: typeof raw.tier === 'string' ? raw.tier.slice(0, 32) : '',
          enabled: raw.enabled === true,
          ready: raw.ready === true,
          auth_user: device.sanitizeText(raw.auth_user, 8),
          notes: device.sanitizeText(raw.notes, 200),
          last_used: device.sanitizeText(raw.last_used, 64),
          health: device.health(raw.health),
          bound_slots: enrichBoundSlots(raw.bound_slots, members, target.group),
          can_delete: raw.can_delete === true,
        }));
        return send(200, {group: target.group, supported: true, accounts});
      }

      // ── GET /family/api/admin/analytics ──
      if (pathname === '/family/api/admin/analytics') {
        if (req.method !== 'GET') return send(405, {error: '只支持 GET'});
        const params = parseQueryParams(req.url, ['group', 'start_ms', 'end_ms', 'bucket']);
        const startMs = parseMs(params, 'start_ms');
        const endMs = parseMs(params, 'end_ms');
        if (startMs !== null && endMs !== null && startMs >= endMs) {
          throw new FamilyError(400, '起止时间范围无效');
        }
        const bucket = params.has('bucket') ? params.get('bucket') : 'auto';
        if (!['auto', 'hour', 'day'].includes(bucket)) {
          throw new FamilyError(400, '时间粒度参数无效');
        }
        const qs = new URLSearchParams();
        if (startMs !== null) qs.set('start_ms', String(startMs));
        if (endMs !== null) qs.set('end_ms', String(endMs));
        qs.set('bucket', bucket);
        const suffix = '?' + qs.toString();

        const groupParam = params.get('group') ?? (members ? 'family01' : undefined);
        if (members && groupParam === 'all') {
          const results = await Promise.all(groups.map(async g => {
            try {
              const target = resolveBackend(g, members, usagePort);
              const r = await readLocal(
                target.endpoint, '/api/family/control/analytics' + suffix, target.headers,
                AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]), undefined, true
              );
              if (r.status === 404 || r.status === 405) return {group: g, unsupported: true};
              if (r.status !== 200 || !r.body || typeof r.body !== 'object') return {group: g, ok: false};
              return {group: g, ok: true, body: r.body};
            } catch {
              return {group: g, ok: false};
            }
          }));
          return send(200, mergeAnalytics(results, bucket, members));
        }

        const target = resolveBackend(groupParam, members, usagePort);
        const {status, body} = await readLocal(
          target.endpoint, '/api/family/control/analytics' + suffix, target.headers, controller.signal, undefined, true
        );
        if (status === 404 || status === 405) {
          return send(200, {
            group: target.group, supported: false, bucket,
            totals: {}, buckets: [], by_model: [], by_slot: [], outcomes: {}, deliveries: {},
          });
        }
        if (status !== 200 || !body || typeof body !== 'object') {
          throw new FamilyError(503, '暂时无法读取统计分析');
        }
        const cleaned = sanitizeAny(body);
        if (Array.isArray(cleaned.by_slot)) {
          cleaned.by_slot = cleaned.by_slot.map(row => ({
            ...row,
            group: target.group,
            member_name: rosterName(members, target.group, row.slot) || row.member_name || '',
          }));
        }
        return send(200, {...cleaned, group: target.group, supported: true});
      }

      // ── GET /family/api/admin/requests ──
      if (pathname === '/family/api/admin/requests') {
        if (req.method !== 'GET') return send(405, {error: '只支持 GET'});
        const params = parseQueryParams(req.url, ['group', 'limit', 'offset', 'slot', 'model', 'state', 'outcome', 'start_ms', 'end_ms']);
        const target = resolveBackend(params.get('group') ?? (members ? 'family01' : undefined), members, usagePort);
        const qs = new URLSearchParams();
        const limit = parseIntParam(params, 'limit', 1, 200);
        const offset = parseIntParam(params, 'offset', 0, 100000);
        const slot = parseIntParam(params, 'slot', 1, 10);
        const model = parseSafeStringParam(params, 'model', /^[a-zA-Z0-9._-]{1,120}$/);
        const state = parseSafeStringParam(params, 'state', /^[a-zA-Z0-9_-]{1,32}$/);
        const outcome = parseSafeStringParam(params, 'outcome', /^[a-zA-Z0-9_-]{1,32}$/);
        const startMs = parseMs(params, 'start_ms');
        const endMs = parseMs(params, 'end_ms');
        if (startMs !== null && endMs !== null && startMs >= endMs) {
          throw new FamilyError(400, '起止时间范围无效');
        }
        if (limit !== null) qs.set('limit', String(limit));
        if (offset !== null) qs.set('offset', String(offset));
        if (slot !== null) qs.set('slot', String(slot));
        if (model !== null) qs.set('model', model);
        if (state !== null) qs.set('state', state);
        if (outcome !== null) qs.set('outcome', outcome);
        if (startMs !== null) qs.set('start_ms', String(startMs));
        if (endMs !== null) qs.set('end_ms', String(endMs));
        const suffix = qs.size ? '?' + qs.toString() : '';
        const {status, body} = await readLocal(
          target.endpoint, '/api/family/control/requests' + suffix, target.headers, controller.signal, undefined, true
        );
        if (status === 404 || status === 405) {
          return send(200, {group: target.group, supported: false, requests: [], items: [], total: 0});
        }
        if (status !== 200 || !body || typeof body !== 'object') {
          throw new FamilyError(503, '暂时无法读取请求日志');
        }
        const cleaned = sanitizeAny(body);
        const enrichRow = row => (row && typeof row === 'object')
          ? {...row, member_name: rosterName(members, target.group, row.slot) || row.member_name || ''}
          : row;
        if (Array.isArray(cleaned.requests)) cleaned.requests = cleaned.requests.map(enrichRow);
        if (Array.isArray(cleaned.items)) cleaned.items = cleaned.items.map(enrichRow);
        return send(200, {...cleaned, group: target.group, supported: true});
      }

      // ── GET /family/api/admin/history ──
      if (pathname === '/family/api/admin/history') {
        if (req.method !== 'GET') return send(405, {error: '只支持 GET'});
        const params = parseQueryParams(req.url, ['group', 'slot', 'limit']);
        const target = resolveBackend(params.get('group') ?? (members ? 'family01' : undefined), members, usagePort);
        const qs = new URLSearchParams();
        const slot = parseIntParam(params, 'slot', 1, 10);
        const limit = parseIntParam(params, 'limit', 1, 200);
        if (slot !== null) qs.set('slot', String(slot));
        if (limit !== null) qs.set('limit', String(limit));
        const suffix = qs.size ? '?' + qs.toString() : '';
        const {status, body} = await readLocal(
          target.endpoint, '/api/family/control/history' + suffix, target.headers, controller.signal, undefined, true
        );
        if (status === 404 || status === 405) {
          return send(200, {group: target.group, supported: false, bindings: [], daily_limits: []});
        }
        if (status !== 200 || !body || typeof body !== 'object') {
          throw new FamilyError(503, '暂时无法读取历史记录');
        }
        const cleaned = sanitizeAny(body);
        const enrichRow = row => (row && typeof row === 'object')
          ? {...row, member_name: rosterName(members, target.group, row.slot) || row.member_name || ''}
          : row;
        if (Array.isArray(cleaned.bindings)) cleaned.bindings = cleaned.bindings.map(enrichRow);
        if (Array.isArray(cleaned.daily_limits)) cleaned.daily_limits = cleaned.daily_limits.map(enrichRow);
        return send(200, {...cleaned, group: target.group, supported: true});
      }

      // ── GET /family/api/admin/audit ──
      if (pathname === '/family/api/admin/audit') {
        if (req.method !== 'GET') return send(405, {error: '只支持 GET'});
        const params = parseQueryParams(req.url, ['group', 'limit', 'offset', 'action']);
        const target = resolveBackend(params.get('group') ?? (members ? 'family01' : undefined), members, usagePort);
        const qs = new URLSearchParams();
        const limit = parseIntParam(params, 'limit', 1, 200);
        const offset = parseIntParam(params, 'offset', 0, 100000);
        const action = parseSafeStringParam(params, 'action', /^[a-zA-Z0-9_.-]{1,64}$/);
        if (limit !== null) qs.set('limit', String(limit));
        if (offset !== null) qs.set('offset', String(offset));
        if (action !== null) qs.set('action', action);
        const suffix = qs.size ? '?' + qs.toString() : '';
        const {status, body} = await readLocal(
          target.endpoint, '/api/family/control/audit' + suffix, target.headers, controller.signal, undefined, true
        );
        if (status === 404 || status === 405) {
          return send(200, {group: target.group, supported: false, entries: [], items: [], total: 0});
        }
        if (status !== 200 || !body || typeof body !== 'object') {
          throw new FamilyError(503, '暂时无法读取审计日志');
        }
        const cleaned = sanitizeAny(body);
        return send(200, {...cleaned, group: target.group, supported: true});
      }

      // ── GET /family/api/admin/system ──
      if (pathname === '/family/api/admin/system') {
        if (req.method !== 'GET') return send(405, {error: '只支持 GET'});
        const params = parseQueryParams(req.url, ['group']);
        const target = resolveBackend(params.get('group') ?? (members ? 'family01' : undefined), members, usagePort);
        let channelRules = null;
        let channelRulesSupported = false;
        try {
          const r = await readLocal(
            target.endpoint, '/api/family/control/channel-rules', target.headers, controller.signal, undefined, true
          );
          if (r.status === 200 && r.body && typeof r.body === 'object') {
            channelRules = sanitizeAny(r.body);
            channelRulesSupported = true;
          }
        } catch {
          // Graceful degradation if backend unreachable
        }
        const sanitizedRoster = members
          ? Object.fromEntries(groups.map(g => [
              g,
              members[g].map((m, idx) => ({slot: idx + 1, id: m.id, name: m.name})),
            ]))
          : null;
        return send(200, {
          group: target.group,
          dual_group: Boolean(members),
          multi_group: Boolean(members),
          groups: members ? groups : ['family01'],
          profile: process.env.FAMILY_PROFILE ?? 'production',
          public_domain: process.env.FAMILY_PUBLIC_DOMAIN || '',
          paired: isPaired(),
          roster: sanitizedRoster,
          channel_rules: channelRules,
          channel_rules_supported: channelRulesSupported,
          fg02_nginx_snippet: buildFg02NginxSnippet(),
        });
      }

      // ── GET & POST /family/api/admin/registry ──
      if (pathname === '/family/api/admin/registry') {
        if (req.method === 'GET') {
          const params = parseQueryParams(req.url, ['group']);
          const target = resolveBackend(params.get('group') ?? (members ? 'family01' : undefined), members, usagePort);
          const primary = members ? resolveBackend('family01', members, usagePort) : target;

          const reqByGroup = new Map();
          const fetchGroupReg = grpTarget => {
            if (!reqByGroup.has(grpTarget.group)) {
              reqByGroup.set(
                grpTarget.group,
                readLocal(grpTarget.endpoint, '/api/family/control/registry', grpTarget.headers, controller.signal, undefined, true)
              );
            }
            return reqByGroup.get(grpTarget.group);
          };

          const allTargets = members ? groups.map(g => resolveBackend(g, members, usagePort)) : [target];
          const settledList = await Promise.allSettled(allTargets.map(fetchGroupReg));
          const resByGroup = new Map();
          allTargets.forEach((grpTarget, idx) => {
            const entry = settledList[idx];
            resByGroup.set(grpTarget.group, entry.status === 'fulfilled' ? entry.value : null);
          });

          const tVal = resByGroup.get(target.group) || null;
          const pVal = resByGroup.get(primary.group) || null;
          const sameBackend = target.group === primary.group;

          const tUnsupported = tVal && (tVal.status === 404 || tVal.status === 405);
          const pUnsupported = pVal && (pVal.status === 404 || pVal.status === 405);
          if (tUnsupported && (sameBackend || pUnsupported)) {
            return send(200, {
              group: target.group,
              supported: false,
              member_profiles: [],
              all_member_profiles: [],
              nodes: [],
              links: [],
              health_meta: {checked_at: '', public: [], updated_ms: 0},
            });
          }

          const enrichProfileList = (rawList, grpName) => {
            if (!Array.isArray(rawList)) return [];
            return rawList.map(raw => {
              const clean = sanitizeAny(raw);
              const matched = rosterSlotByMemberId(members, grpName, clean.member_id);
              return {
                ...clean,
                group: grpName,
                slot: Number.isInteger(clean.slot) ? clean.slot : (matched?.slot ?? null),
                roster_name: matched?.name || rosterName(members, grpName, clean.slot) || '',
              };
            });
          };

          const memberProfiles = tVal?.status === 200
            ? enrichProfileList(tVal.body?.member_profiles, target.group)
            : [];
          const allMemberProfiles = [];
          for (const grpTarget of allTargets) {
            const gVal = resByGroup.get(grpTarget.group);
            if (gVal?.status === 200) {
              allMemberProfiles.push(...enrichProfileList(gVal.body?.member_profiles, grpTarget.group));
            }
          }
          const nodes = (pVal?.status === 200 && Array.isArray(pVal.body?.nodes))
            ? pVal.body.nodes.map(n => sanitizeAny(n))
            : [];
          const links = (pVal?.status === 200 && Array.isArray(pVal.body?.links))
            ? pVal.body.links.map(l => sanitizeAny(l))
            : [];
          const rawMeta = pVal?.status === 200 ? pVal.body?.health_meta : null;
          const healthMeta = (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta))
            ? {
                checked_at: typeof rawMeta.checked_at === 'string' ? rawMeta.checked_at.slice(0, 64) : '',
                updated_ms: Number.isSafeInteger(rawMeta.updated_ms) && rawMeta.updated_ms >= 0 ? rawMeta.updated_ms : 0,
                public: Array.isArray(rawMeta.public) ? rawMeta.public.slice(0, 20).map(p => sanitizeAny(p)) : [],
              }
            : {checked_at: '', public: [], updated_ms: 0};

          if (tVal?.status !== 200 && !tUnsupported && pVal?.status !== 200 && !pUnsupported) {
            throw new FamilyError(503, '暂时无法读取资产台账');
          }

          return send(200, {
            group: target.group,
            supported: true,
            member_profiles: memberProfiles,
            all_member_profiles: allMemberProfiles,
            nodes,
            links,
            health_meta: healthMeta,
          });
        }

        if (req.method === 'POST') {
          if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
            return send(415, {error: '仅支持 JSON 请求'});
          }
          const now = Date.now();
          const bucketKey = 'admin:1';
          const recent = (registryAttempts.get(bucketKey) || []).filter(ts => now - ts < windowMs);
          if (recent.length >= maxRegistryAttempts) {
            const waitSec = Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000));
            registryAttempts.set(bucketKey, recent);
            return send(429, {error: '操作过于频繁，请稍后再试'}, {'Retry-After': String(waitSec)});
          }
          recent.push(now);
          registryAttempts.set(bucketKey, recent);

          const parsed = await readJsonBody(req, MAX_REGISTRY_BYTES);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new FamilyError(400, '请求体无效');
          }
          const {action, group, ...rest} = parsed;
          if (typeof action !== 'string' || !ALL_REGISTRY_ACTIONS.includes(action)) {
            throw new FamilyError(400, '不支持的台账操作类型');
          }
          const isMemberAction = REGISTRY_MEMBER_ACTIONS.includes(action);
          const target = isMemberAction
            ? resolveBackend(group ?? (members ? undefined : undefined), members, usagePort)
            : resolveBackend(members ? 'family01' : undefined, members, usagePort);

          const payload = JSON.stringify({action, ...rest});
          const {status, body} = await readLocal(
            target.endpoint,
            '/api/family/control/registry',
            {...target.headers, 'content-type': 'application/json'},
            controller.signal,
            payload,
            true
          );
          if (status === 200) {
            return send(200, sanitizeAny(body) || {ok: true});
          }
          if ([400, 403, 404, 409].includes(status)) {
            const fallback = status === 400 ? '台账参数无效'
              : status === 403 ? '无权修改资产台账'
              : status === 404 ? '台账记录不存在或后端暂不支持'
              : '台账状态冲突，请刷新重试';
            throw new FamilyError(status, backendDetail(status, body, fallback));
          }
          if (status === 422) throw new FamilyError(400, '台账数据格式无效');
          throw new FamilyError(503, '暂时无法保存资产台账');
        }

        return send(405, {error: '只支持 GET 或 POST'});
      }

      // ── GET /family/api/admin/newapi/summary ──
      if (pathname === '/family/api/admin/newapi/summary') {
        if (req.method !== 'GET') return send(405, {error: '只支持 GET'});
        parseQueryParams(req.url, []);
        const authHeaders = {
          authorization: req.headers.authorization,
          'new-api-user': '1',
        };
        const fetchNewApi = async (path, mapper) => {
          try {
            const r = await readLocal(authPort, path, authHeaders, controller.signal, undefined, true);
            if (r.status !== 200) return {supported: false, items: [], total: 0, status: r.status};
            const extracted = extractNewApiItems(r.body);
            if (!extracted) return {supported: false, items: [], total: 0};
            return {
              supported: true,
              items: extracted.items.map(mapper).filter(Boolean),
              total: extracted.total,
            };
          } catch {
            return {supported: false, items: [], total: 0};
          }
        };

        const [users, channels, tokens] = await Promise.all([
          fetchNewApi('/api/user/?p=0&page_size=100', safeNewApiUser),
          fetchNewApi('/api/channel/?p=0&page_size=100', safeNewApiChannel),
          fetchNewApi('/api/token/?p=0&page_size=100', safeNewApiToken),
        ]);

        const checks = [];
        if (members) {
          const userById = new Map(users.items.map(u => [u.id, u]));
          const rosterIds = new Set();
          for (const g of groups) {
            for (let i = 0; i < members[g].length; i++) {
              const m = members[g][i];
              rosterIds.add(m.id);
              const u = userById.get(m.id);
              if (!users.supported) continue;
              if (!u) {
                checks.push({level: 'error', scope: g, message: `名单成员 ${m.name} (ID ${m.id}, 槽位 ${i + 1}) 在 New API 中不存在`});
              } else {
                if (u.group !== g) {
                  checks.push({level: 'error', scope: g, message: `成员 ${m.name} (ID ${m.id}) 的 New API 分组为 "${u.group || '空'}"，应为 "${g}"`});
                }
                if (u.status !== 1) {
                  checks.push({level: 'warn', scope: g, message: `成员 ${m.name} (ID ${m.id}) 在 New API 中处于禁用状态`});
                }
              }
            }
            if (channels.supported) {
              const matching = channels.items.filter(ch =>
                ch.group.split(',').map(s => s.trim()).includes(g)
              );
              const enabled = matching.filter(ch => ch.status === 1);
              if (enabled.length === 0) {
                checks.push({level: 'error', scope: g, message: `未找到指向分组 "${g}" 的已启用渠道`});
              } else {
                checks.push({level: 'ok', scope: g, message: `分组 "${g}" 已有 ${enabled.length} 个已启用渠道`});
                if (!enabled.some(ch => ch.has_family_rules)) {
                  checks.push({level: 'warn', scope: g, message: `分组 "${g}" 的已启用渠道未检测到参数覆盖规则 (param_override / header_override)`});
                }
                for (const ch of enabled) {
                  const chModels = String(ch.models || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
                  const carriesPoolModel = chModels.some(m => POOL_MODEL_NAMES.has(m));
                  if (carriesPoolModel && !ch.has_pool_header_override) {
                    checks.push({
                      level: 'warn',
                      scope: g,
                      message: `渠道「${ch.name || '#' + ch.id}」包含共享池模型但未配置 header_override: {"X-Family-Pool": "{client_header:X-Family-Pool}"}，鼠粮收集器将阻断向该分组派发`,
                    });
                  }
                }
              }
            }
          }
          if (users.supported) {
            for (const u of users.items) {
              if (u.role < 100 && groups.includes(u.group) && !rosterIds.has(u.id)) {
                checks.push({level: 'warn', scope: u.group, message: `New API 用户 ID ${u.id} (${u.display_name || u.username}) 位于 "${u.group}"，但不在 family-roster 名单中`});
              }
            }
          }
        } else if (channels.supported) {
          const enabled = channels.items.filter(ch => ch.status === 1);
          checks.push(enabled.length > 0
            ? {level: 'ok', scope: 'family01', message: `检测到 ${enabled.length} 个已启用渠道`}
            : {level: 'warn', scope: 'family01', message: '未检测到已启用渠道'});
        }

        // Check backend bindings status (graceful if offline)
        const checkGroups = members ? groups : ['family01'];
        await Promise.all(checkGroups.map(async g => {
          try {
            const target = resolveBackend(members ? g : undefined, members, usagePort);
            const r = await readLocal(
              target.endpoint, '/api/family/control', target.headers,
              AbortSignal.any([controller.signal, AbortSignal.timeout(2500)]), undefined, true
            );
            if (r.status !== 200 || !r.body) {
              checks.push({level: 'warn', scope: g, message: `后端 ${g} 暂不可达，无法核对槽位绑定`});
              return;
            }
            const cap = members ? members[g].length : (r.body.capacity || 0);
            const bound = Array.isArray(r.body.lines) ? r.body.lines.length : 0;
            if (cap > 0 && bound < cap) {
              checks.push({level: 'warn', scope: g, message: `后端 ${g} 已绑定 ${bound}/${cap} 个槽位，仍有 ${cap - bound} 个待绑定`});
            } else if (cap > 0) {
              checks.push({level: 'ok', scope: g, message: `后端 ${g} 全部 ${cap} 个槽位已绑定`});
            }
          } catch {
            checks.push({level: 'warn', scope: g, message: `后端 ${g} 连接超时，无法核对槽位绑定`});
          }
        }));

        if (checks.length === 0) {
          checks.push({level: 'warn', scope: 'system', message: '部分 New API 接口不可用，未完成一致性核对'});
        }

        return send(200, {users, channels, tokens, checks});
      }

      // ── GET /family/api/admin/karing-menu ──
      if (pathname === '/family/api/admin/karing-menu') {
        if (req.method !== 'GET') return send(405, {error: '只支持 GET'});
        parseQueryParams(req.url, []);
        return send(200, loadKaringMenuFromDisk());
      }

      // ── GET & POST /family/api/admin/maintenance ──
      if (pathname === '/family/api/admin/maintenance') {
        if (req.method === 'GET') {
          parseQueryParams(req.url, []);
          const chats = Math.max(0, Number(getActiveChats()) || 0);
          return send(200, {
            ...maintenance.readMaintenance({activeChats: chats}),
            active_chats: chats,
            writable: Boolean(maintenance.resolveFile()),
          });
        }
        if (req.method === 'POST') {
          if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
            return send(415, {error: '仅支持 JSON 请求'});
          }
          const parsed = await readJsonBody(req, 4096);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new FamilyError(400, '请求体无效');
          }
          if (typeof parsed.active !== 'boolean') {
            throw new FamilyError(400, 'active 必须是布尔值');
          }
          if (parsed.message !== undefined && typeof parsed.message !== 'string') {
            throw new FamilyError(400, '说明文字必须是字符串');
          }
          const chats = Math.max(0, Number(getActiveChats()) || 0);
          try {
            maintenance.writeMaintenance({
              active: parsed.active,
              message: parsed.message || '',
              phase: parsed.active ? (chats > 0 ? 'draining' : 'updating') : 'idle',
            });
          } catch {
            throw new FamilyError(503, '维护状态文件不可写，请检查服务端 STATE_DIRECTORY 或 FAMILY_MAINTENANCE_FILE');
          }
          return send(200, {
            ...maintenance.readMaintenance({activeChats: chats}),
            active_chats: chats,
            writable: true,
          });
        }
        return send(405, {error: '只支持 GET 或 POST'});
      }

      return send(404, {error: '未找到管理接口'});
    } catch (err) {
      if (err instanceof FamilyError) return send(err.status, {error: err.message});
      send(503, {error: '管理服务暂不可用，请稍后重试'});
    } finally {
      clearTimeout(timer);
    }
  };
}

function configureAdmin(authPort, opts = {}) {
  if (!process.env.FAMILY_USAGE_PORT) return adminHandler(authPort, undefined, undefined, opts);
  const port = Number(process.env.FAMILY_USAGE_PORT);
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !process.env.CREDENTIALS_DIRECTORY) {
      throw new Error('Invalid family admin configuration');
    }
    const key = fs.readFileSync(process.env.CREDENTIALS_DIRECTORY + '/family-channel', 'utf8').trim();
    if (key) return adminHandler(authPort, port, key, opts);
  } catch {
    // 管理接口配置异常时保留原有模型入口。
  }
  console.error('Family admin API unavailable: check port and systemd credential');
  return adminHandler(authPort, port, null, opts);
}

module.exports = {configureAdmin, adminHandler, mergeAnalytics, sanitizeAny, buildFg02NginxSnippet, normalizeKaringMenu};
