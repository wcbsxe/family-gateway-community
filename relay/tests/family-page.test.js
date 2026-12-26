'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const script=fs.readFileSync(require.resolve('../family.js'),'utf8');
test('登录失效和模型局部冷却分开显示',()=>{
  const node={addEventListener(){}};
  const ctx={document:{...node,getElementById:()=>({})},window:node};
  vm.runInNewContext(script,ctx);
  assert.match(ctx.describe({state:'expired'}).hint,/重新登录/);
  assert.match(ctx.describe({state:'pending'}).label,/待验证/);
  assert.match(ctx.describe({state:'ok',cooldowns:{a:Date.now()+60000,b:1}}).label,/1 个模型冷却/);
});

test('管理员切组后只显示选中组，待绑定与离线分开提示',()=>{
  const nodes={};
  const node=()=>({style:{},children:[],append(n){this.children.push(n)},setAttribute(){},
    replaceChildren(){this.children=[];this.textContent=''}});
  const document={getElementById:id=>nodes[id]??=node(),createElement:node,addEventListener(){}};
  const ctx={document,window:document};
  vm.runInNewContext(script,ctx);
  const group={capacity:5,accounts:[],lines:[],paired:true};
  ctx.renderAdmin({groups:[{...group,group:'family01',waiting:[{slot:1,name:'Alpha'}]},
    {...group,group:'family02',waiting:[{slot:1,name:'Bravo'}]}]});
  const text=n=>[n.textContent,...n.children.map(text)].join(' ');
  assert.match(text(nodes.admin),/Alpha/);
  assert.doesNotMatch(text(nodes.admin),/Bravo/);
  nodes.admin.children[0].children[1].onclick();
  assert.match(text(nodes.admin),/Bravo/);
  assert.doesNotMatch(text(nodes.admin),/Alpha/);
  ctx.renderAdmin({groups:[{...group,group:'family01'},{group:'family02',offline:true}]});
  assert.match(text(nodes.admin),/二号家庭组暂时无法连接/);
  assert.doesNotMatch(text(nodes.admin),/Bravo/);
});

test('隐藏时清空数据并丢弃旧身份的响应',async()=>{
  const events={},nodes={};
  const node=()=>({style:{},children:[],append(n){this.children.push(n)},replaceChildren(){this.textContent='';this.children=[]}});
  const document={hidden:false,getElementById:id=>nodes[id]??=node(),createElement:node,
    addEventListener:(k,f)=>events[k]=f};
  let finish;
  const fetch=async url=>{
    if(url.includes('refresh'))return {ok:true,json:()=>({success:true,data:{user:{id:2},access_token:'mock'}})};
    return new Promise(resolve=>{finish=resolve});
  };
  const ctx={document,window:document,navigator:{},fetch,AbortController,setTimeout,clearTimeout};
  vm.runInNewContext(script,ctx);
  const pending=nodes.range.onchange();
  await new Promise(resolve=>setImmediate(resolve));
  document.hidden=true;
  events.visibilitychange();
  finish({ok:true,json:()=>({quota:{window:{reset_ms:1},pools:{}},totals:{attempts:1}})});
  await pending;
  assert.equal(nodes.content.hidden,true);
  assert.equal(nodes.identity.textContent,'');
  assert.equal(nodes.cards.children.length,0);
});

function page(fetch){
  const events={},nodes={};
  const node=()=>({style:{},append(){},replaceChildren(){this.textContent=''}});
  const document={hidden:false,getElementById:id=>nodes[id]??=node(),createElement:node,
    addEventListener:(k,f)=>events[k]=f};
  const navigator={locks:{request:(name,opts,fn)=>{
    assert.equal(name,'new-api:auth-refresh');
    return fn();
  }}};
  vm.runInNewContext(script,{document,window:document,navigator,fetch,AbortController,setTimeout,clearTimeout});
  return {nodes,document,events};
}

test('快速切换不重复轮换凭据，重新显示时不复用上个账号',async()=>{
  let refresh=0,queries=0;
  const {nodes,document,events}=page(async url=>{
    if(url.includes('refresh')){
      const id=++refresh+1;
      return {ok:true,json:()=>({success:true,data:{access_token:'mock',user:{id}}})};
    }
    if(url.includes('/family/api/prefs')){
      return {ok:true,json:()=>({})};
    }
    if(++queries===3)return {ok:false,status:401};
    return {ok:true,json:()=>({quota:{window:{reset_ms:1},pools:{}},
      totals:{attempts:0,total_tokens:0,input_tokens:0,output_tokens:0,partial_tokens:0,cached_tokens:0,thinking_tokens:0}})};
  });
  await Promise.all([events.pageshow(),nodes.refresh.onclick()]);
  await nodes.refresh.onclick();
  assert.equal(refresh,1);
  assert.equal(queries,2);
  assert.match(nodes.identity.textContent,/#2/);
  await nodes.refresh.onclick();
  assert.equal(refresh,2);
  assert.match(nodes.identity.textContent,/#3/);
  for(let i=0;i<20;i++){
    document.hidden=true;events.visibilitychange();
    document.hidden=false;events.visibilitychange();
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(refresh,2);
  assert.equal(nodes.identity.textContent,'');
  assert.equal(nodes.content.hidden,true);
  await nodes.refresh.onclick();
  assert.match(nodes.identity.textContent,/#4/);
});

test('收到 429 后点击刷新也遵守 Retry-After',async()=>{
  let calls=0;
  const {nodes,events}=page(async()=>{
    calls++;
    return {ok:false,status:429,headers:{get:()=> '1200'}};
  });
  await events.pageshow();
  await nodes.refresh.onclick();
  assert.equal(calls,1);
  assert.match(nodes.notice.textContent,/秒后/);
});

test('失效时自动展开原号续期区，提交与清空会立即清除输入',async()=>{
  const events={},nodes={};
  const posted=[];
  const node=()=>({style:{},value:'',open:false,children:[],append(n){this.children.push(n)},
    setAttribute(){},replaceChildren(){this.textContent='';this.children=[]}});
  const document={hidden:false,getElementById:id=>nodes[id]??=node(),createElement:node,
    addEventListener:(k,f)=>events[k]=f};
  const fetch=async(url,opts)=>{
    if(url.includes('refresh'))return {ok:true,json:()=>({success:true,data:{access_token:'mock',user:{id:2}}})};
    if(url==='/family/api/cookies'){
      posted.push(JSON.parse(opts.body));
      return {ok:true,json:()=>({ok:true,cookie_count:2,verified:true,verify_note:'已通过 3.5 Flash Lite 实测验证。',health:{state:'ok',cooldowns:{}}})};
    }
    return {ok:true,json:()=>({health:{state:'expired',cooldowns:{}},quota:{window:{reset_ms:1},pools:{}},
      totals:{attempts:0,total_tokens:0,input_tokens:0,output_tokens:0,partial_tokens:0,cached_tokens:0,thinking_tokens:0}})};
  };
  const ctx={document,window:document,navigator:{},fetch,AbortController,setTimeout,clearTimeout};
  vm.runInNewContext(script,ctx);
  await nodes.refresh.onclick();
  assert.equal(nodes.renewBox.open,true);
  nodes.cookieInput.value='demo=fixture1';
  await nodes.cookieSubmit.onclick();
  assert.equal(nodes.cookieInput.value,'');
  assert.equal(posted.length,1);
  assert.deepEqual(posted[0],{cookies:'demo=fixture1'});
  assert.match(nodes.cookieMsg.textContent,/已保存 2 条/);
  assert.match(nodes.cookieMsg.textContent,/3\.5 Flash Lite/);
  nodes.cookieInput.value='demo=fixture2';
  document.hidden=true;
  events.visibilitychange();
  assert.equal(nodes.cookieInput.value,'');
  assert.equal(nodes.renewBox.open,false);
});

test('管理员线路展开区支持免密钥快速续期原号 Cookies 并自动展开失效槽位',async()=>{
  const nodes={},posted=[],alerts=[];
  const node=(tag='')=>({tag,style:{},value:'',open:false,children:[],append(n){this.children.push(n);return n},
    setAttribute(){},replaceChildren(){this.textContent='';this.children=[]}});
  const document={hidden:false,getElementById:id=>nodes[id]??=node(),createElement:node,addEventListener(){}};
  const fetch=async(url,opts)=>{
    if(url.includes('refresh'))return {ok:true,json:()=>({success:true,data:{access_token:'mock',user:{id:1}}})};
    if(url==='/family/api/cookies'){
      posted.push(JSON.parse(opts.body));
      return {ok:true,json:()=>({ok:true,cookie_count:3,verified:true,verify_note:'已通过 3.5 Flash Lite 实测验证。',health:{state:'ok',cooldowns:{}}})};
    }
    return {ok:true,json:()=>({admin:true,groups:[{group:'family01',capacity:5,paired:false,
      accounts:[{id:'a1',tier:'Ultra',ready:true,enabled:true,health:{state:'expired',cooldowns:{}}}],
      lines:[{slot:1,name:'Alpha',version:1,account:'a1',shared:false,paused:false,active:0,draining:false,
        quota:{window:{reset_ms:1},pools:{}}}]}]})};
  };
  const ctx={document,window:document,navigator:{},fetch,AbortController,setTimeout,clearTimeout,alert:m=>alerts.push(m)};
  vm.runInNewContext(script,ctx);
  await nodes.refresh.onclick();
  const find=pred=>{
    const hit=[];
    const walk=n=>{if(pred(n))hit.push(n);for(const c of n.children||[])walk(c)};
    walk(nodes.admin);
    return hit;
  };
  const renewBoxes=find(n=>n.className==='renew adminrenew');
  assert.equal(renewBoxes.length,1);
  assert.equal(renewBoxes[0].open,true);
  const area=find(n=>n.tag==='textarea')[0];
  const goBtn=find(n=>n.tag==='button'&&n.textContent==='验证并续期')[0];
  area.value='demo=fixture-admin';
  await goBtn.onclick();
  assert.equal(area.value,'');
  assert.deepEqual(posted,[{group:'family01',slot:1,cookies:'demo=fixture-admin'}]);
  assert.match(alerts[0],/已保存 3 条/);
  assert.match(alerts[0],/3\.5 Flash Lite/);
});

test('成员与管理员视图在拥挤时展示提示条，无拥挤或隐藏页面时自动收起',()=>{
  const nodes={};
  const node=(tag='')=>({tag,hidden:false,style:{},value:'',open:false,children:[],append(n){this.children.push(n);return n},
    setAttribute(){},replaceChildren(){this.textContent='';this.children=[]}});
  const document={hidden:false,getElementById:id=>nodes[id]??=node(),createElement:node,addEventListener(){}};
  const ctx={document,window:document};
  vm.runInNewContext(script,ctx);
  const text=n=>[n.textContent,...(n.children||[]).map(text)].join(' ');

  const baseMember={health:{state:'ok',cooldowns:{}},quota:{window:{reset_ms:1},pools:{}},
    totals:{attempts:0,requests:0,not_sent:0,retries:0,continuations:0,reported:0,unknown:0,pending:0,partial:0,total_tokens:0,input_tokens:0,output_tokens:0,partial_tokens:0,cached_tokens:0,thinking_tokens:0}};
  ctx.render({...baseMember,congestion:{window_min:15,models:{}}}, {id:2});
  assert.equal(nodes.congestion.hidden,true);

  ctx.render({...baseMember,congestion:{window_min:15,models:{'gemini-4-carbon':{overloaded:3,succeeded:1,last_overloaded_ms:Date.now(),avg_wait_s:180}}}}, {id:2});
  assert.equal(nodes.congestion.hidden,false);
  assert.match(text(nodes.congestion),/4 Carbon（3 次 503，均等约 180 秒）/);
  assert.match(text(nodes.congestion),/4 Neon \/ 3\.8 Flash/);

  ctx.renderAdmin({groups:[{group:'family01',capacity:5,accounts:[],lines:[],paired:true}],
    congestion:{window_min:15,models:{'gemini-4-neon':{overloaded:2,succeeded:0,last_overloaded_ms:Date.now(),avg_wait_s:90}}}});
  assert.equal(nodes.congestion.hidden,false);
  assert.match(text(nodes.congestion),/4 Neon（2 次 503，均等约 90 秒）/);

  ctx.clear();
  assert.equal(nodes.congestion.hidden,true);
  assert.equal(nodes.congestion.children.length,0);
});

test('成员与管理员续期前明确提示 3.5 Flash Lite 真实测试与额度消耗（含已暂停槽位）',()=>{
  const html=fs.readFileSync(require.resolve('../family.html'),'utf8');
  const renewMatch=html.match(/<details id="renewBox"[\s\S]*?<\/details>/);
  assert.ok(renewMatch,'missing #renewBox');
  assert.match(renewMatch[0],/3\.5 Flash Lite/);
  assert.match(renewMatch[0],/额度|消耗/);

  const nodes={};
  const node=(tag='')=>({tag,hidden:false,style:{},value:'',open:false,children:[],append(n){this.children.push(n);return n},
    setAttribute(){},replaceChildren(){this.textContent='';this.children=[]}});
  const document={hidden:false,getElementById:id=>nodes[id]??=node(),createElement:node,addEventListener(){}};
  const ctx={document,window:document};
  vm.runInNewContext(script,ctx);
  const text=n=>[n.textContent,...(n.children||[]).map(text)].join(' ');
  const find=pred=>{
    const hit=[];
    const walk=n=>{if(pred(n))hit.push(n);for(const c of n.children||[])walk(c)};
    walk(nodes.admin);
    return hit;
  };
  ctx.renderAdmin({groups:[{group:'family01',capacity:5,paired:false,
    accounts:[{id:'a1',tier:'Ultra',ready:true,enabled:true,health:{state:'expired',cooldowns:{}}},{id:'a2',tier:'Ultra',ready:true,enabled:true,health:{state:'ok',cooldowns:{}}}],
    lines:[
      {slot:1,name:'Alpha',version:1,account:'a1',shared:false,paused:true,active:0,draining:false,quota:{window:{reset_ms:1},pools:{}}},
      {slot:2,name:'Beta',version:1,account:'a2',shared:false,paused:false,active:0,draining:false,quota:{window:{reset_ms:1},pools:{}}}
    ]}]});
  const boxes=find(n=>n.className==='renew adminrenew');
  assert.equal(boxes.length,2);
  for(const box of boxes){
    const content=text(box);
    assert.match(content,/3\.5 Flash Lite/);
    assert.match(content,/额度|消耗/);
  }
});

test('排队无回执估算在成员与管理员视图分层展示，清晰区分范围与子集且不改变主剩余进度条',()=>{
  const nodes={};
  const node=(tag='')=>({tag,hidden:false,style:{},value:'',open:false,children:[],append(n){this.children.push(n);return n},
    setAttribute(){},replaceChildren(){this.textContent='';this.children=[]}});
  const document={hidden:false,getElementById:id=>nodes[id]??=node(),createElement:node,addEventListener(){}};
  const ctx={document,window:document};
  vm.runInNewContext(script,ctx);
  const text=n=>[n.textContent,...(n.children||[]).map(text)].join(' ');
  const pool={
    personal:{attempts:4,reported:0,partial:0,partial_tokens:0,pending:1,unknown:3,
      estimated_unknown:2,estimated_unknown_tokens:125000,input_tokens:0,output_tokens:0,total_tokens:0},
    incomplete:true,
    unreceipted:3,
    pending:1,
    estimated_unknown:2,
    estimated_unknown_tokens:125000,
    reference:{requests:100,tokens:1000000,source:'community',enforcement:'advisory'},
    estimated_remaining:{requests:96,tokens:1000000,conservative_tokens:875000},
    daily_cooldown:null
  };
  const baseTotals={attempts:4,requests:4,not_sent:0,retries:0,continuations:0,reported:0,unknown:3,pending:1,
    partial:0,partial_tokens:0,estimated_unknown:2,estimated_unknown_tokens:125000,
    total_tokens:0,input_tokens:0,output_tokens:0,cached_tokens:0,thinking_tokens:0};
  ctx.render({shared:false,health:{state:'ok',cooldowns:{}},quota:{window:{reset_ms:1},pools:{'gemini-4-carbon':pool}},
    totals:baseTotals}, {id:2});
  const memberText=text(nodes.cards);
  assert.match(memberText,/Token 剩余 1,000,000/);
  assert.match(memberText,/3 次没有用量回执（其中 2 次按输入估算约 12\.5 万 Token，另 1 次未纳入估算）/);
  assert.match(memberText,/当前账号有 3 次没有用量回执，其中 2 次按输入估算约 12\.5 万 Token，另 1 次未纳入估算，另有 1 次待确认；扣除估算后保守剩余约 87\.5 万 Token（仍含未估算或待确认消耗，实际剩余可能偏低）。/);
  assert.doesNotMatch(memberText,/另有 2 次排队无回执/);

  // 共享账号场景：个人 0 无用量、账号级有 3 次无回执（2 次估算），不跨范围相减
  const sharedPool={
    ...pool,
    personal:{attempts:1,reported:1,partial:0,partial_tokens:0,pending:0,unknown:0,
      estimated_unknown:0,estimated_unknown_tokens:0,input_tokens:10,output_tokens:5,total_tokens:15},
  };
  ctx.render({shared:true,health:{state:'ok',cooldowns:{}},quota:{window:{reset_ms:1},pools:{'gemini-4-carbon':sharedPool}},
    totals:{...baseTotals,attempts:1,reported:1,unknown:0,pending:0,estimated_unknown:0,estimated_unknown_tokens:0,total_tokens:15}}, {id:2});
  const sharedText=text(nodes.cards);
  assert.match(sharedText,/无用量 0 次/);
  assert.match(sharedText,/当前共享账号有 3 次没有用量回执，其中 2 次按输入估算约 12\.5 万 Token，另 1 次未纳入估算，另有 1 次待确认/);

  ctx.renderAdmin({groups:[{group:'family01',capacity:5,paired:false,
    accounts:[{id:'a1',tier:'Ultra',ready:true,enabled:true,health:{state:'ok',cooldowns:{}}}],
    lines:[{slot:1,name:'Alpha',version:1,account:'a1',shared:false,paused:false,active:0,draining:false,
      quota:{window:{reset_ms:1},pools:{'gemini-4-carbon':pool}}}]}]});
  const adminText=text(nodes.admin);
  assert.match(adminText,/当前账号有 3 次没有用量回执，其中 2 次按输入估算约 12\.5 万 Token，另 1 次未纳入估算，另有 1 次待确认；扣除估算后保守剩余约 87\.5 万 Token（仍含未估算或待确认消耗，实际剩余可能偏低）。/);
  assert.match(adminText,/3 次没有用量回执（其中 2 次按输入估算约 12\.5 万 Token，另 1 次未纳入估算）/);
});

test('成员偏好页切号清空全部控件、读取失败禁用保存并支持重读、丢弃迟到 GET 与保护保存期间编辑',async()=>{
  const events={},nodes={};
  const node=(tag='')=>({tag,hidden:false,disabled:false,checked:false,style:{},value:'',open:false,children:[],
    append(n){this.children.push(n);return n},setAttribute(){},replaceChildren(){this.textContent='';this.children=[]}});
  const document={hidden:false,getElementById:id=>nodes[id]??=node(),createElement:node,addEventListener:(k,f)=>events[k]=f};
  const deferred=()=>{let resolve,reject;const promise=new Promise((res,rej)=>{resolve=res;reject=rej});return {promise,resolve,reject}};
  const usageJson=()=>({ok:true,json:()=>({health:{state:'ok',cooldowns:{}},quota:{window:{reset_ms:1},pools:{}},
    totals:{attempts:0,requests:0,not_sent:0,retries:0,continuations:0,reported:0,unknown:0,pending:0,partial:0,total_tokens:0,input_tokens:0,output_tokens:0,partial_tokens:0,cached_tokens:0,thinking_tokens:0}})});

  let currentUser=2;
  let prefsGetHandler=async()=>({ok:true,json:()=>({retry_mode:'aggressive',inject_enabled:true,inject_position:'system_prefix',inject_text:'USER_A_SECRET',inject_skip_non_stream:false,group_retry_enabled:true,group_inject_enabled:true})});
  let prefsPostHandler=async()=>({ok:true,json:()=>({retry_mode:'safe',inject_enabled:true,inject_position:'user_tail',inject_text:'SAVED_NEW',inject_skip_non_stream:true,group_retry_enabled:true,group_inject_enabled:true})});
  const fetch=async(url,opts={})=>{
    if(url.includes('refresh'))return {ok:true,json:()=>({success:true,data:{access_token:'tok-'+currentUser,user:{id:currentUser}}})};
    if(url.startsWith('/family/api/usage'))return usageJson();
    if(url==='/family/api/prefs'){
      if(opts.method==='POST')return prefsPostHandler(opts);
      return prefsGetHandler(opts);
    }
    throw new Error('unexpected url: '+url);
  };
  const ctx={document,window:document,navigator:{},fetch,AbortController,setTimeout,clearTimeout};
  vm.runInNewContext(script,ctx);
  const tick=()=>new Promise(r=>setImmediate(r));

  // Initial state before load is locked
  assert.equal(nodes.prefSave.disabled,true);
  assert.equal(nodes.prefClearInject.disabled,true);

  // Load user A prefs
  await nodes.refresh.onclick();
  await tick();
  assert.equal(nodes.prefRetryMode.value,'aggressive');
  assert.equal(nodes.prefInjectPos.value,'system_prefix');
  assert.equal(nodes.prefInjectEnabled.checked,true);
  assert.equal(nodes.prefInjectSkipNonStream.checked,false);
  assert.equal(nodes.prefInjectText.value,'USER_A_SECRET');
  assert.equal(nodes.prefSave.disabled,false);
  assert.equal(nodes.prefReload.hidden,true);

  // Hide page -> switch to user B whose prefs GET returns 503
  document.hidden=true;events.visibilitychange();
  assert.equal(nodes.prefRetryMode.value,'off');
  assert.equal(nodes.prefInjectPos.value,'user_tail');
  assert.equal(nodes.prefInjectEnabled.checked,false);
  assert.equal(nodes.prefInjectSkipNonStream.checked,true);
  assert.equal(nodes.prefInjectText.value,'');
  assert.equal(nodes.prefInjectCount.textContent,'0 / 8000 字');
  assert.equal(nodes.prefSave.disabled,true);
  assert.equal(nodes.prefClearInject.disabled,true);

  currentUser=3;
  document.hidden=false;
  prefsGetHandler=async()=>({ok:false,status:503});
  await nodes.refresh.onclick();
  await tick();
  assert.equal(nodes.prefRetryMode.value,'off');
  assert.equal(nodes.prefInjectText.value,'');
  assert.equal(nodes.prefSave.disabled,true);
  assert.equal(nodes.prefClearInject.disabled,true);
  assert.equal(nodes.prefReload.hidden,false);
  assert.match(nodes.prefMsg.textContent,/503/);

  // Reload button recovers cleanly
  prefsGetHandler=async()=>({ok:true,json:()=>({retry_mode:'off',inject_enabled:false,inject_position:'user_tail',inject_text:'',inject_skip_non_stream:true,group_retry_enabled:true,group_inject_enabled:true})});
  await nodes.prefReload.onclick();
  await tick();
  assert.equal(nodes.prefSave.disabled,false);
  assert.equal(nodes.prefReload.hidden,true);

  // Late GET from an earlier load must not overwrite newer confirmed data
  const lateGet=deferred();
  prefsGetHandler=()=>lateGet.promise;
  await nodes.refresh.onclick();
  await tick();
  assert.equal(nodes.prefSave.disabled,true);
  assert.equal(nodes.prefClearInject.disabled,true);
  prefsGetHandler=async()=>({ok:true,json:()=>({retry_mode:'safe',inject_enabled:true,inject_position:'user_tail',inject_text:'NEW_FRESH',inject_skip_non_stream:true,group_retry_enabled:true,group_inject_enabled:true})});
  await nodes.refresh.onclick();
  await tick();
  lateGet.resolve({ok:true,json:()=>({retry_mode:'aggressive',inject_enabled:true,inject_position:'system_prefix',inject_text:'STALE_OLD',inject_skip_non_stream:false,group_retry_enabled:true,group_inject_enabled:true})});
  await tick();
  assert.equal(nodes.prefRetryMode.value,'safe');
  assert.equal(nodes.prefInjectText.value,'NEW_FRESH');

  // Same-generation late GET resolving after POST save must not revert form or notice
  const sameGenLateGet=deferred();
  prefsGetHandler=()=>sameGenLateGet.promise;
  const sameGenGetPromise=ctx.loadMemberPrefs(vm.runInNewContext('generation',ctx));
  // Simulate POST executed in the same generation while the earlier GET is still pending
  vm.runInNewContext("prefsLoaded=true;prefsState='ready';syncPrefsUi()",ctx);
  nodes.prefRetryMode.value='aggressive';
  nodes.prefInjectText.value='POST_SAVED_VALUE';
  nodes.prefInjectText.oninput();
  prefsPostHandler=async()=>({ok:true,json:()=>({retry_mode:'aggressive',inject_enabled:true,inject_position:'user_tail',inject_text:'POST_SAVED_VALUE',inject_skip_non_stream:true,group_retry_enabled:true,group_inject_enabled:true})});
  await nodes.prefSave.onclick();
  assert.equal(nodes.prefInjectText.value,'POST_SAVED_VALUE');
  assert.match(nodes.prefMsg.textContent,/已保存/);
  sameGenLateGet.resolve({ok:true,json:()=>({retry_mode:'off',inject_enabled:false,inject_position:'system_prefix',inject_text:'STALE_SAME_GEN',inject_skip_non_stream:false,group_retry_enabled:true,group_inject_enabled:true})});
  await sameGenGetPromise;
  await tick();
  assert.equal(nodes.prefRetryMode.value,'aggressive');
  assert.equal(nodes.prefInjectText.value,'POST_SAVED_VALUE');
  assert.match(nodes.prefMsg.textContent,/已保存/);

  // Edit during in-flight POST keeps newer edits and warns honestly
  const slowPost=deferred();
  prefsPostHandler=()=>slowPost.promise;
  nodes.prefInjectText.value='FIRST_SAVE';
  nodes.prefInjectText.oninput();
  const postPromise=nodes.prefSave.onclick();
  nodes.prefInjectText.value='SECOND_UNSAVED_EDIT';
  nodes.prefInjectText.oninput();
  slowPost.resolve({ok:true,json:()=>({retry_mode:'safe',inject_enabled:true,inject_position:'user_tail',inject_text:'FIRST_SAVE',inject_skip_non_stream:true,group_retry_enabled:true,group_inject_enabled:true})});
  await postPromise;
  assert.equal(nodes.prefInjectText.value,'SECOND_UNSAVED_EDIT');
  assert.match(nodes.prefMsg.textContent,/仍有未保存/);

  // Hide while POST is in flight -> old POST finally must not unlock user B's buttons
  const abandonedPost=deferred();
  prefsPostHandler=()=>abandonedPost.promise;
  const abandonedPromise=nodes.prefSave.onclick();
  document.hidden=true;events.visibilitychange();
  currentUser=4;
  document.hidden=false;
  const slowGetB=deferred();
  prefsGetHandler=()=>slowGetB.promise;
  await nodes.refresh.onclick();
  abandonedPost.resolve({ok:true,json:()=>({retry_mode:'aggressive',inject_enabled:true,inject_position:'system_prefix',inject_text:'LEAKED',inject_skip_non_stream:false,group_retry_enabled:true,group_inject_enabled:true})});
  await abandonedPromise;
  assert.equal(nodes.prefSave.disabled,true);
  assert.equal(nodes.prefInjectText.value,'');
  slowGetB.resolve({ok:true,json:()=>({retry_mode:'off',inject_enabled:false,inject_position:'user_tail',inject_text:'',inject_skip_non_stream:true,group_retry_enabled:true,group_inject_enabled:true})});
  await tick();
  assert.equal(nodes.prefSave.disabled,false);
  assert.match(nodes.prefInjectHint.textContent,/实际缓存命中以上游回执为准/);
  assert.match(nodes.prefInjectHint.textContent,/工具回传轮/);
  assert.match(nodes.prefInjectHint.textContent,/切后台会清空/);
  const html=fs.readFileSync(require.resolve('../family.html'),'utf8');
  assert.match(html,/尽量保持前文不变/);
  assert.match(html,/id="prefReload"/);
  assert.match(html,/id="prefSave"[^>]*disabled/);
  assert.match(html,/id="prefClearInject"[^>]*disabled/);
  assert.match(html,/\.prefsgrid\{[^}]*grid-template-columns:minmax\(0,1fr\)/);
  assert.match(html,/\.prefsgrid select\{[^}]*min-width:0[^}]*max-width:100%/);
  const renewRuleIdx=html.indexOf('.renew{');
  const renewMediaIdx=html.indexOf('@media(max-width:680px){.renew{padding:14px}}');
  const adminRenewIdx=html.indexOf('.adminrenew{');
  assert.ok(renewRuleIdx>=0&&renewMediaIdx>renewRuleIdx&&adminRenewIdx>renewMediaIdx,'mobile .renew padding rule must follow .renew and precede .adminrenew');
  nodes.prefRetryMode.value='aggressive';
  ctx.updatePrefsHints();
  assert.match(nodes.prefRetryHint.textContent,/503 最多额外 2 次，约等 10 秒、20 秒/);
  assert.match(nodes.prefRetryHint.textContent,/成倍增加无回执额度消耗/);
  nodes.prefRetryMode.value='safe';
  ctx.updatePrefsHints();
  assert.match(nodes.prefRetryHint.textContent,/最多 2 次/);
  assert.match(nodes.prefRetryHint.textContent,/最多 1 次/);
});
