'use strict';
const http=require('node:http');
const fs=require('node:fs');
const {Transform}=require('node:stream');
if(!process.env.FAMILY_PUBLIC_DOMAIN)throw Error('Missing FAMILY_PUBLIC_DOMAIN');
const port=Number(process.env.PORT||3000);
const dest=Number(process.env.DEST||3001);
const keepAliveMs=(()=>{
  const raw=Number(process.env.FAMILY_KEEPALIVE_MS);
  return Number.isFinite(raw)&&raw>0?raw:15000;
})();
const familyUsageModule=require('./family-usage');
const familyUsage=familyUsageModule.configure(dest);
const familyCookies=familyUsageModule.configureCookies(dest);
const device=require('./family-device/index.js');
const familyPage=fs.readFileSync(__dirname+'/family.html');
const familyScript=fs.readFileSync(__dirname+'/family.js');
// New API 可能为上游错误追加结束帧。只在明确收到错误事件后停止转发。
// 同时在完整行/事件边界补发空闲保活注释，防止首包后长静默被边缘代理断开。
function streamFilter(stats,res){
  let pending='',failed=false,ended=false,atEventBoundary=true,timer=null;
  const stop=()=>{
    ended=true;
    if(timer){clearTimeout(timer);timer=null;}
  };
  let stream;
  const arm=()=>{
    if(timer){clearTimeout(timer);timer=null;}
    if(failed||ended)return;
    timer=setTimeout(()=>{
      timer=null;
      if(failed||ended||res.destroyed||res.writableEnded)return stop();
      if(pending===''&&!res.writableNeedDrain){
        stats.streamKeepalive=(stats.streamKeepalive||0)+1;
        stream.push(Buffer.from(atEventBoundary?': keep-alive\n\n':': keep-alive\n','latin1'));
      }
      arm();
    },keepAliveMs);
    timer.unref();
  };
  stream=new Transform({
    transform(chunk,enc,cb){
      if(failed){stop();return cb();}
      arm();
      pending+=chunk.toString('latin1');
      let pos;
      while((pos=pending.indexOf('\n'))>=0){
        const line=pending.slice(0,pos+1);
        pending=pending.slice(pos+1);
        atEventBoundary=line==='\n'||line==='\r\n';
        this.push(Buffer.from(line,'latin1'));
        if(/^data:\s*\{/.test(line)&&line.includes('"error"')){
          let event;
          try{event=JSON.parse(line.slice(5))}catch{}
          if(event?.error){
            failed=true;stats.streamError=true;
            stop();
            this.push('\n');pending='';break;
          }
        }
      }
      cb();
    },
    flush(cb){stop();if(pending)this.push(Buffer.from(pending,'latin1'));cb()},
    destroy(err,cb){stop();cb(err);}
  });
  res.once('close',stop);
  stream.once('close',stop);
  stream.once('error',stop);
  arm();
  return stream;
}
// 只在等待上游时保活。短请求保留真实 HTTP 状态，迟到的错误使用协议内错误。
function keepAlive(req,res,stats){
  let chunks=[],timer,stream,started=false,closed=false;
  const clear=()=>{clearInterval(timer);chunks=null;closed=true};
  res.once('close',clear);
  req.on('data',chunk=>{
    if(stats.bytes>32*1024*1024)chunks=null;
    if(chunks)chunks.push(chunk);
  });
  req.once('end',()=>{
    if(closed||!chunks)return;
    timer=setInterval(()=>{
      if(res.destroyed||res.writableEnded)return clear();
      if(!started){
        try{
          const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if(!body||typeof body!=='object'||Array.isArray(body))return clear();
          stream=body.stream===true;
        }catch{return clear()}
        chunks=null;
        started=true;
        stats.keepalive=stream?'sse':'json';
        res.writeHead(200,{'Content-Type':stream?'text/event-stream; charset=utf-8':'application/json; charset=utf-8',
          'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no','X-Content-Type-Options':'nosniff'});
      }
      if(!res.writableNeedDrain)res.write(stream?': keep-alive\n\n':' \n');
    },keepAliveMs);
    timer.unref();
  });
  return {
    clear,
    get started(){return started},
    get stream(){return stream},
    fail(code,message){
      clear();
      if(res.destroyed||res.writableEnded)return;
      const payload=JSON.stringify({error:{message,type:'gateway_error',code}});
      res.end(stream?'data: '+payload+'\n\n':payload);
    }
  };
}

function options(req){
  return {host:'127.0.0.1',port:dest,method:req.method,path:req.url,headers:{...req.headers}};
}
// Only normalize known OpenAI endpoints. Keep browser navigation to /models intact.
function apiPath(req,path){
  const match=path.match(/^\/+(?:v1\/+){0,2}(models|chat\/completions)\/*$/);
  if(!match)return path;
  const models=match[1]==='models';
  if(models && req.method!=='GET' || !models && req.method!=='POST')return path;
  if(models && /^\/+models\/*$/.test(path) && (req.headers['sec-fetch-mode']==='navigate' ||
    (!req.headers.authorization && /text\/html/i.test(req.headers.accept||''))))return path;
  return '/v1/'+match[1];
}
function apiError(res,status,message){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(JSON.stringify({error:{message,type:status===502?'gateway_error':'invalid_request_error',code:status}}));
}

const server=http.createServer((req,res)=>{
  const original=req.url.split('?',1)[0];
  if(original==='/family/api/usage')return familyUsage(req,res);
  if(original==='/family/api/cookies')return familyCookies(req,res);
  if(original==='/family/api/device')return device.handle(req,res,dest,Number(process.env.FAMILY_USAGE_PORT));
  if(['/family','/family/','/family/family.js'].includes(original)){
    if(!['GET','HEAD'].includes(req.method)){res.writeHead(405);return res.end()}
    const js=original.endsWith('.js');
    res.writeHead(200,{'Content-Type':(js?'text/javascript':'text/html')+'; charset=utf-8',
      'Cache-Control':'private, no-store, no-transform','X-Content-Type-Options':'nosniff',
      'Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin',
      'Content-Security-Policy':"default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"});
    return res.end(js?familyScript:familyPage);
  }
  const path=apiPath(req,original);
  if(/^\/diagnostics(?:\/|$)/.test(path)){res.writeHead(404);res.end();return;}
  const chat=path==='/v1/chat/completions'&&req.method==='POST';
  const begin=Date.now(),stats={bytes:0};
  const opts=options(req);
  opts.path=path+req.url.slice(original.length);
  const api=/^\/v1(?:\/|$)/.test(path) || (req.method==='POST' &&
    !/^\/(?:api|pg)(?:\/|$)/.test(path) &&
    (/^Bearer\s/i.test(req.headers.authorization||'') || /^application\/json/i.test(req.headers['content-type']||'')));
  delete opts.headers['x-relay-trace'];
  delete opts.headers['x-audit-receipt'];
  delete opts.headers['x-family-member'];
  delete opts.headers['x-family-control'];
  if(chat){
    opts.headers['accept-encoding']='identity';
    req.on('data',b=>stats.bytes+=b.length);
    req.once('end',()=>stats.readMs=Date.now()-begin);
    res.once('close',()=>console.log('[ingress]',JSON.stringify({...stats,complete:res.writableFinished,totalMs:Date.now()-begin})));
  }
  const beat=chat && !req.headers['content-encoding'] && /^application\/json\b/i.test(req.headers['content-type']||'')
    ?keepAlive(req,res,stats):null;
  const upstream=http.request(opts,reply=>{
    beat?.clear();
    const headers={...reply.headers};
    if(beat?.started){
      stats.headersMs=Date.now()-begin;
      stats.originStatus=reply.statusCode;
      const sse=/^text\/event-stream/i.test(headers['content-type']||'');
      const json=/^application\/json/i.test(headers['content-type']||'');
      if(reply.statusCode!==200||headers['content-encoding']||!(beat.stream?sse:json)){
        let body='';
        reply.setEncoding('utf8');
        reply.on('data',part=>{if(body.length<8192)body+=part.slice(0,8192)});
        reply.once('error',()=>beat.fail(502,'上游连接中断。'));
        reply.once('end',()=>{
          const code=reply.statusCode>=400?reply.statusCode:502;
          let message='上游响应异常，请检查请求状态。';
          try{
            const parsed=JSON.parse(body);
            const detail=parsed?.error?.message||parsed?.detail;
            if(typeof detail==='string'&&detail.trim())message=detail.slice(0,1024);
          }catch{}
          beat.fail(code,message);
        });
        return;
      }
    }
    if(api && /^text\/html/i.test(headers['content-type']||'')){
      reply.on('error',()=>{}).resume();
      return apiError(res,reply.statusCode===200?404:reply.statusCode>=400?reply.statusCode:502,
        'Expected an API response. Check the base URL and path: GET /v1/models or POST /v1/chat/completions.');
    }
    if(chat)stats.headersMs=Date.now()-begin;
    const filter=chat && /^text\/event-stream/i.test(headers['content-type']||'')&&!headers['content-encoding'];
    if(filter)delete headers['content-length'];
    if(!beat?.started)res.writeHead(reply.statusCode,headers);
    reply.on('error',()=>res.destroy());
    res.once('close',()=>reply.destroy());
    if(filter)reply.pipe(streamFilter(stats,res)).pipe(res);
    else reply.pipe(res);
  });
  upstream.on('error',()=>{
    beat?.clear();
    if(beat?.started&&!stats.headersMs)return beat.fail(502,'上游连接中断。');
    if(res.headersSent||res.destroyed)return res.destroy();
    if(api)return apiError(res,502,'Origin unavailable');
    res.writeHead(502);res.end('Origin unavailable');
  });
  req.on('error',()=>upstream.destroy());
  res.once('close',()=>{if(!res.writableFinished)upstream.destroy()});
  req.pipe(upstream);
});
server.on('upgrade',(req,socket,head)=>{
  if(!/^websocket$/i.test(req.headers.upgrade||''))return socket.destroy();
  const up=http.request(options(req));
  socket.on('error',()=>up.destroy());
  up.on('error',()=>socket.destroy());
  up.on('response',()=>socket.destroy());
  up.on('upgrade',(reply,remote,rest)=>{
    remote.on('error',()=>socket.destroy());
    socket.once('close',()=>remote.destroy());
    remote.once('close',()=>socket.destroy());
    socket.write('HTTP/1.1 101 Switching Protocols\r\n');
    for(let i=0;i<reply.rawHeaders.length;i+=2)socket.write(reply.rawHeaders[i]+': '+reply.rawHeaders[i+1]+'\r\n');
    socket.write('\r\n');
    if(rest.length)socket.write(rest);
    if(head.length)remote.write(head);
    remote.pipe(socket).pipe(remote);
  });
  up.end();
});
server.listen(port,'127.0.0.1');
