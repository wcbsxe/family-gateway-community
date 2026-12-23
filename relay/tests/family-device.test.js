'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),http=require('node:http'),crypto=require('node:crypto');
process.env.FAMILY_PUBLIC_DOMAIN='family.example.org';
process.env.FAMILY_PROFILE='production';
const device=require('../family-device/index.js');
const usage=require('../family-usage');
test('健康信息仅返回已知状态及有效模型冷却时间',()=>{
  const until=Date.now()+100000;
  assert.deepEqual(device.health({state:'pending',secret:'private',cooldowns:{
    'gemini-4-neon':until,'gemini-4-carbon':123,extra:until
  }}),{state:'pending',cooldowns:{'gemini-4-neon':until}});
  assert.deepEqual(device.health({state:'bad'}),{state:'unknown',cooldowns:{}});
});
const {isoCBOR}=require('../family-device/node_modules/@simplewebauthn/server/script/helpers');
const rp='family.example.org',origin='https://'+rp;
const hash=b=>crypto.createHash('sha256').update(b).digest();
const encode=b=>Buffer.from(b).toString('base64url');
async function listen(t,fn){
  const s=http.createServer(fn);
  await new Promise(done=>s.listen(0,'127.0.0.1',done));
  t.after(()=>s.close());
  return s.address().port;
}
test('admin control requires paired user verification for every operation',async t=>{
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'device-test-'));
  process.env.STATE_DIRECTORY=process.env.CREDENTIALS_DIRECTORY=dir;
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(dir+'/family-control','control');
  const code=crypto.randomUUID();
  fs.writeFileSync(dir+'/permit.json',JSON.stringify({hash:hash(code).toString('hex'),until:Date.now()+60000}));
  const auth=await listen(t,(req,res)=>{
    const token=req.headers.authorization;
    const data=req.url.endsWith('sessions')?[{current:true}]:
      {id:token==='Bearer other'?2:1,role:token==='Bearer low'?1:100,status:1};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({success:true,data}));
  });
  const sent=[];
  const back=await listen(t,async(req,res)=>{
    assert.equal(req.headers['x-family-control'],'control');
    if(req.method==='POST'){
      let raw='';for await(const chunk of req)raw+=chunk;
      sent.push([req.url,JSON.parse(raw)]);
    }
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({accounts:[],lines:[],capacity:5,allow_shared:false}));
  });
  const view=usage.handler(auth,back,'channel');
  const port=await listen(t,(req,res)=>req.method==='GET'?view(req,res):device.handle(req,res,auth,back));
  const url='http://127.0.0.1:'+port+'/family/api/';
  const post=(body,token='admin',site=origin)=>fetch(url+'device',{method:'POST',headers:{Origin:site,Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body)});
  const overview=async()=> (await fetch(url+'usage',{headers:{Authorization:'Bearer admin'}})).json();
  assert.equal((await overview()).paired,false);
  const pair={type:'pair',code};
  for(const token of ['other','low'])assert.equal((await post(pair,token)).status,403);
  assert.equal((await post(pair,'admin','https://example.org')).status,403);
  assert.equal((await post({...pair,code:'invalid'})).status,403);
  const {privateKey,publicKey}=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const pub=publicKey.export({format:'jwk'});
  const cose=isoCBOR.encode(new Map([[1,2],[3,-7],[-1,1],[-2,Buffer.from(pub.x,'base64url')],[-3,Buffer.from(pub.y,'base64url')]]));
  const raw=crypto.randomBytes(32),id=encode(raw);
  async function response(start,flags){
    const {challenge}=await (await post(start)).json();
    assert.ok(challenge);
    const create=start.type==='pair';
    const client=Buffer.from(JSON.stringify({origin,type:create?'webauthn.create':'webauthn.get',challenge,crossOrigin:false}));
    const data=Buffer.concat([hash(rp),Buffer.from([flags,0,0,0,create?0:start.operation.group?2:1])]);
    const fields={clientDataJSON:encode(client)};
    if(create){
      const authData=Buffer.concat([data,Buffer.alloc(17),Buffer.from([32]),raw,cose]);
      fields.attestationObject=encode(isoCBOR.encode(new Map([['fmt','none'],['attStmt',new Map()],['authData',authData]])));
    }else{
      fields.authenticatorData=encode(data);
      fields.signature=encode(crypto.sign('sha256',Buffer.concat([data,hash(client)]),privateKey));
    }
    return {type:'finish',challenge,response:{type:'public-key',id,rawId:id,clientExtensionResults:{},response:fields}};
  }
  assert.equal((await post(await response(pair,77))).status,403);
  const registration=await response(pair,69);
  assert.equal((await post(registration)).status,200);
  assert.equal((await post(pair)).status,403);
  assert.equal((await overview()).paired,true);
  const sign={type:'sign',operation:{slot:5,version:7,paused:false,action:'pause'}};
  for(const op of [{slot:6},{slot:10},{action:'bind',account:'0123456789abcdef',shared:true}]){
    assert.equal((await post({...sign,operation:{...sign.operation,...op}})).status,403);
  }
  assert.equal((await post(await response(sign,1))).status,403);
  const bad=await response(sign,5);
  bad.response.response.signature='bogus';
  assert.equal((await post(bad)).status,403);
  const signed=await response(sign,5);
  assert.equal((await post(signed,'different')).status,403);
  assert.equal(sent.length,0);
  assert.equal((await post({...signed,operation:{slot:4,action:'resume'}})).status,200);
  assert.equal((await post(signed)).status,403);
  assert.deepEqual(sent,[['/api/family/control/5',{version:7,paused:false,action:'pause',account:'',shared:false}]]);
  const socket=process.platform==='win32'?'\\\\.\\pipe\\fg-'+crypto.randomUUID():dir+'/second.sock';
  process.env.FAMILY_PANEL_SOCKET=socket;
  t.after(()=>{delete process.env.FAMILY_PANEL_SOCKET});
  const roster={};
  for(const [g,first] of [['family01',2],['family02',7]]){
    roster[g]=Array.from({length:5},(_,i)=>({id:first+i,name:'user'+(first+i)}));
  }
  fs.writeFileSync(dir+'/family-roster',JSON.stringify(roster));
  fs.writeFileSync(dir+'/family-control-02','second');
  const second=[];
  const server=http.createServer(async(req,res)=>{
    assert.equal(req.headers['x-family-control'],'second');
    if(req.method==='POST'){
      let raw='';for await(const chunk of req)raw+=chunk;
      second.push([req.url,JSON.parse(raw)]);
    }
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({accounts:[],lines:[],capacity:5,allow_shared:false}));
  });
  await new Promise(resolve=>server.listen(socket,resolve));
  t.after(()=>server.close());
  assert.deepEqual((await overview()).groups.map(g=>g.waiting[0].name),['user2','user7']);
  assert.equal((await post(sign)).status,403);
  const op={...sign.operation,group:'family02'};
  assert.equal((await post({type:'sign',operation:{...op,group:'default'}})).status,403);
  assert.equal((await post({type:'sign',operation:op},'other')).status,403);
  const signed2=await response({type:'sign',operation:op},5);
  assert.equal((await post({...signed2,operation:{...op,group:'family01'}})).status,200);
  assert.deepEqual(second,sent);
  assert.equal(sent.length,1);
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  const partial=await overview();
  assert.equal(partial.groups[0].waiting.length,5);
  assert.equal(partial.groups[1].offline,true);
  // 不对称容量：family01 6 槽、family02 5 槽
  roster.family01.push({id:12,name:'user12'});
  fs.writeFileSync(dir+'/family-roster',JSON.stringify(roster));
  let cap1=5,cap2=5;
  const b1=await listen(t,(req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({accounts:[],lines:[],capacity:cap1,allow_shared:false}));
  });
  const s2=http.createServer((req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({accounts:[],lines:[],capacity:cap2,allow_shared:false}));
  });
  const sock6=process.platform==='win32'?'\\\\.\\pipe\\fg6-'+crypto.randomUUID():dir+'/second6.sock';
  await new Promise(resolve=>s2.listen(sock6,resolve));
  t.after(()=>s2.close());
  process.env.FAMILY_PANEL_SOCKET=sock6;
  const view6=usage.handler(auth,b1,'channel');
  const p6=await listen(t,(req,res)=>req.method==='GET'?view6(req,res):device.handle(req,res,auth,b1));
  const u6='http://127.0.0.1:'+p6+'/family/api/';
  // family01 后端仍报 5 时必须判定配置不一致（offline）
  const mismatch=await (await fetch(u6+'usage',{headers:{Authorization:'Bearer admin'}})).json();
  assert.equal(mismatch.groups[0].offline,true);
  assert.equal(mismatch.groups[1].capacity,5);
  cap1=6;
  const ok6=await (await fetch(u6+'usage',{headers:{Authorization:'Bearer admin'}})).json();
  assert.equal(ok6.groups[0].capacity,6);
  assert.equal(ok6.groups[0].waiting.length,6);
  assert.equal(ok6.groups[1].capacity,5);
  const post6=(body)=>fetch(u6+'device',{method:'POST',headers:{Origin:origin,Authorization:'Bearer admin','Content-Type':'application/json'},body:JSON.stringify(body)});
  // family01 允许发起 slot 6 签名，family02 拒绝 slot 6
  assert.equal((await post6({type:'sign',operation:{group:'family01',slot:6,version:1,paused:true,action:'resume'}})).status,200);
  assert.equal((await post6({type:'sign',operation:{group:'family02',slot:6,version:1,paused:true,action:'resume'}})).status,403);
});
