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
  // 不对称容量：family01 7 槽、family02 6 槽
  roster.family01.push({id:20,name:'user20'});
  roster.family02.push({id:21,name:'user21'});
  fs.writeFileSync(dir+'/family-roster',JSON.stringify(roster));
  cap2=6;
  const mismatch7=await (await fetch(u6+'usage',{headers:{Authorization:'Bearer admin'}})).json();
  assert.equal(mismatch7.groups[0].offline,true);
  assert.equal(mismatch7.groups[1].capacity,6);
  cap1=7;
  const ok7=await (await fetch(u6+'usage',{headers:{Authorization:'Bearer admin'}})).json();
  assert.equal(ok7.groups[0].capacity,7);
  assert.equal(ok7.groups[0].waiting.length,7);
  assert.equal(ok7.groups[1].capacity,6);
  assert.equal((await post6({type:'sign',operation:{group:'family01',slot:7,version:1,paused:true,action:'resume'}})).status,200);
  assert.equal((await post6({type:'sign',operation:{group:'family02',slot:7,version:1,paused:true,action:'resume'}})).status,403);
});

test('多组 FAMILY_PANEL_SOCKETS 三组设备签发、容错与槽位上限校验',async t=>{
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'device-multi-'));
  const prev={STATE_DIRECTORY:process.env.STATE_DIRECTORY,CREDENTIALS_DIRECTORY:process.env.CREDENTIALS_DIRECTORY,
    FAMILY_PANEL_SOCKET:process.env.FAMILY_PANEL_SOCKET,FAMILY_PANEL_SOCKETS:process.env.FAMILY_PANEL_SOCKETS};
  process.env.STATE_DIRECTORY=process.env.CREDENTIALS_DIRECTORY=dir;
  delete process.env.FAMILY_PANEL_SOCKET;
  t.after(()=>{
    for(const [k,v] of Object.entries(prev)){
      if(v===undefined)delete process.env[k];
      else process.env[k]=v;
    }
    fs.rmSync(dir,{recursive:true,force:true});
  });

  const makeSock=tag=>process.platform==='win32'?'\\\\.\\pipe\\'+tag+'-'+crypto.randomUUID():dir+'/'+tag+'.sock';
  const sock2=makeSock('dev02'),sock3=makeSock('dev03');
  process.env.FAMILY_PANEL_SOCKETS=`family03=${sock3},family02=${sock2}`;

  const list=(start,n)=>Array.from({length:n},(_,i)=>({id:start+i,name:'u'+(start+i)}));
  fs.writeFileSync(dir+'/family-roster',JSON.stringify({family01:list(2,6),family02:list(10,6),family03:list(20,5)}));
  fs.writeFileSync(dir+'/family-control','c1');
  fs.writeFileSync(dir+'/family-control-02','c2');
  fs.writeFileSync(dir+'/family-control-03','c3');

  const code=crypto.randomUUID();
  fs.writeFileSync(dir+'/permit.json',JSON.stringify({hash:hash(code).toString('hex'),until:Date.now()+60000}));
  const auth=await listen(t,(req,res)=>{
    const data=req.url.endsWith('sessions')?[{current:true}]:{id:1,role:100,status:1};
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({success:true,data}));
  });

  const hits=[];
  const mk=(label,cap,expectKey)=>async(req,res)=>{
    assert.equal(req.headers['x-family-control'],expectKey);
    if(req.method==='POST'){
      let raw='';for await(const chunk of req)raw+=chunk;
      hits.push([label,req.url,JSON.parse(raw)]);
    }
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({accounts:[],lines:[],capacity:cap,allow_shared:false}));
  };
  const b1=await listen(t,mk('family01',6,'c1'));
  const s2=http.createServer(mk('family02',6,'c2'));
  const s3=http.createServer(mk('family03',5,'c3'));
  await new Promise(resolve=>s2.listen(sock2,resolve));
  await new Promise(resolve=>s3.listen(sock3,resolve));
  t.after(()=>{s2.close();s2.closeAllConnections();s3.close();s3.closeAllConnections()});

  const view=usage.handler(auth,b1,'chan1');
  const port=await listen(t,(req,res)=>req.method==='GET'?view(req,res):device.handle(req,res,auth,b1));
  const url='http://127.0.0.1:'+port+'/family/api/';
  const post=body=>fetch(url+'device',{method:'POST',headers:{Origin:origin,Authorization:'Bearer admin','Content-Type':'application/json'},body:JSON.stringify(body)});
  const overview=async()=>(await fetch(url+'usage',{headers:{Authorization:'Bearer admin'}})).json();

  const ov=await overview();
  assert.deepEqual(ov.groups.map(g=>[g.group,g.capacity]),[['family01',6],['family02',6],['family03',5]]);

  const {privateKey,publicKey}=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const pub=publicKey.export({format:'jwk'});
  const cose=isoCBOR.encode(new Map([[1,2],[3,-7],[-1,1],[-2,Buffer.from(pub.x,'base64url')],[-3,Buffer.from(pub.y,'base64url')]]));
  const raw=crypto.randomBytes(32),id=encode(raw);
  let counter=0;
  async function response(start,flags){
    const {challenge}=await (await post(start)).json();
    assert.ok(challenge);
    const create=start.type==='pair';
    const client=Buffer.from(JSON.stringify({origin,type:create?'webauthn.create':'webauthn.get',challenge,crossOrigin:false}));
    const data=Buffer.concat([hash(rp),Buffer.from([flags,0,0,0,create?0:++counter])]);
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
  assert.equal((await post(await response({type:'pair',code},69))).status,200);

  // slot 6 允许 family01/family02，拒绝 family03；未配置组 family04 被拒
  assert.equal((await post({type:'sign',operation:{group:'family01',slot:6,version:1,paused:false,action:'pause'}})).status,200);
  assert.equal((await post({type:'sign',operation:{group:'family02',slot:6,version:1,paused:false,action:'pause'}})).status,200);
  assert.equal((await post({type:'sign',operation:{group:'family03',slot:6,version:1,paused:false,action:'pause'}})).status,403);
  assert.equal((await post({type:'sign',operation:{group:'family04',slot:1,version:1,paused:false,action:'pause'}})).status,403);

  // finish 篡改 group 仍必须路由到签发时的 family03
  const op={group:'family03',slot:5,version:3,paused:false,action:'pause'};
  const signed=await response({type:'sign',operation:op},5);
  assert.equal((await post({...signed,operation:{...op,group:'family01'}})).status,200);
  assert.deepEqual(hits,[['family03','/api/family/control/5',{version:3,paused:false,action:'pause',account:'',shared:false}]]);

  // 非法 FAMILY_PANEL_SOCKETS 被拒绝 (403)
  process.env.FAMILY_PANEL_SOCKETS='invalid';
  assert.equal((await post({type:'sign',operation:op})).status,403);
});

test('extended WebAuthn operations: initial_bind, unbind, account actions, import cap, and error passthrough',async t=>{
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'device-ext-'));
  const socket=process.platform==='win32'?'\\\\.\\pipe\\fgext-'+crypto.randomUUID():dir+'/second.sock';
  process.env.STATE_DIRECTORY=process.env.CREDENTIALS_DIRECTORY=dir;
  process.env.FAMILY_PANEL_SOCKET=socket;
  t.after(()=>{
    delete process.env.FAMILY_PANEL_SOCKET;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const roster={
    family01:Array.from({length:5},(_,i)=>({id:2+i,name:'u'+(2+i)})),
    family02:Array.from({length:5},(_,i)=>({id:7+i,name:'u'+(7+i)})),
  };
  fs.writeFileSync(dir+'/family-roster',JSON.stringify(roster));
  fs.writeFileSync(dir+'/family-control','ctrl1');
  fs.writeFileSync(dir+'/family-control-02','ctrl2');

  const {privateKey,publicKey}=crypto.generateKeyPairSync('ec',{namedCurve:'prime256v1'});
  const pub=publicKey.export({format:'jwk'});
  const cose=isoCBOR.encode(new Map([[1,2],[3,-7],[-1,1],[-2,Buffer.from(pub.x,'base64url')],[-3,Buffer.from(pub.y,'base64url')]]));
  const raw=crypto.randomBytes(32),id=encode(raw);
  const code=crypto.randomUUID();
  fs.writeFileSync(dir+'/permit.json',JSON.stringify({hash:hash(code).toString('hex'),until:Date.now()+60000}));

  const auth=await listen(t,(req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({
      success:true,
      data:req.url.endsWith('sessions')?[{current:true}]:{id:1,role:100,status:1,group:'default'},
    }));
  });

  const sent=[];
  let replyStatus=200;
  let replyBody={ok:true,cookie_count:4,cookies:'SECRET_COOKIE',api_key:'SECRET_KEY',token:'SECRET_TOKEN',email_masked:'a***@example.test'};
  const makeBack=label=>async(req,res)=>{
    let buf='';for await(const chunk of req)buf+=chunk;
    if(req.method==='POST')sent.push([label,req.url,JSON.parse(buf)]);
    res.writeHead(replyStatus,{'Content-Type':'application/json'});
    if(req.method==='GET'){
      return res.end(JSON.stringify({
        profile:'production',
        active_models:['gemini-4-neon','bad model!'],
        accounts:[{
          id:'0123456789abcdef',tier:'Pro',ready:true,enabled:true,health:{state:'ok',cooldowns:{}},
          email_masked:'a***@example.test',notes:'main\nnote',last_used:'2026-12-26T08:00:00Z',auth_user:'0',
        }],
        lines:[],capacity:5,allow_shared:false,
      }));
    }
    res.end(JSON.stringify(replyBody));
  };
  const b1=await listen(t,makeBack('fg1'));
  const s2=http.createServer(makeBack('fg2'));
  await new Promise(resolve=>s2.listen(socket,resolve));
  t.after(()=>s2.close());

  const port=await listen(t,(req,res)=>device.handle(req,res,auth,b1));
  const url='http://127.0.0.1:'+port+'/family/api/device';
  const post=body=>fetch(url,{method:'POST',headers:{Origin:origin,Authorization:'Bearer admin','Content-Type':'application/json'},body:JSON.stringify(body)});
  let counter=0;
  async function signAndFinish(start){
    const r0=await post(start);
    assert.equal(r0.status,200,'begin failed for '+JSON.stringify(start.operation?.action));
    const {challenge}=await r0.json();
    const create=start.type==='pair';
    const flags=create?69:5;
    const countBuf=Buffer.alloc(4);countBuf.writeUInt32BE(create?0:++counter);
    const data=Buffer.concat([hash(rp),Buffer.from([flags]),countBuf]);
    const client=Buffer.from(JSON.stringify({origin,type:create?'webauthn.create':'webauthn.get',challenge,crossOrigin:false}));
    const fields={clientDataJSON:encode(client)};
    if(create){
      const authData=Buffer.concat([data,Buffer.alloc(17),Buffer.from([32]),raw,cose]);
      fields.attestationObject=encode(isoCBOR.encode(new Map([['fmt','none'],['attStmt',new Map()],['authData',authData]])));
    }else{
      fields.authenticatorData=encode(data);
      fields.signature=encode(crypto.sign('sha256',Buffer.concat([data,hash(client)]),privateKey));
    }
    return post({type:'finish',challenge,response:{type:'public-key',id,rawId:id,clientExtensionResults:{},response:fields}});
  }

  // Pair device
  assert.equal((await signAndFinish({type:'pair',code})).status,200);

  // overview() forwards sanitized extra fields
  const ov=await device.overview(b1,AbortSignal.timeout(2000),'family01',5);
  assert.equal(ov.profile,'production');
  assert.deepEqual(ov.active_models,['gemini-4-neon']);
  assert.equal(ov.accounts[0].email_masked,'a***@example.test');
  assert.equal(ov.accounts[0].notes,'mainnote');
  assert.equal(ov.accounts[0].last_used,'2026-12-26T08:00:00Z');
  assert.equal(ov.accounts[0].auth_user,'0');

  // initial_bind rejects admin ID 1, roster mismatch, shared=true; accepts matching roster member
  const acc='0123456789abcdef';
  assert.equal((await post({type:'sign',operation:{group:'family01',slot:1,version:0,paused:true,action:'initial_bind',account:acc,shared:false,member:1}})).status,403);
  assert.equal((await post({type:'sign',operation:{group:'family01',slot:1,version:0,paused:true,action:'initial_bind',account:acc,shared:false,member:3}})).status,403);
  assert.equal((await post({type:'sign',operation:{group:'family01',slot:1,version:0,paused:true,action:'initial_bind',account:acc,shared:true,member:2}})).status,403);
  assert.equal((await signAndFinish({type:'sign',operation:{group:'family01',slot:1,version:0,paused:false,action:'initial_bind',account:acc,shared:false,member:2}})).status,200);
  assert.deepEqual(sent.at(-1),['fg1','/api/family/control/1',{version:0,paused:false,action:'initial_bind',account:acc,shared:false,member:2}]);

  // unbind requires paused === true
  assert.equal((await post({type:'sign',operation:{group:'family01',slot:1,version:2,paused:false,action:'unbind',account:'',shared:false}})).status,403);
  assert.equal((await signAndFinish({type:'sign',operation:{group:'family01',slot:1,version:2,paused:true,action:'unbind',account:'',shared:false}})).status,200);
  assert.deepEqual(sent.at(-1),['fg1','/api/family/control/1',{version:2,paused:true,action:'unbind',account:'',shared:false}]);

  // All 6 account actions route to /api/family/control/accounts/{acc}/action with exact payloads
  const cases=[
    [{group:'family02',action:'account_toggle',account:acc,enabled:false,force:true},{action:'toggle',enabled:false,force:true}],
    [{group:'family02',action:'account_tier',account:acc,tier:'Ultra',auto:false},{action:'tier',tier:'Ultra',auto:false}],
    [{group:'family02',action:'account_notes',account:acc,notes:'primary slot'},{action:'notes',notes:'primary slot'}],
    [{group:'family02',action:'account_clear_cooldown',account:acc,clear_expired:true},{action:'clear_cooldown',clear_expired:true}],
    [{group:'family02',action:'account_rotate',account:acc},{action:'rotate'}],
    [{group:'family02',action:'account_delete',account:acc},{action:'delete'}],
  ];
  for(const [op,expectedBody] of cases){
    const r=await signAndFinish({type:'sign',operation:op});
    assert.equal(r.status,200);
    assert.deepEqual(sent.at(-1),['fg2','/api/family/control/accounts/'+acc+'/action',expectedBody]);
  }

  // Non-import body > 64KB rejected
  assert.equal((await post({type:'sign',operation:{group:'family01',action:'account_notes',account:acc,notes:'x'.repeat(70000)}})).status,403);

  // account_import > 64KB allowed, secret fields stripped from result (cookie_count preserved)
  const bigCookies='demo='+'a'.repeat(70000);
  const impRes=await signAndFinish({type:'sign',operation:{group:'family01',action:'account_import',cookies:bigCookies,notes:'batch',tier:'Pro',auth_user:'0'}});
  assert.equal(impRes.status,200);
  const impJson=await impRes.json();
  assert.equal(impJson.success,true);
  assert.equal(impJson.result.cookie_count,4);
  assert.equal(impJson.result.email_masked,'a***@example.test');
  const impText=JSON.stringify(impJson);
  assert.ok(!impText.includes('SECRET_COOKIE'));
  assert.ok(!impText.includes('SECRET_KEY'));
  assert.ok(!impText.includes('SECRET_TOKEN'));
  assert.equal(sent.at(-1)[1],'/api/family/control/accounts/import');
  assert.equal(sent.at(-1)[2].tier,'Pro');

  // Pending account_import capped at 4 (5th returns 429) and freed on finish
  const heldChallenges=[];
  for(let i=0;i<4;i++){
    const r=await post({type:'sign',operation:{group:'family01',action:'account_import',cookies:'demo=pending'+i}});
    assert.equal(r.status,200);
    heldChallenges.push((await r.json()).challenge);
  }
  assert.equal((await post({type:'sign',operation:{group:'family01',action:'account_import',cookies:'demo=overflow'}})).status,429);
  // Finish 1st pending import to free a slot
  const ch0=heldChallenges[0];
  const countBuf=Buffer.alloc(4);countBuf.writeUInt32BE(++counter);
  const data0=Buffer.concat([hash(rp),Buffer.from([5]),countBuf]);
  const client0=Buffer.from(JSON.stringify({origin,type:'webauthn.get',challenge:ch0,crossOrigin:false}));
  const f0=await post({type:'finish',challenge:ch0,response:{type:'public-key',id,rawId:id,clientExtensionResults:{},response:{
    clientDataJSON:encode(client0),authenticatorData:encode(data0),
    signature:encode(crypto.sign('sha256',Buffer.concat([data0,hash(client0)]),privateKey)),
  }}});
  assert.equal(f0.status,200);
  // Now another pending import succeeds
  assert.equal((await post({type:'sign',operation:{group:'family01',action:'account_import',cookies:'demo=freed'}})).status,200);

  // Detailed error passthrough on finish (400/403/409/504 -> exact detail; 500 -> generic 409)
  for(const [st,detail,expectedSt,expectedMsg] of [
    [400,'无效参数明细',400,'无效参数明细'],
    [403,'禁止绑定管理员账号',403,'禁止绑定管理员账号'],
    [409,'账号仍被槽位占用',409,'账号仍被槽位占用'],
    [504,'探测超时请稍后重试',504,'探测超时请稍后重试'],
    [500,'SECRET_INTERNAL_TRACE',409,'未确认更改'],
  ]){
    replyStatus=st;
    replyBody={detail};
    const r=await signAndFinish({type:'sign',operation:{group:'family01',action:'account_delete',account:acc}});
    assert.equal(r.status,expectedSt);
    const body=await r.json();
    assert.ok(body.error.includes(expectedMsg),'expected '+expectedMsg+' in '+body.error);
    assert.ok(!body.error.includes('SECRET_INTERNAL_TRACE'));
  }
});
