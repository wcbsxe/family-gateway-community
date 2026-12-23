<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { Plus, RefreshCw, ArrowLeftRight } from 'lucide-vue-next'
import { overview, update, type Line, type Account } from '@/api/family'
import Modal from '@/components/ui/Modal.vue'
import CookieImportModal from '@/components/modals/CookieImportModal.vue'

const lines=ref<Line[]>([])
const accounts=ref<Account[]>([])
const selected=ref<Line>()
const target=ref('')
const shared=ref(false)
const allowShared=ref(false)
const importing=ref(false)
const busy=ref(false)
const error=ref('')
const note=ref('')
const action=ref<'bind'|'pause'|'resume'>('bind')
const labels={bind:'更换绑定',pause:'暂停线路',resume:'恢复线路'}
const account=(id:string)=>accounts.value.find(a=>a.id===id)
const owners=(id:string)=>lines.value.filter(l=>l.account===id)
const stats=computed(()=>[
  ['已绑定成员',lines.value.length],['上游账号',accounts.value.length],
  ['已开放线路',lines.value.filter(l=>!l.paused&&!l.draining).length],
  ['在途请求',lines.value.reduce((s,l)=>s+l.active,0)]])
const conflict=computed(()=>action.value==='bind' && (
  !account(target.value)?.ready ||
  owners(target.value).some(l=>l.slot!==selected.value?.slot && !(shared.value&&l.shared)) ||
  (target.value===selected.value?.account && shared.value===selected.value.shared)))
let seq=0
async function load(){
  const current=++seq
  try {
    const data=await overview()
    if(current!==seq)return
    allowShared.value=data.allow_shared
    lines.value=data.lines
    accounts.value=data.accounts
    error.value=''
  } catch(e) {
    if(current===seq)error.value=String(e)
  }
}
function edit(line:Line,op:typeof action.value){
  note.value=''
  target.value=''
  shared.value=false
  action.value=op
  selected.value=line
}
async function confirmChange(){
  if(!selected.value||busy.value||conflict.value)return
  busy.value=true
  const line=selected.value
  try {
    await update(line,action.value,target.value,shared.value)
    note.value=line.name+' · '+labels[action.value]+'成功'
  }catch(e){note.value='请核对最新线路状态 · '+String(e)}
  finally{busy.value=false;selected.value=undefined;await load()}
}
let timer:number
onMounted(()=>{load();timer=window.setInterval(()=>{if(!document.hidden&&!busy.value)load()},10000)})
onUnmounted(()=>{seq++;clearInterval(timer)})
</script>

<template>
  <div class="family space-y-5">
    <header class="flex flex-wrap items-center gap-3">
      <h2 class="text-xl font-bold mr-auto">
        家庭组管理
      </h2>
      <button
        :disabled="busy"
        @click="load"
      >
        <RefreshCw :size="15" />刷新
      </button>
      <button
        class="primary"
        :disabled="busy"
        @click="importing=true"
      >
        <Plus :size="16" />导入账号
      </button>
    </header>
    <p
      v-if="error"
      role="alert"
      class="text-red-700"
    >
      数据刷新失败，当前显示可能已过期 · {{ error }}
    </p>
    <p
      v-if="note"
      role="status"
      class="rounded-lg p-3 bg-blue-50 text-blue-800"
    >
      {{ note }}
    </p>
    <section class="grid grid-cols-2 lg:grid-cols-4 gap-3">
      <div
        v-for="[label,n] in stats"
        :key="label"
        class="card p-4"
      >
        <small>{{ label }}</small><strong class="block text-2xl mt-1">{{ n }}</strong>
      </div>
    </section>
    <section class="card divide-y divide-gray-100">
      <h3 class="p-4 font-semibold">
        成员线路 <small class="ml-2">每 10 秒刷新</small>
      </h3>
      <article
        v-for="l in lines"
        :key="l.version"
        class="p-4"
      >
        <div class="flex flex-wrap gap-3 items-center">
          <span class="bg-brand-50 text-brand-700 font-mono p-2 rounded-lg">{{ String(l.slot).padStart(2, '0') }}</span>
          <div class="min-w-24">
            <b>{{ l.name }}</b><small class="block">成员 #{{ l.member }}</small>
          </div>
          <div class="mr-auto">
            <b>{{ account(l.account)?.name || '账号缺失' }}</b>
            <small class="block">{{ account(l.account)?.tier }} · {{ l.shared?'共享':'独享' }} · {{ l.active }} 在途</small>
          </div>
          <span :class="l.draining||l.paused||!account(l.account)?.ready?'text-amber-700':'text-emerald-700'">{{ l.draining?'等待结束':l.paused?'已暂停':!account(l.account)?.ready?'凭据未就绪':'已开放' }}</span>
          <button
            :disabled="busy||l.draining||!!error"
            @click="edit(l,'bind')"
          >
            <ArrowLeftRight :size="14" />换绑
          </button>
          <button
            :disabled="busy||l.draining||!!error"
            @click="edit(l,l.paused?'resume':'pause')"
          >
            {{ l.paused?'恢复':'暂停' }}
          </button>
        </div>
        <details class="mt-2">
          <summary class="cursor-pointer text-xs text-brand-700">
            本周期个人用量与账号预估剩余
          </summary>
          <div class="grid sm:grid-cols-2 gap-2 mt-3">
            <div
              v-for="(p,key) in l.quota.pools"
              :key="key"
              class="rounded-lg bg-gray-50 p-3"
            >
              <b>{{ key }}</b><p>个人 {{ p.personal.attempts }} 次 · {{ p.personal.total_tokens.toLocaleString() }} Token</p>
              <small v-if="p.daily_cooldown">日限额冷却至 {{ new Date(p.daily_cooldown.until_ms).toLocaleString() }}</small>
              <small v-else-if="p.estimated_remaining">账号预估剩 {{ p.estimated_remaining.requests }} 次 · {{ p.estimated_remaining.tokens.toLocaleString() }} Token</small>
              <small v-else>无参考值</small><small v-if="p.incomplete"> · 统计不完整</small>
            </div>
          </div>
        </details>
      </article>
    </section>
    <section class="card p-4">
      <h3 class="font-semibold">
        上游账号池
      </h3>
      <p class="text-xs mt-1 text-gray-500">
        仅检查本地凭据文件，未验证 Google 登录状态。单账号导入请使用独立浏览器配置并关闭递归探测。
      </p>
      <div
        v-for="a in accounts"
        :key="a.id"
        class="flex flex-wrap gap-3 mt-4 items-center"
      >
        <b>{{ a.name }} · {{ a.tier }}</b><small>{{ a.id }}</small><span class="mr-auto">{{ !a.enabled?'已停用':a.ready?'凭据已存':'缺少凭据' }}</span>
        <span>{{ owners(a.id).map(l=>l.name).join('、')||'空闲' }}</span>
      </div>
    </section>
    <CookieImportModal
      :model-value="importing"
      @update:model-value="importing=$event;load()"
    />
    <Modal
      :model-value="!!selected"
      :title="labels[action]"
      @close="!busy && (selected=undefined)"
    >
      <div
        v-if="selected"
        class="family space-y-4"
      >
        <p>{{ selected.name }} · 当前账号 {{ account(selected.account)?.name }}</p>
        <template v-if="action==='bind'">
          <select
            v-model="target"
            class="border border-gray-200 p-3 rounded-lg w-full"
            :disabled="busy"
          >
            <option value="">
              选择目标账号
            </option>
            <option
              v-for="a in accounts"
              :key="a.id"
              :value="a.id"
              :disabled="!a.ready"
            >
              {{ a.name }} · {{ a.tier }} · {{ a.id }}
            </option>
          </select>
          <label v-if="allowShared"><input
            v-model="shared"
            type="checkbox"
            :disabled="busy"
          > 允许其他成员共享此账号（默认独享）</label>
          <p
            v-if="target&&conflict"
            class="text-amber-700"
          >
            绑定没有变化或与现有分配冲突。
          </p>
          <p>保留原 Key、历史和暂停状态。等待期间该线路暂不接收新请求，超过两分钟保留原绑定。</p>
        </template>
        <p v-else>
          {{ action==='pause'?'暂停后拒绝新请求，已有请求继续完成。':'恢复后允许新请求。' }}
        </p>
        <button
          class="primary"
          :disabled="busy||conflict"
          @click="confirmChange"
        >
          {{ busy?'正在处理，请稍候…':'确认'+labels[action] }}
        </button>
      </div>
    </Modal>
  </div>
</template>

<style scoped>
.family{font-size:14px;color:#223046;overflow-wrap:anywhere}
.card{background:white;border:1px solid #e4e9f1;border-radius:16px}
small{font-size:12px;color:#5c6b80}
button{display:inline-flex;align-items:center;gap:6px;padding:8px 12px;border:1px solid #dce2eb;border-radius:9px;cursor:pointer;background:white}
button.primary{background:#2463d5;color:white;border-color:#2463d5}
button:disabled{opacity:.5;cursor:default}
</style>
