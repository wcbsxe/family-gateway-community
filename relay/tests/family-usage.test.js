'use strict';
const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');
const {handler} = require('../family-usage');
const fs=require('node:fs');

test('双组按登录身份分流，拒绝组别错配和伪造身份',async t=>{
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'usage-'));
  const socket=process.platform==='win32'?'\\\\.\\pipe\\usage-'+crypto.randomUUID():dir+'/usage.sock';
  process.env.CREDENTIALS_DIRECTORY=dir;
  process.env.FAMILY_PANEL_SOCKET=socket;
  t.after(()=>{
    delete process.env.FAMILY_PANEL_SOCKET;
    delete process.env.CREDENTIALS_DIRECTORY;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const list=id=>Array.from({length:5},(_,i)=>({id:id+i,name:'member'+(id+i)}));
  fs.writeFileSync(dir+'/family-roster',JSON.stringify({family01:list(2),family02:list(7)}));
  fs.writeFileSync(dir+'/family-channel-02','two');
  const user={id:7,group:'family02',role:1,status:1};
  const auth=await listen(t,(req,res)=>{
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({success:true,data:req.url.endsWith('sessions')?[{current:true}]:user}));
  });
  const seen=[];
  const receive=target=>(req,res)=>{
    seen.push([target,req.headers['x-family-member'],req.headers['x-goog-api-key']]);
    res.writeHead(403);res.end();
  };
  const a=await listen(t,receive('a'));
  const b=http.createServer(receive('b'));
  await new Promise(resolve=>b.listen(socket,resolve));
  t.after(()=>b.close());
  const port=await listen(t,handler(auth,a,'one'));
  const call=(suffix='')=>fetch('http://127.0.0.1:'+port+'/family/api/usage'+suffix,
    {headers:{Authorization:'Bearer member','X-Family-Member':'6','X-Family-Group':'family01'}});
  assert.equal((await call('?group=family01')).status,400);
  assert.equal((await call()).status,403);
  user.group='family01';
  assert.equal((await call()).status,403);
  user.id=3;
  assert.equal((await call()).status,403);
  assert.deepEqual(seen,[['b','7','two'],['a','3','one']]);
});

async function listen(t,callback) {
  const server = http.createServer(callback);
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => {server.close(); server.closeAllConnections()});
  return server.address().port;
}

test('统计代理隔离身份、参数、返回字段及错误', async t => {
  const received = [];
  const auth = await listen(t,(req,res) => {
    const data = req.url.endsWith('/sessions') ? [{current:true}] : {id:4,status:1};
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({success:true,data}));
  });
  let status = 200;
  const usage = await listen(t,(req,res) => {
    received.push(req);
    const totals = {requests:2,not_sent:0,open_requests:0,interrupted:0,attempts:2,retries:0,
      continuations:0,reported:1,unknown:1,pending:0,input_tokens:7,output_tokens:5,
      partial:1,partial_tokens:325178,
      cached_tokens:2,thinking_tokens:1,total_tokens:12,tokens_complete:false,account:'private-value'};
    res.writeHead(status,{'content-type':'application/json',location:'/other'});
    const quota = {window:{start_ms:5,reset_ms:99,source:'pacific_midnight_estimate'},
      pools:{'gemini-4-neon':{personal:totals,incomplete:false,
        reference:{requests:50,tokens:15000000,source:'community',enforcement:'advisory'},
        estimated_remaining:{requests:48,tokens:99,account:'private-value'},
        daily_cooldown:{until_ms:75,scope:'pool',dimension:'request',source:'upstream_retry',reason:'private-value'}}}};
    for (const name of ['gemini-helium','gemini-4-carbon']) {
      quota.pools[name]={personal:totals,incomplete:false,reference:null,estimated_remaining:null,daily_cooldown:null};
    }
    res.end(JSON.stringify({binding:1,shared:true,start_ms:1,end_ms:10,totals,quota,
      health:{state:'expired',internal:'private-value'},
      models:[{model:'flash',...totals}],by_binding:[],secret:'private-value'}));
  });
  const port = await listen(t,handler(auth,usage,'internal'));
  const base = 'http://127.0.0.1:'+port+'/family/api/usage';
  const headers = {Authorization:'Bearer valid','X-Family-Member':'22','X-Goog-Api-Key':'fake',cookie:'secret'};
  assert.equal((await fetch(base)).status,401);
  assert.equal((await fetch(base,{method:'POST',headers})).status,405);
  for (const q of ['?member=2','?start_ms=1&start_ms=2','?start_ms=-1','?end_ms=0']) {
    assert.equal((await fetch(base+q,{headers})).status,400);
  }
  assert.equal(received.length,0);
  const r = await fetch(base+'?start_ms=1&end_ms=10',{headers});
  assert.equal(r.status,200);
  assert.match(r.headers.get('cache-control'),/no-store/);
  const body = await r.json();
  assert.equal(body.models[0].total_tokens,12);
  assert.deepEqual(body.health,{state:'expired',cooldowns:{}});
  assert.equal(body.totals.partial,1);
  assert.equal(body.quota.pools['gemini-helium'].estimated_remaining,null);
  assert.equal(body.quota.pools['gemini-4-carbon'].personal.total_tokens,12);
  assert.equal(body.quota.pools['gemini-4-neon'].personal.partial_tokens,325178);
  assert.equal(body.quota.pools['gemini-4-neon'].estimated_remaining.requests,48);
  assert.equal(body.quota.pools['gemini-4-neon'].daily_cooldown.until_ms,75);
  assert.ok(!JSON.stringify(body).includes('private-value'));
  assert.equal(received[0].url,'/api/family/me/usage?start_ms=1&end_ms=10');
  const sent = received[0].headers;
  assert.equal(sent['x-family-member'],'4');
  assert.equal(sent['x-goog-api-key'],'internal');
  assert.equal(sent.authorization,undefined);
  assert.equal(sent.cookie,undefined);
  for (status of [403,500,302,401]) {
    const result = await fetch(base,{headers});
    assert.equal(result.status,status===403 ? 403 : 503);
    assert.ok(!(await result.text()).includes('private-value'));
  }
  assert.equal(received.length,5);
});

test('双组不对称容量支持一号六人、二号五人',async t=>{
  const dir=fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'usage6-'));
  const socket=process.platform==='win32'?'\\\\.\\pipe\\usage6-'+crypto.randomUUID():dir+'/usage6.sock';
  process.env.CREDENTIALS_DIRECTORY=dir;
  process.env.FAMILY_PANEL_SOCKET=socket;
  t.after(()=>{
    delete process.env.FAMILY_PANEL_SOCKET;
    delete process.env.CREDENTIALS_DIRECTORY;
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const list=(id,n)=>Array.from({length:n},(_,i)=>({id:id+i,name:'m'+(id+i)}));
  fs.writeFileSync(dir+'/family-roster',JSON.stringify({family01:list(2,6),family02:list(8,5)}));
  fs.writeFileSync(dir+'/family-channel-02','two');
  const user={id:7,group:'family01',role:1,status:1};
  const auth=await listen(t,(req,res)=>{
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({success:true,data:req.url.endsWith('sessions')?[{current:true}]:user}));
  });
  const seen=[];
  const receive=target=>(req,res)=>{
    seen.push([target,req.headers['x-family-member']]);
    res.writeHead(403);res.end();
  };
  const a=await listen(t,receive('a'));
  const b=http.createServer(receive('b'));
  await new Promise(resolve=>b.listen(socket,resolve));
  t.after(()=>b.close());
  const port=await listen(t,handler(auth,a,'one'));
  const res=await fetch('http://127.0.0.1:'+port+'/family/api/usage',{headers:{Authorization:'Bearer member'}});
  assert.equal(res.status,403);
  assert.deepEqual(seen,[['a','7']]);
});

test('默认关闭，凭据缺失时单独返回 503', async t => {
  const {configure} = require('../family-usage');
  const saved = {...process.env};
  try {
    delete process.env.FAMILY_USAGE_PORT;
    const off = await listen(t,configure(1));
    process.env.FAMILY_USAGE_PORT = '18812';
    delete process.env.CREDENTIALS_DIRECTORY;
    const broken = await listen(t,configure(1));
    for (const [port,status] of [[off,404],[broken,503]]) {
      const response = await fetch('http://127.0.0.1:'+port+'/family/api/usage');
      assert.equal(response.status,status);
    }
  } finally {
    for (const name of ['FAMILY_USAGE_PORT','CREDENTIALS_DIRECTORY']) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});
