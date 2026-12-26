'use strict';
const el=id=>document.getElementById(id);
const fmt=n=>n.toLocaleString('zh-CN');
const fmtApprox=n=>n>=10000?(n/10000).toFixed(1).replace(/\.0$/,'')+' 万':fmt(n);
const date=n=>new Date(n).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
const titles={'gemini-4-neon':'4 Neon','gemini-4-hydrogen':'4 Hydrogen','gemini-3.8-flash':'3.8 Flash','gemini-helium':'Helium','gemini-4-carbon':'4 Carbon'};
function add(parent,tag,text='',cls=''){
  const child=document.createElement(tag);
  child.textContent=text;
  child.className=cls;
  parent.append(child);
  return child;
}
function breakdown(m) {
  const noReceipt=m.unknown-m.partial;
  let noReceiptText='无用量 '+noReceipt+' 次';
  if(m.estimated_unknown>0&&m.estimated_unknown_tokens>0){
    const unestimated=Math.max(0,noReceipt-m.estimated_unknown);
    noReceiptText=noReceipt+' 次没有用量回执（其中 '+m.estimated_unknown+' 次按输入估算约 '+fmtApprox(m.estimated_unknown_tokens)+' Token'+(unestimated>0?'，另 '+unestimated+' 次未纳入估算':'')+'）';
  }
  return '可见合计 '+fmt(m.total_tokens+m.partial_tokens)+' Token · 完整 '+m.reported+' 次 · 部分 '+m.partial+' 次（'+fmt(m.partial_tokens)+' Token） · '+noReceiptText+' · 待确认 '+m.pending+' 次';
}
function estimateNotice(p,showConservative,shared){
  if(!(p.estimated_unknown>0&&p.estimated_unknown_tokens>0))return '';
  const scope=shared?'当前共享账号':'当前账号';
  const totalNoReceipt=Math.max(p.unreceipted||0,p.estimated_unknown);
  const unestimated=Math.max(0,totalNoReceipt-p.estimated_unknown);
  const pending=p.pending>0?p.pending:0;
  let text=scope+'有 '+totalNoReceipt+' 次没有用量回执，其中 '+p.estimated_unknown+' 次按输入估算约 '+fmtApprox(p.estimated_unknown_tokens)+' Token';
  if(unestimated>0)text+='，另 '+unestimated+' 次未纳入估算';
  if(pending>0)text+='，另有 '+pending+' 次待确认';
  if(showConservative&&p.estimated_remaining&&Number.isFinite(p.estimated_remaining.conservative_tokens)){
    text+='；扣除估算后保守剩余约 '+fmtApprox(p.estimated_remaining.conservative_tokens)+' Token';
  }
  if(unestimated>0||pending>0)text+='（仍含未估算或待确认消耗，实际剩余可能偏低）';
  return text+'。';
}
function meter(card,title,left,max){
  const row=add(card,'div','','row metric');
  add(row,'b',title+'剩余 '+fmt(left));
  add(row,'small','参考上限 '+fmt(max));
  const percent=Math.max(0,Math.min(100,100*left/max));
  const bar=add(add(card,'div','','track'),'div','',percent<=20?'warn':'');
  bar.style.width=percent+'%';
}
const groupName=g=>g==='family02'?'二号家庭组':'一号家庭组';
const retryLabels={off:'关闭',safe:'稳妥',aggressive:'强力（含503）'};
const posLabels={user_tail:'末条用户末尾',system_suffix:'系统词末尾',system_prefix:'系统词开头'};
let currentGroupPrefs={retry_enabled:true,inject_enabled:true};
let prefsState='idle',prefsLoaded=false,prefsSeq=0,prefsEditSeq=0,prefsGetController=null,prefsPostController=null;
function syncPrefsUi(){
  const controlsLocked=prefsState!=='ready'&&prefsState!=='saving';
  for(const id of ['prefRetryMode','prefInjectEnabled','prefInjectPos','prefInjectSkipNonStream','prefInjectText']){
    const node=el(id);
    if(node)node.disabled=controlsLocked;
  }
  const canSubmit=prefsLoaded&&prefsState==='ready';
  if(el('prefSave'))el('prefSave').disabled=!canSubmit;
  if(el('prefClearInject'))el('prefClearInject').disabled=!canSubmit;
  const reloadBtn=el('prefReload');
  if(reloadBtn){
    reloadBtn.hidden=prefsState!=='error';
    reloadBtn.disabled=prefsState!=='error';
  }
}
function resetMemberPrefs(){
  prefsSeq++;
  prefsEditSeq++;
  prefsGetController?.abort();
  prefsGetController=null;
  prefsPostController?.abort();
  prefsPostController=null;
  prefsLoaded=false;
  prefsState='idle';
  currentGroupPrefs={retry_enabled:true,inject_enabled:true};
  if(el('prefRetryMode'))el('prefRetryMode').value='off';
  if(el('prefInjectEnabled'))el('prefInjectEnabled').checked=false;
  if(el('prefInjectPos'))el('prefInjectPos').value='user_tail';
  if(el('prefInjectSkipNonStream'))el('prefInjectSkipNonStream').checked=true;
  if(el('prefInjectText'))el('prefInjectText').value='';
  if(el('prefMsg'))el('prefMsg').textContent='';
  if(el('prefsBox'))el('prefsBox').open=false;
  updatePrefsHints();
  syncPrefsUi();
}
function updatePrefsHints(){
  const modeEl=el('prefRetryMode'),hintEl=el('prefRetryHint');
  const injHint=el('prefInjectHint'),txtEl=el('prefInjectText'),cntEl=el('prefInjectCount');
  if(hintEl&&modeEl){
    const mode=modeEl.value;
    if(!currentGroupPrefs.retry_enabled){
      hintEl.className='warn';
      hintEl.textContent='管理员当前已关闭本组静默重试总开关，保存后待管理员重新开启才会生效。';
    }else if(mode==='aggressive'){
      hintEl.className='warn';
      hintEl.textContent='提示：503 最多额外 2 次，约等 10 秒、20 秒；503 重试无法确认上游此前是否已计费，大上下文开启可能成倍增加无回执额度消耗；仅在未收到任何思考或正文前生效。';
    }else if(mode==='safe'){
      hintEl.className='';
      hintEl.textContent='仅在未收到任何思考或正文前重试签名/建连失败（最多 2 次）与短暂 404/502（最多 1 次），不重试 503。';
    }else{
      hintEl.className='';
      hintEl.textContent='遇错立即返回前端，不做额外静默重试（不影响凭据自动轮换恢复）。';
    }
  }
  if(injHint){
    injHint.className=currentGroupPrefs.inject_enabled?'':'warn';
    injHint.textContent=currentGroupPrefs.inject_enabled
      ?'末条用户消息末尾会尽量保持前文不变，实际缓存命中以上游回执为准，且自动跳过工具回传轮；改系统提示词后首轮通常会重算缓存，并在符合条件的工具轮中继续生效。切后台会清空输入框，修改后请先保存。'
      :'管理员当前已关闭本组提示词注入总开关，保存后待管理员重新开启才会生效。';
  }
  if(txtEl&&cntEl)cntEl.textContent=(txtEl.value||'').length+' / 8000 字';
}
function applyMemberPrefs(p){
  if(!p||typeof p!=='object')return;
  currentGroupPrefs={
    retry_enabled:p.group_retry_enabled!==false,
    inject_enabled:p.group_inject_enabled!==false
  };
  if(el('prefRetryMode'))el('prefRetryMode').value=retryLabels[p.retry_mode]?p.retry_mode:'off';
  if(el('prefInjectEnabled'))el('prefInjectEnabled').checked=p.inject_enabled===true;
  if(el('prefInjectPos'))el('prefInjectPos').value=posLabels[p.inject_position]?p.inject_position:'user_tail';
  if(el('prefInjectSkipNonStream'))el('prefInjectSkipNonStream').checked=p.inject_skip_non_stream!==false;
  if(el('prefInjectText'))el('prefInjectText').value=typeof p.inject_text==='string'?p.inject_text:'';
  updatePrefsHints();
}
async function loadMemberPrefs(id){
  if(!session||id!==generation)return;
  prefsGetController?.abort();
  const reqSeq=++prefsSeq;
  prefsLoaded=false;
  prefsState='loading';
  syncPrefsUi();
  if(el('prefMsg'))el('prefMsg').textContent='正在读取偏好配置…';
  const ctrl=new AbortController();
  prefsGetController=ctrl;
  const activeSession=session;
  try{
    const r=await fetch('/family/api/prefs',{
      headers:{Authorization:'Bearer '+activeSession.access_token,'New-Api-User':String(activeSession.user.id)},
      cache:'no-store',redirect:'error',signal:ctrl.signal
    });
    if(id!==generation||reqSeq!==prefsSeq)return;
    if(!r.ok){
      prefsState='error';
      prefsLoaded=false;
      if(el('prefMsg'))el('prefMsg').textContent='读取偏好失败（HTTP '+r.status+'），请点击“重新读取偏好”重试。';
      syncPrefsUi();
      return;
    }
    const p=await r.json();
    if(id!==generation||reqSeq!==prefsSeq)return;
    prefsLoaded=true;
    prefsState='ready';
    applyMemberPrefs(p);
    if(el('prefMsg'))el('prefMsg').textContent='';
    syncPrefsUi();
  }catch{
    if(id!==generation||reqSeq!==prefsSeq)return;
    prefsState='error';
    prefsLoaded=false;
    if(el('prefMsg'))el('prefMsg').textContent='读取偏好失败，请点击“重新读取偏好”重试。';
    syncPrefsUi();
  }finally{
    if(id===generation&&reqSeq===prefsSeq)prefsGetController=null;
  }
}
function formatPrefsSummary(p){
  const retry=retryLabels[p?.retry_mode]||'关闭';
  const inj=p?.inject_enabled
    ?'已开（'+(posLabels[p.inject_position]||'末条用户末尾')+'，'+(p.inject_chars||0)+' 字'+(p.inject_skip_non_stream===false?'，含非流式':'，跳过非流式')+'）'
    :(p?.inject_chars>0?'已关（已存 '+p.inject_chars+' 字）':'已关');
  return '偏好：静默重试 '+retry+' · 提示词注入 '+inj;
}
const states={
  ok:['登录正常','已有成功记录，当前未检测到登录失效。'],
  pending:['待验证','凭据已保存，等待正常使用产生成功记录，无需反复导入。'],
  expired:['登录失效','请重新登录 Google 后，在下方展开“更新我的 Cookies”自助续期原号授权。恢复前无法生成，历史用量仍可查看。'],
  missing:['凭据缺失','请联系管理员检查账号绑定和登录凭据。'],
  disabled:['账号已停用','请联系管理员确认上游账号状态。'],
  unknown:['状态未知','暂时无法确认登录状态，请稍后刷新。']
};
function describe(health){
  const [label,hint]=states[health?.state]||states.unknown;
  const cooling=Object.values(health?.cooldowns||{}).filter(until=>until>Date.now()).length;
  return {label:label+(cooling?' · '+cooling+' 个模型冷却中':''),hint,
    attention:health?.state!=='ok'||cooling>0};
}
function cooldown(row,health,model){
  const until=health?.cooldowns?.[model];
  if(until>Date.now())add(row,'p','冷却中，预计 '+date(until)+' 恢复（北京时间）','warn metric');
}
function renderCongestion(congestion){
  const box=el('congestion');
  if(!box)return;
  box.replaceChildren();
  const entries=Object.entries(congestion?.models||{})
    .filter(([,v])=>v&&v.overloaded>=2)
    .sort((a,b)=>b[1].overloaded-a[1].overloaded);
  if(!entries.length){box.hidden=true;return;}
  const parts=entries.map(([key,v])=>{
    const name=titles[key]||key;
    const wait=v.avg_wait_s>0?'，均等约 '+v.avg_wait_s+' 秒':'';
    return name+'（'+v.overloaded+' 次 503'+wait+'）';
  });
  const hasCarbon=entries.some(([key])=>key==='gemini-4-carbon');
  const tip=hasCarbon
    ?'大上下文请求更容易超时，建议暂时切换 4 Neon / 3.8 Flash，或精简世界书与历史长度后重试。'
    :'大上下文请求更容易超时，建议稍等片刻、精简上下文或临时切换其他模型。';
  add(box,'b','上游高峰拥挤提示');
  add(box,'small','近 '+(congestion.window_min||15)+' 分钟全服检测到 '+parts.join('、')+'。'+tip);
  box.hidden=false;
}
let selectedGroup='family01';
function render(data,user){
  if(data.admin)return renderAdmin(data);
  renderCongestion(data.congestion);
  el('heading').textContent=data.group?groupName(data.group)+' · 我的用量':'我的用量';
  const {window:w,pools}=data.quota;
  const status=describe(data.health);
  const banner=el('health');
  banner.className=status.attention?'health attention':'health';
  add(banner,'b',status.label);
  add(banner,'small',status.hint);
  const renewBox=el('renewBox');
  if(renewBox)renewBox.open=data.health?.state==='expired'||data.health?.state==='missing';
  let attempts=0,tokens=0,uncertain=0;
  const cards=el('cards');
  cards.replaceChildren();
  for(const [key,p] of Object.entries(pools)){
    const me=p.personal;
    tokens+=me.total_tokens;
    attempts+=me.attempts;
    uncertain+=me.pending+me.unknown;
    const card=add(cards,'article');
    const row=add(card,'div','','row');
    add(row,'h3','Gemini '+titles[key]);
    add(row,'span',data.shared?'共享预估':'独享预估','tag');
    const cd=p.daily_cooldown;
    if(!cd)cooldown(card,data.health,key);
    if(cd){
      const reason={request:'次数',token:'Token',unknown:'额度'}[cd.dimension];
      add(card,'p',(cd.scope==='account'?'账号':'模型')+'每日'+reason+'冷却中，预计 '+date(cd.until_ms)+' 恢复','warn metric');
    }else if(p.reference){
      meter(card,'次数',p.estimated_remaining.requests,p.reference.requests);
      meter(card,'Token ',p.estimated_remaining.tokens,p.reference.tokens);
    }else add(card,'p','暂无该套餐的额度参考值','metric');
    add(card,'p','我已派发 '+fmt(me.attempts)+' 次 · 已确认 '+fmt(me.total_tokens)+' Token','detail');
    add(card,'small','输入 '+fmt(me.input_tokens)+' · 输出 '+fmt(me.output_tokens));
    add(card,'p',breakdown(me),'detail');
    const estNote=estimateNotice(p,!cd&&!!p.reference,data.shared);
    if(estNote)add(card,'p',estNote,'warn');
    else if(p.incomplete)add(card,'p',(data.shared?'当前共享账号':'当前账号')+'有未确认消耗，剩余估算可能偏高。','warn');
  }
  el('identity').textContent=(user.display_name||user.username||'成员')+' · #'+user.id+' · '+date(Date.now())+' 更新';
  el('tokens').textContent=fmt(tokens);
  el('summary').textContent='当前展示的模型共派发 '+fmt(attempts)+' 次 · 未知或待确认 '+uncertain+' 次';
  el('reset').textContent='预计 '+date(w.reset_ms)+' 重置 · 北京时间';
  const t=data.totals;
  el('history').replaceChildren();
  for(const [name,value] of [['上游派发',t.attempts],['已确认 Token',t.total_tokens],['输入 Token',t.input_tokens],['输出 Token',t.output_tokens]]){
    const box=add(el('history'),'div');
    add(box,'small',name);
    add(box,'b',fmt(value));
  }
  el('extra').textContent='后端请求 '+t.requests+' · 未派发 '+t.not_sent+' · 重试 '+t.retries+' · 续写 '+t.continuations+' · '+breakdown(t)+' · 缓存 '+fmt(t.cached_tokens)+' · 思考 '+fmt(t.thinking_tokens);
  el('notice').hidden=true;
  el('content').hidden=false;
}
function renderAdmin(data){
  renderCongestion(data.congestion);
  const root=el('admin');
  root.replaceChildren();
  root.hidden=false;el('notice').hidden=true;
  const accountName=a=>a.tier+' · '+a.id.slice(0,8);
  el('heading').textContent='家庭组管理';
  el('identity').textContent='管理员 · '+date(Date.now())+' 更新 · 北京时间';
  if(data.groups){
    const all=data;
    const tabs=add(root,'div','','groups');
    for(const view of all.groups){
      const title=groupName(view.group);
      const tab=add(tabs,'button',title);
      tab.setAttribute('aria-pressed',String(view.group===selectedGroup));
      const expired=view.accounts?.filter(a=>a.health?.state==='expired').length;
      add(tab,'small',view.offline?'暂时无法连接':view.lines.length+' / '+view.capacity+' 已绑定 · '+view.lines.filter(l=>!l.paused).length+' 未暂停');
      if(expired)add(tab,'small',expired+' 个账号登录失效','attention');
      tab.onclick=()=>{selectedGroup=view.group;renderAdmin(all)};
    }
    data=all.groups.find(v=>v.group===selectedGroup);
    if(data.offline){
      add(root,'article',groupName(data.group)+'暂时无法连接，请稍后刷新。另一组可独立查看。');
      return;
    }
  }
  const hero=add(root,'section','','hero');
  add(hero,'small',(data.group?groupName(data.group)+' · ':'')+'当前绑定 · 本周期已确认 Token');
  const sum=l=>Object.values(l.quota.pools).reduce((n,p)=>n+p.personal.total_tokens,0);
  add(hero,'strong',data.lines.length?fmt(data.lines.reduce((n,l)=>n+sum(l),0)):'待接入');
  add(hero,'p',data.lines.length+' / '+data.capacity+' 条线路 · '+data.accounts.length+' 个上游账号 · '+data.lines.reduce((n,l)=>n+l.active,0)+' 个在途请求');
  const device=add(root,'article','','block');
  add(device,'h2',data.paired?'设备已配对':'配对管理设备');
  add(device,'p',data.paired?'换绑、暂停、恢复仍需已登记设备验证；成员原号续期 Cookies 可在下方线路里免密钥快速操作。导入新账号或删号保留在 SSH 后台。':'查看与原号续期 Cookies 无需密钥。请通过 SSH 获取 5 分钟有效的一次性配对码，选择本机 Windows Hello 或实体安全密钥。');
  const supported=window.PublicKeyCredential && PublicKeyCredential.parseCreationOptionsFromJSON &&
    PublicKeyCredential.parseRequestOptionsFromJSON && PublicKeyCredential.prototype.toJSON;
  if(!supported)add(device,'p','此浏览器只能查看。请在新版 Edge 或 Chrome 中使用设备验证。','warn');
  if(!data.paired&&supported){
    const row=add(device,'div','','actions');
    const code=add(row,'input');
    code.type='password';code.autocomplete='off';code.placeholder='SSH 一次性配对码';
    add(row,'button','配对此设备').onclick=()=>{
      const value=code.value.trim();code.value='';
      if(value)authorize({type:'pair',code:value});
    };
  }
  const sw=add(root,'article','','block');
  add(sw,'h2','组功能总开关（免密钥）');
  const gp=data.group_prefs||{retry_enabled:true,inject_enabled:true};
  const swRow=add(sw,'div','','actions');
  const rLabel=add(swRow,'label');
  const rChk=add(rLabel,'input');rChk.type='checkbox';rChk.checked=gp.retry_enabled!==false;
  add(rLabel,'span','允许本组静默重试');
  const iLabel=add(swRow,'label');
  const iChk=add(iLabel,'input');iChk.type='checkbox';iChk.checked=gp.inject_enabled!==false;
  add(iLabel,'span','允许本组提示词注入');
  const swBtn=add(swRow,'button','保存组开关');swBtn.type='button';
  const swMsg=add(swRow,'small');swMsg.setAttribute('role','status');
  swBtn.onclick=async()=>{
    if(!session)return;
    swBtn.disabled=true;swMsg.textContent='保存中…';
    try{
      const r=await fetch('/family/api/prefs',{method:'POST',cache:'no-store',redirect:'error',
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token,'New-Api-User':String(session.user.id)},
        body:JSON.stringify({...(data.group?{group:data.group}:{}),retry_enabled:rChk.checked,inject_enabled:iChk.checked})});
      let body={};try{body=await r.json()}catch{}
      if(!r.ok){swMsg.textContent=body.error||'保存失败';return;}
      swMsg.textContent='已保存。';
      await load();
    }catch{swMsg.textContent='网络异常，请稍后重试。';}
    finally{swBtn.disabled=false;}
  };
  add(root,'h2','账号池','block');
  const accounts=add(root,'article');
  for(const a of data.accounts){
    const row=add(accounts,'div','','row');
    add(row,'b',accountName(a));
    const status=describe(a.health);
    add(row,'small',status.label,status.attention?'attention':'');
    add(row,'p',data.lines.filter(l=>l.account===a.id).map(l=>l.name).join('、')||'空闲');
  }
  if(data.waiting?.length){
    add(root,'h2','等待首次绑定','block');
    const list=add(root,'article');
    for(const m of data.waiting){
      const row=add(list,'div','','row');
      add(row,'b','线路 '+m.slot+' · '+m.name);
      add(row,'small','未绑定','tag');
    }
  }
  if(data.lines.length)add(root,'h2','成员线路 · 点击展开','block');
  for(const l of [...data.lines].sort((a,b)=>sum(b)-sum(a))){
    const box=add(root,'article','','adminline');
    const acc=data.accounts.find(a=>a.id===l.account);
    const details=add(box,'details');
    const status=describe(acc?.health||{state:'missing'});
    const line=l.draining?'换绑中 · ':l.paused?'已暂停 · ':'';
    add(details,'summary',l.name+'　'+fmt(sum(l))+' Token · '+line+status.label,status.attention?'attention':'');
    add(details,'p',status.hint);
    add(details,'p','线路 '+l.slot+' · '+(acc?accountName(acc):'账号缺失')+' · '+(l.shared?'共享':'独享')+' · 在途 '+l.active);
    add(details,'small',formatPrefsSummary(l.prefs));
    if(data.paired&&supported&&!l.draining){
      const row=add(details,'div','','actions');
      const select=add(row,'select');
      add(select,'option','选择新账号').value='';
      for(const a of data.accounts.filter(a=>a.ready&&(data.allow_shared||!data.lines.some(other=>other.account===a.id))))add(select,'option',accountName(a)+' · '+describe(a.health).label).value=a.id;
      const label=add(row,'label','允许共享 ');
      label.hidden=!data.allow_shared;
      const shared=add(label,'input');shared.type='checkbox';shared.disabled=!data.allow_shared;
      const base={group:data.group,slot:l.slot,version:l.version,paused:l.paused};
      const labelName=(data.group?groupName(data.group)+' · ':'')+l.name;
      add(row,'button','换绑').onclick=()=>{
        if(!select.value)return;
        const target=select.selectedOptions[0].textContent;
        if(confirm('将 '+labelName+' 换绑至 '+target+'（'+(shared.checked?'共享':'独享')+'）？等待期间该线路暂不接收新请求，最多等待两分钟。'))
          authorize({type:'sign',operation:{...base,action:'bind',account:select.value,shared:!!data.allow_shared&&shared.checked}});
      };
      const action=l.paused?'恢复':'暂停';
      add(row,'button',action).onclick=()=>{
        if(confirm('确认'+action+' '+labelName+' 的线路？'))authorize({type:'sign',operation:{...base,action:l.paused?'resume':'pause'}});
      };
    }
    if(!l.draining){
      const renew=add(details,'details','','renew adminrenew');
      renew.open=acc?.health?.state==='expired'||acc?.health?.state==='missing';
      add(renew,'summary','快速续期原号 Cookies（免密钥 · 仅限当前绑定原号）');
      add(renew,'p','点击“验证并续期”保存后会使用 3.5 Flash Lite 发送 1 次最小实测请求（含已暂停槽位，消耗极少量该模型额度）；若该模型冷却中或剩余时间不足将跳过测试并保持待验证。');
      const area=add(renew,'textarea');
      area.rows=3;area.autocomplete='off';area.spellcheck=false;
      area.placeholder='粘贴该成员原绑定 Google 号的 Cookies，或点下方选择 .json 文件';
      const bar=add(renew,'div','','actions');
      const picker=add(bar,'input');
      picker.type='file';picker.accept='.json,.txt,application/json,text/plain';picker.hidden=true;
      const pickBtn=add(bar,'button','选择文件');pickBtn.type='button';
      const goBtn=add(bar,'button','验证并续期','primary');goBtn.type='button';
      const msg=add(bar,'small');
      msg.setAttribute('role','status');
      pickBtn.onclick=()=>picker.click();
      picker.onchange=async()=>{
        const file=picker.files?.[0];
        picker.value='';
        if(!file)return;
        if(file.size>256*1024){msg.textContent='文件超出 256KB 限制，请只选择单个账号的导出文件。';return;}
        area.value=await file.text();
        msg.textContent='已读取文件，点击“验证并续期”提交。';
      };
      goBtn.onclick=()=>postCookieRenewal(
        {...(data.group?{group:data.group}:{}),slot:l.slot},
        msg,area,goBtn
      );
    }
    add(details,'small','预计 '+date(l.quota.window.reset_ms)+' 重置 · 账号剩余采用社区参考值');
    for(const [key,p] of Object.entries(l.quota.pools)){
      const tile=add(details,'div','','pool');
      if(!p.daily_cooldown)cooldown(tile,acc?.health,key);
      add(tile,'b',titles[key]+' · '+p.personal.attempts+' 次 · 已确认 '+fmt(p.personal.total_tokens)+' Token');
      add(tile,'small',breakdown(p.personal));
      const left=p.estimated_remaining;
      add(tile,'p',p.daily_cooldown?'日冷却至 '+date(p.daily_cooldown.until_ms):left?'账号预估剩 '+left.requests+' 次 / '+fmt(left.tokens)+' Token':'暂无参考值');
      const estNote=estimateNotice(p,!p.daily_cooldown&&!!left,l.shared);
      if(estNote)add(tile,'small',estNote,'warn');
      else if(p.incomplete)add(tile,'small','含未确认用量，剩余估算可能偏高');
    }
  }
  add(root,'footer','本周期只统计各成员当前账号下的已确认用量。'+(data.allow_shared?'共享账号的剩余量不要重复相加。':'每位成员独占一个上游账号。'));
  root.hidden=false;el('notice').hidden=true;
}
let generation=0,controller,session,busy=false;
async function authorize(payload){
  if(busy||!session)return;
  busy=true;
  const id=generation;
  const post=async body=>{
    if(id!==generation)throw new Error('会话已变化');
    const r=await fetch('/family/api/device',{method:'POST',cache:'no-store',redirect:'error',
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token,'New-Api-User':String(session.user.id)},
      body:JSON.stringify(body)});
    const result=await r.json();
    if(!r.ok)throw new Error(result.error||'操作未完成');
    return result;
  };
  try{
    const options=await post(payload);
    if(id!==generation)return;
    const credential=payload.type==='pair'?
      await navigator.credentials.create({publicKey:PublicKeyCredential.parseCreationOptionsFromJSON(options)}):
      await navigator.credentials.get({publicKey:PublicKeyCredential.parseRequestOptionsFromJSON(options)});
    await post({type:'finish',challenge:options.challenge,response:credential.toJSON()});
    if(id===generation){await load();alert('验证成功，操作已完成')}
  }catch(e){
    if(id===generation)alert(e.name==='NotAllowedError'?'已取消或设备验证超时':e.message);
  }finally{busy=false}
}
function clear(){
  loading=false;
  generation++;
  controller?.abort();
  session=null;
  el('admin').hidden=true;
  el('admin').replaceChildren();
  el('heading').textContent='家庭组';
  el('content').hidden=true;
  const ci=el('cookieInput'),cf=el('cookieFile'),cm=el('cookieMsg'),rb=el('renewBox');
  if(ci)ci.value='';
  if(cf)cf.value='';
  if(cm)cm.textContent='';
  if(rb)rb.open=false;
  resetMemberPrefs();
  const cg=el('congestion');
  if(cg){cg.replaceChildren();cg.hidden=true;}
  for(const key of ['identity','health','cards','tokens','summary','reset','history','extra','notice'])el(key).replaceChildren();
  el('notice').hidden=false;
}
let refreshAfter=0,autoAfter=0,loading=false;
function showBackoff(){
  const seconds=Math.ceil((refreshAfter-Date.now())/1000);
  if(seconds<=0)return false;
  el('notice').textContent='登录刷新过于频繁，请在 '+date(refreshAfter)+'（北京时间，约 '+seconds+' 秒后）再试。';
  return true;
}
function onVisible(){
  if(document.hidden||session||loading||showBackoff())return;
  // Hiding discards identity. Never reuse a hidden tab's token across users.
  if(Date.now()<autoAfter){
    el('notice').textContent='为保护账号信息，已隐藏用量。请点击“刷新用量”重新确认身份。';
    return;
  }
  return load();
}
async function load(){
  if(document.hidden||loading)return;
  const prior=session;
  clear();
  if(showBackoff())return;
  const id=generation;
  loading=true;
  controller=new AbortController();
  const signal=controller.signal;
  const timer=setTimeout(()=>{if(id===generation)controller.abort()},15000);
  el('notice').textContent='正在查询我的用量…';
  try{
    async function login(){
      const refresh=async()=>{
        if(id!==generation)return;
        autoAfter=Date.now()+90000;
        const r=await fetch('/api/user/auth/refresh',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal});
        if(r.status===429){
          const retry=r.headers?.get('Retry-After');
          const until=retry && /^\d+$/.test(retry)?Date.now()+Number(retry)*1000:Date.parse(retry);
          refreshAfter=Number.isFinite(until)&&until>Date.now()?until:Date.now()+60000;
        }
        if(!r.ok)throw r.status;
        const body=await r.json();
        if(id!==generation)return;
        if(!body.success||!body.data?.access_token||!body.data.user?.id)throw 401;
        session=body.data;
      };
      if(navigator.locks)await navigator.locks.request('new-api:auth-refresh',{signal},refresh);
      else await refresh();
    }
    if(prior)session=prior;
    else await login();
    if(id!==generation)return;
    const days=Number(el('range').value);
    const url='/family/api/usage'+(days?'?start_ms='+(Date.now()-days*86400000):'');
    const query=()=>fetch(url,{headers:{Authorization:'Bearer '+session.access_token,'New-Api-User':String(session.user.id)},cache:'no-store',redirect:'error',signal});
    let response=await query();
    if(response.status===401&&prior&&id===generation){
      session=null;
      await login();
      if(id!==generation)return;
      response=await query();
    }
    if(!response.ok)throw response.status;
    const data=await response.json();
    if(id===generation){
      render(data,session.user);
      if(!data.admin){
        loadMemberPrefs(id);
      }
    }
  }catch(err){
    if(id!==generation)return;
    clear();
    if(showBackoff())return;
    const box=el('notice');
    box.textContent=err===401?'请先登录 New API，然后回到此页刷新。 ':err===403?'当前账号未绑定或线路已暂停，请联系管理员。 ':'暂时无法更新，请稍后刷新。 ';
    if(err===401)add(box,'a','前往登录 ↗').href='/login';
  }finally{clearTimeout(timer);if(id===generation)loading=false}
}
let cookieBusy=false;
async function postCookieRenewal(extra,msg,input,submit){
  if(cookieBusy||!input||!session)return;
  const raw=(input.value||'').trim();
  if(!raw){
    if(msg)msg.textContent='请先粘贴 Cookies 文本或选择文件。';
    return;
  }
  if(raw.length>256*1024){
    if(msg)msg.textContent='内容超过 256KB 限制，请只导出单个 Google 账号的 Cookies。';
    return;
  }
  input.value='';
  cookieBusy=true;
  if(submit)submit.disabled=true;
  if(msg)msg.textContent='正在核对原号并更新凭据…';
  const id=generation;
  const post=()=>fetch('/family/api/cookies',{method:'POST',cache:'no-store',redirect:'error',
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token,'New-Api-User':String(session.user.id)},
    body:JSON.stringify({...extra,cookies:raw})});
  try{
    let r=await post();
    if(r.status===401&&id===generation){
      session=null;
      const rf=await fetch('/api/user/auth/refresh',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error'});
      if(rf.ok){
        const b=await rf.json();
        if(b.success&&b.data?.access_token&&b.data.user?.id){
          session=b.data;
          r=await post();
        }
      }
    }
    let result={};
    try{result=await r.json()}catch{}
    if(id!==generation)return;
    if(!r.ok){
      if(msg)msg.textContent=result.error||'更新失败，请稍后重试。';
      return;
    }
    const count=result.cookie_count;
    const tip=result.verify_note
      ?'已保存 '+count+' 条 Cookie：'+result.verify_note
      :'已更新 '+count+' 条 Cookie，状态已刷新。';
    await load();
    if(session&&el('cookieMsg')&&!extra.slot)el('cookieMsg').textContent=tip;
    else if(session&&extra.slot)alert(tip);
  }catch{
    if(id===generation&&msg)msg.textContent='网络异常，请稍后重试。';
  }finally{
    cookieBusy=false;
    if(submit)submit.disabled=false;
  }
}
async function renewCookies(){
  return postCookieRenewal({},el('cookieMsg'),el('cookieInput'),el('cookieSubmit'));
}
el('refresh').onclick=load;
el('range').onchange=load;
const cookiePick=el('cookiePick'),cookieFile=el('cookieFile'),cookieSubmit=el('cookieSubmit');
if(cookiePick&&cookieFile)cookiePick.onclick=()=>cookieFile.click();
if(cookieFile)cookieFile.onchange=async()=>{
  const file=cookieFile.files?.[0];
  cookieFile.value='';
  if(!file)return;
  if(file.size>256*1024){
    if(el('cookieMsg'))el('cookieMsg').textContent='文件超出 256KB 限制，请只选择单个账号的导出文件。';
    return;
  }
  const text=await file.text();
  if(el('cookieInput'))el('cookieInput').value=text;
  if(el('cookieMsg'))el('cookieMsg').textContent='已读取文件，点击“验证并更新”提交。';
};
if(cookieSubmit)cookieSubmit.onclick=renewCookies;
function onPrefsEdit(){
  prefsEditSeq++;
  updatePrefsHints();
  if(prefsState==='ready'&&el('prefMsg')){
    el('prefMsg').textContent='有未保存的修改（切后台会清空输入框，离开前请点击“保存偏好”）。';
  }
}
async function saveMemberPrefs(clearInject=false){
  if(!prefsLoaded||prefsState!=='ready'||!session)return;
  const msg=el('prefMsg');
  if(clearInject){
    prefsEditSeq++;
    if(el('prefInjectText'))el('prefInjectText').value='';
    if(el('prefInjectEnabled'))el('prefInjectEnabled').checked=false;
    updatePrefsHints();
  }
  const payload={
    retry_mode:el('prefRetryMode')?.value||'off',
    inject_enabled:!!el('prefInjectEnabled')?.checked,
    inject_position:el('prefInjectPos')?.value||'user_tail',
    inject_text:el('prefInjectText')?.value||'',
    inject_skip_non_stream:el('prefInjectSkipNonStream')?.checked!==false
  };
  if(payload.inject_enabled&&!payload.inject_text.trim()){
    if(msg)msg.textContent='开启提示词注入前请先填写注入词。';
    return;
  }
  prefsGetController?.abort();
  prefsGetController=null;
  const id=generation;
  const postSeq=++prefsSeq;
  const editBeforeSave=prefsEditSeq;
  prefsState='saving';
  syncPrefsUi();
  if(msg)msg.textContent='正在保存…';
  const ctrl=new AbortController();
  prefsPostController=ctrl;
  const activeSession=session;
  try{
    const r=await fetch('/family/api/prefs',{method:'POST',cache:'no-store',redirect:'error',
      signal:ctrl.signal,
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+activeSession.access_token,'New-Api-User':String(activeSession.user.id)},
      body:JSON.stringify(payload)});
    let result={};try{result=await r.json()}catch{}
    if(id!==generation||postSeq!==prefsSeq)return;
    if(!r.ok){
      prefsState='ready';
      if(msg)msg.textContent=result.error||'保存失败，请稍后重试。';
      syncPrefsUi();
      return;
    }
    prefsState='ready';
    if(prefsEditSeq!==editBeforeSave){
      currentGroupPrefs={
        retry_enabled:result.group_retry_enabled!==false,
        inject_enabled:result.group_inject_enabled!==false
      };
      updatePrefsHints();
      if(msg)msg.textContent='上一次保存已完成，当前表单仍有未保存的修改，请再次点击“保存偏好”。';
    }else{
      applyMemberPrefs(result);
      if(msg)msg.textContent=clearInject?'已清空并关闭注入，下一条请求生效。':'偏好已保存，下一条请求生效。';
    }
    syncPrefsUi();
  }catch{
    if(id===generation&&postSeq===prefsSeq){
      prefsState='ready';
      if(msg)msg.textContent='网络异常，请稍后重试。';
      syncPrefsUi();
    }
  }finally{
    if(id===generation&&postSeq===prefsSeq){
      prefsPostController=null;
      if(prefsState==='saving')prefsState='ready';
      syncPrefsUi();
    }
  }
}
for(const id of ['prefRetryMode','prefInjectEnabled','prefInjectPos','prefInjectSkipNonStream']){
  if(el(id))el(id).onchange=onPrefsEdit;
}
if(el('prefInjectText'))el('prefInjectText').oninput=onPrefsEdit;
if(el('prefSave'))el('prefSave').onclick=()=>saveMemberPrefs(false);
if(el('prefClearInject'))el('prefClearInject').onclick=()=>saveMemberPrefs(true);
if(el('prefReload'))el('prefReload').onclick=()=>{if(session&&prefsState==='error')loadMemberPrefs(generation)};
resetMemberPrefs();
window.addEventListener('pagehide',clear);
window.addEventListener('pageshow',onVisible);
document.addEventListener('visibilitychange',()=>{if(document.hidden)clear();else onVisible()});
window.addEventListener('storage',()=>{clear();el('notice').textContent='站点状态发生变化，请刷新用量。'});
