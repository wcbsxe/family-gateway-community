'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const zlib=require('node:zlib');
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
    else if(kind==='late'){
      assert.equal(JSON.parse(body).error.message,'length');
    }else{
      const frames=body.split('\n').filter(l=>l.startsWith('data: ')&&l!=='data: [DONE]').map(l=>JSON.parse(l.slice(6)));
      assert.equal(frames.length,2);
      assert.deepEqual(frames[0],{error:{message:'length',type:'gateway_error',code:502}});
      assert.equal(frames[1].object,'chat.completion.chunk');
      assert.match(frames[1].choices[0].delta.content,/网关提示 502/);
      assert.match(frames[1].choices[0].delta.content,/length/);
      assert.ok(body.endsWith('data: [DONE]\n\n'));
    }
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

  // 4. stream-error: trailing data suppressed, no keep-alive after error, dual fallback chunk appended
  assert.equal(streamErr.includes('trailing'),false,'trailing data should be dropped');
  assert.equal(streamErr.includes(': keep-alive'),false,'keep-alive must stop after stream error');
  const errFrames=streamErr.split('\n').filter(l=>l.startsWith('data: ')&&l!=='data: [DONE]').map(l=>JSON.parse(l.slice(6)));
  assert.equal(errFrames.length,2);
  assert.deepEqual(errFrames[0],{error:{message:'boom'}});
  assert.equal(errFrames[1].object,'chat.completion.chunk');
  assert.match(errFrames[1].choices[0].delta.content,/网关提示/);
  assert.match(errFrames[1].choices[0].delta.content,/boom/);
  assert.ok(streamErr.endsWith('data: [DONE]\n\n'));

  // 5. pre-and-mid: keep-alive emitted both before headers and after first SSE event
  const paMarker='data: {"a":1}\n\n';
  const paIdx=preAndMid.indexOf(paMarker);
  assert.ok(paIdx>0,'expected payload after pre-header keep-alive: '+JSON.stringify(preAndMid));
  assert.ok(preAndMid.slice(0,paIdx).includes(': keep-alive\n\n'),'missing pre-header keep-alive');
  assert.ok(preAndMid.slice(paIdx+paMarker.length).includes(': keep-alive\n\n'),'missing mid-stream keep-alive');
  assert.ok(preAndMid.endsWith('data: [DONE]\n\n'),'missing DONE trailer');
});

test('空 SSE 流自动补发中文提示，正常正文/思考/工具调用不受影响', {timeout:15000},async t=>{
  const origin=http.createServer((req,res)=>{
    req.resume();
    const kind=req.headers['x-case'];
    const sseHeaders={'Content-Type':'text/event-stream; charset=utf-8'};
    if(kind==='fast'){
      res.writeHead(401,{'Content-Type':'application/json'});
      return res.end('{"error":{"message":"unauth"}}');
    }
    res.writeHead(200,sseHeaders);
    if(kind==='unicode-error'||kind==='unicode-eof'){
      const bytes=Buffer.from('data: {"error":{"message":"上游拥挤","code":503}}');
      const split=bytes.indexOf('上')+1;
      res.write(bytes.subarray(0,split));
      return res.end(Buffer.concat([bytes.subarray(split),Buffer.from(kind==='unicode-eof'?'':'\n\n')]));
    }
    if(kind==='bare-done')return res.end('data: [DONE]\n\n');
    if(kind==='empty-delta')return res.end(
      'data: {"id":"1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n'+
      'data: {"id":"1","object":"chat.completion.chunk","choices":[]}\n\n'+
      'data: [DONE]\n\n'
    );
    if(kind==='empty-eof')return res.end('');
    if(kind==='content-ok')return res.end(
      'data: {"id":"2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"hi"}}]}\n\n'+
      'data: [DONE]\n\n'
    );
    if(kind==='thinking-ok')return res.end(
      'data: {"id":"3","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"reasoning_content":"hmm"}}]}\n\n'+
      'data: [DONE]\n\n'
    );
    if(kind==='tool-ok')return res.end(
      'data: {"id":"4","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"t1"}]}}]}\n\n'+
      'data: [DONE]\n\n'
    );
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
  const send=async kind=>{
    const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-case':kind},
      body:JSON.stringify({stream:true})});
    assert.equal(res.status,200);
    return res.text();
  };
  for(const kind of ['unicode-error','unicode-eof']){
    const body=await send(kind);
    const events=body.trim().split(/\r?\n\r?\n/);
    assert.equal(events.length,3);
    assert.equal(JSON.parse(events[0].slice(6)).error.message,'上游拥挤');
    assert.match(JSON.parse(events[1].slice(6)).choices[0].delta.content,/网关提示 503.*上游拥挤/);
    assert.equal(events[2],'data: [DONE]');
  }
  for(const kind of ['bare-done','empty-delta','empty-eof']){
    const body=await send(kind);
    assert.match(body,/网关提示 504/,kind+' missing fallback notice: '+JSON.stringify(body));
    assert.ok(body.endsWith('data: [DONE]\n\n'),kind+' missing DONE trailer');
  }
  for(const kind of ['content-ok','thinking-ok','tool-ok']){
    const body=await send(kind);
    assert.equal(body.includes('网关提示'),false,kind+' should not emit fallback notice: '+JSON.stringify(body));
    assert.ok(body.endsWith('data: [DONE]\n\n'),kind+' missing DONE trailer');
  }
});

test('流式中文错误帧不乱码，末帧无换行仍正确识别为原错误而非 504', {timeout:15000},async t=>{
  const origin=http.createServer((req,res)=>{
    req.resume();
    const kind=req.headers['x-case'];
    const sseHeaders={'Content-Type':'text/event-stream; charset=utf-8'};
    if(kind==='fast'){
      res.writeHead(401,{'Content-Type':'application/json'});
      return res.end('{"error":{"message":"unauth"}}');
    }
    res.writeHead(200,sseHeaders);
    if(kind==='unicode-error'){
      res.write('data: {"error":{"code":503,"message":"上游繁忙，请稍后再试"}}\n');
      return setTimeout(()=>res.end('data: {"trailing":true}\n\n'),50);
    }
    if(kind==='unicode-eof'){
      return res.end('data: {"error":{"code":503,"message":"模型过载，请重试"}}');
    }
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
  const send=async kind=>{
    const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-case':kind},
      body:JSON.stringify({stream:true})});
    assert.equal(res.status,200);
    return res.text();
  };
  const uErr=await send('unicode-error');
  assert.equal(uErr.includes('trailing'),false);
  const uErrFrames=uErr.split('\n').filter(l=>l.startsWith('data: ')&&l!=='data: [DONE]').map(l=>JSON.parse(l.slice(6)));
  assert.equal(uErrFrames.length,2);
  assert.match(uErrFrames[1].choices[0].delta.content,/网关提示 503/);
  assert.match(uErrFrames[1].choices[0].delta.content,/上游繁忙，请稍后再试/);
  assert.ok(uErr.endsWith('data: [DONE]\n\n'));

  const uEof=await send('unicode-eof');
  assert.equal(uEof.includes('网关提示 504'),false,'trailing error without newline must not become 504: '+JSON.stringify(uEof));
  const uEofFrames=uEof.split('\n').filter(l=>l.startsWith('data: ')&&l!=='data: [DONE]').map(l=>JSON.parse(l.slice(6)));
  assert.equal(uEofFrames.length,2);
  assert.match(uEofFrames[1].choices[0].delta.content,/网关提示 503/);
  assert.match(uEofFrames[1].choices[0].delta.content,/模型过载，请重试/);
  assert.ok(uEof.endsWith('data: [DONE]\n\n'));
});

test('首拍保活 FAMILY_FIRST_KEEPALIVE_MS=100 与后续间距 FAMILY_KEEPALIVE_MS=400 生效，快 401 不受影响', {timeout:15000},async t=>{
  const origin=http.createServer((req,res)=>{
    req.resume();
    const kind=req.headers['x-case'];
    if(kind==='fast'){
      res.writeHead(401,{'Content-Type':'application/json'});
      return res.end('{"error":{"message":"unauth"}}');
    }
    const stream=kind==='sse';
    setTimeout(()=>{
      res.writeHead(200,{'Content-Type':stream?'text/event-stream':'application/json'});
      res.end(stream?'data: {"ok":true}\n\ndata: [DONE]\n\n':'{"ok":true}');
    },680);
  });
  const dest=await listen(origin);
  t.after(()=>origin.close());
  const probe=http.createServer(),port=await listen(probe);
  await new Promise(resolve=>probe.close(resolve));
  const child=spawn(process.execPath,[require.resolve('../router.js')],{
    env:{...process.env,PORT:String(port),DEST:String(dest),FAMILY_PUBLIC_DOMAIN:'test.invalid',
      FAMILY_FIRST_KEEPALIVE_MS:'100',FAMILY_KEEPALIVE_MS:'400'}
  });
  t.after(()=>child.kill());
  const url='http://127.0.0.1:'+port+'/v1/chat/completions';
  for(let i=0;i<50;i++){
    try{await fetch(url,{method:'POST',headers:{'x-case':'fast'}});break}
    catch{await new Promise(resolve=>setTimeout(resolve,50))}
  }

  const fastRes=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-case':'fast'},
    body:JSON.stringify({stream:true})});
  assert.equal(fastRes.status,401);
  assert.equal(JSON.parse(await fastRes.text()).error.message,'unauth');

  const jsonPromise=fetch(url,{method:'POST',headers:{'Content-Type':'application/json','x-case':'json'},
    body:JSON.stringify({stream:false})}).then(async r=>({status:r.status,body:await r.text()}));

  const kaTimes=[];
  const start=Date.now();
  const sseBody=await new Promise((resolve,reject)=>{
    const req=http.request(url,{method:'POST',headers:{'Content-Type':'application/json','x-case':'sse'}},res=>{
      assert.equal(res.statusCode,200);
      let raw='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{
        raw+=chunk;
        const matches=raw.match(/: keep-alive\n\n/g);
        while(matches&&kaTimes.length<matches.length)kaTimes.push(Date.now()-start);
      });
      res.on('end',()=>resolve(raw));
      res.on('error',reject);
    });
    req.on('error',reject);
    req.end(JSON.stringify({stream:true}));
  });

  const jsonRes=await jsonPromise;
  assert.equal(jsonRes.status,200);
  assert.ok(jsonRes.body.startsWith(' \n'),'expected leading JSON keep-alive');
  assert.equal(JSON.parse(jsonRes.body).ok,true);

  assert.equal(kaTimes.length,2,'expected exactly 2 keep-alive beats (at ~100ms and ~500ms), got '+JSON.stringify(kaTimes));
  assert.ok(kaTimes[0]>=60&&kaTimes[0]<280,'first keep-alive expected around ~100ms, got '+kaTimes[0]+'ms');
  const gap=kaTimes[1]-kaTimes[0];
  assert.ok(gap>=260&&gap<600,'subsequent keep-alive gap expected around ~400ms, got '+gap+'ms (times='+JSON.stringify(kaTimes)+')');
  assert.ok(sseBody.startsWith(': keep-alive\n\n'));
  assert.ok(sseBody.endsWith('data: {"ok":true}\n\ndata: [DONE]\n\n'));
});

test('gzip/deflate 慢请求保活且原样透传，损坏 gzip 与未知编码不崩溃并透传上游响应', {timeout:15000},async t=>{
  const received=[];
  const origin=http.createServer((req,res)=>{
    const chunks=[];
    req.on('data',c=>chunks.push(c));
    req.once('end',()=>{
      const body=Buffer.concat(chunks);
      const kind=req.headers['x-case'];
      received.push({kind,encoding:req.headers['content-encoding']||'',body});
      if(kind==='fast'){
        res.writeHead(401,{'Content-Type':'application/json'});
        return res.end('{"error":{"message":"unauth"}}');
      }
      if(kind==='corrupt-gzip'){
        return setTimeout(()=>{
          res.writeHead(400,{'Content-Type':'application/json'});
          res.end('{"error":{"message":"bad gzip"}}');
        },180);
      }
      const stream=kind.endsWith('sse');
      setTimeout(()=>{
        res.writeHead(200,{'Content-Type':stream?'text/event-stream':'application/json'});
        res.end(stream?'data: {"ok":true}\n\ndata: [DONE]\n\n':'{"ok":true}');
      },220);
    });
  });
  const dest=await listen(origin);
  t.after(()=>origin.close());
  const probe=http.createServer(),port=await listen(probe);
  await new Promise(resolve=>probe.close(resolve));
  const child=spawn(process.execPath,[require.resolve('../router.js')],{
    env:{...process.env,PORT:String(port),DEST:String(dest),FAMILY_PUBLIC_DOMAIN:'test.invalid',
      FAMILY_FIRST_KEEPALIVE_MS:'80',FAMILY_KEEPALIVE_MS:'400'}
  });
  t.after(()=>child.kill());
  const url='http://127.0.0.1:'+port+'/v1/chat/completions';
  for(let i=0;i<50;i++){
    try{await fetch(url,{method:'POST',headers:{'x-case':'fast'}});break}
    catch{await new Promise(resolve=>setTimeout(resolve,50))}
  }

  const rawPost=(kind,payload,encoding)=>new Promise((resolve,reject)=>{
    const headers={'Content-Type':'application/json','x-case':kind,'Content-Length':String(payload.length)};
    if(encoding)headers['Content-Encoding']=encoding;
    const req=http.request(url,{method:'POST',headers},res=>{
      let text='';
      res.setEncoding('utf8');
      res.on('data',c=>{text+=c});
      res.on('end',()=>resolve({status:res.statusCode,body:text}));
      res.on('error',reject);
    });
    req.on('error',reject);
    req.end(payload);
  });

  const gzSseBuf=zlib.gzipSync(JSON.stringify({stream:true,model:'gz-sse-model'}));
  const gzJsonBuf=zlib.gzipSync(JSON.stringify({stream:false,model:'gz-json-model'}));
  const dfSseBuf=zlib.deflateSync(JSON.stringify({stream:true,model:'df-sse-model'}));
  const corruptBuf=Buffer.from('not-a-valid-gzip-payload');
  const brBuf=Buffer.from('fake-br-payload');

  const [gzSse,gzJson,dfSse,corrupt,brRes]=await Promise.all([
    rawPost('gzip-sse',gzSseBuf,'gzip'),
    rawPost('gzip-json',gzJsonBuf,'gzip'),
    rawPost('deflate-sse',dfSseBuf,'deflate'),
    rawPost('corrupt-gzip',corruptBuf,'gzip'),
    rawPost('unknown-br',brBuf,'br'),
  ]);

  assert.equal(gzSse.status,200);
  assert.ok(gzSse.body.startsWith(': keep-alive\n\n'),'gzip SSE missing pre-header keep-alive: '+JSON.stringify(gzSse.body));
  assert.ok(gzSse.body.endsWith('data: {"ok":true}\n\ndata: [DONE]\n\n'));

  assert.equal(gzJson.status,200);
  assert.ok(gzJson.body.startsWith(' \n'),'gzip JSON missing pre-header keep-alive: '+JSON.stringify(gzJson.body));
  assert.equal(JSON.parse(gzJson.body).ok,true);

  assert.equal(dfSse.status,200);
  assert.ok(dfSse.body.startsWith(': keep-alive\n\n'),'deflate SSE missing pre-header keep-alive: '+JSON.stringify(dfSse.body));
  assert.ok(dfSse.body.endsWith('data: {"ok":true}\n\ndata: [DONE]\n\n'));

  assert.equal(corrupt.status,400,'corrupt gzip must preserve upstream 400');
  assert.equal(JSON.parse(corrupt.body).error.message,'bad gzip');

  assert.equal(brRes.status,200);
  assert.equal(brRes.body,'{"ok":true}','unknown encoding must skip keep-alive');

  const byKind=new Map(received.map(r=>[r.kind,r]));
  assert.equal(byKind.get('gzip-sse').encoding,'gzip');
  assert.deepEqual(byKind.get('gzip-sse').body,gzSseBuf);
  assert.equal(byKind.get('gzip-json').encoding,'gzip');
  assert.deepEqual(byKind.get('gzip-json').body,gzJsonBuf);
  assert.equal(byKind.get('deflate-sse').encoding,'deflate');
  assert.deepEqual(byKind.get('deflate-sse').body,dfSseBuf);
  assert.equal(byKind.get('corrupt-gzip').encoding,'gzip');
  assert.deepEqual(byKind.get('corrupt-gzip').body,corruptBuf);
  assert.equal(byKind.get('unknown-br').encoding,'br');
  assert.deepEqual(byKind.get('unknown-br').body,brBuf);

  const afterRes=await rawPost('after-corrupt-json',Buffer.from(JSON.stringify({stream:false})));
  assert.equal(afterRes.status,200);
  assert.ok(afterRes.body.startsWith(' \n'));
  assert.equal(JSON.parse(afterRes.body).ok,true);
});

