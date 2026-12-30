'use strict';
const fs=require('node:fs');
const http=require('node:http');
const crypto=require('node:crypto');
const {FamilyError,identity}=require('../family-auth');
const {
  activeGroups,
  groupCapacity,
  isMultiGroup,
  readCredential,
  resolveGroupRoute,
  loadRoster,
}=require('../family-roster');
const web=require('@simplewebauthn/server');
const rp=process.env.FAMILY_PUBLIC_DOMAIN || '';
const origin='https://'+rp;
const profile=process.env.FAMILY_PROFILE ?? 'production';
if(!['production','testing'].includes(profile))throw Error('Invalid FAMILY_PROFILE');
const testing=profile==='testing';
if(rp && (rp.length>253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(rp)))
  throw Error('Invalid FAMILY_PUBLIC_DOMAIN');
const pending=new Map();
const MAX_PENDING_IMPORTS=4;
const MAX_BODY_BYTES=65536;
const MAX_IMPORT_BODY_BYTES=264*1024;
const MAX_COOKIES_CHARS=256*1024;
const MAX_NOTES_CHARS=200;
const VALID_TIERS=['','Free','Pro','Ultra','Ultra_20X'];
const ACCOUNT_ACTIONS=['account_toggle','account_tier','account_notes','account_clear_cooldown','account_rotate','account_delete'];
const SLOT_ACTIONS=['pause','resume','bind','unbind','initial_bind'];
const POOL_ACTIONS=['pool_settings_update','pool_creator_upsert','pool_creator_rotate_key','pool_creator_toggle','pool_creator_revoke','pool_contributor_action'];
const POOL_FAMILIES=['gemini-helium','gemini-4-hydrogen'];
const POOL_CONTRIBUTOR_SUB_ACTIONS=['toggle','clear_cooldown','remove'];
const POOL_KEY_PREFIX='sk-wdpool-';
const SECRET_KEY_RE=/cookie|secret|password|token|key/i;
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
function requireOk(ok,message='验证失败，请重新发起操作'){
  if(!ok)throw new FamilyError(403,message);
}
function sanitizeText(value,maxLen){
  if(typeof value!=='string')return '';
  return value.replace(/[\x00-\x1f\x7f]/g,'').trim().slice(0,maxLen);
}
function sanitizeResult(value,depth=0){
  if(depth>6)return undefined;
  if(value===null||value===undefined)return undefined;
  if(typeof value==='boolean'||typeof value==='number')return Number.isFinite(value)?value:undefined;
  if(typeof value==='string')return value.slice(0,512);
  if(Array.isArray(value))return value.slice(0,100).map(item=>sanitizeResult(item,depth+1)).filter(v=>v!==undefined);
  if(typeof value==='object'){
    const out={};
    for(const [k,v] of Object.entries(value)){
      if(k!=='cookie_count'&&SECRET_KEY_RE.test(k))continue;
      const cleaned=sanitizeResult(v,depth+1);
      if(cleaned!==undefined)out[k]=cleaned;
    }
    return out;
  }
  return undefined;
}
function file(name){
  if(!process.env.STATE_DIRECTORY)throw new Error('no device storage');
  return process.env.STATE_DIRECTORY+'/'+name;
}
function read(name){
  try{return JSON.parse(fs.readFileSync(file(name),'utf8'))}
  catch(e){if(e.code==='ENOENT')return null;throw e}
}
function save(key){
  const tmp=file('tmp-'+crypto.randomUUID());
  fs.writeFileSync(tmp,JSON.stringify(key),{mode:0o600,flag:'wx'});
  fs.renameSync(tmp,file('device.json'));
}
// Loopback control transport: like family-auth.readLocal, plus JSON error parsing for 504.
function readControl(port,path,headers,signal,payload){
  return new Promise((resolve,reject)=>{
    const endpoint=typeof port==='string'?{socketPath:port}:{host:'127.0.0.1',port};
    const req=http.request({...endpoint,path,headers,signal,method:payload?'POST':'GET'},res=>{
      res.on('error',reject);
      const isJson=/^application\/json\b/i.test(res.headers['content-type']||'');
      const readErr=((res.statusCode>=400&&res.statusCode<500)||res.statusCode===504)&&isJson;
      if((res.statusCode!==200||!isJson)&&!readErr){
        res.destroy();
        return resolve({status:res.statusCode});
      }
      const limit=readErr?4096:1024*1024;
      const parts=[];let bytes=0;let overflow=false;
      res.on('data',part=>{
        bytes+=part.length;
        if(bytes>limit){
          if(readErr){overflow=true;return res.destroy()}
          return res.destroy(new Error('response too large'));
        }
        parts.push(part);
      });
      res.on('end',()=>{
        try{resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(parts).toString('utf8'))})}
        catch(err){if(readErr)return resolve({status:res.statusCode});reject(err)}
      });
      if(readErr)res.on('close',()=>{if(overflow)resolve({status:res.statusCode})});
    });
    req.on('error',reject);
    req.end(payload);
  });
}
function bridge(port,signal,op,group){
  const route=resolveGroupRoute(group,port);
  const key=readCredential(route.controlCredential);
  const path='/api/family/control';
  const headers={'x-family-control':key,'content-type':'application/json'};
  if(!op)return readControl(route.endpoint,path,headers,signal);
  if(op.action==='account_import'){
    const payload={cookies:op.cookies,notes:op.notes||'',auth_user:op.auth_user||'0'};
    if(op.tier)payload.tier=op.tier;
    return readControl(route.endpoint,path+'/accounts/import',headers,signal,JSON.stringify(payload));
  }
  if(ACCOUNT_ACTIONS.includes(op.action)){
    let payload;
    switch(op.action){
      case 'account_toggle':payload={action:'toggle',enabled:op.enabled,force:!!op.force};break;
      case 'account_tier':payload={action:'tier',tier:op.tier,auto:op.auto};break;
      case 'account_notes':payload={action:'notes',notes:op.notes};break;
      case 'account_clear_cooldown':payload={action:'clear_cooldown',clear_expired:op.clear_expired};break;
      case 'account_rotate':payload={action:'rotate'};break;
      case 'account_delete':payload={action:'delete'};break;
    }
    return readControl(route.endpoint,path+'/accounts/'+op.account+'/action',headers,signal,JSON.stringify(payload));
  }
  const {slot,group:target,...body}=op;
  return readControl(route.endpoint,path+'/'+slot,headers,signal,JSON.stringify(body));
}
const ACTIVE_MODELS=['gemini-helium','gemini-4-carbon','gemini-4-neon','gemini-4-hydrogen','gemini-3.8-flash'];
const PRODUCTION_CAPACITIES=[5,6,7,8];
const RETRY_MODES=['off','safe','aggressive'];
const INJECT_POSITIONS=['user_tail','system_suffix','system_prefix'];
function groupPrefs(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)){
    return {retry_enabled:true,inject_enabled:true,first_token_redraw_enabled:true,auto_continue_enabled:true};
  }
  return {
    retry_enabled:raw.retry_enabled!==false,
    inject_enabled:raw.inject_enabled!==false,
    first_token_redraw_enabled:raw.first_token_redraw_enabled!==false,
    auto_continue_enabled:raw.auto_continue_enabled!==false,
  };
}
function memberPrefsSummary(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)){
    return {
      retry_mode:'off',inject_enabled:false,inject_position:'user_tail',inject_chars:0,inject_skip_non_stream:true,
      first_token_redraw_enabled:true,auto_continue_enabled:false,
    };
  }
  return {
    retry_mode:RETRY_MODES.includes(raw.retry_mode)?raw.retry_mode:'off',
    inject_enabled:raw.inject_enabled===true,
    inject_position:INJECT_POSITIONS.includes(raw.inject_position)?raw.inject_position:'user_tail',
    inject_chars:Number.isSafeInteger(raw.inject_chars)&&raw.inject_chars>=0&&raw.inject_chars<=8000?raw.inject_chars:0,
    inject_skip_non_stream:raw.inject_skip_non_stream!==false,
    first_token_redraw_enabled:raw.first_token_redraw_enabled!==false,
    auto_continue_enabled:raw.auto_continue_enabled===true,
  };
}
function health(raw){
  const state=['ok','pending','expired','missing','disabled'].includes(raw?.state)?raw.state:'unknown';
  const cooldowns={};
  for(const model of ACTIVE_MODELS){
    const until=raw?.cooldowns?.[model];
    if(Number.isSafeInteger(until)&&until>Date.now()&&until<=8640000000000000)cooldowns[model]=until;
  }
  return {state,cooldowns};
}
function nonNegInt(v){
  return Number.isSafeInteger(v)&&v>=0;
}
function congestion(raw){
  if(raw===undefined||raw===null)return {window_min:15,models:{}};
  if(typeof raw!=='object'||Array.isArray(raw))return {window_min:15,models:{}};
  const window_min=Number.isSafeInteger(raw.window_min)&&raw.window_min>=1&&raw.window_min<=60?raw.window_min:15;
  const models={};
  if(raw.models&&typeof raw.models==='object'&&!Array.isArray(raw.models)){
    for(const [name,row] of Object.entries(raw.models)){
      if(!ACTIVE_MODELS.includes(name)||!row||typeof row!=='object'||Array.isArray(row))continue;
      const {overloaded,succeeded,last_overloaded_ms,avg_wait_s}=row;
      if(!nonNegInt(overloaded)||overloaded===0||!nonNegInt(succeeded)||!nonNegInt(avg_wait_s)||
          !nonNegInt(last_overloaded_ms)||last_overloaded_ms>8640000000000000)continue;
      models[name]={overloaded,succeeded,last_overloaded_ms,avg_wait_s};
    }
  }
  return {window_min,models};
}
function expectedCapacity(group,rosterData){
  if(isMultiGroup()){
    const groups=activeGroups();
    requireOk(groups.includes(group),'未识别的家庭组');
    try{return groupCapacity(group,rosterData)}
    catch{throw new FamilyError(403,'前后端家庭组配置不一致')}
  }
  if(testing)return 10;
  const raw=process.env.FAMILY_CAPACITY ?? '5';
  requireOk(PRODUCTION_CAPACITIES.map(String).includes(raw),'前后端家庭组配置不一致');
  return Number(raw);
}
function safeModels(raw){
  if(!Array.isArray(raw))return [...ACTIVE_MODELS];
  const filtered=raw.filter(m=>typeof m==='string'&&/^[a-zA-Z0-9._-]{1,120}$/.test(m)).slice(0,32);
  return filtered.length?filtered:[...ACTIVE_MODELS];
}
async function overview(port,signal,group,expected){
  const cap=expected===undefined?expectedCapacity(group):expected;
  requireOk(testing ? cap===10 : PRODUCTION_CAPACITIES.includes(cap),'前后端家庭组配置不一致');
  const {status,body}=await bridge(port,signal,null,group);
  if(status!==200)throw new Error('offline');
  requireOk(body.allow_shared===testing && body.capacity===cap,'前后端家庭组配置不一致');
  const viewProfile=body.profile==='testing'||body.profile==='production'?body.profile:profile;
  return {admin:true,allow_shared:testing,capacity:body.capacity,paired:!!read('device.json'),
    profile:viewProfile,
    active_models:safeModels(body.active_models),
    congestion:congestion(body.congestion),
    group_prefs:groupPrefs(body.group_prefs),
    accounts:body.accounts.map(({id,tier,ready,enabled,health:raw,email_masked,notes,last_used,auth_user})=>({
      id,tier,ready,enabled,health:health(raw),
      email_masked:sanitizeText(email_masked,120),
      notes:sanitizeText(notes,MAX_NOTES_CHARS),
      last_used:sanitizeText(last_used,64),
      auth_user:sanitizeText(auth_user,8),
    })),
    lines:body.lines.map(({slot,name,version,account,shared,paused,active,draining,quota,prefs})=>
      ({slot,name,version,account,shared,paused,active,draining,quota,prefs:memberPrefsSummary(prefs)}))};
}
function sanitizePoolFamilies(raw){
  if(!Array.isArray(raw))return [];
  const out=[];
  const seen=new Set();
  for(const item of raw){
    const id=typeof item==='string'?item.trim():'';
    if(!POOL_FAMILIES.includes(id)||seen.has(id))continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}
function sanitizePoolCreator(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return undefined;
  const stats=raw.stats&&typeof raw.stats==='object'?raw.stats:{};
  return {
    authorized:raw.authorized===true,
    member_id:Number.isSafeInteger(Number(raw.member_id))?Number(raw.member_id):0,
    group:sanitizeText(raw.group,32),
    name:sanitizeText(raw.name,64),
    enabled:Boolean(raw.enabled),
    allowed_families:sanitizePoolFamilies(raw.allowed_families),
    allowed_models:Array.isArray(raw.allowed_models)?raw.allowed_models.filter(m=>typeof m==='string').slice(0,32):[],
    max_concurrent:Number.isSafeInteger(Number(raw.max_concurrent))?Number(raw.max_concurrent):3,
    daily_req_limit:Number.isSafeInteger(Number(raw.daily_req_limit))?Number(raw.daily_req_limit):0,
    has_key:Boolean(raw.has_key),
    key_prefix:sanitizeText(raw.key_prefix,64),
    stats:{
      day:sanitizeText(stats.day,16),
      requests:nonNegInt(stats.requests)?stats.requests:0,
      tokens:nonNegInt(stats.tokens)?stats.tokens:0,
      total_requests:nonNegInt(stats.total_requests)?stats.total_requests:0,
      total_tokens:nonNegInt(stats.total_tokens)?stats.total_tokens:0,
      last_used_ms:nonNegInt(stats.last_used_ms)?stats.last_used_ms:0,
    },
    updated_ms:nonNegInt(raw.updated_ms)?raw.updated_ms:0,
  };
}
function sanitizePoolResult(action,raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return {ok:true};
  const out={ok:raw.ok!==false};
  if(action==='pool_settings_update'&&raw.settings&&typeof raw.settings==='object'){
    out.settings={
      enabled:Boolean(raw.settings.enabled),
      allowed_families:sanitizePoolFamilies(raw.settings.allowed_families),
      default_max_concurrent:Number.isSafeInteger(Number(raw.settings.default_max_concurrent))?Number(raw.settings.default_max_concurrent):3,
    };
  }
  if((action==='pool_creator_upsert'||action==='pool_creator_rotate_key'||action==='pool_creator_toggle')&&raw.creator){
    const cr=sanitizePoolCreator(raw.creator);
    if(cr)out.creator=cr;
  }
  if((action==='pool_creator_upsert'||action==='pool_creator_rotate_key')&&typeof raw.key==='string'&&raw.key.startsWith(POOL_KEY_PREFIX)){
    out.key=raw.key;
  }
  return out;
}
function command(op){
  requireOk(op&&typeof op==='object'&&!Array.isArray(op));
  const {action}=op;
  if(POOL_ACTIONS.includes(action)){
    if(action==='pool_settings_update'){
      requireOk(typeof op.enabled==='boolean','enabled 必须是布尔值');
      const allowed=sanitizePoolFamilies(op.allowed_families);
      requireOk(allowed.length>0,'请至少保留一个可共享模型家族');
      const defConc=Number(op.default_max_concurrent);
      requireOk(Number.isSafeInteger(defConc)&&defConc>=1&&defConc<=10,'默认最大并发须为 1 至 10 的整数');
      return {action,enabled:op.enabled,allowed_families:allowed,default_max_concurrent:defConc};
    }
    const memberId=Number(op.member_id);
    requireOk(Number.isSafeInteger(memberId)&&memberId>1,'成员 ID 无效');
    if(action==='pool_creator_rotate_key'||action==='pool_creator_revoke'){
      return {action,member_id:memberId};
    }
    if(action==='pool_creator_toggle'){
      requireOk(typeof op.enabled==='boolean','enabled 必须是布尔值');
      return {action,member_id:memberId,enabled:op.enabled};
    }
    if(action==='pool_creator_upsert'){
      const allowed=sanitizePoolFamilies(op.allowed_families);
      requireOk(allowed.length>0,'请至少授权一个模型家族');
      const maxConc=Number(op.max_concurrent);
      requireOk(Number.isSafeInteger(maxConc)&&maxConc>=1&&maxConc<=10,'最大并发须为 1 至 10 的整数');
      const dailyLimit=Number(op.daily_req_limit);
      requireOk(Number.isSafeInteger(dailyLimit)&&dailyLimit>=0&&dailyLimit<=10000,'每日请求上限须为 0 至 10000 的整数');
      const norm={
        action,
        member_id:memberId,
        allowed_families:allowed,
        max_concurrent:maxConc,
        daily_req_limit:dailyLimit,
        issue_new_key:op.issue_new_key===true,
      };
      if(typeof op.enabled==='boolean')norm.enabled=op.enabled;
      if(typeof op.group==='string')norm.group=sanitizeText(op.group,32);
      if(typeof op.name==='string')norm.name=sanitizeText(op.name,64);
      return norm;
    }
    if(action==='pool_contributor_action'){
      const subAction=typeof op.sub_action==='string'?op.sub_action.trim():'';
      requireOk(POOL_CONTRIBUTOR_SUB_ACTIONS.includes(subAction),'不支持的贡献者操作');
      const norm={action,member_id:memberId,sub_action:subAction};
      if(subAction==='toggle'){
        requireOk(typeof op.enabled==='boolean','enabled 必须是布尔值');
        norm.enabled=op.enabled;
      }
      return norm;
    }
  }
  const group=op.group;
  const groups=activeGroups();
  const multi=Boolean(groups);
  requireOk(multi?groups.includes(group):group===undefined);
  const rosterData=multi?(()=>{try{return loadRoster()}catch{throw new FamilyError(403,'前后端家庭组配置不一致')}})():null;
  const cap=expectedCapacity(group,rosterData??undefined);
  if(action==='account_import'){
    const {cookies,notes='',tier='',auth_user='0'}=op;
    requireOk(typeof cookies==='string'&&cookies.trim().length>0&&cookies.length<=MAX_COOKIES_CHARS,
      '请提供有效的 Cookies 内容（不超过 256KB）');
    requireOk(typeof notes==='string'&&notes.length<=MAX_NOTES_CHARS&&!notes.includes('\0'),'备注格式无效');
    requireOk(typeof tier==='string'&&VALID_TIERS.includes(tier),'套餐等级无效');
    requireOk(typeof auth_user==='string'&&/^[0-9]{1,3}$/.test(auth_user),'auth_user 格式无效');
    return {group,action,cookies,notes,tier,auth_user};
  }
  if(ACCOUNT_ACTIONS.includes(action)){
    const {account}=op;
    requireOk(typeof account==='string'&&/^[0-9a-f]{16}$/.test(account),'账号标识无效');
    if(action==='account_toggle'){
      requireOk(typeof op.enabled==='boolean'&&(op.force===undefined||typeof op.force==='boolean'));
      return {group,action,account,enabled:op.enabled,force:!!op.force};
    }
    if(action==='account_tier'){
      requireOk(typeof op.tier==='string'&&VALID_TIERS.includes(op.tier)&&typeof op.auto==='boolean');
      return {group,action,account,tier:op.tier,auto:op.auto};
    }
    if(action==='account_notes'){
      requireOk(typeof op.notes==='string'&&op.notes.length<=MAX_NOTES_CHARS&&!op.notes.includes('\0'));
      return {group,action,account,notes:op.notes};
    }
    if(action==='account_clear_cooldown'){
      requireOk(typeof op.clear_expired==='boolean');
      return {group,action,account,clear_expired:op.clear_expired};
    }
    return {group,action,account};
  }
  const {slot,version,paused,account='',shared=false}=op;
  requireOk(SLOT_ACTIONS.includes(action)&&Number.isInteger(slot)&&slot>=1&&slot<=cap&&
    (testing||!shared)&&typeof paused==='boolean'&&typeof shared==='boolean'&&typeof account==='string');
  if(action==='unbind'){
    requireOk(Number.isSafeInteger(version)&&version>0&&paused===true&&account===''&&shared===false,
      '解绑前必须先暂停线路');
    return {group,slot,version,paused:true,action:'unbind',account:'',shared:false};
  }
  if(action==='initial_bind'){
    const {member}=op;
    requireOk(Number.isSafeInteger(version)&&version>=0&&/^[0-9a-f]{16}$/.test(account)&&
      Number.isSafeInteger(member)&&(testing?member>0:member>1),'首次绑定参数无效');
    if(multi){
      requireOk(rosterData[group][slot-1]?.id===member,'槽位与家庭组成员名单不一致');
    }
    return {group,slot,version,paused,action:'initial_bind',account,shared,member};
  }
  requireOk(Number.isSafeInteger(version)&&version>0&&
    (action==='bind'?/^[0-9a-f]{16}$/.test(account):account===''&&!shared));
  return {group,slot,version,paused,action,account,shared};
}
function single(info){
  requireOk(info?.userVerified && info.credentialDeviceType==='singleDevice' && !info.credentialBackedUp,
    '需要设备绑定密钥，请选择本机 Windows Hello 或支持 PIN 的实体安全密钥');
}
async function begin(body,session){
  for(const [id,p] of pending)if(p.expires<=Date.now())pending.delete(id);
  requireOk(pending.size<32,'操作过多，请稍后再试');
  const key=read('device.json');
  const record={session,expires:Date.now()+90000};
  let options;
  if(body.type==='pair'){
    const permit=read('permit.json');
    requireOk(!key&&permit&&permit.until>Date.now()&&typeof body.code==='string'&&
      hash(body.code)===permit.hash,'配对码无效、过期或已有设备');
    record.permit=permit.hash;
    options=await web.generateRegistrationOptions({rpID:rp,rpName:'家庭组管理',userName:'Family Admin',
      timeout:80000,authenticatorSelection:{userVerification:'required',residentKey:'discouraged'}});
  }else{
    requireOk(key,'请先使用 SSH 配对设备');
    const op=command(body.operation);
    if(op.action==='account_import'){
      let importCount=0;
      for(const p of pending.values())if(p.op?.action==='account_import')importCount++;
      if(importCount>=MAX_PENDING_IMPORTS){
        throw new FamilyError(429,'待确认的账号导入操作过多，请先完成或等待过期');
      }
    }
    record.op=op;
    record.key=key.id;
    options=await web.generateAuthenticationOptions({rpID:rp,timeout:80000,userVerification:'required',
      allowCredentials:[{id:key.id}]});
  }
  pending.set(options.challenge,record);
  return options;
}
async function finish(body,session,port,opts={}){
  const p=pending.get(body.challenge);
  requireOk(p&&p.session===session&&p.expires>Date.now());
  pending.delete(body.challenge);
  const options={response:body.response,expectedOrigin:origin,expectedRPID:rp,
    expectedChallenge:body.challenge,requireUserVerification:true};
  if(p.permit){
    const result=await web.verifyRegistrationResponse(options);
    requireOk(result.verified);
    single(result.registrationInfo);
    const permit=read('permit.json');
    requireOk(!read('device.json')&&permit?.hash===p.permit&&permit.until>Date.now());
    const {id,publicKey,counter}=result.registrationInfo.credential;
    fs.unlinkSync(file('permit.json'));
    save({id,publicKey:Buffer.from(publicKey).toString('base64url'),counter});
    return {success:true};
  }else{
    const key=read('device.json');
    requireOk(key&&key.id===p.key&&key.id===body.response?.id);
    const result=await web.verifyAuthenticationResponse({...options,
      credential:{...key,publicKey:Buffer.from(key.publicKey,'base64url')}});
    requireOk(result.verified);
    single(result.authenticationInfo);
    const current=read('device.json');
    requireOk(current?.id===key.id&&current.counter===key.counter&&p.expires>Date.now());
    save({...key,counter:result.authenticationInfo.newCounter});
    if(POOL_ACTIONS.includes(p.op?.action)){
      requireOk(typeof opts?.poolExecutor==='function','鼠粮收集器管理接口未启用');
      const poolRes=await opts.poolExecutor(p.op);
      return {success:true,result:sanitizePoolResult(p.op.action,poolRes)};
    }
    // Only the server-side operation stored at challenge issuance can be executed.
    let r;
    try{
      r=await bridge(port,AbortSignal.timeout(135000),p.op,p.op.group);
    }finally{
      if(p.op?.action==='account_import')p.op.cookies='';
    }
    if(r.status!==200){
      if([400,403,409,504].includes(r.status)&&typeof r.body?.detail==='string'&&r.body.detail.trim()){
        throw new FamilyError(r.status,r.body.detail.trim().slice(0,200));
      }
      throw new FamilyError(409,'未确认更改。请刷新检查线路、等待超时或账号占用情况。');
    }
    if(r.body&&typeof r.body==='object'){
      const cleaned=sanitizeResult(r.body);
      if(cleaned!==undefined)return {success:true,result:cleaned};
    }
    return {success:true};
  }
}
async function handle(req,res,authPort,port,opts={}){
  const send=(s,b)=>{
    res.writeHead(s,{'Content-Type':'application/json','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
    res.end(JSON.stringify(b));
  };
  try{
    requireOk(rp && req.method==='POST'&&req.headers.origin===origin&&req.headers['content-type']==='application/json');
    const user=await identity(req,authPort,AbortSignal.timeout(5000));
    requireOk(user.admin);
    const session=hash(req.headers.authorization);
    let bytes=0;const chunks=[];
    for await(const chunk of req){bytes+=chunk.length;requireOk(bytes<=MAX_IMPORT_BODY_BYTES);chunks.push(chunk)}
    const body=JSON.parse(Buffer.concat(chunks).toString());
    if(bytes>MAX_BODY_BYTES){
      requireOk(body&&typeof body==='object'&&body.type==='sign'&&body.operation?.action==='account_import');
    }
    requireOk(['pair','sign','finish'].includes(body.type));
    const result=body.type==='finish'?await finish(body,session,port,opts):await begin(body,session);
    send(200,result);
  }catch(e){
    if(e instanceof FamilyError)return send(e.status,{error:e.message});
    send(403,{error:'验证未完成，请刷新后检查状态'});
  }
}
function isPaired(){
  try{return Boolean(read('device.json'))}catch{return false}
}
module.exports={handle,overview,health,congestion,groupPrefs,memberPrefsSummary,sanitizeText,sanitizeResult,isPaired,ACTIVE_MODELS,POOL_ACTIONS};
