'use strict';
const fs=require('node:fs');
const crypto=require('node:crypto');
const {FamilyError,identity,readLocal}=require('../family-auth');
const {GROUPS,groupCapacity}=require('../family-roster');
const web=require('@simplewebauthn/server');
const rp=process.env.FAMILY_PUBLIC_DOMAIN || '';
const origin='https://'+rp;
const profile=process.env.FAMILY_PROFILE ?? 'production';
if(!['production','testing'].includes(profile))throw Error('Invalid FAMILY_PROFILE');
const testing=profile==='testing';
if(rp && (rp.length>253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(rp)))
  throw Error('Invalid FAMILY_PUBLIC_DOMAIN');
const pending=new Map();
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
function requireOk(ok,message='验证失败，请重新发起操作'){
  if(!ok)throw new FamilyError(403,message);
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
function bridge(port,signal,op,group){
  const second=group==='family02';
  if(second)port=process.env.FAMILY_PANEL_SOCKET;
  const key=fs.readFileSync(process.env.CREDENTIALS_DIRECTORY+'/family-control'+(second?'-02':''),'utf8').trim();
  const path='/api/family/control';
  const headers={'x-family-control':key,'content-type':'application/json'};
  if(!op)return readLocal(port,path,headers,signal);
  const {slot,group:target,...body}=op;
  return readLocal(port,path+'/'+slot,headers,signal,JSON.stringify(body));
}
const ACTIVE_MODELS=['gemini-helium','gemini-4-carbon','gemini-4-neon','gemini-4-hydrogen','gemini-3.8-flash'];
const RETRY_MODES=['off','safe','aggressive'];
const INJECT_POSITIONS=['user_tail','system_suffix','system_prefix'];
function groupPrefs(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return {retry_enabled:true,inject_enabled:true};
  return {retry_enabled:raw.retry_enabled!==false,inject_enabled:raw.inject_enabled!==false};
}
function memberPrefsSummary(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)){
    return {retry_mode:'off',inject_enabled:false,inject_position:'user_tail',inject_chars:0,inject_skip_non_stream:true};
  }
  return {
    retry_mode:RETRY_MODES.includes(raw.retry_mode)?raw.retry_mode:'off',
    inject_enabled:raw.inject_enabled===true,
    inject_position:INJECT_POSITIONS.includes(raw.inject_position)?raw.inject_position:'user_tail',
    inject_chars:Number.isSafeInteger(raw.inject_chars)&&raw.inject_chars>=0&&raw.inject_chars<=8000?raw.inject_chars:0,
    inject_skip_non_stream:raw.inject_skip_non_stream!==false,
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
  if(process.env.FAMILY_PANEL_SOCKET){
    requireOk(GROUPS.includes(group),'未识别的家庭组');
    try{return groupCapacity(group,rosterData)}
    catch{throw new FamilyError(403,'前后端家庭组配置不一致')}
  }
  if(testing)return 10;
  const raw=process.env.FAMILY_CAPACITY ?? '5';
  requireOk(raw==='5'||raw==='6','前后端家庭组配置不一致');
  return Number(raw);
}
async function overview(port,signal,group,expected){
  const cap=expected===undefined?expectedCapacity(group):expected;
  requireOk(cap===(testing?10:5)||(!testing&&cap===6),'前后端家庭组配置不一致');
  const {status,body}=await bridge(port,signal,null,group);
  if(status!==200)throw new Error('offline');
  requireOk(body.allow_shared===testing && body.capacity===cap,'前后端家庭组配置不一致');
  return {admin:true,allow_shared:testing,capacity:body.capacity,paired:!!read('device.json'),
    congestion:congestion(body.congestion),
    group_prefs:groupPrefs(body.group_prefs),
    accounts:body.accounts.map(({id,tier,ready,enabled,health:raw})=>({id,tier,ready,enabled,health:health(raw)})),
    lines:body.lines.map(({slot,name,version,account,shared,paused,active,draining,quota,prefs})=>
      ({slot,name,version,account,shared,paused,active,draining,quota,prefs:memberPrefsSummary(prefs)}))};
}
function command(op){
  const group=op.group;
  requireOk(process.env.FAMILY_PANEL_SOCKET?GROUPS.includes(group):group===undefined);
  const cap=expectedCapacity(group);
  const {slot,version,paused,action,account='',shared=false}=op;
  requireOk(Number.isInteger(slot)&&slot>=1&&slot<=cap&&(testing||!shared)&&Number.isSafeInteger(version)&&version>0&&
    typeof paused==='boolean'&&typeof shared==='boolean'&&['pause','resume','bind'].includes(action)&&
    typeof account==='string'&&(action==='bind'?/^[0-9a-f]{16}$/.test(account):account===''&&!shared));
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
    record.op=command(body.operation);
    record.key=key.id;
    options=await web.generateAuthenticationOptions({rpID:rp,timeout:80000,userVerification:'required',
      allowCredentials:[{id:key.id}]});
  }
  pending.set(options.challenge,record);
  return options;
}
async function finish(body,session,port){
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
    // Only the server-side operation stored at challenge issuance can be executed.
    const r=await bridge(port,AbortSignal.timeout(135000),p.op,p.op.group);
    if(r.status!==200)throw new FamilyError(409,'未确认更改。请刷新检查线路、等待超时或账号占用情况。');
  }
  return {success:true};
}
async function handle(req,res,authPort,port){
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
    for await(const chunk of req){bytes+=chunk.length;requireOk(bytes<=65536);chunks.push(chunk)}
    const body=JSON.parse(Buffer.concat(chunks).toString());
    requireOk(['pair','sign','finish'].includes(body.type));
    const result=body.type==='finish'?await finish(body,session,port):await begin(body,session);
    send(200,result);
  }catch(e){
    if(e instanceof FamilyError)return send(e.status,{error:e.message});
    send(403,{error:'验证未完成，请刷新后检查状态'});
  }
}
module.exports={handle,overview,health,congestion,groupPrefs,memberPrefsSummary};
