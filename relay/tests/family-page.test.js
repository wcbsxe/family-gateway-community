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
  vm.runInNewContext(script,{document,window:document,navigator:{},fetch,AbortController,setTimeout,clearTimeout});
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
