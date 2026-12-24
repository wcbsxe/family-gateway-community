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

