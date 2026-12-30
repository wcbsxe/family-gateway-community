'use strict';
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const {Transform}=require('node:stream');
const zlib=require('node:zlib');
if(require.main===module&&!process.env.FAMILY_PUBLIC_DOMAIN)throw Error('Missing FAMILY_PUBLIC_DOMAIN');
const port=Number(process.env.PORT||3000);
const dest=Number(process.env.DEST||3001);
const keepAliveMs=(()=>{
  const raw=Number(process.env.FAMILY_KEEPALIVE_MS);
  return Number.isFinite(raw)&&raw>0?raw:15000;
})();
const firstKeepAliveMs=(()=>{
  const raw=Number(process.env.FAMILY_FIRST_KEEPALIVE_MS);
  const base=Number.isFinite(raw)&&raw>0?raw:5000;
  return Math.min(base,keepAliveMs);
})();
const familyUsageModule=require('./family-usage');
const familyUsage=familyUsageModule.configure(dest);
const familyCookies=familyUsageModule.configureCookies(dest);
const familyPrefs=familyUsageModule.configurePrefs(dest);
const familyAdmin=require('./family-admin-api').configureAdmin(dest,{getActiveChats:()=>activeChats});
const familyPool=require('./family-pool').configurePool(dest,{
  usagePort:Number(process.env.FAMILY_USAGE_PORT),
  getActiveChats:()=>activeChats,
  readMaintenance:()=>maintenance.readMaintenance({activeChats}),
  isDevicePaired:()=>device.isPaired(),
});
const maintenance=require('./family-maintenance');
const device=require('./family-device/index.js');
let activeChats=0;
const familyPage=fs.readFileSync(__dirname+'/family.html');
const familyScript=fs.readFileSync(__dirname+'/family.js');
const PANEL_CSP="default-src 'none'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'";
const PANEL_ASSETS={
  '/family/assets/logo.svg':['logo.svg','image/svg+xml; charset=utf-8'],
  '/family/assets/styles.css':['styles.css','text/css; charset=utf-8'],
  '/family/assets/icons.js':['icons.js','text/javascript; charset=utf-8'],
  '/family/assets/api.js':['api.js','text/javascript; charset=utf-8'],
  '/family/assets/state.js':['state.js','text/javascript; charset=utf-8'],
  '/family/assets/charts.js':['charts.js','text/javascript; charset=utf-8'],
  '/family/assets/components.js':['components.js','text/javascript; charset=utf-8'],
  '/family/assets/dragon-intro.js':['dragon-intro.js','text/javascript; charset=utf-8'],
  '/family/assets/workbench.js':['workbench.js','text/javascript; charset=utf-8'],
  '/family/assets/views-login.js':['views-login.js','text/javascript; charset=utf-8'],
  '/family/assets/views-tokens.js':['views-tokens.js','text/javascript; charset=utf-8'],
  '/family/assets/views-models.js':['views-models.js','text/javascript; charset=utf-8'],
  '/family/assets/views-playground.js':['views-playground.js','text/javascript; charset=utf-8'],
  '/family/assets/views-logs.js':['views-logs.js','text/javascript; charset=utf-8'],
  '/family/assets/views-admin.js':['views-admin.js','text/javascript; charset=utf-8'],
  '/family/assets/views-member.js':['views-member.js','text/javascript; charset=utf-8'],
  '/family/assets/qr.js':['qr.js','text/javascript; charset=utf-8'],
  '/family/assets/views-karing.js':['views-karing.js','text/javascript; charset=utf-8'],
  '/family/assets/views-pool.js':['views-pool.js','text/javascript; charset=utf-8'],
  '/family/assets/app.js':['app.js','text/javascript; charset=utf-8'],
};
const UNIFIED_PORTAL_EXACT=new Set([
  '/','/sign-in','/sign-in/','/family','/family/',
  '/dashboard','/dashboard/','/keys','/keys/',
  '/models','/models/','/playground','/playground/',
  '/pool','/pool/',
  '/usage-logs','/usage-logs/',
  '/login','/login/','/console','/console/',
]);
function uiModePreference(req){
  const url=typeof req?.url==='string'?req.url:'';
  const qIdx=url.indexOf('?');
  if(qIdx>=0){
    const params=new URLSearchParams(url.slice(qIdx+1));
    const ui=params.get('ui');
    if(ui==='native')return 'native';
    if(ui==='wd')return 'wd';
  }
  const cookie=req?.headers?.cookie||'';
  if(/(?:^|;\s*)wd_ui=native(?:;|$)/.test(cookie))return 'native';
  return 'auto';
}
function isUnifiedPortalNav(req,original){
  if(!req||!['GET','HEAD'].includes(req.method))return false;
  const pathname=typeof original==='string'?original:(req.url||'').split('?',1)[0];
  if(pathname==='/family'||pathname==='/family/')return true;
  const matched=UNIFIED_PORTAL_EXACT.has(pathname)||pathname.startsWith('/console/');
  if(!matched)return false;
  if(req.headers?.authorization)return false;
  const mode=uiModePreference(req);
  if(mode==='native')return false;
  const secMode=req.headers?.['sec-fetch-mode'];
  const accept=req.headers?.accept||'';
  return secMode==='navigate'||/text\/html/i.test(accept);
}
const panelAssetCache=new Map();
function loadPanelAsset(filename){
  const cached=panelAssetCache.get(filename);
  if(cached)return cached;
  try{
    const buf=fs.readFileSync(path.join(__dirname,'panel',filename));
    panelAssetCache.set(filename,buf);
    return buf;
  }catch{
    return null;
  }
}
for(const [filename] of Object.values(PANEL_ASSETS))loadPanelAsset(filename);
function sseNoticeChunk(code,message,model='gateway'){
  const tag=Number.isInteger(code)&&code>=400?' '+code:'';
  const detail=typeof message==='string'&&message.trim()?message.trim().slice(0,512):'请求未完成，请稍后重试。';
  const content='\n\n⚠️ [网关提示'+tag+'] '+detail+'\n（此为系统报错提示，删掉本楼重试即可，勿直接续写）';
  const chunk={id:'gw-err-'+Date.now(),object:'chat.completion.chunk',created:Math.floor(Date.now()/1000),
    model:typeof model==='string'&&model.trim()?model.trim().slice(0,120):'gateway',
    choices:[{index:0,delta:{role:'assistant',content},finish_reason:'stop'}]};
  return 'data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n';
}
function hasVisibleDelta(event){
  if(!event||typeof event!=='object')return false;
  if(Array.isArray(event.choices)){
    return event.choices.some(c=>{
      const d=c?.delta,m=c?.message;
      return (typeof d?.content==='string'&&d.content.length>0)||
        (typeof d?.reasoning_content==='string'&&d.reasoning_content.length>0)||
        (typeof d?.reasoning==='string'&&d.reasoning.length>0)||
        (Array.isArray(d?.tool_calls)&&d.tool_calls.length>0)||
        Boolean(d?.function_call)||
        (typeof m?.content==='string'&&m.content.length>0)||
        (Array.isArray(m?.tool_calls)&&m.tool_calls.length>0);
    });
  }
  return !event.error;
}
// New API 可能为上游错误追加结束帧。只在明确收到错误事件后停止转发；
// 若流式回复全程无任何有效正文/思考/工具调用即结束，补发中文提示避免空白气泡。
// 同时在完整行/事件边界补发空闲保活注释，防止首包后长静默被边缘代理断开。
function streamFilter(stats,res,model){
  let pending='',failed=false,sawPayload=false,ended=false,atEventBoundary=true,timer=null;
  const stop=()=>{
    ended=true;
    if(timer){clearTimeout(timer);timer=null;}
  };
  const inspectLine=rawLine=>{
    if(!/^data:\s*\{/.test(rawLine))return null;
    try{return JSON.parse(Buffer.from(rawLine,'latin1').toString('utf8').slice(5));}catch{return null;}
  };
  const failError=(target,event,sep)=>{
    failed=true;stats.streamError=true;
    stop();
    const code=Number.isInteger(event.error.code)?event.error.code:null;
    const msg=typeof event.error.message==='string'?event.error.message:'';
    target.push(sep);
    target.push(Buffer.from(sseNoticeChunk(code,msg,model),'utf8'));
    pending='';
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
        const wasBoundary=atEventBoundary;
        atEventBoundary=line==='\n'||line==='\r\n';
        if(/^data:\s*\[DONE\]\s*$/.test(line)){
          if(!sawPayload){
            failed=true;stats.emptyStreamNotice=true;
            stop();
            if(!wasBoundary)this.push('\n');
            this.push(Buffer.from(sseNoticeChunk(504,'上游超时或未返回有效内容，请稍后重试。',model),'utf8'));
            pending='';break;
          }
          this.push(Buffer.from(line,'latin1'));
          continue;
        }
        this.push(Buffer.from(line,'latin1'));
        const event=inspectLine(line);
        if(event?.error){
          failError(this,event,'\n');
          break;
        }
        if(event&&hasVisibleDelta(event))sawPayload=true;
      }
      cb();
    },
    flush(cb){
      stop();
      if(pending){
        if(!failed&&!sawPayload&&/^data:\s*\[DONE\]\s*$/.test(pending)){
          pending='';
        }else{
          this.push(Buffer.from(pending,'latin1'));
          const event=inspectLine(pending);
          if(event?.error){
            failError(this,event,'\n\n');
          }else{
            if(event&&hasVisibleDelta(event))sawPayload=true;
            pending='';
          }
        }
      }
      if(!failed&&!sawPayload){
        stats.emptyStreamNotice=true;
        if(!atEventBoundary)this.push('\n');
        this.push(Buffer.from(sseNoticeChunk(504,'上游超时或未返回有效内容，请稍后重试。',model),'utf8'));
      }
      cb();
    },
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
  const encoding=String(req.headers['content-encoding']||'').trim().toLowerCase();
  let chunks=[],firstTimer=null,intervalTimer=null,stream,model='gateway',started=false,closed=false;
  const clear=()=>{
    if(firstTimer){clearTimeout(firstTimer);firstTimer=null;}
    if(intervalTimer){clearInterval(intervalTimer);intervalTimer=null;}
    chunks=null;
    closed=true;
  };
  const emitBeat=()=>{
    if(closed||res.destroyed||res.writableEnded)return clear();
    if(!started){
      if(!chunks)return clear();
      try{
        let buf=Buffer.concat(chunks);
        if(encoding==='gzip'){
          buf=zlib.gunzipSync(buf,{maxOutputLength:32*1024*1024});
        }else if(encoding==='deflate'){
          buf=zlib.inflateSync(buf,{maxOutputLength:32*1024*1024});
        }else if(encoding&&encoding!=='identity'){
          return clear();
        }
        const body=JSON.parse(buf.toString('utf8'));
        if(!body||typeof body!=='object'||Array.isArray(body))return clear();
        stream=body.stream===true;
        if(typeof body.model==='string'&&body.model.trim())model=body.model.trim().slice(0,120);
      }catch{return clear();}
      chunks=null;
      started=true;
      stats.keepalive=stream?'sse':'json';
      res.writeHead(200,{'Content-Type':stream?'text/event-stream; charset=utf-8':'application/json; charset=utf-8',
        'Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no','X-Content-Type-Options':'nosniff'});
    }
    if(!res.writableNeedDrain)res.write(stream?': keep-alive\n\n':' \n');
  };
  res.once('close',clear);
  if(encoding&&encoding!=='identity'&&encoding!=='gzip'&&encoding!=='deflate'){
    clear();
  }else{
    req.on('data',chunk=>{
      if(stats.bytes>32*1024*1024)chunks=null;
      if(chunks)chunks.push(chunk);
    });
    req.once('end',()=>{
      if(closed||!chunks)return;
      firstTimer=setTimeout(()=>{
        firstTimer=null;
        emitBeat();
        if(closed||!started||res.destroyed||res.writableEnded)return;
        intervalTimer=setInterval(emitBeat,keepAliveMs);
        intervalTimer.unref();
      },firstKeepAliveMs);
      firstTimer.unref();
    });
  }
  return {
    clear,
    get started(){return started},
    get stream(){return stream},
    get model(){return model},
    fail(code,message){
      clear();
      if(res.destroyed||res.writableEnded)return;
      const payload=JSON.stringify({error:{message,type:'gateway_error',code}});
      res.end(stream?'data: '+payload+'\n\n'+sseNoticeChunk(code,message,model):payload);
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
  if(original==='/family/api/status'){
    if(!['GET','HEAD'].includes(req.method)){res.writeHead(405,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store'});return res.end(JSON.stringify({error:'只支持 GET'}))}
    if(req.headers['sec-fetch-site']&&!['same-origin','none'].includes(req.headers['sec-fetch-site'])){
      res.writeHead(403,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'private, no-store'});
      return res.end(JSON.stringify({error:'请从本站访问'}));
    }
    const statusBody=JSON.stringify(maintenance.readMaintenance({activeChats}));
    res.writeHead(200,{'Content-Type':'application/json; charset=utf-8',
      'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
      'Cross-Origin-Resource-Policy':'same-origin'});
    return res.end(req.method==='HEAD'?undefined:statusBody);
  }
  if(original==='/family/api/usage')return familyUsage(req,res);
  if(original==='/family/api/cookies')return familyCookies(req,res);
  if(original==='/family/api/prefs')return familyPrefs(req,res);
  if(original.startsWith('/family/api/admin/pool/'))return familyPool.handleAdminApi(req,res);
  if(original.startsWith('/family/api/pool/'))return familyPool.handleMemberApi(req,res);
  if(original.startsWith('/family/api/admin/'))return familyAdmin(req,res);
  if(original==='/family/api/device')return device.handle(req,res,dest,Number(process.env.FAMILY_USAGE_PORT),{poolExecutor:op=>familyPool.executeSignedAdminOp(op)});
  if(Object.prototype.hasOwnProperty.call(PANEL_ASSETS,original)){
    if(!['GET','HEAD'].includes(req.method)){res.writeHead(405);return res.end()}
    const [filename,contentType]=PANEL_ASSETS[original];
    const asset=loadPanelAsset(filename);
    if(!asset){res.writeHead(404);return res.end()}
    res.writeHead(200,{'Content-Type':contentType,
      'Cache-Control':'private, no-store, no-transform','X-Content-Type-Options':'nosniff',
      'Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin',
      'Content-Security-Policy':PANEL_CSP});
    return res.end(req.method==='HEAD'?undefined:asset);
  }
  if(original==='/family/family.js'||original==='/family'||original==='/family/'){
    if(!['GET','HEAD'].includes(req.method)){res.writeHead(405);return res.end()}
    const js=original.endsWith('.js');
    const hdrs={'Content-Type':(js?'text/javascript':'text/html')+'; charset=utf-8',
      'Cache-Control':'private, no-store, no-transform','X-Content-Type-Options':'nosniff',
      'Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin',
      'Content-Security-Policy':PANEL_CSP};
    if(!js&&uiModePreference(req)==='wd'){
      hdrs['Set-Cookie']='wd_ui=; Path=/; Max-Age=0; SameSite=Lax';
    }
    res.writeHead(200,hdrs);
    return res.end(req.method==='HEAD'?undefined:(js?familyScript:familyPage));
  }
  if(isUnifiedPortalNav(req,original)){
    const hdrs={'Content-Type':'text/html; charset=utf-8',
      'Cache-Control':'private, no-store, no-transform','X-Content-Type-Options':'nosniff',
      'Referrer-Policy':'no-referrer','Cross-Origin-Resource-Policy':'same-origin',
      'Content-Security-Policy':PANEL_CSP};
    if(uiModePreference(req)==='wd'){
      hdrs['Set-Cookie']='wd_ui=; Path=/; Max-Age=0; SameSite=Lax';
    }
    res.writeHead(200,hdrs);
    return res.end(req.method==='HEAD'?undefined:familyPage);
  }
  const path=apiPath(req,original);
  if(/^\/diagnostics(?:\/|$)/.test(path)){res.writeHead(404);res.end();return;}
  if(familyPool.isPoolBearer(req.headers.authorization)){
    if(/^\/(?:family|api|pg)(?:\/|$)/.test(original)){
      return apiError(res,403,'聚合共享 Key 仅支持 /v1/models 与 /v1/chat/completions');
    }
    return familyPool.handlePoolApiRequest(req,res,{
      path,
      original,
      streamFilter,
      sseNoticeChunk,
      firstKeepAliveMs,
      keepAliveMs,
      apiError,
      onChatStart:()=>{activeChats+=1;},
      onChatEnd:()=>{if(activeChats>0)activeChats-=1;},
    });
  }
  const chat=path==='/v1/chat/completions'&&req.method==='POST';
  const isModelGen=chat||(req.method==='POST'&&/^\/(?:v1\/(?:completions|responses)|v1beta\/models\/)/i.test(path));
  if(isModelGen){
    const maint=maintenance.readMaintenance({activeChats});
    if(maint.active){
      res.writeHead(503,{'Content-Type':'application/json; charset=utf-8',
        'Cache-Control':'no-store','Retry-After':'15',
        'X-Content-Type-Options':'nosniff'});
      return res.end(JSON.stringify(maintenance.maintenanceErrorPayload(maint)));
    }
    activeChats+=1;
    let released=false;
    const release=()=>{
      if(released)return;
      released=true;
      if(activeChats>0)activeChats-=1;
    };
    res.once('finish',release);
    res.once('close',release);
  }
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
  delete opts.headers['x-family-pool'];
  if(chat){
    opts.headers['accept-encoding']='identity';
    req.on('data',b=>stats.bytes+=b.length);
    req.once('end',()=>stats.readMs=Date.now()-begin);
    res.once('close',()=>console.log('[ingress]',JSON.stringify({...stats,complete:res.writableFinished,totalMs:Date.now()-begin})));
  }
  const reqEncoding=String(req.headers['content-encoding']||'').trim().toLowerCase();
  const beat=chat && (!reqEncoding||reqEncoding==='identity'||reqEncoding==='gzip'||reqEncoding==='deflate') && /^application\/json\b/i.test(req.headers['content-type']||'')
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
    if(filter)reply.pipe(streamFilter(stats,res,beat?.model)).pipe(res);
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
server.timeout=0;
server.requestTimeout=600000;
server.headersTimeout=60000;
server.keepAliveTimeout=65000;
if(require.main===module){
  server.listen(port,'127.0.0.1');
}
module.exports={PANEL_ASSETS,PANEL_CSP,UNIFIED_PORTAL_EXACT,uiModePreference,isUnifiedPortalNav,apiPath};
