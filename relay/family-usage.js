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
  return {partial:count, partial_tokens:number(row.partial_tokens === undefined ? 0 : row.partial_tokens)};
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
  return {requests:number(row.requests), tokens:number(row.tokens)};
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
    pools[name] = {personal, incomplete:allowed(row.incomplete,[true,false]),
      reference:ref === null ? null : {...limits(ref),source:allowed(ref.source,['community']),
        enforcement:allowed(ref.enforcement,['advisory'])},
      estimated_remaining:ref === null ? null : limits(row.estimated_remaining),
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

const groups=['family01','family02'];
function roster(){
  const data=JSON.parse(fs.readFileSync(process.env.CREDENTIALS_DIRECTORY+'/family-roster','utf8'));
  const ids=new Set();
  for(const group of groups){
    if(!Array.isArray(data[group])||![5,6].includes(data[group].length))throw Error('invalid roster');
    for(const {id,name} of data[group]){
      if(!Number.isSafeInteger(id)||id<=1||ids.has(id)||typeof name!=='string'||!name.trim())throw Error('invalid member');
      ids.add(id);
    }
  }
  return data;
}
async function dashboard(port,signal,members){
  const views=await Promise.all(groups.map(async group=>{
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
  return {admin:true,groups:views,paired:views.some(v=>v.paired)};
}

function handler(authPort, usagePort, key) {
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
      const members=process.env.FAMILY_PANEL_SOCKET?roster():null;
      if (admin) {
        if(members)return send(200,await dashboard(usagePort,controller.signal,members));
        const overview=await device.overview(usagePort,controller.signal);
        for(const row of overview.lines)row.quota=quota(row.quota);
        return send(200,overview);
      }
      if(members && (role!==1||!groups.includes(group)||!members[group].some(m=>String(m.id)===member)))
        throw new FamilyError(403,'未加入此家庭组');
      const second=members && group==='family02';
      const channel=second?fs.readFileSync(process.env.CREDENTIALS_DIRECTORY+'/family-channel-02','utf8').trim():key;
      const {status, body} = await readLocal(second?process.env.FAMILY_PANEL_SOCKET:usagePort, '/api/family/me/usage' + suffix,
        {'x-family-member':member, 'x-goog-api-key':channel}, controller.signal);
      if (status === 403) throw new FamilyError(403, '成员未绑定或线路已暂停');
      if (status === 400) throw new FamilyError(400, '时间范围无效');
      if (status !== 200) throw new Error('ledger unavailable');
      send(200, {...summary(body),group:members?group:undefined});
    } catch (err) {
      if (err instanceof FamilyError) return send(err.status, {error:err.message});
      send(503, {error:'暂时无法查询个人用量，请稍后重试'});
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

module.exports = {configure, handler};
