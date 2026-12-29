'use strict';
const fs = require('node:fs');
const {FamilyError, identity, readLocal} = require('./family-auth');
const device = require('./family-device/index.js');

function query(url) {
  const params = new URLSearchParams(url.slice('/family/api/usage'.length));
  const bad = () => new FamilyError(400, '仅允许有效的起止时间');
  for (const [name, value] of params) {
    if (!['start_ms','end_ms'].includes(name) || params.getAll(name).length !== 1 ||
        !/^\d{1,13}$/.test(value) || Number(value) > 9223372036854) throw bad();
  }
  if (params.has('end_ms') && Number(params.get('start_ms')) >= Number(params.get('end_ms'))) throw bad();
  return params.size ? '?' + params.toString() : '';
}

// 只公开约定的计数，避免底层新增字段时意外泄漏账号信息。
const fields = ['requests','not_sent','open_requests','interrupted','attempts','retries',
  'continuations','reported','unknown','pending','input_tokens','output_tokens',
  'cached_tokens','thinking_tokens','total_tokens'];
function number(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid counter');
  return value;
}
function partial(row) {
  const count = number(row.partial === undefined ? 0 : row.partial);
  if (count > row.unknown) throw new Error('invalid partial count');
  const estCount = number(row.estimated_unknown === undefined ? 0 : row.estimated_unknown);
  if (estCount > row.unknown - count) throw new Error('invalid estimated_unknown count');
  return {
    partial:count,
    partial_tokens:number(row.partial_tokens === undefined ? 0 : row.partial_tokens),
    estimated_unknown:estCount,
    estimated_unknown_tokens:number(row.estimated_unknown_tokens === undefined ? 0 : row.estimated_unknown_tokens)
  };
}
function counts(row) {
  const result = {};
  for (const name of fields) result[name] = number(row[name]);
  if (typeof row.tokens_complete !== 'boolean') throw new Error('invalid state');
  return {...result, ...partial(row), tokens_complete:row.tokens_complete};
}
function model(row) {
  if (typeof row.model !== 'string' || !/^[a-zA-Z0-9._-]{1,120}$/.test(row.model)) throw new Error('invalid model');
  return {model:row.model, ...counts(row)};
}
function allowed(value, choices) {
  if (!choices.includes(value)) throw new Error('invalid quota state');
  return value;
}
function limits(row) {
  const requests = number(row.requests);
  const tokens = number(row.tokens);
  return {requests, tokens};
}
function remainingLimits(row) {
  const base = limits(row);
  const conservative = row.conservative_tokens === undefined ? base.tokens : number(row.conservative_tokens);
  if (conservative > base.tokens) throw new Error('invalid conservative_tokens');
  return {...base, conservative_tokens:conservative};
}
function quota(data) {
  const w = data.window;
  const window = {start_ms:number(w.start_ms), reset_ms:number(w.reset_ms),
    source:allowed(w.source,['pacific_midnight_estimate','fixed_utc_minus_8_estimate'])};
  const pools = {};
  for (const [name,row] of Object.entries(data.pools)) {
    allowed(name,['gemini-helium','gemini-4-carbon','gemini-4-neon','gemini-4-hydrogen','gemini-3.8-flash']);
    const personal = partial(row.personal);
    for (const key of ['attempts','reported','unknown','pending','input_tokens','output_tokens','total_tokens']) {
      personal[key] = number(row.personal[key]);
    }
    const ref = row.reference;
    const cd = row.daily_cooldown;
    const poolEst = number(row.estimated_unknown === undefined ? 0 : row.estimated_unknown);
    const poolUnreceipted = row.unreceipted === undefined ? poolEst : number(row.unreceipted);
    if (poolEst > poolUnreceipted) throw new Error('invalid estimated_unknown count');
    const poolPending = number(row.pending === undefined ? 0 : row.pending);
    pools[name] = {personal, incomplete:allowed(row.incomplete,[true,false]),
      unreceipted:poolUnreceipted,
      pending:poolPending,
      estimated_unknown:poolEst,
      estimated_unknown_tokens:number(row.estimated_unknown_tokens === undefined ? 0 : row.estimated_unknown_tokens),
      reference:ref === null ? null : {...limits(ref),source:allowed(ref.source,['community']),
        enforcement:allowed(ref.enforcement,['advisory'])},
      estimated_remaining:ref === null ? null : remainingLimits(row.estimated_remaining),
      daily_cooldown:cd === null ? null : {until_ms:number(cd.until_ms),
        scope:allowed(cd.scope,['account','pool']),dimension:allowed(cd.dimension,['request','token','unknown']),
        source:allowed(cd.source,['scheduler','upstream_retry'])}};
  }
  return {window,pools};
}
function summary(data) {
  if (typeof data.shared !== 'boolean') throw new Error('invalid binding');
  return {shared:data.shared, health:device.health(data.health), quota:quota(data.quota), binding:number(data.binding), start_ms:number(data.start_ms),
    end_ms:number(data.end_ms), totals:counts(data.totals), models:data.models.map(model),
    by_binding:data.by_binding.map(row => ({binding:number(row.binding), ...model(row)}))};
}

const CONGESTION_CACHE_TTL_MS = 10 * 60 * 1000;
const CONGESTION_RECENT_MS = 10 * 60 * 1000;
const CONGESTION_MIN_COUNT = 2;
function mergeCongestion(cache, groupKey, fresh, now = Date.now()) {
  if (fresh) cache.set(groupKey, {data: fresh, at: now});
  for (const [key, entry] of cache) {
    if (now - entry.at > CONGESTION_CACHE_TTL_MS) cache.delete(key);
  }
  const agg = {};
  for (const entry of cache.values()) {
    for (const [name, row] of Object.entries(entry.data?.models || {})) {
      const cur = agg[name] || {overloaded: 0, succeeded: 0, last_overloaded_ms: 0, waitTotal: 0};
      cur.overloaded += row.overloaded;
      cur.succeeded += row.succeeded;
      if (row.last_overloaded_ms > cur.last_overloaded_ms) cur.last_overloaded_ms = row.last_overloaded_ms;
      cur.waitTotal += row.overloaded * row.avg_wait_s;
      agg[name] = cur;
    }
  }
  const models = {};
  for (const [name, cur] of Object.entries(agg)) {
    if (cur.overloaded >= CONGESTION_MIN_COUNT && cur.last_overloaded_ms > 0 &&
        now - cur.last_overloaded_ms <= CONGESTION_RECENT_MS) {
      models[name] = {
        overloaded: cur.overloaded,
        succeeded: cur.succeeded,
        last_overloaded_ms: cur.last_overloaded_ms,
        avg_wait_s: Math.round(cur.waitTotal / cur.overloaded),
      };
    }
  }
  return {window_min: 15, models};
}

const {activeGroups, loadRoster: roster, readCredential, resolveGroupRoute} = require('./family-roster');
function resolveMemberTarget(group, usagePort, primaryKey, multiGroup) {
  if (!multiGroup) return {endpoint: usagePort, channel: primaryKey};
  const route = resolveGroupRoute(group, usagePort);
  const channel = route.suffix ? readCredential(route.channelCredential) : primaryKey;
  return {endpoint: route.endpoint, channel};
}
function resolveAdminTarget(group, usagePort, multiGroup) {
  const route = resolveGroupRoute(multiGroup ? group : undefined, usagePort);
  return {endpoint: route.endpoint, controlKey: readCredential(route.controlCredential)};
}
async function dashboard(port,signal,members,active,congestionCache){
  const views=await Promise.all(active.map(async group=>{
    try{
      const view=await device.overview(port,AbortSignal.any([signal,AbortSignal.timeout(3200)]),group,members[group].length);
      for(const row of view.lines){
        row.quota=quota(row.quota);
        row.name=members[group][row.slot-1].name;
      }
      const waiting=members[group].flatMap(({name},i)=>view.lines.some(l=>l.slot===i+1)?[]:[{slot:i+1,name}]);
      return {...view,group,waiting};
    }catch{return {group,offline:true}}
  }));
  if(views.every(v=>v.offline))throw Error('offline');
  const now=Date.now();
  for(const view of views){
    if(!view.offline && congestionCache)congestionCache.set(view.group,{data:view.congestion,at:now});
  }
  const merged=congestionCache?mergeCongestion(congestionCache,null,null,now):{window_min:15,models:{}};
  return {admin:true,groups:views,paired:views.some(v=>v.paired),congestion:merged};
}

function handler(authPort, usagePort, key) {
  const congestionCache = new Map();
  return async (req, res) => {
    function send(status, data) {
      if (res.destroyed) return;
      res.writeHead(status, {'Content-Type':'application/json; charset=utf-8',
        'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
        'Cross-Origin-Resource-Policy':'same-origin'});
      res.end(JSON.stringify(data));
    }
    if (key === null) return send(503, {error:'用量服务配置不可用'});
    if (!key) return send(404, {error:'接口未启用'});
    if (req.method !== 'GET') return send(405, {error:'只支持 GET'});
    if (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])) {
      return send(403, {error:'请从本站访问'});
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    res.once('close', () => controller.abort());
    try {
      const suffix = query(req.url);
      const {member,admin,group,role} = await identity(req, authPort, controller.signal);
      const active=activeGroups();
      const members=active?roster():null;
      if (admin) {
        if(members)return send(200,await dashboard(usagePort,controller.signal,members,active,congestionCache));
        const overview=await device.overview(usagePort,controller.signal);
        for(const row of overview.lines)row.quota=quota(row.quota);
        return send(200,{...overview,congestion:mergeCongestion(congestionCache,'single',overview.congestion)});
      }
      if(members && (role!==1||!active.includes(group)||!members[group].some(m=>String(m.id)===member)))
        throw new FamilyError(403,'未加入此家庭组');
      const target=resolveMemberTarget(group,usagePort,key,Boolean(members));
      const {status, body} = await readLocal(target.endpoint, '/api/family/me/usage' + suffix,
        {'x-family-member':member, 'x-goog-api-key':target.channel}, controller.signal);
      if (status === 403) throw new FamilyError(403, '成员未绑定或线路已暂停');
      if (status === 400) throw new FamilyError(400, '时间范围无效');
      if (status !== 200) throw new Error('ledger unavailable');
      const merged = mergeCongestion(congestionCache, members ? group : 'single', device.congestion(body.congestion));
      send(200, {...summary(body),congestion:merged,group:members?group:undefined});
    } catch (err) {
      if (err instanceof FamilyError) return send(err.status, {error:err.message});
      send(503, {error:'暂时无法查询个人用量，请稍后重试'});
    } finally {
      clearTimeout(timer);
    }
  };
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
        return reject(new FamilyError(413, '凭据内容超出 256KB 限制'));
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

function cookiesHandler(authPort, usagePort, key, opts = {}) {
  const windowMs = opts.windowMs ?? 300000;
  const maxAttempts = opts.maxAttempts ?? 3;
  const adminMaxAttempts = opts.adminMaxAttempts ?? 10;
  const maxBytes = opts.maxBytes ?? 256 * 1024;
  const timeoutMs = opts.timeoutMs ?? 28000;
  const attempts = new Map();

  return async (req, res) => {
    function send(status, data, extraHeaders = {}) {
      if (res.destroyed) return;
      res.writeHead(status, {'Content-Type':'application/json; charset=utf-8',
        'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
        'Cross-Origin-Resource-Policy':'same-origin', ...extraHeaders});
      res.end(JSON.stringify(data));
    }
    if (key === null) return send(503, {error:'凭据更新服务配置不可用'});
    if (!key) return send(404, {error:'接口未启用'});
    if (req.method !== 'POST') return send(405, {error:'只支持 POST'});
    if (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])) {
      return send(403, {error:'请从本站访问'});
    }
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      return send(415, {error:'仅支持 JSON 请求'});
    }
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    res.once('close', () => controller.abort());
    try {
      const {member,admin,group,role} = await identity(req, authPort, controller.signal);
      const active = activeGroups();
      const members = active ? roster() : null;
      if (!admin && members && (role !== 1 || !active.includes(group) || !members[group].some(m => String(m.id) === member))) {
        throw new FamilyError(403, '未加入此家庭组');
      }

      const now = Date.now();
      const bucketKey = admin ? 'admin:1' : (members ? group : 'single') + ':' + member;
      const limit = admin ? adminMaxAttempts : maxAttempts;
      const recent = (attempts.get(bucketKey) || []).filter(ts => now - ts < windowMs);
      if (recent.length >= limit) {
        const waitSec = Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000));
        attempts.set(bucketKey, recent);
        return send(429, {error:'操作过于频繁，请稍后再试'}, {'Retry-After': String(waitSec)});
      }
      recent.push(now);
      attempts.set(bucketKey, recent);

      const parsed = await readJsonBody(req, maxBytes);
      if (!parsed || typeof parsed !== 'object' || typeof parsed.cookies !== 'string' || !parsed.cookies.trim()) {
        throw new FamilyError(400, '请填写或选择有效的 Cookies 内容');
      }
      let targetEndpoint, targetPath, targetHeaders;
      if (admin) {
        let targetGroup;
        if (members) {
          if (!active.includes(parsed.group)) throw new FamilyError(400, '请指定有效的家庭组');
          targetGroup = parsed.group;
          if (!Number.isInteger(parsed.slot) || parsed.slot < 1 || parsed.slot > members[targetGroup].length) {
            throw new FamilyError(400, '槽位编号无效');
          }
        } else {
          if (parsed.group !== undefined && parsed.group !== null && parsed.group !== '') {
            throw new FamilyError(400, '请指定有效的家庭组');
          }
          if (!Number.isInteger(parsed.slot) || parsed.slot < 1 || parsed.slot > 10) {
            throw new FamilyError(400, '槽位编号无效');
          }
        }
        const target = resolveAdminTarget(targetGroup, usagePort, Boolean(members));
        targetEndpoint = target.endpoint;
        targetPath = '/api/family/control/' + parsed.slot + '/cookies';
        targetHeaders = {'x-family-control': target.controlKey, 'content-type': 'application/json'};
      } else {
        const target = resolveMemberTarget(group, usagePort, key, Boolean(members));
        targetEndpoint = target.endpoint;
        targetPath = '/api/family/me/cookies';
        targetHeaders = {'x-family-member': member, 'x-goog-api-key': target.channel, 'content-type': 'application/json'};
      }
      const remainingTotal = timeoutMs - (Date.now() - startedAt);
      if (remainingTotal <= 500) {
        throw new FamilyError(503, '请求处理超时，请稍后重试');
      }
      const reserveMs = Math.min(opts.relayReserveMs ?? 2000, Math.floor(remainingTotal / 3));
      const budgetMs = Math.max(500, Math.min(30000, Math.floor(remainingTotal - reserveMs)));
      const payload = JSON.stringify({cookies: parsed.cookies, budget_ms: budgetMs});
      const {status, body} = await readLocal(
        targetEndpoint,
        targetPath,
        targetHeaders,
        controller.signal,
        payload,
        true
      );
      if (status === 200) {
        return send(200, {
          ok: true,
          cookie_count: number(body?.cookie_count),
          verified: body?.verified === true,
          verify_note: typeof body?.verify_note === 'string' ? body.verify_note.trim().slice(0, 120) : '',
          health: device.health(body?.health)
        });
      }
      if (status === 400 || status === 403 || status === 409 || status === 504) {
        const fallback = status === 400 ? '凭据验证未通过'
          : status === 403 ? '无权更新此账号凭据'
          : status === 409 ? '账号或线路状态已变化，请刷新重试'
          : '核对 Google 账号超时，请稍后重试';
        const detail = typeof body?.detail === 'string' && body.detail.trim()
          ? body.detail.trim().slice(0, 200)
          : fallback;
        throw new FamilyError(status, detail);
      }
      if (status === 422) throw new FamilyError(400, '凭据格式无效或超出大小限制');
      throw new Error('self-import unavailable');
    } catch (err) {
      if (err instanceof FamilyError) return send(err.status, {error: err.message});
      send(503, {error:'暂时无法更新凭据，请稍后重试'});
    } finally {
      clearTimeout(timer);
    }
  };
}

function configure(authPort) {
  if (!process.env.FAMILY_USAGE_PORT) return handler(authPort);
  const port = Number(process.env.FAMILY_USAGE_PORT);
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !process.env.CREDENTIALS_DIRECTORY) {
      throw new Error('Invalid family usage configuration');
    }
    const key = fs.readFileSync(process.env.CREDENTIALS_DIRECTORY + '/family-channel','utf8').trim();
    if (key) return handler(authPort, port, key);
  } catch {
    // 统计配置异常时保留原有模型入口。
  }
  console.error('Family usage unavailable: check port and systemd credential');
  return handler(authPort, port, null);
}

function configureCookies(authPort) {
  if (!process.env.FAMILY_USAGE_PORT) return cookiesHandler(authPort);
  const port = Number(process.env.FAMILY_USAGE_PORT);
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !process.env.CREDENTIALS_DIRECTORY) {
      throw new Error('Invalid family cookies configuration');
    }
    const key = fs.readFileSync(process.env.CREDENTIALS_DIRECTORY + '/family-channel','utf8').trim();
    if (key) return cookiesHandler(authPort, port, key);
  } catch {
    // 自助续期配置异常时保留原有模型入口。
  }
  console.error('Family cookies renewal unavailable: check port and systemd credential');
  return cookiesHandler(authPort, port, null);
}

const MAX_INJECT_TEXT_CHARS = 8000;
const RETRY_MODES = ['off', 'safe', 'aggressive'];
const INJECT_POSITIONS = ['user_tail', 'system_suffix', 'system_prefix'];

function sanitizeMemberPrefsPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error('invalid prefs payload');
  }
  const gp = device.groupPrefs({
    retry_enabled: body.group_retry_enabled,
    inject_enabled: body.group_inject_enabled,
    first_token_redraw_enabled: body.group_first_token_redraw_enabled,
    auto_continue_enabled: body.group_auto_continue_enabled,
  });
  const text = typeof body.inject_text === 'string' ? body.inject_text : '';
  return {
    retry_mode: RETRY_MODES.includes(body.retry_mode) ? body.retry_mode : 'off',
    inject_enabled: body.inject_enabled === true,
    inject_position: INJECT_POSITIONS.includes(body.inject_position) ? body.inject_position : 'user_tail',
    inject_text: text.length <= MAX_INJECT_TEXT_CHARS ? text : text.slice(0, MAX_INJECT_TEXT_CHARS),
    inject_skip_non_stream: body.inject_skip_non_stream !== false,
    first_token_redraw_enabled: body.first_token_redraw_enabled !== false,
    auto_continue_enabled: body.auto_continue_enabled !== false,
    group_retry_enabled: gp.retry_enabled,
    group_inject_enabled: gp.inject_enabled,
    group_first_token_redraw_enabled: gp.first_token_redraw_enabled,
    group_auto_continue_enabled: gp.auto_continue_enabled,
  };
}

function prefsHandler(authPort, usagePort, key, opts = {}) {
  const windowMs = opts.windowMs ?? 300000;
  const maxAttempts = opts.maxAttempts ?? 20;
  const maxBytes = opts.maxBytes ?? 32 * 1024;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const attempts = new Map();

  return async (req, res) => {
    function send(status, data, extraHeaders = {}) {
      if (res.destroyed) return;
      res.writeHead(status, {'Content-Type':'application/json; charset=utf-8',
        'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff',
        'Cross-Origin-Resource-Policy':'same-origin', ...extraHeaders});
      res.end(JSON.stringify(data));
    }
    if (key === null) return send(503, {error:'偏好配置服务配置不可用'});
    if (!key) return send(404, {error:'接口未启用'});
    if (!['GET', 'POST'].includes(req.method)) return send(405, {error:'只支持 GET 或 POST'});
    if (req.headers['sec-fetch-site'] && !['same-origin','none'].includes(req.headers['sec-fetch-site'])) {
      return send(403, {error:'请从本站访问'});
    }
    if (req.method === 'POST' && !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      return send(415, {error:'仅支持 JSON 请求'});
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    res.once('close', () => controller.abort());
    try {
      const {member,admin,group,role} = await identity(req, authPort, controller.signal);
      const active = activeGroups();
      const members = active ? roster() : null;
      if (!admin && members && (role !== 1 || !active.includes(group) || !members[group].some(m => String(m.id) === member))) {
        throw new FamilyError(403, '未加入此家庭组');
      }
      if (req.method === 'GET') {
        if (admin) throw new FamilyError(403, '管理员请在面板查看组开关和成员偏好摘要');
        const target = resolveMemberTarget(group, usagePort, key, Boolean(members));
        const {status, body} = await readLocal(
          target.endpoint,
          '/api/family/me/prefs',
          {'x-family-member': member, 'x-goog-api-key': target.channel},
          controller.signal,
          undefined,
          true
        );
        if (status === 403) throw new FamilyError(403, '成员未绑定或线路已暂停');
        if (status !== 200) throw new Error('prefs unavailable');
        return send(200, sanitizeMemberPrefsPayload(body));
      }

      const now = Date.now();
      const bucketKey = admin ? 'admin:1' : (members ? group : 'single') + ':' + member;
      const recent = (attempts.get(bucketKey) || []).filter(ts => now - ts < windowMs);
      if (recent.length >= maxAttempts) {
        const waitSec = Math.max(1, Math.ceil((windowMs - (now - recent[0])) / 1000));
        attempts.set(bucketKey, recent);
        return send(429, {error:'操作过于频繁，请稍后再试'}, {'Retry-After': String(waitSec)});
      }
      recent.push(now);
      attempts.set(bucketKey, recent);

      let parsed;
      try {
        parsed = await readJsonBody(req, maxBytes);
      } catch (err) {
        if (err instanceof FamilyError && err.status === 413) {
          throw new FamilyError(413, '配置内容超出 32KB 限制');
        }
        throw err;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new FamilyError(400, '请求体无效');
      }

      if (admin) {
        let targetGroup;
        if (members) {
          if (!active.includes(parsed.group)) throw new FamilyError(400, '请指定有效的家庭组');
          targetGroup = parsed.group;
        } else if (parsed.group !== undefined && parsed.group !== null && parsed.group !== '') {
          throw new FamilyError(400, '请指定有效的家庭组');
        }
        if (typeof parsed.retry_enabled !== 'boolean' || typeof parsed.inject_enabled !== 'boolean') {
          throw new FamilyError(400, '组开关参数无效');
        }
        const adminPayload = {retry_enabled: parsed.retry_enabled, inject_enabled: parsed.inject_enabled};
        if (parsed.first_token_redraw_enabled !== undefined) {
          if (typeof parsed.first_token_redraw_enabled !== 'boolean') {
            throw new FamilyError(400, '组开关参数无效');
          }
          adminPayload.first_token_redraw_enabled = parsed.first_token_redraw_enabled;
        }
        if (parsed.auto_continue_enabled !== undefined) {
          if (typeof parsed.auto_continue_enabled !== 'boolean') {
            throw new FamilyError(400, '组开关参数无效');
          }
          adminPayload.auto_continue_enabled = parsed.auto_continue_enabled;
        }
        const target = resolveAdminTarget(targetGroup, usagePort, Boolean(members));
        const {status, body} = await readLocal(
          target.endpoint,
          '/api/family/control/prefs',
          {'x-family-control': target.controlKey, 'content-type': 'application/json'},
          controller.signal,
          JSON.stringify(adminPayload),
          true
        );
        if (status === 400 || status === 403) {
          const detail = typeof body?.detail === 'string' && body.detail.trim()
            ? body.detail.trim().slice(0, 200)
            : '组开关保存失败';
          throw new FamilyError(status, detail);
        }
        if (status !== 200) throw new Error('prefs unavailable');
        return send(200, {ok: true, group_prefs: device.groupPrefs(body?.group_prefs)});
      }

      if (!RETRY_MODES.includes(parsed.retry_mode)) throw new FamilyError(400, '重试档位无效');
      if (!INJECT_POSITIONS.includes(parsed.inject_position)) throw new FamilyError(400, '注入位置无效');
      if (typeof parsed.inject_enabled !== 'boolean' || typeof parsed.inject_skip_non_stream !== 'boolean') {
        throw new FamilyError(400, '开关参数无效');
      }
      const memberBody = {
        retry_mode: parsed.retry_mode,
        inject_enabled: parsed.inject_enabled,
        inject_position: parsed.inject_position,
        inject_text: parsed.inject_text,
        inject_skip_non_stream: parsed.inject_skip_non_stream,
      };
      if (parsed.first_token_redraw_enabled !== undefined) {
        if (typeof parsed.first_token_redraw_enabled !== 'boolean') {
          throw new FamilyError(400, '开关参数无效');
        }
        memberBody.first_token_redraw_enabled = parsed.first_token_redraw_enabled;
      }
      if (parsed.auto_continue_enabled !== undefined) {
        if (typeof parsed.auto_continue_enabled !== 'boolean') {
          throw new FamilyError(400, '开关参数无效');
        }
        memberBody.auto_continue_enabled = parsed.auto_continue_enabled;
      }
      if (typeof parsed.inject_text !== 'string') throw new FamilyError(400, '注入词格式无效');
      if (parsed.inject_text.includes('\0')) throw new FamilyError(400, '注入词不能包含空字符');
      if (parsed.inject_text.length > MAX_INJECT_TEXT_CHARS) {
        throw new FamilyError(400, '注入词长度不能超过 ' + MAX_INJECT_TEXT_CHARS + ' 字');
      }
      if (parsed.inject_enabled && !parsed.inject_text.trim()) {
        throw new FamilyError(400, '开启提示词注入前请先填写注入词');
      }
      const target = resolveMemberTarget(group, usagePort, key, Boolean(members));
      const payload = JSON.stringify(memberBody);
      const {status, body} = await readLocal(
        target.endpoint,
        '/api/family/me/prefs',
        {'x-family-member': member, 'x-goog-api-key': target.channel, 'content-type': 'application/json'},
        controller.signal,
        payload,
        true
      );
      if (status === 400 || status === 403) {
        const detail = typeof body?.detail === 'string' && body.detail.trim()
          ? body.detail.trim().slice(0, 200)
          : status === 403 ? '成员未绑定或线路已暂停' : '偏好配置无效';
        throw new FamilyError(status, detail);
      }
      if (status === 422) throw new FamilyError(400, '偏好配置格式无效');
      if (status !== 200) throw new Error('prefs unavailable');
      return send(200, sanitizeMemberPrefsPayload(body));
    } catch (err) {
      if (err instanceof FamilyError) return send(err.status, {error: err.message});
      send(503, {error:'暂时无法访问偏好配置，请稍后重试'});
    } finally {
      clearTimeout(timer);
    }
  };
}

function configurePrefs(authPort) {
  if (!process.env.FAMILY_USAGE_PORT) return prefsHandler(authPort);
  const port = Number(process.env.FAMILY_USAGE_PORT);
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !process.env.CREDENTIALS_DIRECTORY) {
      throw new Error('Invalid family prefs configuration');
    }
    const key = fs.readFileSync(process.env.CREDENTIALS_DIRECTORY + '/family-channel','utf8').trim();
    if (key) return prefsHandler(authPort, port, key);
  } catch {
    // 偏好配置异常时保留原有模型入口。
  }
  console.error('Family prefs unavailable: check port and systemd credential');
  return prefsHandler(authPort, port, null);
}

module.exports = {configure, handler, configureCookies, cookiesHandler, configurePrefs, prefsHandler, mergeCongestion};
