import { request } from './client'

export interface Account {
  id:string; name:string; tier:string; ready:boolean; enabled:boolean
}
export interface Line {
  slot:number; member:number; name:string; version:number; account:string; paused:boolean
  active:number; shared:boolean; draining:boolean
  quota:{ pools:Record<string,{
    personal:{attempts:number;total_tokens:number}
    estimated_remaining:{requests:number;tokens:number}|null
    incomplete:boolean; daily_cooldown:{until_ms:number}|null
  }> }
}
export const overview=()=>request<{lines:Line[],accounts:Account[],allow_shared:boolean,capacity:number}>('/api/family-admin',{cache:'no-store'})
export function update(line:Line, action:'bind'|'pause'|'resume', account='', shared=false) {
  const body={action,account,shared,version:line.version,paused:line.paused}
  return request('/api/family-admin/'+line.slot,{method:'POST',body:JSON.stringify(body)})
}
