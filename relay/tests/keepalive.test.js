'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const listen=async server=>{
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return server.address().port;
};
test('保活不改变快速错误，慢请求保留 JSON、SSE 和迟到的错误', {timeout:30000},async t=>{
  const origin=http.createServer((req,res)=>{
    req.resume();
    const kind=req.headers['x-case'];
    setTimeout(()=>{
      const stream=kind==='sse';
      res.writeHead(kind==='fast'?401:kind.startsWith('late')?502:200,
        {'Content-Type':stream?'text/event-stream':'application/json'});
      res.end(stream?'data: {"ok":true}\n\ndata: [DONE]\n\n':
        kind.startsWith('late')?'{"error":{"message":"length"}}':'{"ok":true}');
    },kind==='fast'?0:16200);
  });
  const dest=await listen(origin);
  t.after(()=>origin.close());
  const probe=http.createServer(),port=await listen(probe);
  await new Promise(resolve=>probe.close(resolve));
  const child=spawn(process.execPath,[require.resolve('../router.js')],{
    env:{...process.env,PORT:String(port),DEST:String(dest),FAMILY_PUBLIC_DOMAIN:'test.invalid'}
  });
  t.after(()=>child.kill());
  const url='http://127.0.0.1:'+port+'/v1/chat/completions';
  for(let i=0;i<50;i++){
    try{await fetch(url,{method:'POST',headers:{'x-case':'fast'}});break}
    catch{await new Promise(resolve=>setTimeout(resolve,50))}
  }
  await Promise.all(['fast','sse','json','late','late-sse'].map(async kind=>{
    const stream=kind.endsWith('sse');
    const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-case':kind},
      body:JSON.stringify({stream})});
    assert.equal(res.status,kind==='fast'?401:200);
    const body=await res.text();
    if(kind==='fast')return;
    assert.ok(body.startsWith(stream?': keep-alive\n\n':' \n'));
    if(kind==='sse')assert.ok(body.endsWith('data: {"ok":true}\n\ndata: [DONE]\n\n'));
    else if(kind==='json')assert.equal(JSON.parse(body).ok,true);
    else assert.equal(JSON.parse(stream?body.split('data: ')[1]:body).error.message,'length');
  }));
});

test('流中 SSE 静默保活不破坏半行/事件，出错后立即停发', {timeout:15000},async t=>{
  const origin=http.createServer((req,res)=>{
    req.resume();
    const kind=req.headers['x-case'];
    const sseHeaders={'Content-Type':'text/event-stream; charset=utf-8'};
    if(kind==='fast'){
      res.writeHead(401,{'Content-Type':'application/json'});
      return res.end('{"error":{"message":"unauth"}}');
    }
    if(kind==='mid-idle'){
      res.writeHead(200,sseHeaders);
      res.write('data: {"step":1}\n\n');
      setTimeout(()=>res.end('data: {"step":2}\n\ndata: [DONE]\n\n'),320);
      return;
    }
    if(kind==='split-line'){
      res.writeHead(200,sseHeaders);
      res.write('data: {"part":');
      setTimeout(()=>res.end('42}\n\ndata: [DONE]\n\n'),280);
      return;
    }
    if(kind==='event-mid'){
      res.writeHead(200,sseHeaders);
      res.write('data: {"mid":1}\n');
      setTimeout(()=>res.end('\ndata: [DONE]\n\n'),220);
      return;
    }
    if(kind==='stream-error'){
      res.writeHead(200,sseHeaders);
      res.write('data: {"error":{"message":"boom"}}\n');
      setTimeout(()=>res.end('data: {"trailing":true}\n\n'),220);
      return;
    }
    if(kind==='pre-and-mid'){
      setTimeout(()=>{
        res.writeHead(200,sseHeaders);
        res.write('data: {"a":1}\n\n');
        setTimeout(()=>res.end('data: [DONE]\n\n'),200);
      },200);
    }
  });
  const dest=await listen(origin);
  t.after(()=>origin.close());
  const probe=http.createServer(),port=await listen(probe);
  await new Promise(resolve=>probe.close(resolve));
  const child=spawn(process.execPath,[require.resolve('../router.js')],{
    env:{...process.env,PORT:String(port),DEST:String(dest),FAMILY_PUBLIC_DOMAIN:'test.invalid',FAMILY_KEEPALIVE_MS:'120'}
  });
  t.after(()=>child.kill());
  const url='http://127.0.0.1:'+port+'/v1/chat/completions';
  for(let i=0;i<50;i++){
    try{await fetch(url,{method:'POST',headers:{'x-case':'fast'}});break}
    catch{await new Promise(resolve=>setTimeout(resolve,50))}
  }
  const send=async kind=>{
    const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-case':kind},
      body:JSON.stringify({stream:true})});
    assert.equal(res.status,200);
    return res.text();
  };
  const [midIdle,splitLine,eventMid,streamErr,preAndMid]=await Promise.all([
    send('mid-idle'),send('split-line'),send('event-mid'),send('stream-error'),send('pre-and-mid')
  ]);

  // 1. mid-idle: keep-alive between step 1 and step 2, both JSON frames parse cleanly
  const i1=midIdle.indexOf('data: {"step":1}\n\n');
  const iKa=midIdle.indexOf(': keep-alive\n\n',i1);
  const i2=midIdle.indexOf('data: {"step":2}\n\n');
  assert.ok(i1>=0&&iKa>i1&&i2>iKa, 'expected keep-alive between step 1 and step 2: '+JSON.stringify(midIdle));
  assert.deepEqual(
    midIdle.split('\n').filter(l=>l.startsWith('data: ')&&l!=='data: [DONE]').map(l=>JSON.parse(l.slice(6))),
    [{step:1},{step:2}]
  );

  // 2. split-line: keep-alive must NOT be inserted inside an incomplete data: line
  assert.equal(splitLine.includes(': keep-alive'),false,'keep-alive injected into split line: '+JSON.stringify(splitLine));
  assert.deepEqual(JSON.parse(splitLine.split('\n').find(l=>l.startsWith('data: ')).slice(6)),{part:42});

  // 3. event-mid: single newline comment (not \n\n) inside an event block
  assert.match(eventMid,/^data: \{"mid":1\}\n(?:: keep-alive\n)+\ndata: \[DONE\]\n\n$/,'expected single-newline keep-alive comment(s) without extra blank line: '+JSON.stringify(eventMid));
  assert.deepEqual(JSON.parse(eventMid.split('\n').find(l=>l.startsWith('data: ')).slice(6)),{mid:1});

  // 4. stream-error: trailing data suppressed and no keep-alive after error frame
  assert.equal(streamErr.includes('trailing'),false,'trailing data should be dropped');
  assert.equal(streamErr.includes(': keep-alive'),false,'keep-alive must stop after stream error');
  assert.deepEqual(JSON.parse(streamErr.split('\n').find(l=>l.startsWith('data: ')).slice(6)),{error:{message:'boom'}});

  // 5. pre-and-mid: keep-alive emitted both before headers and after first SSE event
  const paMarker='data: {"a":1}\n\n';
  const paIdx=preAndMid.indexOf(paMarker);
  assert.ok(paIdx>0,'expected payload after pre-header keep-alive: '+JSON.stringify(preAndMid));
  assert.ok(preAndMid.slice(0,paIdx).includes(': keep-alive\n\n'),'missing pre-header keep-alive');
  assert.ok(preAndMid.slice(paIdx+paMarker.length).includes(': keep-alive\n\n'),'missing mid-stream keep-alive');
  assert.ok(preAndMid.endsWith('data: [DONE]\n\n'),'missing DONE trailer');
});

