// Admin Workspaces: overview, members, accounts, vps, analytics, newapi, system.
// Zero innerHTML, strict CSP compliance, plain Chinese UI copy.

import { icon } from './icons.js';
import { state, currentGroupView, isDualGroup, readVpsRemindPrefs, writeVpsRemindPrefs } from './state.js';
import {
  saveGroupPrefs,
  deviceSign,
  webauthnSupported,
  fetchAccounts,
  fetchAnalytics,
  fetchRequests,
  fetchHistory,
  fetchAudit,
  fetchSystem,
  fetchRegistry,
  mutateRegistry,
  fetchNewApiSummary,
  fetchKaringMenu,
  fetchAdminMaintenance,
  saveMaintenanceStatus,
} from './api.js';
import {
  quotaMeter,
  timeSeriesChart,
  horizontalBars,
  miniRing,
  healthSegmentBar,
} from './charts.js';
import { openHealthImportModal } from './workbench.js';
import { postCookieRenewal } from './views-member.js';
import {
  el,
  button,
  badge,
  kpiCard,
  healthBadge,
  congestionBanner,
  describeHealth,
  emptyState,
  errorBanner,
  openModal,
  openDrawer,
  confirmDialog,
  copyText,
  toast,
  formatTokens,
  formatApprox,
  formatDateCST,
  formatDuration,
  breakdownText,
  estimateNotice,
  prefsSummaryText,
  generateAnnouncement,
  groupName,
  scopeLabel,
  availableGroupScopes,
  MODEL_TITLES,
} from './components.js';

const CAT_LABELS = { entry: '入口', gateway: '网关', backend: '后端', egress: '出口', relay: '中继', proxy: '代理', client: '客户端', other: '其他' };
const NODE_STATUS_META = {
  online: ['在线', 'ok'],
  degraded: ['告警', 'warn'],
  offline: ['离线', 'err'],
  standby: ['备用', 'info'],
  maintenance: ['维护中', 'muted'],
};

function lineTotalTokens(line) {
  return Object.values(line?.quota?.pools || {}).reduce((s, p) => s + (p.personal?.total_tokens || 0), 0);
}

function formatLastUsed(raw) {
  if (!raw) return '';
  const ts = typeof raw === 'number' ? raw : Date.parse(raw);
  if (!Number.isFinite(ts)) return String(raw);
  return formatDateCST(ts);
}

function openPairingRequiredModal(navigate) {
  openModal({
    title: '需要配对管理设备',
    body: el('div', { className: 'stack-sm' },
      el('p', {
        className: 'subtle-text',
        text: !webauthnSupported()
          ? '当前浏览器不支持 WebAuthn 设备验证，请使用新版 Edge 或 Chrome 打开此页面。'
          : '换绑、首次绑定、暂停/恢复、解绑等变更操作需先通过 SSH 配对本机 Windows Hello 或实体安全密钥。',
      }),
      el('p', { className: 'muted-text', text: '提示：查看用量与“免密钥续期 Cookies”无需硬件配对。' })
    ),
    footer: (close) => [
      button('取消', { onclick: close }),
      button('前往系统与运维配对', {
        variant: 'primary',
        icon: 'shield',
        onclick: () => {
          close();
          if (typeof navigate === 'function') navigate('system');
        },
      }),
    ],
  });
}

function accountLabel(acc) {
  if (!acc) return '账号缺失';
  const base = acc.email_masked || acc.notes || acc.id?.slice(0, 8) || '未知账号';
  return (acc.tier ? acc.tier + ' · ' : '') + base;
}

function parseDateDayMs(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return null;
  const m = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) {
    const ts = Date.parse(dateStr);
    if (!Number.isFinite(ts)) return null;
    const d = new Date(ts);
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  }
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const da = Number(m[3]);
  const ms = Date.UTC(y, mo, da);
  return Number.isFinite(ms) ? ms : null;
}

function todayDayMs(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
}

export function daysUntil(dateStr, nowMs = Date.now()) {
  const target = parseDateDayMs(dateStr);
  if (target === null) return null;
  return Math.round((target - todayDayMs(nowMs)) / 86400000);
}

export function daysSince(dateStr, nowMs = Date.now()) {
  const target = parseDateDayMs(dateStr);
  if (target === null) return null;
  const diff = Math.round((todayDayMs(nowMs) - target) / 86400000);
  return diff >= 0 ? diff : null;
}

export function normalizeDateDay(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return '';
  const m = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

const INTERNAL_REMIND_TAG_RE = /^remind:(?:off|paid:\d{4}-\d{2}-\d{2})$/;

export function isInternalRemindTag(tag) {
  return typeof tag === 'string' && INTERNAL_REMIND_TAG_RE.test(tag.trim());
}

export function getMemberReminderState(profile) {
  const rawTags = Array.isArray(profile?.tags) ? profile.tags : [];
  const visibleTags = rawTags.filter((t) => typeof t === 'string' && !isInternalRemindTag(t));
  const renewalDay = normalizeDateDay(profile?.renewal_date);
  let mutedForever = false;
  let mutedForDate = '';
  for (const t of rawTags) {
    if (typeof t !== 'string') continue;
    const s = t.trim();
    if (s === 'remind:off') mutedForever = true;
    else if (s.startsWith('remind:paid:') && isInternalRemindTag(s)) mutedForDate = s.slice('remind:paid:'.length);
  }
  const mutedThisCycle = !mutedForever && Boolean(renewalDay) && mutedForDate === renewalDay;
  const mode = mutedForever ? 'off' : mutedThisCycle ? 'paid' : 'on';
  return {
    mode,
    mutedForever,
    mutedThisCycle,
    mutedForDate,
    isMuted: mutedForever || mutedThisCycle,
    visibleTags,
  };
}

export function withMemberReminderTags(visibleTags, mode, renewalDate = '') {
  const clean = (Array.isArray(visibleTags) ? visibleTags : [])
    .map((s) => String(s || '').trim())
    .filter((s) => s && !isInternalRemindTag(s));
  if (mode === 'off') {
    return [...clean.slice(0, 11), 'remind:off'];
  }
  const day = normalizeDateDay(renewalDate);
  if (mode === 'paid' && day) {
    return [...clean.slice(0, 11), `remind:paid:${day}`];
  }
  return clean.slice(0, 12);
}

export function getVpsReminderState(node, prefs = readVpsRemindPrefs()) {
  const entry = node?.id && prefs && typeof prefs === 'object' ? prefs[node.id] : null;
  const expireDay = normalizeDateDay(node?.expire_date);
  const mutedForever = entry?.mode === 'off';
  const mutedForDate = entry?.mode === 'paid' ? normalizeDateDay(entry?.date) : '';
  const mutedThisCycle = !mutedForever && Boolean(expireDay) && mutedForDate === expireDay;
  const mode = mutedForever ? 'off' : mutedThisCycle ? 'paid' : 'on';
  return {
    mode,
    mutedForever,
    mutedThisCycle,
    mutedForDate,
    isMuted: mutedForever || mutedThisCycle,
  };
}

export function setVpsReminderMode(nodeId, mode, expireDate = '') {
  if (!nodeId) return {};
  const prefs = { ...readVpsRemindPrefs() };
  if (mode === 'off') {
    prefs[nodeId] = { mode: 'off' };
  } else if (mode === 'paid') {
    const day = normalizeDateDay(expireDate);
    if (day) prefs[nodeId] = { mode: 'paid', date: day };
    else delete prefs[nodeId];
  } else {
    delete prefs[nodeId];
  }
  return writeVpsRemindPrefs(prefs);
}

export async function saveMemberReminderMode(profile, mode, group) {
  if (!profile?.member_id) throw new Error('缺少成员 ID，请先在「编辑资料」中录入成员 ID。');
  const rem = getMemberReminderState(profile);
  const targetGroup = group || profile.group || state.selectedGroup;
  const data = {
    member_id: profile.member_id,
    slot: profile.slot ?? null,
    display_name: profile.display_name || '',
    contact: profile.contact || '',
    client_app: profile.client_app || '',
    tier_label: profile.tier_label || '正式成员',
    status: profile.status || 'active',
    joined_at: profile.joined_at || '',
    renewal_date: profile.renewal_date || '',
    quota_note: profile.quota_note || '',
    tags: withMemberReminderTags(rem.visibleTags, mode, profile.renewal_date || ''),
    notes: profile.notes || '',
  };
  await mutateRegistry('member_profile_upsert', data, targetGroup);
  return data;
}

export function renewalCountdownInfo(dateStr, warnDays = 7, nowMs = Date.now(), urgentDays = 3) {
  const days = daysUntil(dateStr, nowMs);
  if (days === null) return null;
  if (days < 0) return { days, label: `已逾期 ${Math.abs(days)} 天`, tone: 'err', stage: '3d' };
  if (days === 0) return { days, label: '今日到期', tone: 'err', stage: '3d' };
  if (days <= urgentDays) return { days, label: `剩 ${days} 天`, tone: 'err', stage: '3d' };
  if (days <= warnDays) return { days, label: `剩 ${days} 天`, tone: 'warn', stage: '7d' };
  return { days, label: `剩 ${days} 天`, tone: 'ok', stage: null };
}

export function collectActiveReminders(registryData, { nowMs = Date.now(), vpsPrefs = readVpsRemindPrefs() } = {}) {
  const urgent = [];
  const upcoming = [];
  const allProfiles = registryData?.all_member_profiles?.length
    ? registryData.all_member_profiles
    : (registryData?.member_profiles || []).map((p) => ({ ...p, group: p.group || state.selectedGroup }));
  for (const p of allProfiles) {
    const rInfo = renewalCountdownInfo(p.renewal_date, 7, nowMs, 3);
    if (!rInfo || rInfo.days > 7) continue;
    const rem = getMemberReminderState(p);
    if (rem.isMuted) continue;
    const item = {
      kind: 'member',
      key: `member:${p.group || state.selectedGroup}:${p.member_id}`,
      name: p.display_name || p.roster_name || `#${p.member_id}`,
      group: p.group || state.selectedGroup,
      date: p.renewal_date,
      sub: `${groupName(p.group || state.selectedGroup)}${p.slot ? ` · 槽位 ${p.slot}` : ''}${p.client_app ? ` · ${p.client_app}` : ''}`,
      profile: p,
      rInfo,
    };
    if (rInfo.days <= 3) urgent.push(item);
    else upcoming.push(item);
  }
  const vpsNodes = (registryData?.nodes || []).filter(hasActualVpsData);
  for (const n of vpsNodes) {
    const rInfo = renewalCountdownInfo(n.expire_date, 7, nowMs, 3);
    if (!rInfo || rInfo.days > 7) continue;
    const rem = getVpsReminderState(n, vpsPrefs);
    if (rem.isMuted) continue;
    const item = {
      kind: 'vps',
      key: `vps:${n.id}`,
      name: n.name,
      date: n.expire_date,
      sub: [n.provider, n.cost_label].filter(Boolean).join(' · '),
      url: safeExternalUrl(n.provider_url),
      node: n,
      rInfo,
    };
    if (rInfo.days <= 3) urgent.push(item);
    else upcoming.push(item);
  }
  urgent.sort((a, b) => a.rInfo.days - b.rInfo.days);
  upcoming.sort((a, b) => a.rInfo.days - b.rInfo.days);
  return { urgent, upcoming, total: urgent.length + upcoming.length };
}

export function openExpiryReminderModal({ navigate, reloadRegistry, force = false } = {}) {
  const summary = collectActiveReminders(state.registryData);
  if (!force && summary.total === 0) return false;

  const container = el('div', { className: 'stack-md' });
  let modalHandle = null;

  const renderSection = (title, tone, items) => {
    if (!items.length) return null;
    return el('section', { className: 'remind-section' },
      el('div', { className: 'remind-section-head' },
        badge(title, tone, tone === 'err'),
        el('span', { className: 'muted-text', text: `${items.length} 项` })
      ),
      ...items.map((item) => {
        const isUrgent = item.rInfo.days <= 3;
        const btns = [];
        if (item.kind === 'member') {
          btns.push(
            button('已收款 · 关本期', {
              size: 'sm',
              variant: 'primary',
              icon: 'check',
              onclick: async () => {
                try {
                  await saveMemberReminderMode(item.profile, 'paid', item.group);
                  toast(`已记录 ${item.name} 本期已收款，下个日期自动恢复提醒`, 'ok');
                  if (reloadRegistry) await reloadRegistry();
                  refreshBody();
                } catch (e) {
                  toast(e.message || '保存失败', 'err');
                }
              },
            }),
            button('关闭后续提醒', {
              size: 'sm',
              onclick: async () => {
                try {
                  await saveMemberReminderMode(item.profile, 'off', item.group);
                  toast(`已关闭 ${item.name} 的后续到期提醒`, 'ok');
                  if (reloadRegistry) await reloadRegistry();
                  refreshBody();
                } catch (e) {
                  toast(e.message || '保存失败', 'err');
                }
              },
            }),
            button('去查看', {
              size: 'sm',
              variant: 'ghost',
              onclick: () => {
                modalHandle?.close();
                if (item.group && item.group !== state.selectedGroup) state.selectedGroup = item.group;
                if (navigate) navigate('members');
              },
            })
          );
        } else {
          if (item.url) {
            btns.push(
              el('a', {
                className: 'btn btn-sm btn-primary',
                href: item.url,
                target: '_blank',
                rel: 'noopener noreferrer',
              }, icon('external', 'sm'), '去续费')
            );
          }
          btns.push(
            button('已续费 · 关本期', {
              size: 'sm',
              icon: 'check',
              onclick: async () => {
                setVpsReminderMode(item.node.id, 'paid', item.node.expire_date);
                toast(`已关闭 ${item.name} 本期提醒，改新到期日后自动恢复`, 'ok');
                if (reloadRegistry) await reloadRegistry();
                refreshBody();
              },
            }),
            button('关闭后续提醒', {
              size: 'sm',
              onclick: async () => {
                setVpsReminderMode(item.node.id, 'off', item.node.expire_date);
                toast(`已关闭 ${item.name} 的后续到期提醒`, 'ok');
                if (reloadRegistry) await reloadRegistry();
                refreshBody();
              },
            })
          );
        }

        return el('div', { className: 'remind-row' + (isUrgent ? ' urgent' : '') },
          el('div', { className: 'remind-row-main' },
            el('div', { className: 'flex-row' },
              badge(item.kind === 'member' ? '成员订阅' : 'VPS 节点', item.kind === 'member' ? 'info' : 'muted'),
              el('b', { text: item.name }),
              badge(item.rInfo.label, item.rInfo.tone, isUrgent)
            ),
            el('div', { className: 'muted-text', text: `${item.date}${item.sub ? ' · ' + item.sub : ''}` })
          ),
          el('div', { className: 'remind-row-actions' }, ...btns)
        );
      })
    );
  };

  const refreshBody = () => {
    const next = collectActiveReminders(state.registryData);
    if (!next.total) {
      if (!force) {
        modalHandle?.close();
        toast('当前待提醒的到期项已全部处理', 'ok');
        return;
      }
      container.replaceChildren(emptyState('当前没有需要提醒的到期项', '未来 7 天内没有未静音的成员订阅或 VPS 节点。'));
      return;
    }
    container.replaceChildren(
      el('p', {
        className: 'subtle-text',
        text: '以下项目已进入到期前 7 天或 3 天紧急阶段；若尚未手动关闭，下次进入面板时仍会继续提醒。成员提醒状态保存在服务器（多端同步），VPS 提醒静音保存在当前浏览器。',
      }),
      renderSection('3 天内紧急 / 已逾期', 'err', next.urgent),
      renderSection('7 天内即将到期', 'warn', next.upcoming)
    );
  };

  refreshBody();
  modalHandle = openModal({
    title: '订阅与节点到期提醒',
    wide: true,
    body: container,
    footer: (close) => [
      button('稍后再看（下次进入继续提醒）', { onclick: close }),
    ],
  });
  return true;
}

export function maybeOpenExpiryReminderModal({ navigate, reloadRegistry } = {}) {
  const summary = collectActiveReminders(state.registryData);
  if (!summary.total) return false;
  return openExpiryReminderModal({ navigate, reloadRegistry, force: false });
}

function formatMbValue(mb) {
  if (!Number.isFinite(mb) || mb < 0) return '—';
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

export function formatMemDetail(availMb, totalMb, specRam = '') {
  const hasAvail = typeof availMb === 'number' && Number.isFinite(availMb) && availMb >= 0;
  const hasTotal = typeof totalMb === 'number' && Number.isFinite(totalMb) && totalMb > 0;
  if (hasAvail && hasTotal) {
    return `可用 ${formatMbValue(availMb)} / ${formatMbValue(totalMb)}`;
  }
  if (hasAvail) return `可用 ${formatMbValue(availMb)}`;
  if (specRam) return `规格 ${specRam}`;
  return '暂无内存数据';
}

export function hasActualVpsData(n) {
  if (!n || typeof n !== 'object') return false;
  const m = n.metrics && typeof n.metrics === 'object' ? n.metrics : {};
  const hasMetric = ['mem_total_mb', 'mem_avail_mb', 'disk_pct', 'load1', 'bw_month_gb', 'wg_age_sec']
    .some((k) => typeof m[k] === 'number' && Number.isFinite(m[k]));
  if (hasMetric) return true;
  if (typeof n.bandwidth_limit_gb === 'number' && Number.isFinite(n.bandwidth_limit_gb)) return true;
  if (typeof n.bandwidth_used_gb === 'number' && Number.isFinite(n.bandwidth_used_gb)) return true;
  return ['ssh_alias', 'provider', 'provider_url', 'spec_cpu', 'spec_ram', 'spec_disk', 'cost_label', 'expire_date']
    .some((k) => typeof n[k] === 'string' && n[k].trim().length > 0);
}

export function formatBwRemaining(usedGb, limitGb) {
  const hasLim = typeof limitGb === 'number' && Number.isFinite(limitGb) && limitGb > 0;
  if (!hasLim) return null;
  const used = typeof usedGb === 'number' && Number.isFinite(usedGb) && usedGb >= 0 ? usedGb : 0;
  const remainGb = Math.max(0, limitGb - used);
  const usedPct = Math.min(100, Math.round((100 * used) / limitGb));
  const remainPct = Math.max(0, 100 - usedPct);
  const fmtGb = (v) => (v >= 100 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, ''));
  return {
    remainGb,
    remainPct,
    usedPct,
    text: `剩余 ${fmtGb(remainGb)} GB（余 ${remainPct}%）`,
    shortText: `${fmtGb(remainGb)} GB (${remainPct}%)`,
    usedText: `已用 ${fmtGb(used)} / ${fmtGb(limitGb)} GB`,
  };
}

export function safeExternalUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text || text.length > 300 || /[\s\x00-\x1f\x7f]/.test(text)) return '';
  if (!/^https?:\/\//i.test(text)) return '';
  const afterScheme = text.replace(/^https?:\/\//i, '');
  const authority = afterScheme.split(/[/?#]/, 1)[0];
  if (!authority || authority.includes('@')) return '';
  return text;
}

export function formatNetworkBadge(node) {
  const m = node?.metrics || {};
  const status = node?.status || 'online';
  if (status === 'offline') return ['节点离线', 'err'];
  if (typeof m.wg_age_sec === 'number' && Number.isFinite(m.wg_age_sec)) {
    if (m.wg_age_sec > 180) return [`WG 超时 · ${Math.round(m.wg_age_sec)}s`, 'err'];
    return [`WG 正常 · ${Math.round(m.wg_age_sec)}s 前`, 'ok'];
  }
  if (typeof m.latency_ms === 'number' && Number.isFinite(m.latency_ms)) {
    const ms = Math.round(m.latency_ms);
    return [`延迟 ${ms}ms`, ms > 300 ? 'warn' : 'ok'];
  }
  if (status === 'degraded') return ['状态告警', 'warn'];
  if (status === 'standby') return ['备用待命', 'info'];
  if (status === 'maintenance') return ['维护中', 'muted'];
  return ['网络在线', 'ok'];
}

const PUBLIC_PROBE_LABELS = {
  main_family: '主入口',
  main_usage: '用量接口',
  direct_models: '直连备用',
  hk_models: '香港中转',
};

function publicProbeStrip(healthMeta, onImportClick = null) {
  const probes = Array.isArray(healthMeta?.public) ? healthMeta.public : [];
  const checkedAt = healthMeta?.checked_at || '';
  if (!probes.length) {
    return el('div', { className: 'glass-card card-pad-sm net-probe-strip' },
      el('div', { className: 'flex-row subtle-text' },
        icon('globe', 'sm'),
        el('span', { text: '尚未导入公网入口网络探测数据（导入 tools/health_check.py --json 可实时监控各入口连通与延迟）' })
      ),
      onImportClick ? button('导入体检快照', { size: 'sm', icon: 'upload', onclick: onImportClick }) : null
    );
  }
  return el('div', { className: 'glass-card card-pad-sm net-probe-strip' },
    el('div', { className: 'flex-row net-probe-list' },
      el('span', { className: 'net-probe-label' }, icon('globe', 'sm'), '公网入口'),
      ...probes.map((p) => {
        const name = PUBLIC_PROBE_LABELS[p.name] || p.name;
        const lat = typeof p.latency_s === 'number' && Number.isFinite(p.latency_s) ? ` · ${p.latency_s.toFixed(2)}s` : '';
        const text = `${name} ${p.status || 'ERR'}${lat}`;
        return badge(text, p.ok ? 'ok' : (p.severity === 'critical' ? 'err' : 'warn'), true);
      })
    ),
    checkedAt ? el('span', { className: 'muted-text mono', text: '体检于 ' + checkedAt }) : null
  );
}

// ---------- Shared Quick Modals / Drawers ----------
function openQuickRenewDrawer(view, slot, memberName, onRefresh) {
  const area = el('textarea', {
    className: 'textarea mono',
    rows: 6,
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: '粘贴该成员原绑定 Google 号的 Cookies，或点下方选择 .json 文件',
  });
  const fileInput = el('input', {
    type: 'file',
    accept: '.json,.txt,application/json,text/plain',
    hidden: true,
  });
  const msg = el('small', { className: 'subtle-text', role: 'status' });
  fileInput.onchange = async () => {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (!f) return;
    if (f.size > 256 * 1024) {
      msg.textContent = '文件超出 256KB 限制，请只选择单个账号的导出文件。';
      return;
    }
    area.value = await f.text();
    msg.textContent = '已读取文件，点击“验证并续期”提交。';
  };
  let closeDrawer = () => {};
  const goBtn = button('验证并续期', {
    variant: 'primary',
    icon: 'key',
    onclick: () => postCookieRenewal(
      { ...(view.group ? { group: view.group } : {}), slot },
      msg,
      area,
      goBtn,
      async () => {
        closeDrawer();
        await onRefresh();
      }
    ),
  });
  const drw = openDrawer({
    title: `免密钥续期 Cookies · 线路 ${slot}（${memberName}）`,
    body: el('div', { className: 'stack-md' },
      el('div', { className: 'banner banner-warn' },
        el('div', { className: 'banner-body' },
          el('div', { className: 'banner-title' }, icon('alert', 'sm'), '实测消耗提示'),
          el('span', { text: '点击“验证并续期”保存后会使用 3.5 Flash Lite 发送 1 次最小实测请求（含已暂停槽位，消耗极少量该模型额度）；若该模型冷却中或剩余时间不足将跳过测试并保持待验证。' })
        )
      ),
      area,
      el('div', { className: 'flex-row' },
        fileInput,
        button('选择文件', { size: 'sm', icon: 'upload', onclick: () => fileInput.click() }),
        msg
      )
    ),
    footer: (close) => {
      closeDrawer = close;
      return [button('关闭', { onclick: close }), goBtn];
    },
  });
  return drw;
}

function openBindModal(view, { mode, slot, memberName, memberId = 0, version = 0, paused = false }, onRefresh) {
  const candidates = (view.accounts || []).filter(
    (a) => a.ready && (view.allow_shared || !(view.lines || []).some((l) => l.account === a.id))
  );
  const sel = el('select', { className: 'select' },
    el('option', { value: '', text: candidates.length ? '请选择目标上游账号…' : '当前无可用空闲账号' }),
    ...candidates.map((a) => el('option', { value: a.id, text: `${accountLabel(a)} · ${describeHealth(a.health).label}` }))
  );
  const sharedChk = el('input', { type: 'checkbox', disabled: !view.allow_shared });
  const memberInput = el('input', {
    className: 'input',
    type: 'number',
    value: memberId ? String(memberId) : '',
    placeholder: '成员 New API ID（生产 > 1）',
  });
  const startPausedChk = el('input', { type: 'checkbox', checked: mode === 'initial_bind' ? false : paused });
  const errEl = el('div', { className: 'err-text' });

  openModal({
    title: mode === 'initial_bind' ? `首次绑定 · 线路 ${slot}（${memberName}）` : `换绑线路 · 线路 ${slot}（${memberName}）`,
    body: el('div', { className: 'stack-md' },
      !view.paired ? el('div', { className: 'banner banner-warn' }, '当前尚未配对管理设备，请先在“系统与运维”完成 WebAuthn 配对。') : null,
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '选择上游 Google 账号' }), sel),
      mode === 'initial_bind'
        ? el('label', { className: 'field' }, el('span', { className: 'field-label', text: '成员 ID（需与花名册一致）' }), memberInput)
        : null,
      view.allow_shared
        ? el('label', { className: 'check-row' }, sharedChk, el('span', { text: '允许共享此账号（仅测试环境可用）' }))
        : el('span', { className: 'muted-text', text: '生产环境强制每名成员独占一个上游账号。' }),
      mode === 'initial_bind'
        ? el('label', { className: 'check-row' }, startPausedChk, el('span', { text: '绑定后保持暂停状态' }))
        : el('p', { className: 'subtle-text', text: '换绑等待在途请求收尾期间，该线路暂不接收新请求（最多等待约 2 分钟）。' }),
      errEl
    ),
    footer: (close) => [
      button('取消', { onclick: close }),
      button(mode === 'initial_bind' ? '设备验证并绑定' : '设备验证并换绑', {
        variant: 'primary',
        disabled: !view.paired || !webauthnSupported() || !candidates.length,
        onclick: async () => {
          if (!sel.value) {
            errEl.textContent = '请先选择一个目标账号。';
            return;
          }
          const op = {
            ...(view.group ? { group: view.group } : {}),
            slot,
            version: mode === 'initial_bind' ? 0 : version,
            paused: mode === 'initial_bind' ? startPausedChk.checked : paused,
            action: mode === 'initial_bind' ? 'initial_bind' : 'bind',
            account: sel.value,
            shared: Boolean(view.allow_shared && sharedChk.checked),
          };
          if (mode === 'initial_bind') {
            const mId = Number(memberInput.value);
            if (!Number.isSafeInteger(mId) || mId <= 0) {
              errEl.textContent = '请填写有效的成员 ID。';
              return;
            }
            op.member = mId;
          }
          try {
            await deviceSign({ type: 'sign', operation: op });
            toast('设备验证通过，绑定已更新', 'ok');
            close();
            await onRefresh();
          } catch (e) {
            errEl.textContent = e.message || '操作未完成';
          }
        },
      }),
    ],
  });
}

function openMemberProfileModal(existing, group, onSaved) {
  const isEdit = Boolean(existing?.member_id);
  const idInput = el('input', { className: 'input', type: 'number', value: existing?.member_id || '', disabled: isEdit, placeholder: '例如 2' });
  const slotInput = el('input', { className: 'input', type: 'number', value: existing?.slot ?? '', placeholder: '1 - 10' });
  const nameInput = el('input', { className: 'input', value: existing?.display_name || '', placeholder: '昵称或备注名' });
  const contactInput = el('input', { className: 'input', value: existing?.contact || '', placeholder: '微信/TG/联系方式' });
  const clientInput = el('input', { className: 'input', value: existing?.client_app || '', placeholder: '如 SillyTavern / NextChat' });
  const tierInput = el('input', { className: 'input', value: existing?.tier_label || '正式成员' });
  const statusSel = el('select', { className: 'select' },
    el('option', { value: 'active', selected: (existing?.status || 'active') === 'active', text: '正常' }),
    el('option', { value: 'paused', selected: existing?.status === 'paused', text: '暂停' }),
    el('option', { value: 'pending', selected: existing?.status === 'pending', text: '待接入' }),
    el('option', { value: 'retired', selected: existing?.status === 'retired', text: '已退出' })
  );
  const joinedInput = el('input', { className: 'input', value: existing?.joined_at || '', placeholder: 'YYYY-MM-DD' });
  const renewalInput = el('input', { className: 'input', value: existing?.renewal_date || '', placeholder: 'YYYY-MM-DD' });
  const remState = getMemberReminderState(existing);
  const remindSel = el('select', { className: 'select' },
    el('option', { value: 'on', selected: remState.mode === 'on', text: '开启（前 7 天 / 3 天提醒）' }),
    el('option', { value: 'paid', selected: remState.mode === 'paid', text: '本期已收款（仅静音当前到期日）' }),
    el('option', { value: 'off', selected: remState.mode === 'off', text: '关闭后续提醒（一直静音）' })
  );
  const tagsInput = el('input', { className: 'input', value: remState.visibleTags.join(', '), placeholder: '逗号分隔，如 酒馆, 长文' });
  const quotaNoteInput = el('input', { className: 'input', value: existing?.quota_note || '', placeholder: '如 仅使用 4 Neon / 3.8 Flash' });
  const notesInput = el('textarea', { className: 'textarea', rows: 2, value: existing?.notes || '', placeholder: '成员备注（严禁填写密码或令牌）' });
  const errEl = el('div', { className: 'err-text' });

  openModal({
    title: isEdit ? `编辑成员资料 · #${existing.member_id}` : '录入成员资料',
    wide: true,
    body: el('div', { className: 'stack-md' },
      el('div', { className: 'form-grid-2' },
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: 'New API 成员 ID' }), idInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '对应线路槽位' }), slotInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '成员昵称' }), nameInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '联系方式' }), contactInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '常用客户端' }), clientInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '成员等级' }), tierInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '状态' }), statusSel),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '标签（逗号分隔）' }), tagsInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '加入日期' }), joinedInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '续期提醒日期' }), renewalInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '到期提醒设置' }), remindSel)
      ),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '额度约定备注' }), quotaNoteInput),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '备注' }), notesInput),
      errEl
    ),
    footer: (close) => [
      button('取消', { onclick: close }),
      button('保存资料', {
        variant: 'primary',
        onclick: async () => {
          const member_id = Number(idInput.value);
          if (!Number.isSafeInteger(member_id) || member_id <= 0) {
            errEl.textContent = '请填写有效的成员 ID。';
            return;
          }
          const slotVal = slotInput.value.trim();
          const rawVisibleTags = tagsInput.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
          const renewalVal = renewalInput.value.trim();
          const data = {
            member_id,
            slot: slotVal ? Number(slotVal) : null,
            display_name: nameInput.value.trim(),
            contact: contactInput.value.trim(),
            client_app: clientInput.value.trim(),
            tier_label: tierInput.value.trim() || '正式成员',
            status: statusSel.value,
            joined_at: joinedInput.value.trim(),
            renewal_date: renewalVal,
            quota_note: quotaNoteInput.value.trim(),
            tags: withMemberReminderTags(rawVisibleTags, remindSel.value, renewalVal),
            notes: notesInput.value.trim(),
          };
          try {
            await mutateRegistry('member_profile_upsert', data, group);
            toast('成员资料已保存', 'ok');
            close();
            if (onSaved) await onSaved();
          } catch (e) {
            errEl.textContent = e.message || '保存失败';
          }
        },
      }),
    ],
  });
}

// ---------- 1. Overview Workspace ----------
export function renderOverview(container, { onRefresh, reloadRegistry, navigate }) {
  const overview = state.overview;
  const view = currentGroupView(overview);
  const root = el('div', { className: 'stack-lg' });

  if (!view || view.offline) {
    const tail = overview?.groups?.length > 2 ? '其余家庭组可独立查看。' : '另一组可独立查看。';
    root.append(errorBanner(groupName(state.selectedGroup) + '暂时无法连接，请稍后刷新。' + tail, onRefresh));
    container.replaceChildren(root);
    return;
  }

  root.append(congestionBanner(overview.congestion, 'congestion'));

  const totalTokens = (view.lines || []).reduce((n, l) => n + lineTotalTokens(l), 0);
  const totalActive = (view.lines || []).reduce((n, l) => n + (l.active || 0), 0);
  const expiredAccounts = (view.accounts || []).filter((a) => a.health?.state === 'expired' || a.health?.state === 'missing');
  const coolingCount = (view.accounts || []).filter((a) => Object.values(a.health?.cooldowns || {}).some((u) => u > Date.now())).length;
  const nodes = state.registryData?.nodes || [];
  const vpsNodes = nodes.filter(hasActualVpsData);
  const healthMeta = state.registryData?.health_meta || null;
  const allProfiles = state.registryData?.all_member_profiles?.length
    ? state.registryData.all_member_profiles
    : (state.registryData?.member_profiles || []).map((p) => ({ ...p, group: state.selectedGroup }));
  const vpsAlertNodes = vpsNodes.filter((n) => {
    if (n.status === 'offline' || n.status === 'degraded') return true;
    const d = daysUntil(n.expire_date);
    return d !== null && d <= 7 && !getVpsReminderState(n).isMuted;
  });
  const expiringMembers = allProfiles
    .map((p) => ({ profile: p, info: renewalCountdownInfo(p.renewal_date, 7), rem: getMemberReminderState(p) }))
    .filter((item) => item.info !== null && item.info.days <= 7 && !item.rem.isMuted)
    .sort((a, b) => a.info.days - b.info.days);

  // Hero welcome
  root.append(
    el('section', { className: 'hero-banner' },
      el('div', { className: 'hero-row' },
        el('div', {},
          el('div', { className: 'hero-kicker', text: (isDualGroup(overview) ? groupName(view.group) + ' · ' : '') + '柔光科技统一控制台' }),
          el('div', { className: 'hero-title tabular', text: (view.lines?.length ? formatTokens(totalTokens) + ' Token' : '待接入线路') }),
          el('div', { className: 'hero-sub', text: `当前绑定 ${view.lines?.length || 0} / ${view.capacity} 条线路 · ${view.accounts?.length || 0} 个上游账号 · ${totalActive} 个在途请求 · ${formatDateCST(Date.now())} 更新` })
        ),
        el('div', { className: 'flex-row' },
          button('进入架构工作台', { variant: 'primary', icon: 'workbench', onclick: () => navigate('workbench') }),
          button('成员与线路', { icon: 'members', onclick: () => navigate('members') })
        )
      )
    )
  );

  // 4 KPI Cards
  const totalAlertCount = expiredAccounts.length + vpsAlertNodes.length + expiringMembers.length;
  root.append(
    el('section', { className: 'kpi-grid' },
      kpiCard('已绑定线路', `${view.lines?.length || 0} / ${view.capacity}`, `${(view.lines || []).filter((l) => !l.paused).length} 条正常运行`, 'members'),
      kpiCard('本周期已确认', formatApprox(totalTokens), '仅计当前绑定账号回执', 'activity'),
      kpiCard('实时在途请求', String(totalActive), coolingCount ? `${coolingCount} 个账号模型冷却中` : '上游连接平稳', 'clock'),
      kpiCard('待处理告警', String(totalAlertCount), `${expiredAccounts.length} 失效 · ${vpsAlertNodes.length} 节点 · ${expiringMembers.length} 成员续费`, 'alert')
    )
  );

  // Action Needed Queue + Group Health
  const queueItems = [];
  for (const acc of expiredAccounts) {
    const line = (view.lines || []).find((l) => l.account === acc.id);
    queueItems.push(el('div', { className: 'queue-item' },
      el('div', { className: 'flex-row' },
        badge('账号失效', 'err', true),
        el('b', { text: accountLabel(acc) }),
        line ? el('span', { className: 'subtle-text', text: `绑定：线路 ${line.slot} ${line.name}` }) : el('span', { className: 'muted-text', text: '未绑定' })
      ),
      line
        ? button('免密钥续期', { size: 'sm', variant: 'primary', icon: 'key', onclick: () => openQuickRenewDrawer(view, line.slot, line.name, onRefresh) })
        : button('前往账号池', { size: 'sm', onclick: () => navigate('accounts') })
    ));
  }
  for (const w of view.waiting || []) {
    queueItems.push(el('div', { className: 'queue-item' },
      el('div', { className: 'flex-row' },
        badge('待首次绑定', 'info', true),
        el('b', { text: `线路 ${w.slot} · ${w.name}` })
      ),
      button('去首次绑定', { size: 'sm', onclick: () => openBindModal(view, { mode: 'initial_bind', slot: w.slot, memberName: w.name }, onRefresh) })
    ));
  }
  for (const item of expiringMembers.slice(0, 4)) {
    const p = item.profile;
    queueItems.push(el('div', { className: 'queue-item' },
      el('div', { className: 'flex-row' },
        badge(item.info.label, item.info.tone, true),
        el('b', { text: p.display_name || p.roster_name || `#${p.member_id}` }),
        el('span', { className: 'muted-text', text: `${groupName(p.group || view.group)} · 续费 ${p.renewal_date}` })
      ),
      button('查看成员', {
        size: 'sm',
        onclick: () => {
          if (p.group && p.group !== state.selectedGroup) state.selectedGroup = p.group;
          navigate('members');
        },
      })
    ));
  }
  for (const n of vpsAlertNodes.slice(0, 4)) {
    const rInfo = renewalCountdownInfo(n.expire_date, 7);
    const reason = n.status === 'offline' ? '节点离线' : n.status === 'degraded' ? '状态告警' : (rInfo?.label || '即将到期');
    const url = safeExternalUrl(n.provider_url);
    queueItems.push(el('div', { className: 'queue-item' },
      el('div', { className: 'flex-row' },
        badge(reason, n.status === 'offline' ? 'err' : (rInfo && rInfo.days <= 3 ? 'err' : 'warn'), true),
        el('b', { text: n.name }),
        n.region ? el('span', { className: 'muted-text', text: n.region }) : null
      ),
      el('div', { className: 'flex-row' },
        url
          ? el('a', {
              className: 'btn btn-sm btn-primary',
              href: url,
              target: '_blank',
              rel: 'noopener noreferrer',
            }, icon('external', 'sm'), rInfo && rInfo.days <= 7 ? '去续费' : '官网')
          : null,
        button('工作台定位', {
          size: 'sm',
          onclick: () => {
            state.highlightNodeId = n.id;
            navigate('workbench');
          },
        })
      )
    ));
  }

  const healthCounts = { ok: 0, pending: 0, cooling: 0, expired: 0, paused: 0 };
  for (const l of view.lines || []) {
    const acc = (view.accounts || []).find((a) => a.id === l.account);
    if (l.paused) healthCounts.paused += 1;
    else if (acc?.health?.state === 'expired' || acc?.health?.state === 'missing') healthCounts.expired += 1;
    else if (Object.values(acc?.health?.cooldowns || {}).some((u) => u > Date.now())) healthCounts.cooling += 1;
    else if (acc?.health?.state === 'pending') healthCounts.pending += 1;
    else healthCounts.ok += 1;
  }

  const leftCol = el('div', { className: 'glass-card card-pad stack-md' },
    el('div', { className: 'card-title-row' },
      el('h2', { className: 'card-title' }, icon('alert', 'sm'), '待办与告警队列'),
      badge(queueItems.length ? queueItems.length + ' 项待处理' : '全部正常', queueItems.length ? 'warn' : 'ok')
    ),
    queueItems.length
      ? el('div', { className: 'stack-sm' }, ...queueItems)
      : emptyState('一切运行平稳', '当前没有失效账号、待绑定槽位或告警节点。')
  );

  // Dual-group comparison + Group feature switches
  const gp = view.group_prefs || {
    retry_enabled: true,
    inject_enabled: true,
    first_token_redraw_enabled: true,
    auto_continue_enabled: true,
  };
  const rChk = el('input', { type: 'checkbox', checked: gp.retry_enabled !== false });
  const frChk = el('input', { type: 'checkbox', checked: gp.first_token_redraw_enabled !== false });
  const acChk = el('input', { type: 'checkbox', checked: gp.auto_continue_enabled !== false });
  const iChk = el('input', { type: 'checkbox', checked: gp.inject_enabled !== false });
  const swMsg = el('small', { className: 'subtle-text', role: 'status' });
  const swBtn = button('保存组开关', {
    size: 'sm',
    variant: 'primary',
    onclick: async () => {
      swBtn.disabled = true;
      swMsg.textContent = '保存中…';
      try {
        await saveGroupPrefs(view.group, rChk.checked, iChk.checked, {
          first_token_redraw_enabled: frChk.checked,
          auto_continue_enabled: acChk.checked,
        });
        toast('组功能总开关已保存', 'ok');
        await onRefresh();
      } catch (e) {
        swMsg.textContent = e.message || '保存失败';
      } finally {
        swBtn.disabled = false;
      }
    },
  });

  const rightCol = el('div', { className: 'stack-md' },
    el('div', { className: 'glass-card card-pad stack-sm' },
      el('div', { className: 'card-title-row' },
        el('h2', { className: 'card-title' }, icon('activity', 'sm'), '线路健康分布'),
        el('span', { className: 'muted-text', text: `${view.lines?.length || 0} 条已绑定` })
      ),
      healthSegmentBar(healthCounts),
      el('div', { className: 'flex-row subtle-text' },
        badge(`正常 ${healthCounts.ok}`, 'ok'),
        badge(`待验证 ${healthCounts.pending}`, 'info'),
        badge(`冷却 ${healthCounts.cooling}`, 'warn'),
        badge(`失效 ${healthCounts.expired}`, 'err'),
        badge(`暂停 ${healthCounts.paused}`, 'muted')
      )
    ),
    el('div', { className: 'glass-card card-pad stack-sm' },
      el('h2', { className: 'card-title' }, icon('sparkles', 'sm'), '组功能总开关（免密钥）'),
      el('label', { className: 'check-row' }, rChk, el('span', { text: '允许本组静默重试' })),
      el('label', { className: 'check-row' }, frChk, el('span', { text: '允许本组慢节点首包重抽（超时未思考自动换节点，最多 2 次）' })),
      el('label', { className: 'check-row' }, acChk, el('span', { text: '允许本组断流自动续写（长回复中断自动低思考续写与保底提示）' })),
      el('label', { className: 'check-row' }, iChk, el('span', { text: '允许本组提示词注入' })),
      el('div', { className: 'flex-row' }, swBtn, swMsg)
    )
  );

  root.append(el('section', { className: 'grid-2' }, leftCol, rightCol));

  // Unified Resource & Renewal Monitoring Cockpit
  const monitorNodes = vpsNodes;
  const vpsMonitorCard = el('div', { className: 'glass-card card-pad stack-sm' },
    el('div', { className: 'card-title-row' },
      el('h2', { className: 'card-title' }, icon('vps', 'sm'), 'VPS 资源与网络监控'),
      button('全部节点', { size: 'sm', variant: 'ghost', icon: 'arrowRight', onclick: () => navigate('vps') })
    ),
    monitorNodes.length
      ? el('div', { className: 'table-wrap' },
          el('table', { className: 'data-table monitor-table' },
            el('thead', {},
              el('tr', {},
                el('th', { text: '节点' }),
                el('th', { text: '网络状态' }),
                el('th', { text: '可用内存' }),
                el('th', { text: '剩余流量' })
              )
            ),
            el('tbody', {},
              ...monitorNodes.map((n) => {
                const [netLabel, netTone] = formatNetworkBadge(n);
                const bw = formatBwRemaining(n.bandwidth_used_gb, n.bandwidth_limit_gb);
                const rInfo = renewalCountdownInfo(n.expire_date, 7);
                const url = safeExternalUrl(n.provider_url);
                return el('tr', { className: 'monitor-row', onclick: () => navigate('vps') },
                  el('td', {},
                    el('div', { style: { fontWeight: '600' }, text: n.name }),
                    el('div', { className: 'flex-row' },
                      el('span', { className: 'muted-text mono', text: n.region || n.id }),
                      url
                        ? el('a', {
                            className: 'monitor-link',
                            href: url,
                            target: '_blank',
                            rel: 'noopener noreferrer',
                            onclick: (e) => e.stopPropagation(),
                          }, rInfo && rInfo.days <= 7 ? '续费 ↗' : '官网 ↗')
                        : null
                    )
                  ),
                  el('td', {}, badge(netLabel, netTone, true)),
                  el('td', { className: 'tabular', text: formatMemDetail(n.metrics?.mem_avail_mb, n.metrics?.mem_total_mb, n.spec_ram) }),
                  el('td', { className: 'tabular' },
                    bw
                      ? el('span', { className: bw.remainPct <= 15 ? 'err-text' : bw.remainPct <= 30 ? 'warn-text' : '', text: bw.shortText })
                      : el('span', { className: 'muted-text', text: '未配置' })
                  )
                );
              })
            )
          )
        )
      : emptyState('暂无 VPS 监控数据', '前往「VPS 与节点」录入或导入体检快照。'),
    healthMeta?.public?.length
      ? el('div', { className: 'monitor-public-row' },
          el('span', { className: 'muted-text', text: '公网入口：' }),
          ...healthMeta.public.map((p) => {
            const name = PUBLIC_PROBE_LABELS[p.name] || p.name;
            const lat = typeof p.latency_s === 'number' ? ` ${p.latency_s.toFixed(2)}s` : '';
            return badge(`${name} ${p.status || 'ERR'}${lat}`, p.ok ? 'ok' : 'warn', true);
          })
        )
      : null
  );

  const radarItems = [];
  for (const p of allProfiles) {
    const rInfo = renewalCountdownInfo(p.renewal_date, 7);
    if (!rInfo) continue;
    const rem = getMemberReminderState(p);
    const joined = daysSince(p.joined_at);
    radarItems.push({
      sortDays: rInfo.days,
      typeLabel: `成员 · ${groupName(p.group || state.selectedGroup)}`,
      typeTone: 'info',
      name: p.display_name || p.roster_name || `#${p.member_id}`,
      date: p.renewal_date,
      sub: joined !== null ? `已加入 ${joined} 天` : (p.client_app || ''),
      rInfo,
      isMuted: rem.isMuted,
      onclick: () => {
        if (p.group && p.group !== state.selectedGroup) state.selectedGroup = p.group;
        navigate('members');
      },
    });
  }
  for (const n of vpsNodes) {
    const rInfo = renewalCountdownInfo(n.expire_date, 7);
    if (!rInfo) continue;
    const rem = getVpsReminderState(n);
    radarItems.push({
      sortDays: rInfo.days,
      typeLabel: 'VPS 节点',
      typeTone: 'muted',
      name: n.name,
      date: n.expire_date,
      sub: n.cost_label || n.provider || '',
      url: safeExternalUrl(n.provider_url),
      rInfo,
      isMuted: rem.isMuted,
      onclick: () => navigate('vps'),
    });
  }
  radarItems.sort((a, b) => a.sortDays - b.sortDays);

  const renewalRadarCard = el('div', { className: 'glass-card card-pad stack-sm' },
    el('div', { className: 'card-title-row' },
      el('h2', { className: 'card-title' }, icon('clock', 'sm'), '成员与 VPS 续费倒计时'),
      el('div', { className: 'flex-row' },
        badge(`${radarItems.length} 项在监控`, radarItems.some((i) => !i.isMuted && i.sortDays <= 7) ? 'warn' : 'ok'),
        button('到期提醒弹窗', {
          size: 'sm',
          variant: 'ghost',
          icon: 'alert',
          onclick: () => openExpiryReminderModal({ navigate, reloadRegistry: reloadRegistry || onRefresh, force: true }),
        })
      )
    ),
    radarItems.length
      ? el('div', { className: 'radar-list' },
          ...radarItems.slice(0, 8).map((item) =>
            el('div', { className: 'radar-row-wrap' },
              el('button', { type: 'button', className: 'radar-row', onclick: item.onclick },
                el('div', { className: 'radar-main' },
                  el('div', { className: 'flex-row' },
                    badge(item.typeLabel, item.typeTone),
                    el('b', { text: item.name }),
                    item.isMuted ? badge('已免提醒', 'muted') : null
                  ),
                  el('div', { className: 'muted-text' },
                    `${item.date}` + (item.sub ? ` · ${item.sub}` : '')
                  )
                ),
                badge(item.rInfo.label, item.isMuted ? 'muted' : item.rInfo.tone, !item.isMuted && item.rInfo.days <= 3)
              ),
              item.url
                ? el('a', {
                    className: 'btn btn-sm radar-link' + (!item.isMuted && item.rInfo.days <= 7 ? ' btn-primary' : ''),
                    href: item.url,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                  }, !item.isMuted && item.rInfo.days <= 7 ? '去续费' : '官网', icon('external', 'sm'))
                : null
            )
          )
        )
      : emptyState('暂无到期日期记录', '在成员档案或 VPS 节点填写续费日期后自动汇总。')
  );

  root.append(el('section', { className: 'grid-2' }, vpsMonitorCard, renewalRadarCard));

  // Dual group comparison
  if (isDualGroup(overview)) {
    root.append(
      el('section', { className: 'glass-card card-pad stack-sm' },
        el('h2', { className: 'card-title' }, icon('server', 'sm'), '双家庭组对比'),
        el('div', { className: 'grid-2' },
          ...overview.groups.map((g) => {
            const gTok = g.offline ? 0 : (g.lines || []).reduce((n, l) => n + lineTotalTokens(l), 0);
            const gAct = g.offline ? 0 : (g.lines || []).reduce((n, l) => n + (l.active || 0), 0);
            const gExp = g.offline ? 0 : (g.accounts || []).filter((a) => a.health?.state === 'expired').length;
            return el('div', { className: 'pool-mini stack-sm' },
              el('div', { className: 'flex-between' },
                el('b', { text: groupName(g.group) }),
                g.offline ? badge('离线', 'err', true) : badge(gExp ? `${gExp} 异常` : '在线', gExp ? 'warn' : 'ok', true)
              ),
              g.offline
                ? el('span', { className: 'err-text', text: '暂时无法连接，请稍后刷新。' })
                : el('span', { className: 'subtle-text', text: `${g.lines.length}/${g.capacity} 绑定 · ${gAct} 在途 · ${formatApprox(gTok)} Token` })
            );
          })
        )
      )
    );
  }

  // Quick Slot Matrix
  const slotTiles = [];
  for (const l of [...(view.lines || [])].sort((a, b) => a.slot - b.slot)) {
    const acc = (view.accounts || []).find((a) => a.id === l.account);
    const info = describeHealth(acc?.health);
    slotTiles.push(el('div', { className: 'slot-tile', onclick: () => navigate('members') },
      el('div', { className: 'flex-between' },
        el('b', { text: `槽位 ${l.slot}` }),
        el('span', { className: 'status-dot ' + (l.paused ? 'muted' : info.tone) })
      ),
      el('div', { className: 'subtle-text', text: l.name }),
      el('div', { className: 'tabular', style: { fontWeight: '600' }, text: formatApprox(lineTotalTokens(l)) }),
      el('div', { className: 'muted-text', text: l.paused ? '已暂停' : l.draining ? '换绑中' : `在途 ${l.active}` })
    ));
  }
  for (const w of view.waiting || []) {
    slotTiles.push(el('div', { className: 'slot-tile', onclick: () => openBindModal(view, { mode: 'initial_bind', slot: w.slot, memberName: w.name }, onRefresh) },
      el('div', { className: 'flex-between' },
        el('b', { text: `槽位 ${w.slot}` }),
        badge('待绑定', 'info')
      ),
      el('div', { className: 'subtle-text', text: w.name }),
      el('div', { className: 'muted-text', text: '点击首次绑定' })
    ));
  }

  root.append(
    el('section', { className: 'glass-card card-pad stack-sm' },
      el('div', { className: 'card-title-row' },
        el('h2', { className: 'card-title' }, icon('members', 'sm'), '快速槽位矩阵'),
        button('管理全部线路', { size: 'sm', variant: 'ghost', icon: 'arrowRight', onclick: () => navigate('members') })
      ),
      el('div', { className: 'slot-matrix' }, ...slotTiles)
    )
  );

  container.replaceChildren(root);
}

// ---------- 2. Members & Slots Workspace ----------
export function renderMembers(container, { onRefresh, reloadRegistry, navigate }) {
  const refreshReg = reloadRegistry || onRefresh;
  const view = currentGroupView();
  if (!view || view.offline) {
    container.replaceChildren(errorBanner(groupName(state.selectedGroup) + '暂时无法连接，请稍后刷新。', onRefresh));
    return;
  }

  const profiles = state.registryData?.member_profiles || [];
  const profileBySlot = new Map();
  for (const p of profiles) {
    if (p.slot) profileBySlot.set(p.slot, p);
  }

  let search = '';
  let filter = 'all';

  const listWrap = el('div', { className: 'stack-md' });
  const searchInput = el('input', {
    className: 'input',
    placeholder: '搜索成员昵称、槽位、标签、备注…',
    oninput: () => {
      search = searchInput.value.trim().toLowerCase();
      renderList();
    },
  });

  const pills = el('div', { className: 'filter-pills' });
  const renderPills = () => {
    pills.replaceChildren(
      ...[['all', '全部'], ['active', '正常'], ['expiring', '7天内续费'], ['attention', '需关注'], ['paused', '已暂停'], ['waiting', '待绑定']].map(([k, lbl]) =>
        el('button', {
          type: 'button',
          className: 'pill-btn' + (filter === k ? ' active' : ''),
          text: lbl,
          onclick: () => {
            filter = k;
            renderPills();
            renderList();
          },
        })
      )
    );
  };

  function buildLifecycleRow(prof) {
    if (!prof || (!prof.joined_at && !prof.renewal_date && !prof.quota_note)) return null;
    const joinedDays = daysSince(prof.joined_at);
    const rInfo = renewalCountdownInfo(prof.renewal_date, 7);
    const rem = getMemberReminderState(prof);
    const applyMode = async (mode, okMsg) => {
      try {
        await saveMemberReminderMode(prof, mode, view.group);
        toast(okMsg, 'ok');
        if (refreshReg) await refreshReg();
      } catch (e) {
        toast(e.message || '保存失败', 'err');
      }
    };
    const remindActions = [];
    if (prof.member_id && prof.renewal_date) {
      if (rem.isMuted) {
        remindActions.push(
          badge(rem.mutedForever ? '已关后续提醒' : '本期已收款', 'muted'),
          button('恢复提醒', { size: 'sm', variant: 'ghost', onclick: () => applyMode('on', '已恢复到期提醒') })
        );
      } else if (rInfo && rInfo.days <= 7) {
        remindActions.push(
          button('已收款 · 关本期', { size: 'sm', onclick: () => applyMode('paid', '已标记本期已收款，下个日期自动恢复提醒') }),
          button('关后续提醒', { size: 'sm', variant: 'ghost', onclick: () => applyMode('off', '已关闭该成员的后续到期提醒') })
        );
      } else {
        remindActions.push(
          button('关提醒', { size: 'sm', variant: 'ghost', onclick: () => applyMode('off', '已关闭该成员的后续到期提醒') })
        );
      }
    }
    return el('div', { className: 'lifecycle-row' },
      prof.joined_at
        ? el('span', { className: 'chip mono', text: `加入 ${prof.joined_at}` + (joinedDays !== null ? `（已加入 ${joinedDays} 天）` : '') })
        : null,
      prof.renewal_date
        ? el('span', { className: 'flex-row' },
            el('span', { className: 'subtle-text mono', text: `续费 ${prof.renewal_date}` }),
            rInfo ? badge(rInfo.label, rem.isMuted ? 'muted' : rInfo.tone, !rem.isMuted && rInfo.days <= 3) : null,
            ...remindActions
          )
        : null,
      prof.quota_note ? el('span', { className: 'chip', text: prof.quota_note }) : null
    );
  }

  function renderList() {
    listWrap.replaceChildren();
    const lines = [...(view.lines || [])].sort((a, b) => a.slot - b.slot);
    const waiting = [...(view.waiting || [])].sort((a, b) => a.slot - b.slot);
    let shown = 0;

    for (const l of lines) {
      const acc = (view.accounts || []).find((a) => a.id === l.account);
      const prof = profileBySlot.get(l.slot) || null;
      const info = describeHealth(acc?.health);
      const rInfo = renewalCountdownInfo(prof?.renewal_date, 7);
      const rem = getMemberReminderState(prof);
      if (filter === 'waiting') continue;
      if (filter === 'paused' && !l.paused) continue;
      if (filter === 'expiring' && !(rInfo && rInfo.days <= 7 && !rem.isMuted)) continue;
      if (filter === 'attention' && !info.attention && !l.draining) continue;
      if (filter === 'active' && (l.paused || info.attention)) continue;

      const haystack = [l.name, String(l.slot), prof?.display_name, prof?.contact, prof?.client_app, prof?.notes, ...rem.visibleTags].join(' ').toLowerCase();
      if (search && !haystack.includes(search)) continue;
      shown += 1;

      const poolCards = [];
      for (const [key, p] of Object.entries(l.quota?.pools || {})) {
        const cd = p.daily_cooldown;
        const estNote = estimateNotice(p, !cd && Boolean(p.reference), l.shared);
        poolCards.push(el('div', { className: 'pool-mini stack-sm' },
          el('div', { className: 'flex-between' },
            el('b', { text: MODEL_TITLES[key] || key }),
            el('span', { className: 'muted-text', text: `${p.personal.attempts} 次 · ${formatApprox(p.personal.total_tokens)}` })
          ),
          cd
            ? el('div', { className: 'warn-text', text: `日冷却至 ${formatDateCST(cd.until_ms)}` })
            : p.reference
              ? quotaMeter('Token ', p.estimated_remaining.tokens, p.reference.tokens, p.estimated_remaining.conservative_tokens)
              : el('span', { className: 'muted-text', text: '暂无参考值' }),
          el('div', { className: 'muted-text', text: breakdownText(p.personal) }),
          estNote ? el('div', { className: 'warn-text', text: estNote }) : null
        ));
      }

      const canDeviceSign = Boolean(view.paired && webauthnSupported());
      const actions = el('div', { className: 'flex-row' },
        button('编辑资料', { size: 'sm', icon: 'edit', onclick: () => openMemberProfileModal(prof || { slot: l.slot, display_name: l.name }, view.group, refreshReg) }),
        !l.draining ? button('免密钥续期 Cookies', { size: 'sm', variant: info.tone === 'err' ? 'primary' : 'default', icon: 'key', onclick: () => openQuickRenewDrawer(view, l.slot, l.name, onRefresh) }) : null,
        !l.draining
          ? button('换绑', {
              size: 'sm',
              icon: 'link',
              onclick: () => {
                if (!canDeviceSign) return openPairingRequiredModal(navigate);
                openBindModal(view, { mode: 'bind', slot: l.slot, memberName: l.name, version: l.version, paused: l.paused }, onRefresh);
              },
            })
          : null,
        !l.draining
          ? button(l.paused ? '恢复' : '暂停', {
              size: 'sm',
              icon: l.paused ? 'play' : 'pause',
              onclick: async () => {
                if (!canDeviceSign) return openPairingRequiredModal(navigate);
                const act = l.paused ? '恢复' : '暂停';
                const ok = await confirmDialog({
                  title: `${act}线路`,
                  message: `确认${act} ${groupName(view.group)} · ${l.name}（槽位 ${l.slot}）？`,
                  confirmText: `确认${act}`,
                });
                if (!ok) return;
                try {
                  await deviceSign({
                    type: 'sign',
                    operation: {
                      ...(view.group ? { group: view.group } : {}),
                      slot: l.slot,
                      version: l.version,
                      paused: l.paused,
                      action: l.paused ? 'resume' : 'pause',
                    },
                  });
                  toast(`已${act}线路 ${l.slot}`, 'ok');
                  await onRefresh();
                } catch (e) {
                  toast(e.message || '操作失败', 'err');
                }
              },
            })
          : null,
        !l.draining
          ? button('解绑', {
              size: 'sm',
              variant: 'danger',
              icon: 'unlink',
              disabled: canDeviceSign && !l.paused,
              title: !canDeviceSign ? '需配对管理设备' : (!l.paused ? '请先暂停线路后再解绑' : '安全解绑线路'),
              onclick: async () => {
                if (!canDeviceSign) return openPairingRequiredModal(navigate);
                const ok = await confirmDialog({
                  title: '安全解绑线路',
                  message: `确认解绑槽位 ${l.slot}（${l.name}）？解绑后原账号将回到空闲池。`,
                  confirmText: '设备验证并解绑',
                  danger: true,
                });
                if (!ok) return;
                try {
                  await deviceSign({
                    type: 'sign',
                    operation: {
                      ...(view.group ? { group: view.group } : {}),
                      slot: l.slot,
                      version: l.version,
                      paused: true,
                      action: 'unbind',
                      account: '',
                      shared: false,
                    },
                  });
                  toast(`已解绑槽位 ${l.slot}`, 'ok');
                  await onRefresh();
                } catch (e) {
                  toast(e.message || '解绑失败', 'err');
                }
              },
            })
          : null,
        button('查请求', {
          size: 'sm',
          variant: 'ghost',
          icon: 'activity',
          onclick: () => {
            state.analyticsTab = 'requests';
            state.analyticsSlotFilter = l.slot;
            navigate('analytics');
          },
        })
      );

      listWrap.append(
        el('article', { className: 'glass-card member-card' },
          el('div', { className: 'flex-between' },
            el('div', { className: 'flex-row' },
              badge(`槽位 ${l.slot}`, 'info'),
              el('h3', { className: 'card-title', text: prof?.display_name || l.name }),
              prof?.member_id ? el('span', { className: 'muted-text mono', text: '#' + prof.member_id }) : null,
              l.paused ? badge('已暂停', 'muted') : null,
              l.draining ? badge('换绑中', 'warn') : null,
              badge(l.shared ? '共享' : '独享', l.shared ? 'info' : 'ok'),
              healthBadge(acc?.health)
            ),
            el('div', { className: 'tabular', style: { fontWeight: '700', fontSize: '16px' }, text: formatTokens(lineTotalTokens(l)) + ' Token' })
          ),
          el('div', { className: 'flex-row subtle-text' },
            el('span', { text: '上游账号：' + accountLabel(acc) }),
            el('span', { text: `在途：${l.active}` }),
            el('span', { text: `重置：${formatDateCST(l.quota?.window?.reset_ms)}` }),
            prof?.contact ? el('span', { text: '联系：' + prof.contact }) : null,
            prof?.client_app ? el('span', { className: 'chip', text: prof.client_app }) : null
          ),
          buildLifecycleRow(prof),
          (rem.visibleTags.length || prof?.notes)
            ? el('div', { className: 'flex-row' },
                ...rem.visibleTags.map((t) => el('span', { className: 'chip', text: t })),
                prof.notes ? el('span', { className: 'muted-text', text: prof.notes }) : null
              )
            : null,
          el('div', { className: 'muted-text', text: prefsSummaryText(l.prefs) }),
          el('div', { className: 'member-pools' }, ...poolCards),
          actions
        )
      );
    }

    if (filter === 'all' || filter === 'waiting' || filter === 'expiring') {
      for (const w of waiting) {
        const prof = profileBySlot.get(w.slot) || null;
        const rInfo = renewalCountdownInfo(prof?.renewal_date, 7);
        const rem = getMemberReminderState(prof);
        if (filter === 'expiring' && !(rInfo && rInfo.days <= 7 && !rem.isMuted)) continue;
        if (search && ![w.name, String(w.slot), prof?.display_name].join(' ').toLowerCase().includes(search)) continue;
        shown += 1;
        listWrap.append(
          el('article', { className: 'glass-card member-card' },
            el('div', { className: 'flex-between' },
              el('div', { className: 'flex-row' },
                badge(`槽位 ${w.slot}`, 'muted'),
                el('h3', { className: 'card-title', text: prof?.display_name || w.name }),
                badge('等待首次绑定', 'info', true)
              ),
              el('div', { className: 'flex-row' },
                button('编辑资料', { size: 'sm', icon: 'edit', onclick: () => openMemberProfileModal(prof || { slot: w.slot, display_name: w.name }, view.group, refreshReg) }),
                button('首次绑定', {
                  size: 'sm',
                  variant: 'primary',
                  icon: 'link',
                  onclick: () => {
                    if (!(view.paired && webauthnSupported())) return openPairingRequiredModal(navigate);
                    openBindModal(view, { mode: 'initial_bind', slot: w.slot, memberName: w.name, memberId: prof?.member_id || 0 }, onRefresh);
                  },
                })
              )
            ),
            buildLifecycleRow(prof)
          )
        );
      }
    }

    if (!shown) {
      listWrap.append(el('div', { className: 'glass-card' }, emptyState('没有匹配的成员或线路', '尝试调整筛选条件或搜索关键词。')));
    }
  }

  renderPills();
  renderList();

  const totalMembersCnt = (view.lines?.length || 0) + (view.waiting?.length || 0);
  const activeMembersCnt = (view.lines || []).filter((l) => !l.paused).length;
  const pausedOrWaitingCnt = (view.lines || []).filter((l) => l.paused).length + (view.waiting?.length || 0);
  const expMembersCnt = [...(view.lines || []), ...(view.waiting || [])].filter((item) => {
    const prof = profileBySlot.get(item.slot);
    const r = renewalCountdownInfo(prof?.renewal_date, 7);
    return r !== null && r.days <= 7 && !getMemberReminderState(prof).isMuted;
  }).length;

  container.replaceChildren(
    el('div', { className: 'stack-md' },
      el('div', { className: 'kpi-grid' },
        kpiCard('本组成员总数', `${totalMembersCnt} / ${view.capacity}`, `已绑定 ${view.lines?.length || 0} · 待绑定 ${view.waiting?.length || 0}`, 'members'),
        kpiCard('正常运行', String(activeMembersCnt), '未暂停活跃线路', 'check'),
        kpiCard('暂停 / 待绑定', String(pausedOrWaitingCnt), '可按需恢复或首次绑定', 'pause'),
        kpiCard('7 天内需续费', String(expMembersCnt), expMembersCnt ? '含已逾期且未静音成员' : '当前无待提醒临期成员', 'clock')
      ),
      el('div', { className: 'glass-card card-pad-sm flex-between' },
        el('div', { className: 'flex-row', style: { flex: '1', minWidth: '0' } },
          el('div', { className: 'search-box' }, icon('search', 'sm'), searchInput),
          pills
        ),
        button('录入成员信息', { size: 'sm', variant: 'primary', icon: 'plus', onclick: () => openMemberProfileModal(null, view.group, refreshReg) })
      ),
      listWrap
    )
  );
}

// ---------- 3. Accounts Pool Workspace ----------
export function renderAccounts(container, { onRefresh }) {
  const view = currentGroupView();
  const data = state.accountsData;
  if (!data) {
    container.replaceChildren(el('div', { className: 'glass-card card-pad' }, el('div', { className: 'skeleton' })));
    return;
  }

  let filter = 'all';
  const accounts = data.supported === false ? (view?.accounts || []) : (data.accounts || []);
  const grid = el('div', { className: 'grid-auto' });

  const openImportDrawer = () => {
    const area = el('textarea', {
      className: 'textarea mono',
      rows: 7,
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: '粘贴新 Google 账号 Cookies（Cookie-Editor JSON / Netscape / 键值对）',
    });
    const fileInput = el('input', { type: 'file', accept: '.json,.txt,application/json,text/plain', hidden: true });
    const tierSel = el('select', { className: 'select' },
      el('option', { value: '', text: '自动探测套餐' }),
      el('option', { value: 'Free', text: 'Free' }),
      el('option', { value: 'Pro', text: 'Pro' }),
      el('option', { value: 'Ultra', text: 'Ultra' }),
      el('option', { value: 'Ultra_20X', text: 'Ultra_20X' })
    );
    const authUserInput = el('input', { className: 'input', value: '0', placeholder: '默认 0' });
    const notesInput = el('input', { className: 'input', maxlength: '200', placeholder: '如：一号组备用主号' });
    const msg = el('small', { className: 'subtle-text', role: 'status' });
    fileInput.onchange = async () => {
      const f = fileInput.files?.[0];
      fileInput.value = '';
      if (!f) return;
      if (f.size > 256 * 1024) { msg.textContent = '文件超过 256KB 限制。'; return; }
      area.value = await f.text();
      msg.textContent = '已读取文件：' + f.name;
    };
    openDrawer({
      title: '导入新 Google 上游账号（需设备验证）',
      body: el('div', { className: 'stack-md' },
        el('div', { className: 'banner banner-info' }, '导入将通过 WebAuthn 设备验证，服务端会自动校验重复账号并探测邮箱（脱敏保存）。提交后文本框立即清空。'),
        area,
        el('div', { className: 'flex-row' }, fileInput, button('选择文件', { size: 'sm', icon: 'upload', onclick: () => fileInput.click() })),
        el('div', { className: 'form-grid-2' },
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '套餐级别' }), tierSel),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: 'authuser 索引' }), authUserInput)
        ),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '备注' }), notesInput),
        msg
      ),
      footer: (close) => [
        button('取消', { onclick: close }),
        button('设备验证并导入', {
          variant: 'primary',
          disabled: !view?.paired || !webauthnSupported(),
          onclick: async () => {
            const raw = area.value.trim();
            if (!raw) { msg.textContent = '请先粘贴 Cookies 内容。'; return; }
            if (raw.length > 256 * 1024) { msg.textContent = '内容超出 256KB 限制。'; return; }
            area.value = '';
            msg.textContent = '请完成设备验证…';
            try {
              await deviceSign({
                type: 'sign',
                operation: {
                  ...(view?.group ? { group: view.group } : {}),
                  action: 'account_import',
                  cookies: raw,
                  tier: tierSel.value,
                  auth_user: authUserInput.value.trim() || '0',
                  notes: notesInput.value.trim(),
                },
              });
              toast('新账号已导入账号池', 'ok');
              close();
              await onRefresh();
            } catch (e) {
              msg.textContent = e.message || '导入失败';
            }
          },
        }),
      ],
    });
  };

  const renderGrid = () => {
    grid.replaceChildren();
    const list = accounts.filter((a) => {
      const st = a.health?.state;
      const bound = (a.bound_slots?.length || 0) > 0 || (view?.lines || []).some((l) => l.account === a.id);
      if (filter === 'expired') return st === 'expired' || st === 'missing';
      if (filter === 'idle') return !bound;
      if (filter === 'disabled') return !a.enabled;
      return true;
    });
    if (!list.length) {
      grid.append(el('div', { className: 'glass-card' }, emptyState('没有符合筛选条件的账号')));
      return;
    }
    for (const a of list) {
      const boundSlots = a.bound_slots || (view?.lines || []).filter((l) => l.account === a.id).map((l) => ({ slot: l.slot, name: l.name }));
      const canSign = Boolean(view?.paired && webauthnSupported() && data.supported !== false);
      const act = async (opPayload, okMsg) => {
        try {
          await deviceSign({ type: 'sign', operation: { ...(view?.group ? { group: view.group } : {}), account: a.id, ...opPayload } });
          toast(okMsg, 'ok');
          await onRefresh();
        } catch (e) {
          toast(e.message || '操作失败', 'err');
        }
      };

      grid.append(
        el('article', { className: 'glass-card card-pad stack-sm account-card' },
          el('div', { className: 'flex-between account-card-head' },
            el('div', { className: 'flex-row', style: { minWidth: '0' } },
              el('b', { className: 'account-email', text: a.email_masked || a.id.slice(0, 8), title: a.email_masked || a.id }),
              badge(a.tier || '未知套餐', 'info')
            ),
            healthBadge(a.health)
          ),
          el('div', { className: 'flex-row subtle-text' },
            el('span', { className: 'mono', text: 'ID: ' + a.id.slice(0, 8) }),
            a.auth_user !== undefined ? el('span', { text: `authuser: ${a.auth_user}` }) : null,
            badge(a.enabled ? '已启用' : '已停用', a.enabled ? 'ok' : 'muted'),
            a.last_used ? el('span', { text: '最近 ' + formatLastUsed(a.last_used) }) : null
          ),
          a.notes ? el('p', { className: 'muted-text', text: '备注：' + a.notes }) : null,
          el('div', { className: 'flex-row' },
            ...(boundSlots.length
              ? boundSlots.map((b) => badge(`槽位 ${b.slot}${b.name ? ' · ' + b.name : ''}`, 'ok'))
              : [badge('空闲可用', 'muted')])
          ),
          el('div', { className: 'card-footer-actions' },
            el('div', { className: 'divider' }),
            el('div', { className: 'flex-row' },
            button(a.enabled ? '停用' : '启用', {
              size: 'sm',
              disabled: !canSign,
              onclick: async () => {
                const ok = await confirmDialog({
                  title: a.enabled ? '停用账号' : '启用账号',
                  message: `确认${a.enabled ? '停用' : '启用'}账号 ${accountLabel(a)}？`,
                });
                if (ok) act({ action: 'account_toggle', enabled: !a.enabled, force: false }, a.enabled ? '已停用账号' : '已启用账号');
              },
            }),
            button('改套餐', {
              size: 'sm',
              disabled: !canSign,
              onclick: () => {
                const sel = el('select', { className: 'select' },
                  ...['', 'Free', 'Pro', 'Ultra', 'Ultra_20X'].map((t) => el('option', { value: t, selected: (a.tier || '') === t, text: t || '自动/清空' }))
                );
                const autoChk = el('input', { type: 'checkbox' });
                openModal({
                  title: '修改套餐级别',
                  body: el('div', { className: 'stack-md' }, sel, el('label', { className: 'check-row' }, autoChk, el('span', { text: '让服务端自动探测套餐' }))),
                  footer: (close) => [
                    button('取消', { onclick: close }),
                    button('验证并保存', { variant: 'primary', onclick: async () => { close(); await act({ action: 'account_tier', tier: sel.value, auto: autoChk.checked }, '套餐已更新'); } }),
                  ],
                });
              },
            }),
            button('改备注', {
              size: 'sm',
              disabled: !canSign,
              onclick: () => {
                const inp = el('input', { className: 'input', value: a.notes || '', maxlength: '200' });
                openModal({
                  title: '修改账号备注',
                  body: inp,
                  footer: (close) => [
                    button('取消', { onclick: close }),
                    button('验证并保存', { variant: 'primary', onclick: async () => { close(); await act({ action: 'account_notes', notes: inp.value.trim() }, '备注已更新'); } }),
                  ],
                });
              },
            }),
            button('轮换', {
              size: 'sm',
              disabled: !canSign,
              onclick: () => act({ action: 'account_rotate' }, '已执行 Cookies 轮换'),
            }),
            button('清冷却', {
              size: 'sm',
              disabled: !canSign,
              onclick: () => act({ action: 'account_clear_cooldown', clear_expired: true }, '已清除过期冷却'),
            }),
            button('删除', {
              size: 'sm',
              variant: 'danger',
              icon: 'trash',
              disabled: !canSign || boundSlots.length > 0,
              title: boundSlots.length > 0 ? '请先解绑全部槽位再删除' : '删除账号',
              onclick: async () => {
                const ok = await confirmDialog({
                  title: '安全删除账号',
                  message: `确认从账号池彻底删除 ${accountLabel(a)}？此操作不可撤销。`,
                  confirmText: '确认删除',
                  danger: true,
                });
                if (ok) act({ action: 'account_delete' }, '已删除账号');
              },
            })
            )
          )
        )
      );
    }
  };

  const pills = el('div', { className: 'filter-pills' });
  const renderPills = () => {
    pills.replaceChildren(
      ...[['all', '全部'], ['expired', '失效/异常'], ['idle', '空闲'], ['disabled', '已停用']].map(([k, lbl]) =>
        el('button', {
          type: 'button',
          className: 'pill-btn' + (filter === k ? ' active' : ''),
          text: lbl,
          onclick: () => { filter = k; renderPills(); renderGrid(); },
        })
      )
    );
  };
  renderPills();
  renderGrid();

  container.replaceChildren(
    el('div', { className: 'stack-md' },
      data.supported === false ? el('div', { className: 'banner banner-info' }, '后端暂未启用完整账号池接口，当前展示基础只读视图。') : null,
      el('div', { className: 'glass-card card-pad-sm flex-between' },
        pills,
        button('导入新 Google 账号', { size: 'sm', variant: 'primary', icon: 'plus', disabled: data.supported === false, onclick: openImportDrawer })
      ),
      grid
    )
  );
}

// ---------- 4. VPS & Node Registry Workspace ----------
export function renderVps(container, { reloadRegistry, navigate }) {
  const reg = state.registryData || { nodes: [], supported: true, health_meta: null };
  const allNodes = reg.nodes || [];
  const vpsNodes = allNodes.filter(hasActualVpsData);
  const logicalCount = allNodes.length - vpsNodes.length;
  const healthMeta = reg.health_meta || null;
  let scopeFilter = 'all';
  let statusFilter = 'all';

  const openVpsModal = (existing = null) => {
    const isEdit = Boolean(existing);
    const idInp = el('input', { className: 'input', value: existing?.id || '', disabled: isEdit, placeholder: 'slug，如 demo-node-d' });
    const nameInp = el('input', { className: 'input', value: existing?.name || '', placeholder: '显示名称' });
    const roleInp = el('input', { className: 'input', value: existing?.role || '', placeholder: '如 优化入口 / WireGuard 出口' });
    const endpointInp = el('input', { className: 'input', value: existing?.endpoint_label || '', placeholder: '如 direct.example.test' });
    const catSel = el('select', { className: 'select' },
      ...Object.entries(CAT_LABELS).map(([k, v]) => el('option', { value: k, selected: (existing?.category || 'relay') === k, text: v }))
    );
    const scopeOptions = availableGroupScopes(state.overview, allNodes);
    const scopeSel = el('select', { className: 'select' },
      ...scopeOptions.map((k) => el('option', { value: k, selected: (existing?.group_scope || 'shared') === k, text: scopeLabel(k) }))
    );
    const statusSel = el('select', { className: 'select' },
      ...Object.entries(NODE_STATUS_META).map(([k, [v]]) => el('option', { value: k, selected: (existing?.status || 'online') === k, text: v }))
    );
    const sshInp = el('input', { className: 'input', value: existing?.ssh_alias || '' });
    const provInp = el('input', { className: 'input', value: existing?.provider || '' });
    const provUrlInp = el('input', { className: 'input', type: 'url', value: existing?.provider_url || '', placeholder: 'https://服务商控制台或续费网址' });
    const regInp = el('input', { className: 'input', value: existing?.region || '' });
    const cpuInp = el('input', { className: 'input', value: existing?.spec_cpu || '', placeholder: '如 2 vCPU' });
    const ramInp = el('input', { className: 'input', value: existing?.spec_ram || '', placeholder: '如 2 GB' });
    const diskInp = el('input', { className: 'input', value: existing?.spec_disk || '', placeholder: '如 40 GB SSD' });
    const bwUsedInp = el('input', { className: 'input', type: 'number', value: existing?.bandwidth_used_gb ?? '' });
    const bwLimInp = el('input', { className: 'input', type: 'number', value: existing?.bandwidth_limit_gb ?? '' });
    const costInp = el('input', { className: 'input', value: existing?.cost_label || '', placeholder: '如 $5/月' });
    const expInp = el('input', { className: 'input', value: existing?.expire_date || '', placeholder: 'YYYY-MM-DD' });
    const svcInp = el('input', { className: 'input', value: (existing?.services || []).join(', '), placeholder: 'nginx, wireguard, cloudflared' });
    const notesInp = el('textarea', { className: 'textarea', rows: 2, value: existing?.notes || '' });
    const errEl = el('div', { className: 'err-text' });

    openModal({
      title: isEdit ? '编辑 VPS 节点' : '录入 VPS 节点',
      wide: true,
      body: el('div', { className: 'stack-md' },
        el('div', { className: 'form-grid-2' },
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '节点 ID' }), idInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '名称' }), nameInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '类别' }), catSel),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '归属组' }), scopeSel),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '状态' }), statusSel),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: 'SSH 别名' }), sshInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '角色说明' }), roleInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '端点域名' }), endpointInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '服务商' }), provInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '服务商官网 / 续费网址' }), provUrlInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '地区' }), regInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: 'CPU' }), cpuInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '内存' }), ramInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '磁盘' }), diskInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '费用标签' }), costInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '已用流量 (GB)' }), bwUsedInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '月流量上限 (GB)' }), bwLimInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '到期日期' }), expInp),
          el('label', { className: 'field' }, el('span', { className: 'field-label', text: '托管服务（逗号分隔）' }), svcInp)
        ),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '备注' }), notesInp),
        errEl
      ),
      footer: (close) => [
        button('取消', { onclick: close }),
        button('保存', {
          variant: 'primary',
          onclick: async () => {
            const payload = {
              id: idInp.value.trim(),
              name: nameInp.value.trim(),
              category: catSel.value,
              group_scope: scopeSel.value,
              status: statusSel.value,
              ssh_alias: sshInp.value.trim(),
              provider: provInp.value.trim(),
              provider_url: provUrlInp.value.trim(),
              region: regInp.value.trim(),
              spec_cpu: cpuInp.value.trim(),
              spec_ram: ramInp.value.trim(),
              spec_disk: diskInp.value.trim(),
              bandwidth_used_gb: bwUsedInp.value === '' ? null : Number(bwUsedInp.value),
              bandwidth_limit_gb: bwLimInp.value === '' ? null : Number(bwLimInp.value),
              cost_label: costInp.value.trim(),
              expire_date: expInp.value.trim(),
              billing_cycle: existing?.billing_cycle || 'monthly',
              role: roleInp.value.trim(),
              endpoint_label: endpointInp.value.trim(),
              pos_x: existing?.pos_x ?? 180,
              pos_y: existing?.pos_y ?? 180,
              metrics: existing?.metrics || {},
              services: svcInp.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean).slice(0, 20),
              notes: notesInp.value.trim(),
            };
            try {
              await mutateRegistry('node_upsert', payload, state.selectedGroup);
              toast('VPS 节点已保存', 'ok');
              close();
              await reloadRegistry();
            } catch (e) {
              errEl.textContent = e.message || '保存失败';
            }
          },
        }),
      ],
    });
  };

  const onlineCnt = vpsNodes.filter((n) => n.status === 'online').length;
  const alertCnt = vpsNodes.filter((n) => n.status === 'degraded' || n.status === 'offline').length;
  const expSoonCnt = vpsNodes.filter((n) => {
    const d = daysUntil(n.expire_date);
    return d !== null && d <= 7 && !getVpsReminderState(n).isMuted;
  }).length;
  const bwTightNode = vpsNodes
    .map((n) => ({ n, bw: formatBwRemaining(n.bandwidth_used_gb, n.bandwidth_limit_gb) }))
    .filter((x) => x.bw !== null)
    .sort((a, b) => a.bw.remainPct - b.bw.remainPct)[0] || null;
  const memTightNode = vpsNodes
    .filter((n) => typeof n.metrics?.mem_avail_mb === 'number' && Number.isFinite(n.metrics.mem_avail_mb))
    .sort((a, b) => a.metrics.mem_avail_mb - b.metrics.mem_avail_mb)[0] || null;

  const grid = el('div', { className: 'grid-auto' });
  const renderGrid = () => {
    grid.replaceChildren();
    const list = vpsNodes.filter((n) => {
      if (scopeFilter !== 'all' && n.group_scope !== scopeFilter) return false;
      if (statusFilter !== 'all' && n.status !== statusFilter) return false;
      return true;
    });
    if (!list.length) {
      grid.append(el('div', { className: 'glass-card' },
        vpsNodes.length
          ? emptyState('暂无匹配的 VPS 节点', '请调整上方范围或状态筛选条件。')
          : emptyState('暂无实体 VPS 数据', '点击右上角“录入 VPS 节点”或“导入体检快照”添加。')
      ));
      return;
    }
    for (const n of list) {
      const [stText, stTone] = NODE_STATUS_META[n.status] || ['未知', 'muted'];
      const [netText, netTone] = formatNetworkBadge(n);
      const memPct = n.metrics?.mem_total_mb ? Math.round((100 * (n.metrics.mem_total_mb - (n.metrics.mem_avail_mb || 0))) / n.metrics.mem_total_mb) : null;
      const diskPct = n.metrics?.disk_pct ?? null;
      const bw = formatBwRemaining(n.bandwidth_used_gb, n.bandwidth_limit_gb);
      const rInfo = renewalCountdownInfo(n.expire_date, 7);
      const vpsRem = getVpsReminderState(n);
      const memText = formatMemDetail(n.metrics?.mem_avail_mb, n.metrics?.mem_total_mb, n.spec_ram);

      grid.append(
        el('article', { className: 'glass-card card-pad stack-sm interactive vps-card' },
          el('div', { className: 'flex-between' },
            el('div', { className: 'flex-row' },
              el('b', { text: n.name }),
              badge(scopeLabel(n.group_scope), 'muted')
            ),
            badge(stText, stTone, true)
          ),
          el('div', { className: 'flex-row subtle-text' },
            el('span', { className: 'mono', text: n.id }),
            n.provider ? el('span', { text: n.provider }) : null,
            n.region ? el('span', { text: n.region }) : null,
            n.cost_label ? badge(n.cost_label, 'info') : null
          ),
          el('div', { className: 'vps-meta-row' },
            badge(netText, netTone, true),
            n.expire_date ? el('span', { className: 'subtle-text mono', text: '到期 ' + n.expire_date }) : null,
            rInfo ? badge(rInfo.label, vpsRem.isMuted ? 'muted' : rInfo.tone, !vpsRem.isMuted && rInfo.days <= 3) : null,
            vpsRem.isMuted ? badge(vpsRem.mutedForever ? '已关后续提醒' : '本期已续费', 'muted') : null
          ),
          (memPct !== null || diskPct !== null)
            ? el('div', { className: 'ring-row' },
                memPct !== null
                  ? el('div', { className: 'ring-item' },
                      miniRing(memPct, memPct >= 85 ? '#f43f5e' : '#14b8a6'),
                      el('div', { className: 'stack-xs' },
                        el('span', { text: '内存' }),
                        el('small', { className: 'muted-text tabular', text: memText })
                      )
                    )
                  : null,
                diskPct !== null
                  ? el('div', { className: 'ring-item' },
                      miniRing(diskPct, diskPct >= 85 ? '#f43f5e' : '#38bdf8'),
                      el('div', { className: 'stack-xs' },
                        el('span', { text: '磁盘' }),
                        n.spec_disk ? el('small', { className: 'muted-text', text: n.spec_disk }) : null
                      )
                    )
                  : null,
                n.metrics?.load1 !== undefined ? el('span', { className: 'subtle-text tabular', text: 'Load1 ' + n.metrics.load1 }) : null
              )
            : (n.spec_ram || n.spec_cpu || n.spec_disk
                ? el('div', { className: 'muted-text', text: [n.spec_cpu, n.spec_ram, n.spec_disk].filter(Boolean).join(' · ') })
                : null),
          bw
            ? el('div', { className: 'meter-block' },
                el('div', { className: 'meter-head' },
                  el('span', { style: { fontWeight: '600' }, className: bw.remainPct <= 15 ? 'err-text' : bw.remainPct <= 30 ? 'warn-text' : '', text: bw.text }),
                  el('span', { className: 'muted-text tabular', text: bw.usedText })
                ),
                el('div', { className: 'meter-track' }, el('div', { className: 'meter-fill' + (bw.usedPct >= 85 ? ' err' : bw.usedPct >= 70 ? ' warn' : ''), style: { width: bw.usedPct + '%' } }))
              )
            : null,
          n.services?.length
            ? el('div', { className: 'tag-row' }, ...n.services.slice(0, 8).map((s) => el('span', { className: 'chip', text: s })))
            : null,
          (memPct === null && diskPct === null && !bw && (n.endpoint_label || n.notes))
            ? el('div', { className: 'pool-mini stack-sm muted-text' },
                n.endpoint_label ? el('div', { text: '端点：' + n.endpoint_label }) : null,
                n.notes ? el('div', { text: n.notes }) : null
              )
            : el('div', { className: 'stack-xs muted-text' },
                n.endpoint_label ? el('div', { className: 'mono', text: '端点：' + n.endpoint_label }) : null,
                n.metrics?.checked_at ? el('div', { text: '最近体检：' + n.metrics.checked_at + (n.metrics?.uptime ? ' · ' + n.metrics.uptime : '') }) : null,
                n.notes ? el('p', { className: 'muted-text', text: n.notes }) : null
              ),
          el('div', { className: 'card-footer-actions vps-card-actions' },
            el('div', { className: 'divider' }),
            el('div', { className: 'flex-row' },
              safeExternalUrl(n.provider_url)
                ? el('a', {
                    className: 'btn btn-sm' + (!vpsRem.isMuted && rInfo && rInfo.days <= 7 ? ' btn-primary' : ''),
                    href: safeExternalUrl(n.provider_url),
                    target: '_blank',
                    rel: 'noopener noreferrer',
                  }, icon('external', 'sm'), !vpsRem.isMuted && rInfo && rInfo.days <= 7 ? '前往续费' : '服务商官网')
                : null,
              n.expire_date
                ? (vpsRem.isMuted
                    ? button('恢复提醒', {
                        size: 'sm',
                        variant: 'ghost',
                        onclick: () => {
                          setVpsReminderMode(n.id, 'on', n.expire_date);
                          toast(`已恢复 ${n.name} 到期提醒`, 'ok');
                          renderGrid();
                        },
                      })
                    : el('span', { className: 'flex-row' },
                        rInfo && rInfo.days <= 7
                          ? button('已续费 · 关本期', {
                              size: 'sm',
                              onclick: () => {
                                setVpsReminderMode(n.id, 'paid', n.expire_date);
                                toast(`已关闭 ${n.name} 本期提醒，改新到期日后自动恢复`, 'ok');
                                renderGrid();
                              },
                            })
                          : null,
                        button('关后续提醒', {
                          size: 'sm',
                          variant: 'ghost',
                          onclick: () => {
                            setVpsReminderMode(n.id, 'off', n.expire_date);
                            toast(`已关闭 ${n.name} 后续到期提醒`, 'ok');
                            renderGrid();
                          },
                        })
                      ))
                : null,
              button('编辑', { size: 'sm', icon: 'edit', onclick: () => openVpsModal(n) }),
              button('在工作台定位', {
                size: 'sm',
                icon: 'workbench',
                onclick: () => {
                  state.highlightNodeId = n.id;
                  navigate('workbench');
                },
              }),
              button('删除', {
                size: 'sm',
                variant: 'danger',
                icon: 'trash',
                onclick: async () => {
                  const ok = await confirmDialog({ title: '删除节点', message: `确定删除「${n.name}」？`, danger: true });
                  if (!ok) return;
                  await mutateRegistry('node_delete', { id: n.id }, state.selectedGroup);
                  toast('已删除节点', 'ok');
                  await reloadRegistry();
                },
              })
            )
          )
        )
      );
    }
  };
  renderGrid();

  const scopeSel = el('select', { className: 'select', style: { width: '120px' }, onchange: () => { scopeFilter = scopeSel.value; renderGrid(); } },
    el('option', { value: 'all', text: '全部范围' }),
    ...availableGroupScopes(state.overview, vpsNodes).map((k) => el('option', { value: k, text: scopeLabel(k) }))
  );
  const statusSel = el('select', { className: 'select', style: { width: '120px' }, onchange: () => { statusFilter = statusSel.value; renderGrid(); } },
    el('option', { value: 'all', text: '全部状态' }),
    ...Object.entries(NODE_STATUS_META).map(([k, [v]]) => el('option', { value: k, text: v }))
  );

  container.replaceChildren(
    el('div', { className: 'stack-md' },
      el('div', { className: 'kpi-grid' },
        kpiCard('节点在线状态', `${onlineCnt} / ${vpsNodes.length}`, alertCnt ? `${alertCnt} 台告警/离线` : (vpsNodes.length ? '全部实体节点正常' : '待录入 VPS'), 'check'),
        kpiCard('最低剩余流量', bwTightNode ? bwTightNode.bw.shortText : '—', bwTightNode ? bwTightNode.n.name : '未配置月流量上限', 'activity'),
        kpiCard('最低可用内存', memTightNode ? formatMbValue(memTightNode.metrics.mem_avail_mb) : '—', memTightNode ? memTightNode.name : '待导入体检快照', 'cpu'),
        kpiCard('7 天内到期', String(expSoonCnt), expSoonCnt ? '含临期或已逾期未静音节点' : '近期无待提醒节点到期', 'clock')
      ),
      publicProbeStrip(healthMeta, () => openHealthImportModal(reloadRegistry)),
      el('div', { className: 'glass-card card-pad-sm flex-between' },
        el('div', { className: 'flex-row' },
          scopeSel,
          statusSel,
          logicalCount > 0
            ? el('span', { className: 'subtle-text vps-hidden-hint' },
                `已隐藏 ${logicalCount} 个架构逻辑节点`,
                button('去架构工作台查看', { size: 'sm', variant: 'ghost', icon: 'arrowRight', onclick: () => navigate('workbench') })
              )
            : null
        ),
        el('div', { className: 'flex-row' },
          button('导入体检快照', { size: 'sm', icon: 'upload', onclick: () => openHealthImportModal(reloadRegistry) }),
          button('录入 VPS 节点', { size: 'sm', variant: 'primary', icon: 'plus', onclick: () => openVpsModal() })
        )
      ),
      grid
    )
  );
}

// ---------- 5. Analytics & Diagnostics Workspace ----------
export function renderAnalytics(container) {
  let subTab = state.analyticsTab || 'trends';
  let rangeKey = '7d';
  let groupScope = state.selectedGroup;
  let sortCol = 'total_tokens';
  let sortAsc = false;
  let reqSlot = state.analyticsSlotFilter || '';
  state.analyticsTab = null;
  state.analyticsSlotFilter = null;

  const content = el('div', { className: 'stack-md' });
  const tabBtns = new Map();

  const loadSubTab = async () => {
    content.replaceChildren(el('div', { className: 'glass-card card-pad' }, el('div', { className: 'skeleton' })));
    const now = Date.now();
    const spanMs = rangeKey === '24h' ? 86400000 : rangeKey === '30d' ? 30 * 86400000 : 7 * 86400000;
    const startMs = now - spanMs;
    try {
      if (subTab === 'trends') {
        const data = await fetchAnalytics(groupScope, startMs, now, 'auto');
        if (data.supported === false) {
          content.replaceChildren(el('div', { className: 'glass-card' }, emptyState('后端暂未启用趋势分析接口')));
          return;
        }
        const t = data.totals || {};
        const modelItems = (data.by_model || []).map((m) => ({
          label: MODEL_TITLES[m.model] || m.model,
          value: m.total_tokens || 0,
        }));
        const slotRows = [...(data.by_slot || [])].sort((a, b) => {
          const av = Number(a[sortCol] || 0);
          const bv = Number(b[sortCol] || 0);
          return sortAsc ? av - bv : bv - av;
        });
        const table = el('table', { className: 'data-table' },
          el('thead', {}, el('tr', {},
            el('th', { text: '槽位' }),
            el('th', { className: 'sortable-th', text: '派发次数', onclick: () => { sortCol = 'attempts'; sortAsc = !sortAsc; loadSubTab(); } }),
            el('th', { className: 'sortable-th', text: '已确认 Token', onclick: () => { sortCol = 'total_tokens'; sortAsc = !sortAsc; loadSubTab(); } }),
            el('th', { text: '输入' }),
            el('th', { text: '输出' }),
            el('th', { text: '未知/待确认' })
          )),
          el('tbody', {}, ...slotRows.map((r) => el('tr', {},
            el('td', { text: `${r.group ? groupName(r.group) + ' · ' : ''}槽位 ${r.slot}${(r.member_name || r.name) ? ' · ' + (r.member_name || r.name) : ''}` }),
            el('td', { className: 'tabular', text: formatTokens(r.attempts) }),
            el('td', { className: 'tabular', text: formatTokens(r.total_tokens) }),
            el('td', { className: 'tabular', text: formatTokens(r.input_tokens) }),
            el('td', { className: 'tabular', text: formatTokens(r.output_tokens) }),
            el('td', { className: 'tabular', text: String((r.unknown || 0) + (r.pending || 0)) })
          )))
        );
        const outcomes = Object.entries(data.outcomes || {}).map(([k, v]) => ({ label: k, value: Number(v || 0) }));
        const deliveries = Object.entries(data.deliveries || {}).map(([k, v]) => ({ label: k, value: Number(v || 0) }));

        content.replaceChildren(
          el('div', { className: 'kpi-grid' },
            kpiCard('总派发次数', formatTokens(t.attempts), `${t.requests || 0} 条后端请求`, 'activity'),
            kpiCard('已确认 Token', formatApprox(t.total_tokens), `缓存 ${formatApprox(t.cached_tokens)}`, 'sparkles'),
            kpiCard('输入 / 输出', `${formatApprox(t.input_tokens)} / ${formatApprox(t.output_tokens)}`, `思考 ${formatApprox(t.thinking_tokens)}`, 'cpu'),
            kpiCard('无回执/待确认', String((t.unknown || 0) + (t.pending || 0)), `部分回执 ${t.partial || 0} 次`, 'alert')
          ),
          el('div', { className: 'glass-card card-pad stack-sm' },
            el('h3', { className: 'card-title', text: 'Token 趋势（北京时间）' }),
            timeSeriesChart(data.series || data.buckets || [], 'total_tokens', 'Token')
          ),
          el('div', { className: 'grid-2' },
            el('div', { className: 'glass-card card-pad stack-sm' }, el('h3', { className: 'card-title', text: '模型分布' }), horizontalBars(modelItems, formatApprox)),
            el('div', { className: 'glass-card card-pad stack-sm' }, el('h3', { className: 'card-title', text: '结果与投递分布' }), horizontalBars(outcomes, formatTokens), deliveries.length ? el('div', { className: 'divider' }) : null, deliveries.length ? horizontalBars(deliveries, formatTokens) : null)
          ),
          el('div', { className: 'glass-card card-pad stack-sm' },
            el('h3', { className: 'card-title', text: '槽位用量排行' }),
            slotRows.length ? el('div', { className: 'table-wrap' }, table) : emptyState('暂无槽位数据')
          )
        );
      } else if (subTab === 'requests') {
        const data = await fetchRequests(state.selectedGroup, { limit: 60, slot: reqSlot || undefined });
        if (data.supported === false) {
          content.replaceChildren(el('div', { className: 'glass-card' }, emptyState('后端暂未启用请求诊断接口')));
          return;
        }
        const inflight = data.inflight || [];
        const items = data.items || [];
        const slotInp = el('input', { className: 'input', style: { width: '110px' }, value: String(reqSlot), placeholder: '槽位筛选' });
        const applyBtn = button('筛选', { size: 'sm', onclick: () => { reqSlot = slotInp.value.trim(); loadSubTab(); } });

        const tipFor = (r) => {
          if (r.state === 'open') return '该请求当前仍在处理中（在途），请等待响应结束或观察耗时是否接近超时上限。';
          if (r.state === 'not_sent') return '该请求未实际派发至上游（可能因线路暂停、冷却或本地校验拦截）。';
          if (r.state === 'interrupted') return '该请求在完成前中断，上游可能已部分计费，实际消耗以上游为准。';
          if (r.last_finish_code === 503 || r.last_outcome === 'overloaded') return '上游短暂拥挤（503），建议切换 4 Neon / 3.8 Flash 或精简上下文。';
          if (r.last_outcome === 'timeout') return '请求等待超时，检查是否上下文过大或模型队列拥堵。';
          if (r.last_outcome === 'auth_error') return '登录态可能失效，请前往“成员与线路”进行原号续期。';
          if (r.attempts > 1) return `触发了 ${r.attempts} 次派发（重试 ${r.retries || 0} 次）。`;
          return '请求流程正常结束。';
        };

        const durText = (r) => (r.state === 'open' ? '进行中' : formatDuration(r.duration_ms));
        const slotLabel = (r) => `槽位 ${r.slot}${(r.member_name || r.name) ? ' · ' + (r.member_name || r.name) : ''}`;

        const table = el('table', { className: 'data-table' },
          el('thead', {}, el('tr', {},
            el('th', { text: '时间' }),
            el('th', { text: '槽位' }),
            el('th', { text: '模型' }),
            el('th', { text: '耗时' }),
            el('th', { text: '派发' }),
            el('th', { text: '结果' }),
            el('th', { text: 'Token (入/出)' })
          )),
          el('tbody', {}, ...items.map((r) => el('tr', {
            className: 'clickable',
            onclick: () => openDrawer({
              title: `请求详情 · ${r.id_short || '—'}`,
              body: el('div', { className: 'stack-md' },
                el('div', { className: 'banner ' + (r.state === 'open' ? 'banner-warn' : 'banner-info') }, tipFor(r)),
                el('div', { className: 'pool-mini stack-sm subtle-text' },
                  el('div', { className: 'mono', text: `请求 ID：${r.id_short || '—'}` }),
                  el('div', { text: `${slotLabel(r)} · 绑定版本：v${r.binding_version ?? '—'}` }),
                  el('div', { text: `模型：${MODEL_TITLES[r.model] || r.model}` }),
                  el('div', { text: `模式：${r.mode || '—'} · 流式：${r.streaming ? '是' : '否'} · 工具调用：${r.has_tools ? '是' : '否'}` }),
                  el('div', { text: `状态：${r.state || '—'} · 耗时：${durText(r)} · 派发 ${r.attempts} / 重试 ${r.retries} / 续写 ${r.continuations}` }),
                  el('div', { text: `finish_code：${r.last_finish_code ?? '—'} · outcome：${r.last_outcome || '—'}` }),
                  el('div', { text: `Token：入 ${formatTokens(r.input_tokens)} · 出 ${formatTokens(r.output_tokens)} · 缓存 ${formatTokens(r.cached_tokens)} · 思考 ${formatTokens(r.thinking_tokens)}` }),
                  r.est_input_tokens ? el('div', { text: `估算输入：${formatTokens(r.est_input_tokens)} Token` }) : null
                )
              ),
            }),
          },
            el('td', { text: formatDateCST(r.started_ms) }),
            el('td', { text: slotLabel(r) }),
            el('td', { text: MODEL_TITLES[r.model] || r.model }),
            el('td', { className: 'tabular', text: durText(r) }),
            el('td', { className: 'tabular', text: `${r.attempts}` }),
            el('td', {}, badge(r.state === 'open' ? '进行中' : (r.last_outcome || r.result || r.state || '—'), r.state === 'open' ? 'info' : (r.last_outcome === 'ok' || r.result === 'ok' ? 'ok' : 'warn'))),
            el('td', { className: 'tabular', text: `${formatApprox(r.input_tokens)} / ${formatApprox(r.output_tokens)}` })
          )))
        );

        content.replaceChildren(
          inflight.length
            ? el('div', { className: 'glass-card card-pad-sm stack-sm' },
                el('b', { text: `实时在途请求（${inflight.length}）` }),
                el('div', { className: 'flex-row' }, ...inflight.map((f) => badge(`槽位 ${f.slot} · ${MODEL_TITLES[f.model] || f.model} · ${formatDuration(f.elapsed_ms)}`, 'info', true)))
              )
            : null,
          el('div', { className: 'glass-card card-pad stack-sm' },
            el('div', { className: 'flex-between' }, el('h3', { className: 'card-title', text: '最近请求明细（点击行查看诊断）' }), el('div', { className: 'flex-row' }, slotInp, applyBtn)),
            items.length ? el('div', { className: 'table-wrap' }, table) : emptyState('暂无请求记录')
          )
        );
      } else if (subTab === 'history') {
        const data = await fetchHistory(state.selectedGroup, { limit: 60 });
        if (data.supported === false) {
          content.replaceChildren(el('div', { className: 'glass-card' }, emptyState('后端暂未启用日限与绑定历史接口')));
          return;
        }
        const bindings = data.bindings || [];
        const limits = data.daily_limits || [];
        content.replaceChildren(
          el('div', { className: 'glass-card card-pad stack-sm' },
            el('h3', { className: 'card-title', text: '日限冷却快照' }),
            limits.length
              ? el('div', { className: 'timeline' }, ...limits.map((d) => el('div', { className: 'timeline-item' },
                  el('span', { className: 'muted-text', text: formatDateCST(d.observed_ms) }),
                  el('span', { text: `槽位 ${d.slot} · ${MODEL_TITLES[d.model] || d.model || '—'} · ${d.dimension} (${d.scope}) 冷却至 ${formatDateCST(d.until_ms)}` })
                )))
              : emptyState('近期无日限触发记录')
          ),
          el('div', { className: 'glass-card card-pad stack-sm' },
            el('h3', { className: 'card-title', text: '绑定版本时间线' }),
            bindings.length
              ? el('div', { className: 'timeline' }, ...bindings.map((b) => el('div', { className: 'timeline-item' },
                  el('span', { className: 'muted-text', text: `v${b.version} · ${formatDateCST(b.started_ms)}` }),
                  el('span', { text: `槽位 ${b.slot}${(b.member_name || b.name) ? ' · ' + (b.member_name || b.name) : ''} → 账号 ${(b.account || '').slice(0, 8)}（${b.shared ? '共享' : '独享'}）` + (b.active ? ' · 当前生效' : ` · 结束于 ${formatDateCST(b.ended_ms)}`) })
                )))
              : emptyState('暂无绑定变更记录')
          )
        );
      } else {
        const data = await fetchAudit(state.selectedGroup, { limit: 60 });
        if (data.supported === false) {
          content.replaceChildren(el('div', { className: 'glass-card' }, emptyState('后端暂未启用操作审计接口')));
          return;
        }
        const items = data.items || [];
        content.replaceChildren(
          el('div', { className: 'glass-card card-pad stack-sm' },
            el('h3', { className: 'card-title', text: '管理员操作审计日志（脱敏）' }),
            items.length
              ? el('div', { className: 'timeline' }, ...items.map((a) => el('div', { className: 'timeline-item' },
                  el('span', { className: 'muted-text', text: formatDateCST(a.created_ms) }),
                  el('div', { className: 'flex-row' },
                    badge(a.outcome === 'ok' ? '成功' : '失败', a.outcome === 'ok' ? 'ok' : 'err'),
                    el('b', { text: a.action }),
                    el('span', { className: 'subtle-text', text: `${a.target_type} ${a.target_id || ''}` }),
                    el('span', { className: 'muted-text', text: 'actor: ' + a.actor })
                  )
                )))
              : emptyState('暂无审计记录')
          )
        );
      }
    } catch (e) {
      content.replaceChildren(errorBanner(e.message || '加载失败', loadSubTab));
    }
  };

  const tabsBar = el('div', { className: 'tabs' },
    ...[['trends', '趋势分析'], ['requests', '实时与请求'], ['history', '日限与绑定'], ['audit', '操作审计']].map(([k, lbl]) => {
      const btn = el('button', {
        type: 'button',
        className: 'tab-btn' + (subTab === k ? ' active' : ''),
        text: lbl,
        onclick: () => {
          subTab = k;
          for (const [id, b] of tabBtns) b.classList.toggle('active', id === k);
          loadSubTab();
        },
      });
      tabBtns.set(k, btn);
      return btn;
    })
  );

  const rangeSel = el('select', { className: 'select', style: { width: '110px' }, onchange: () => { rangeKey = rangeSel.value; loadSubTab(); } },
    el('option', { value: '24h', text: '24 小时' }),
    el('option', { value: '7d', selected: true, text: '近 7 天' }),
    el('option', { value: '30d', text: '近 30 天' })
  );
  const scopeSel = isDualGroup()
    ? el('select', { className: 'select', style: { width: '132px' }, onchange: () => { groupScope = scopeSel.value; loadSubTab(); } },
        ...state.overview.groups.map((g) => el('option', { value: g.group, selected: g.group === groupScope, text: groupName(g.group) })),
        el('option', { value: 'all', selected: groupScope === 'all', text: `全部 ${state.overview.groups.length} 组` })
      )
    : null;

  container.replaceChildren(
    el('div', { className: 'stack-md' },
      el('div', { className: 'flex-between' },
        tabsBar,
        el('div', { className: 'flex-row' }, rangeSel, scopeSel, button('刷新', { size: 'sm', icon: 'refresh', onclick: loadSubTab }))
      ),
      content
    )
  );
  loadSubTab();
}

// ---------- 6. New API Sync Workspace ----------
export function renderNewApi(container, { onRefresh }) {
  const data = state.newapiData;
  if (!data) {
    container.replaceChildren(el('div', { className: 'glass-card card-pad' }, el('div', { className: 'skeleton' })));
    return;
  }
  const checks = data.checks || [];
  const users = Array.isArray(data.users) ? data.users : (data.users?.items || []);
  const channels = Array.isArray(data.channels) ? data.channels : (data.channels?.items || []);
  const rulesText = state.systemData?.channel_rules
    ? JSON.stringify(state.systemData.channel_rules, null, 2)
    : '（暂未获取到 channel_rules）';

  container.replaceChildren(
    el('div', { className: 'stack-md' },
      el('div', { className: 'glass-card card-pad flex-between' },
        el('div', {},
          el('h2', { className: 'card-title' }, icon('newapi', 'sm'), 'New API 一致性核对'),
          el('p', { className: 'subtle-text', text: '所有密钥、密码、令牌与邮箱已在服务端剥离，仅展示安全摘要。' })
        ),
        el('div', { className: 'flex-row' },
          button('重新核对', { size: 'sm', icon: 'refresh', onclick: onRefresh }),
          el('a', { className: 'btn btn-sm btn-primary', href: '/channels/' }, '渠道配置', icon('external', 'sm')),
          el('a', { className: 'btn btn-sm', href: '/users/' }, '用户管理', icon('external', 'sm')),
          el('a', { className: 'btn btn-sm', href: '/system-settings' }, '系统设置', icon('external', 'sm'))
        )
      ),
      el('div', { className: 'stack-sm' },
        ...(checks.length
          ? checks.map((c) => el('div', { className: 'banner banner-' + (c.level === 'error' ? 'err' : c.level === 'warn' ? 'warn' : 'ok') },
              el('div', { className: 'banner-body' },
                el('div', { className: 'banner-title', text: c.scope || '检查项' }),
                el('span', { text: c.message })
              )
            ))
          : [el('div', { className: 'banner banner-ok' }, '未发现明显配置漂移。')])
      ),
      el('div', { className: 'grid-2' },
        el('div', { className: 'glass-card card-pad stack-sm' },
          el('h3', { className: 'card-title', text: `家庭组用户 (${users.length})` }),
          users.length
            ? el('div', { className: 'table-wrap' },
                el('table', { className: 'data-table', style: { minWidth: '340px' } },
                  el('thead', {}, el('tr', {}, el('th', { text: 'ID' }), el('th', { text: '用户名' }), el('th', { text: '分组' }), el('th', { text: '状态' }))),
                  el('tbody', {}, ...users.map((u) => el('tr', {},
                    el('td', { className: 'mono', text: '#' + u.id }),
                    el('td', { text: u.display_name || u.username || '—' }),
                    el('td', { text: u.group || '—' }),
                    el('td', {}, badge(u.status === 1 ? '启用' : '停用', u.status === 1 ? 'ok' : 'muted'))
                  )))
                )
              )
            : emptyState('未读取到用户列表')
        ),
        el('div', { className: 'glass-card card-pad stack-sm' },
          el('h3', { className: 'card-title', text: `上游渠道 (${channels.length})` }),
          channels.length
            ? el('div', { className: 'table-wrap' },
                el('table', { className: 'data-table', style: { minWidth: '340px' } },
                  el('thead', {}, el('tr', {}, el('th', { text: 'ID' }), el('th', { text: '名称' }), el('th', { text: '主机' }), el('th', { text: '规则' }))),
                  el('tbody', {}, ...channels.map((ch) => el('tr', {},
                    el('td', { className: 'mono', text: String(ch.id) }),
                    el('td', { text: ch.name || '—' }),
                    el('td', { className: 'mono', text: ch.base_url_host || '—' }),
                    el('td', {}, badge(ch.has_family_rules ? '已配置' : '待核对', ch.has_family_rules ? 'ok' : 'warn'))
                  )))
                )
              )
            : emptyState('未读取到渠道列表')
        )
      ),
      el('div', { className: 'glass-card card-pad stack-sm' },
        el('div', { className: 'card-title-row' },
          el('h3', { className: 'card-title', text: '实时 channel_rules JSON' }),
          button('复制 JSON', { size: 'sm', icon: 'copy', onclick: () => copyText(rulesText) })
        ),
        el('pre', { className: 'code-block', text: rulesText })
      )
    )
  );
}

// ---------- 7. System & Ops Workspace ----------
export function renderSystem(container, { onRefresh }) {
  const view = currentGroupView();
  const sys = state.systemData || {};
  const supported = webauthnSupported();

  // WebAuthn pairing card
  const codeInp = el('input', { className: 'input', type: 'password', autocomplete: 'off', placeholder: 'SSH 一次性配对码' });
  const pairCard = el('div', { className: 'glass-card card-pad stack-sm' },
    el('div', { className: 'flex-between' },
      el('h3', { className: 'card-title' }, icon('shield', 'sm'), 'WebAuthn 管理设备安全'),
      badge(view?.paired || sys.paired ? '设备已配对' : '尚未配对', view?.paired || sys.paired ? 'ok' : 'warn', true)
    ),
    el('p', {
      className: 'subtle-text',
      text: view?.paired || sys.paired
        ? '换绑、解绑、暂停/恢复、导入/删除上游账号等高危操作均需已配对设备验证；原号续期 Cookies 可在“成员与线路”免密钥快速操作。'
        : '请通过 SSH 运行配对脚本获取 5 分钟有效的一次性配对码，绑定本机 Windows Hello 或实体安全密钥。',
    }),
    !supported ? el('div', { className: 'warn-text', text: '当前浏览器不支持 WebAuthn，请使用新版 Edge 或 Chrome。' }) : null,
    el('div', { className: 'flex-row' },
      el('code', { className: 'code-block', style: { flex: '1', padding: '7px 10px' }, text: 'sudo python3 /opt/family-gateway/relay/family-device/pair.py' }),
      button('复制命令', { size: 'sm', icon: 'copy', onclick: () => copyText('sudo python3 /opt/family-gateway/relay/family-device/pair.py') })
    ),
    !(view?.paired || sys.paired) && supported
      ? el('div', { className: 'flex-row' },
          el('div', { style: { flex: '1', minWidth: '200px' } }, codeInp),
          button('配对此设备', {
            variant: 'primary',
            icon: 'key',
            onclick: async () => {
              const code = codeInp.value.trim();
              codeInp.value = '';
              if (!code) return;
              try {
                await deviceSign({ type: 'pair', code });
                toast('设备配对成功', 'ok');
                await onRefresh();
              } catch (e) {
                toast(e.message || '配对失败', 'err');
              }
            },
          })
        )
      : null
  );

  // Desensitized Announcement Generator
  const overloadedModels = Object.entries(state.overview?.congestion?.models || {})
    .filter(([, v]) => v && v.overloaded >= 2)
    .map(([k]) => k);
  const hasExpired = (view?.accounts || []).some((a) => a.health?.state === 'expired' || a.health?.state === 'missing');
  const pausedCount = (view?.lines || []).filter((l) => l.paused).length;
  const annModeSel = el('select', { className: 'select', style: { width: '150px' } },
    el('option', { value: 'status', text: '日常运行播报' }),
    el('option', { value: 'congestion', text: '上游高峰拥挤' }),
    el('option', { value: 'maintenance', text: '例行维护通知' }),
    el('option', { value: 'reset', text: '额度重置说明' })
  );
  const annArea = el('textarea', { className: 'textarea', rows: 6 });
  const annCount = el('small', { className: 'muted-text' });
  const annWarn = el('small', { className: 'warn-text' });
  const updateAnnMeta = () => {
    const val = annArea.value || '';
    annCount.textContent = `${val.length} / 600 字`;
    const issues = [];
    if (val.includes('**')) issues.push('包含 **');
    if (/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(val)) issues.push('疑似 IP');
    if (/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/.test(val)) issues.push('疑似邮箱');
    if (val.length > 600) issues.push('超过 600 字');
    annWarn.textContent = issues.length ? '提示：' + issues.join('、') : '';
  };
  const regenAnn = () => {
    annArea.value = generateAnnouncement({ mode: annModeSel.value, overloadedModels, hasExpired, pausedCount });
    updateAnnMeta();
  };
  annModeSel.onchange = regenAnn;
  annArea.oninput = updateAnnMeta;
  regenAnn();

  const annCard = el('div', { className: 'glass-card card-pad stack-sm' },
    el('div', { className: 'flex-between' },
      el('h3', { className: 'card-title' }, icon('sparkles', 'sm'), '脱敏群公告生成器'),
      el('div', { className: 'flex-row' }, annModeSel, button('重新生成', { size: 'sm', icon: 'refresh', onclick: regenAnn }))
    ),
    el('p', { className: 'muted-text', text: '自动过滤成员姓名/ID、邮箱、IP、Markdown 粗体与内部拓扑，长度严格控制在 600 字内。' }),
    annArea,
    el('div', { className: 'flex-between' },
      el('div', { className: 'flex-row' }, annCount, annWarn),
      button('一键复制公告', { size: 'sm', variant: 'primary', icon: 'copy', onclick: () => copyText(annArea.value, '群公告已复制') })
    )
  );

  // Quota Pools Reference
  const qInfo = sys.channel_rules?.quota_pools || sys.quota_pools || {};
  const qRows = Object.entries(qInfo).map(([pool, info]) => el('tr', {},
    el('td', { text: MODEL_TITLES[pool] || pool }),
    el('td', { text: info.Pro ? `${info.Pro.requests ?? '—'} 次 / ${formatApprox(info.Pro.tokens)}` : '—' }),
    el('td', { text: info.Ultra ? `${info.Ultra.requests ?? '—'} 次 / ${formatApprox(info.Ultra.tokens)}` : '—' })
  ));
  const quotaCard = el('div', { className: 'glass-card card-pad stack-sm' },
    el('div', { className: 'flex-between' },
      el('h3', { className: 'card-title', text: '额度池社区参考与重置时间' }),
      view?.lines?.[0]?.quota?.window?.reset_ms
        ? badge('下次重置 ' + formatDateCST(view.lines[0].quota.window.reset_ms), 'info')
        : null
    ),
    qRows.length
      ? el('div', { className: 'table-wrap' },
          el('table', { className: 'data-table', style: { minWidth: '340px' } },
            el('thead', {}, el('tr', {}, el('th', { text: '模型池' }), el('th', { text: 'Pro 参考' }), el('th', { text: 'Ultra 参考' }))),
            el('tbody', {}, ...qRows)
          )
        )
      : el('p', { className: 'subtle-text', text: '升级后端或加载系统接口后可查看实时参考表。' })
  );

  // Nginx allowlist snippet
  const snippet = sys.fg02_nginx_snippet || '# 未获取到 fg02-panel Nginx 片段，请确认后端与 Relay 已加载 system 接口。';
  const nginxCard = el('div', { className: 'glass-card card-pad stack-sm' },
    el('div', { className: 'card-title-row' },
      el('h3', { className: 'card-title', text: '独立组面板桥（fg02 / fg03-panel）Nginx 白名单片段' }),
      button('复制配置', { size: 'sm', icon: 'copy', onclick: () => copyText(snippet) })
    ),
    el('pre', { className: 'code-block', text: snippet })
  );

  // Registry export / import
  const exportBtn = button('导出台账 JSON', {
    size: 'sm',
    icon: 'download',
    onclick: () => {
      const json = JSON.stringify(state.registryData || {}, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'family-registry-export.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast('已导出台账备份', 'ok');
    },
  });
  const importBtn = button('导入台账 JSON', {
    size: 'sm',
    icon: 'upload',
    onclick: () => {
      const area = el('textarea', { className: 'textarea mono', rows: 8, placeholder: '粘贴导出的 registry JSON（合并模式）' });
      const msg = el('div', { className: 'err-text' });
      openModal({
        title: '导入台账备份',
        wide: true,
        body: el('div', { className: 'stack-sm' }, area, msg),
        footer: (close) => [
          button('取消', { onclick: close }),
          button('确认导入', {
            variant: 'primary',
            onclick: async () => {
              let parsed;
              try { parsed = JSON.parse(area.value.trim()); } catch { msg.textContent = 'JSON 格式无效。'; return; }
              try {
                await mutateRegistry('registry_import', parsed, state.selectedGroup);
                toast('台账已导入', 'ok');
                close();
                await onRefresh();
              } catch (e) {
                msg.textContent = e.message || '导入失败';
              }
            },
          }),
        ],
      });
    },
  });

  const maintData = state.adminMaintenanceData || state.maintenanceStatus || {};
  const maintActive = Boolean(maintData.active);
  const maintPhaseLabel = !maintActive
    ? '正常服务中'
    : maintData.phase === 'draining'
      ? '等待在途收尾'
      : '正在切换新版本';
  const maintMsgInput = el('input', {
    className: 'input',
    maxlength: '200',
    value: maintData.message || '',
    placeholder: '可选：补充更新说明（留空则按真实进度自动提示，不设固定预计时长）',
  });
  const maintCard = el('div', { className: 'glass-card card-pad stack-sm maint-admin-card' + (maintActive ? ' is-active' : '') },
    el('div', { className: 'flex-between' },
      el('h3', { className: 'card-title' }, icon('clock', 'sm'), '更新维护与新请求拦截'),
      badge(maintPhaseLabel, maintActive ? 'warn' : 'ok', maintActive)
    ),
    el('p', {
      className: 'subtle-text',
      text: maintActive
        ? `当前已拦截新对话请求，正在途对话不受打断${typeof maintData.active_chats === 'number' ? `（当前在途 ${maintData.active_chats} 条）` : ''}；成员面板正实时显示更新状态，结束后点下方按钮恢复即可。`
        : `开启后会立即拦截新的对话生成请求（返回友好中文 503），不打断已在途的长对话；同时在成员 /family 面板顶部自动显示「等待收尾 → 切换中 → 更新完成」三阶段状态。${typeof maintData.active_chats === 'number' ? `（当前在途 ${maintData.active_chats} 条）` : ''}`,
    }),
    maintData.writable === false
      ? el('div', { className: 'banner banner-warn', text: '服务端暂未配置维护状态文件（STATE_DIRECTORY / FAMILY_MAINTENANCE_FILE），当前开关只读。' })
      : null,
    el('label', { className: 'field' },
      el('span', { className: 'field-label', text: '可选更新说明' }),
      maintMsgInput
    ),
    el('div', { className: 'flex-row' },
      maintActive
        ? button('结束更新（恢复服务）', {
            variant: 'primary',
            icon: 'check',
            disabled: maintData.writable === false,
            onclick: async () => {
              try {
                const res = await saveMaintenanceStatus({ active: false, message: maintMsgInput.value.trim() });
                state.adminMaintenanceData = res;
                state.maintenanceStatus = res;
                toast('已结束更新并恢复新请求接入，成员面板将自动变绿', 'ok');
                await onRefresh();
              } catch (e) {
                toast(e.message || '操作失败', 'err');
              }
            },
          })
        : button('开启更新维护（拦截新请求）', {
            variant: 'danger',
            icon: 'pause',
            disabled: maintData.writable === false,
            onclick: async () => {
              const ok = await confirmDialog({
                title: '开启更新维护模式',
                message: '开启后将立即拦截所有新的对话生成请求（返回中文 503），已在途的长对话不会被中断；成员面板会实时显示更新状态。确认开启吗？',
                confirmText: '确认开启拦截',
                danger: true,
              });
              if (!ok) return;
              try {
                const res = await saveMaintenanceStatus({ active: true, message: maintMsgInput.value.trim() });
                state.adminMaintenanceData = res;
                state.maintenanceStatus = res;
                toast('已开启更新维护并开始拦截新请求', 'warn');
                await onRefresh();
              } catch (e) {
                toast(e.message || '操作失败', 'err');
              }
            },
          }),
      button('更新说明文字', {
        size: 'sm',
        variant: 'ghost',
        disabled: !maintActive || maintData.writable === false,
        onclick: async () => {
          try {
            const res = await saveMaintenanceStatus({ active: true, message: maintMsgInput.value.trim() });
            state.adminMaintenanceData = res;
            state.maintenanceStatus = res;
            toast('已更新维护说明', 'ok');
          } catch (e) {
            toast(e.message || '更新失败', 'err');
          }
        },
      })
    )
  );

  container.replaceChildren(
    el('div', { className: 'stack-md' },
      maintCard,
      pairCard,
      annCard,
      quotaCard,
      nginxCard,
      el('div', { className: 'glass-card card-pad flex-between' },
        el('div', {}, el('h3', { className: 'card-title', text: '台账数据备份与迁移' }), el('p', { className: 'subtle-text', text: '仅导出成员资料与拓扑节点/连线，不包含任何 Cookies 或令牌。' })),
        el('div', { className: 'flex-row' }, exportBtn, importBtn)
      )
    )
  );
}

// ---------- Data Loader Helper for Admin Sub-views ----------
export async function loadAdminExtras(route) {
  const g = state.selectedGroup;
  const tasks = [];
  if (['overview', 'workbench', 'members', 'vps', 'karing', 'system'].includes(route)) {
    tasks.push(fetchRegistry(g).then((r) => { state.registryData = r; }).catch(() => {}));
  }
  if (route === 'accounts') {
    tasks.push(fetchAccounts(g).then((r) => { state.accountsData = r; }).catch(() => { state.accountsData = { supported: false, accounts: [] }; }));
  }
  if (route === 'newapi') {
    tasks.push(fetchNewApiSummary().then((r) => { state.newapiData = r; }).catch(() => { state.newapiData = { checks: [], users: [], channels: [] }; }));
    tasks.push(fetchSystem(g).then((r) => { state.systemData = r; }).catch(() => {}));
  }
  if (route === 'system') {
    tasks.push(fetchSystem(g).then((r) => { state.systemData = r; }).catch(() => {}));
    tasks.push(fetchAdminMaintenance().then((r) => { state.adminMaintenanceData = r; state.maintenanceStatus = r; }).catch(() => {}));
  }
  if (route === 'karing') {
    tasks.push(
      fetchKaringMenu()
        .then((r) => { state.karingMenuData = r; })
        .catch((err) => { state.karingMenuData = { error: err?.message || '节点菜单加载失败' }; })
    );
  }
  await Promise.all(tasks);
}
