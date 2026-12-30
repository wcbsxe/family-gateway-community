// Shared Quota Pool view (member self-service share, authorized creator aggregate key, admin controls).
// Zero innerHTML, strict CSP compliance, memory-only one-time key modal, full SESSION_CHANGED guards.

import { icon } from './icons.js';
import { state } from './state.js';
import {
  fetchPoolOverview,
  savePoolShare,
  togglePoolShare,
  revokePoolShare,
  rotateMyPoolCreatorKey,
  fetchAdminPoolOverview,
  saveAdminPoolSettings,
  mutateAdminPoolCreator,
  mutateAdminPoolContributor,
  webauthnSupported,
} from './api.js';
import {
  el,
  button,
  badge,
  toast,
  copyText,
  emptyState,
  errorBanner,
  openModal,
  groupName,
} from './components.js';

function isSessionChangedErr(err) {
  const code = String(err?.code || err?.reason || err?.data?.code || '').trim().toUpperCase();
  return err?.identityChanged === true || err?.sessionChanged === true || code === 'SESSION_CHANGED' || code === 'IDENTITY_CHANGED';
}

function readSessionSnap() {
  const s = state.session;
  const uid = Number(s?.user?.id);
  return {
    generation: state.generation,
    authEpoch: Number(state.authEpoch) || 0,
    userId: Number.isSafeInteger(uid) && uid > 0 ? uid : null,
    sid: String(state.authSessionId || s?.session?.sid || s?.session_id || s?.sid || '').trim(),
  };
}

function isSameSession(snap) {
  if (!snap) return false;
  const cur = readSessionSnap();
  return (
    cur.generation === snap.generation &&
    cur.authEpoch === snap.authEpoch &&
    cur.userId === snap.userId &&
    cur.sid === snap.sid
  );
}

function formatTs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  const d = new Date(ms + 8 * 3600 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  const ss = String(d.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function buildBaseUrl(publicDomain) {
  const dom = String(publicDomain || '').trim();
  if (dom) return `https://${dom}/v1`;
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}/v1`;
  }
  return '/v1';
}

function openOneTimeKeyModal({ title, plaintextKey, publicDomain, note }) {
  const baseUrl = buildBaseUrl(publicDomain);
  let closed = false;
  const keyText = el('code', { className: 'pool-onetime-key mono', text: String(plaintextKey || '') });
  const body = el('div', { className: 'stack-sm' },
    el('div', { className: 'banner banner-warn', text: note || '此聚合共享 Key 仅在本次弹窗展示一次，关闭后服务端无法再次查看原文。请勿写入公开仓库或发到无关群聊。' }),
    el('div', { className: 'pool-key-box' }, keyText),
    el('div', { className: 'pool-endpoint-row' },
      el('span', { className: 'muted-text', text: 'Base URL：' }),
      el('code', { className: 'mono', text: baseUrl }),
      button('复制地址', { size: 'sm', variant: 'ghost', icon: 'copy', onclick: () => copyText(baseUrl, '已复制 Base URL') })
    )
  );
  openModal({
    title: title || '聚合共享 Key（仅展示一次）',
    body,
    onClose: () => {
      if (closed) return;
      closed = true;
      keyText.textContent = '';
    },
    footer: (close) => [
      button('复制聚合 Key', {
        variant: 'primary',
        icon: 'copy',
        onclick: () => copyText(String(plaintextKey || ''), '已复制聚合共享 Key'),
      }),
      button('我已保存，关闭', { onclick: close }),
    ],
  });
}

function familyLabel(fid) {
  if (fid === 'gemini-helium') return 'Gemini Helium';
  if (fid === 'gemini-4-hydrogen') return 'Gemini 4 Hydrogen';
  return String(fid || '');
}

function statusMetaForContributor(c) {
  if (c.auto_paused) {
    if (c.auto_pause_reason === 'token_invalid') return { label: '子令牌失效', tone: 'err' };
    if (c.auto_pause_reason === 'decrypt_error') return { label: '解密异常', tone: 'err' };
    return { label: '自动暂停', tone: 'warn' };
  }
  if (!c.enabled) return { label: '已暂停', tone: 'muted' };
  const cds = c.relay_cooldowns && typeof c.relay_cooldowns === 'object' ? Object.keys(c.relay_cooldowns) : [];
  if (cds.length > 0) return { label: '冷却中', tone: 'warn' };
  if (c.slot_paused) return { label: '槽位暂停', tone: 'muted' };
  if (c.account_state && c.account_state !== 'ok' && c.account_state !== 'unknown') {
    return { label: '账号异常', tone: 'warn' };
  }
  return { label: '共享中', tone: 'ok' };
}

const EVENT_OUTCOME_META = Object.freeze({
  complete: { label: '正常完成', tone: 'ok' },
  partial: { label: '部分交付', tone: 'warn' },
  thinking_only: { label: '仅思考无正文', tone: 'warn' },
  stream_error: { label: '流内错误', tone: 'err' },
  client_disconnected: { label: '客户端断开', tone: 'warn' },
  unknown: { label: '终态未知', tone: 'warn' },
});

function formatEventStatusBadge(ev) {
  const outcomeKey = typeof ev?.outcome === 'string' && ev.outcome ? ev.outcome : ev?.kind;
  const meta = EVENT_OUTCOME_META[outcomeKey];
  if (meta) {
    const label = ev.status ? `${meta.label} · ${ev.status}` : meta.label;
    return badge(label, meta.tone, true);
  }
  return badge(String(ev?.status || ev?.kind || '—'), ev?.status >= 400 ? 'warn' : 'ok');
}

function openPoolPairingRequiredModal(navigate) {
  openModal({
    title: '需要配对管理设备',
    body: el('div', { className: 'stack-sm' },
      el('p', {
        className: 'subtle-text',
        text: !webauthnSupported()
          ? '当前浏览器不支持 WebAuthn 设备验证，请使用新版 Edge 或 Chrome 打开此页面。'
          : '鼠粮收集器的授权创作者、签发或轮换聚合 Key、调整并发与日限、修改白名单及移出贡献者等敏感操作，均需先通过 SSH 配对本机 Windows Hello 或实体安全密钥。',
      }),
      el('p', { className: 'muted-text', text: '提示：查看鼠粮收集器概览与调度事件无需硬件配对。' })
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

export function renderPoolView(container, { admin = false, user = null, navigate = null, onIdentityChanged } = {}) {
  let mounted = true;
  let busy = false;
  let activeCtrl = null;
  const viewSnap = readSessionSnap();

  const abortActive = () => {
    activeCtrl?.abort();
    activeCtrl = null;
  };

  const guardIdentityErr = (err) => {
    if (!isSessionChangedErr(err)) return false;
    if (typeof onIdentityChanged === 'function') {
      onIdentityChanged(err, '', viewSnap);
    }
    return true;
  };

  const runAction = async (fn, btnEl) => {
    if (busy || !mounted) return;
    busy = true;
    if (btnEl) btnEl.disabled = true;
    try {
      await fn();
    } catch (err) {
      if (guardIdentityErr(err)) return;
      if (mounted && isSameSession(viewSnap)) {
        toast(err?.message || '操作失败，请稍后重试', 'err');
      }
    } finally {
      busy = false;
      if (btnEl) btnEl.disabled = false;
    }
  };

  const renderLoading = () => {
    container.replaceChildren(
      el('div', { className: 'glass-card card-pad' }, emptyState('正在加载鼠粮收集器…', '仅拉取当前账号可见的脱敏状态。'))
    );
  };

  const renderUnconfigured = () => {
    container.replaceChildren(
      el('div', { className: 'glass-card card-pad stack-md' },
        emptyState(
          '鼠粮收集器尚未启用',
          '请管理员在服务器配置独立加密主密钥凭证（pool-secret）并重启网关后即可开放。配置完成前不会接收或保存任何共享令牌。'
        ),
        el('div', { className: 'flex-row', style: { justifyContent: 'center' } },
          button('重新检查', { size: 'sm', variant: 'primary', icon: 'refresh', onclick: loadData })
        )
      )
    );
  };

  const renderMemberContent = (data) => {
    if (!data || data.configured === false) {
      renderUnconfigured();
      return;
    }
    const familiesMeta = Array.isArray(data.families_meta) ? data.families_meta : [];
    const pools = data.pools || {};
    const myShare = data.my_share || null;
    const myCreator = data.my_creator && data.my_creator.authorized ? data.my_creator : null;
    const allowedSet = new Set(data.allowed_families || []);

    const hero = el('section', { className: 'hero-banner pool-hero' },
      el('div', { className: 'hero-row' },
        el('div', { className: 'stack-xs' },
          el('div', { className: 'hero-kicker', text: '跨组互助 · 仅限独立额度池 · 自动屏蔽个人注入词' }),
          el('div', { className: 'hero-title', text: '鼠粮收集器' }),
          el('div', {
            className: 'hero-sub',
            text: data.enabled
              ? '分享你富余的 Gemini Helium / 4 Hydrogen 额度给授权创作者；不动主力模型、随时一键暂停或收回。'
              : '管理员当前已临时暂停鼠粮收集器调度，现有分享配置会完整保留。',
          })
        ),
        el('div', { className: 'flex-row' },
          badge(data.enabled ? '调度开启' : '全局暂停', data.enabled ? 'ok' : 'warn', true),
          button('刷新', { size: 'sm', icon: 'refresh', onclick: loadData })
        )
      )
    );

    const privacyNote = el('div', { className: 'glass-card card-pad-sm pool-tip' },
      icon('shield', 'sm'),
      el('span', {},
        el('b', { text: '隐私与安全边界：' }),
        '开启分享时会自动创建一枚锁死模型白名单的受限子令牌（绝不使用你的主 Key），经服务端加密托管。创作者调用时会自动跳过你个人的提示词注入词与重试开关，且优先在你空闲时调度。'
      )
    );

    // Pool status cards (anonymous aggregates only)
    const poolCards = el('div', { className: 'pool-summary-grid' },
      ...familiesMeta.map((fm) => {
        const p = pools[fm.id] || { available: 0, total: 0, today_requests: 0, enabled: allowedSet.has(fm.id) };
        return el('section', { className: 'glass-card card-pad stack-xs pool-summary-card' },
          el('div', { className: 'flex-between' },
            el('b', { className: 'pool-card-heading', text: fm.label }),
            badge(p.enabled ? '开放中' : '已暂停', p.enabled ? 'ok' : 'muted', true)
          ),
          el('div', { className: 'pool-stat-line' },
            el('span', { className: 'pool-big-num tabular', text: `${p.available}` }),
            el('span', { className: 'muted-text', text: `/ ${p.total} 路可用 · 今日协助 ${p.today_requests} 次` })
          ),
          el('div', { className: 'tag-row' },
            ...(fm.aliases || []).slice(0, 3).map((a) => badge(a, 'muted')),
            (fm.aliases || []).length > 3 ? badge(`+${fm.aliases.length - 3} 个别名`, 'info') : null
          )
        );
      })
    );

    // My Share card
    const selectedFamilies = new Set(myShare ? myShare.families : [...allowedSet]);
    const familyChecks = familiesMeta
      .filter((fm) => allowedSet.has(fm.id) || selectedFamilies.has(fm.id))
      .map((fm) => {
        const cb = el('input', {
          type: 'checkbox',
          className: 'pool-check',
          checked: selectedFamilies.has(fm.id),
          onchange: () => {
            if (cb.checked) selectedFamilies.add(fm.id);
            else selectedFamilies.delete(fm.id);
          },
        });
        return el('label', { className: 'pool-check-label' },
          cb,
          el('span', { className: 'pool-check-text' },
            el('b', { text: fm.label }),
            el('span', { className: 'muted-text', text: `（包含 ${(fm.aliases || []).length} 个思考档位/完整输出别名）` })
          )
        );
      });

    const dailyInput = el('input', {
      type: 'number',
      min: '0',
      max: '5000',
      step: '1',
      className: 'input',
      value: String(myShare?.daily_req_limit ?? 0),
    });
    const reserveInput = el('input', {
      type: 'number',
      min: '0',
      max: '90',
      step: '5',
      className: 'input',
      value: String(myShare?.reserve_pct ?? 20),
    });

    const shareHeadBadges = [];
    if (myShare) {
      const sm = statusMetaForContributor(myShare);
      shareHeadBadges.push(badge(sm.label, sm.tone, true));
    } else {
      shareHeadBadges.push(badge('未加入', 'muted'));
    }

    const saveBtn = button(myShare ? '保存并同步子令牌' : '一键创建受限子 Key 并加入鼠粮收集器', {
      variant: 'primary',
      icon: myShare ? 'check' : 'plus',
      onclick: () => runAction(async () => {
        const fams = [...selectedFamilies];
        if (!fams.length) {
          toast('请至少勾选一个要分享的模型家族', 'warn');
          return;
        }
        const dailyLimit = Math.max(0, Math.min(5000, Math.floor(Number(dailyInput.value) || 0)));
        const reservePct = Math.max(0, Math.min(90, Math.floor(Number(reserveInput.value) || 0)));
        const res = await savePoolShare({
          families: fams,
          daily_req_limit: dailyLimit,
          reserve_pct: reservePct,
          enabled: myShare ? myShare.enabled : true,
        });
        if (!mounted || !isSameSession(viewSnap)) return;
        toast(myShare ? '共享配置已更新' : '已自动创建受限子令牌并加入鼠粮收集器', 'ok');
        state.poolOverviewData = { ...data, my_share: res.my_share };
        await loadData();
      }, saveBtn),
    });

    const shareFooterActions = [saveBtn];
    if (myShare) {
      const toggleBtn = button(myShare.enabled ? '暂停分享' : '恢复分享', {
        variant: 'ghost',
        onclick: () => runAction(async () => {
          const res = await togglePoolShare(!myShare.enabled);
          if (!mounted || !isSameSession(viewSnap)) return;
          toast(res.my_share?.enabled ? '已恢复共享调度' : '已暂停共享，立即停止接单', 'ok');
          await loadData();
        }, toggleBtn),
      });
      const revokeBtn = button('退出并吊销子 Key', {
        variant: 'danger',
        icon: 'trash',
        onclick: () => {
          openModal({
            title: '确认退出鼠粮收集器？',
            body: el('p', {
              className: 'subtle-text',
              text: '退出后会立即从调度池移除你的共享记录，并同步删除本次创建的「[鼠粮收集器]」受限子令牌（不影响你自己的其他令牌）。',
            }),
            footer: (close) => [
              button('取消', { onclick: close }),
              button('确认退出并吊销', {
                variant: 'danger',
                onclick: () => {
                  close();
                  runAction(async () => {
                    const res = await revokePoolShare();
                    if (!mounted || !isSameSession(viewSnap)) return;
                    toast(res.token_deleted ? '已退出鼠粮收集器并删除受限子令牌' : '已退出鼠粮收集器（子令牌已失效或需手动检查）', 'ok');
                    await loadData();
                  });
                },
              }),
            ],
          });
        },
      });
      shareFooterActions.push(toggleBtn, revokeBtn);
    }

    const shareCard = el('section', { className: 'glass-card card-pad stack-md' },
      el('div', { className: 'card-title-row' },
        el('h2', { className: 'card-title' }, icon('share', 'sm'), '我的分享（投喂鼠粮）'),
        el('div', { className: 'flex-row' }, ...shareHeadBadges)
      ),
      myShare?.auto_paused
        ? el('div', {
            className: 'banner banner-warn',
            text: myShare.auto_pause_reason === 'token_invalid'
              ? '检测到受限子令牌在 New API 中已失效或被删除，已自动暂停。点击「保存并同步子令牌」可自动重建并恢复。'
              : '你的共享线路当前已自动暂停，请检查配置或联系管理员。',
          })
        : null,
      myShare
        ? el('div', { className: 'pool-my-stats' },
            el('span', { className: 'subtle-text', text: `托管令牌：${myShare.token_name || '#' + myShare.token_id}` }),
            el('span', { className: 'tabular', text: `今日协助 ${myShare.stats?.requests || 0} 次 · 累计 ${myShare.stats?.total_requests || 0} 次` })
          )
        : null,
      el('div', { className: 'stack-xs' },
        el('span', { className: 'field-label', text: '选择愿意分享的独立模型池' }),
        el('div', { className: 'pool-check-list' }, ...familyChecks)
      ),
      el('div', { className: 'pool-form-grid' },
        el('label', { className: 'field-group' },
          el('span', { className: 'field-label', text: '每日最多借出次数（0 = 不限）' }),
          dailyInput
        ),
        el('label', { className: 'field-group' },
          el('span', { className: 'field-label', text: '为自己保留的额度比例（%）' }),
          reserveInput
        )
      ),
      el('div', { className: 'flex-row pool-actions-row' }, ...shareFooterActions)
    );

    // Authorized Creator Card (hidden unless explicitly authorized by admin!)
    let creatorCard = null;
    if (myCreator) {
      const baseUrl = buildBaseUrl(data.public_domain);
      const rotateBtn = button(myCreator.has_key ? '轮换聚合 Key' : '生成我的聚合 Key', {
        variant: 'primary',
        icon: 'key',
        onclick: () => {
          openModal({
            title: myCreator.has_key ? '确认轮换聚合 Key？' : '生成聚合共享 Key',
            body: el('p', {
              className: 'subtle-text',
              text: myCreator.has_key
                ? '轮换后旧的 sk-wdpool-... 会立刻失效，你需要在客户端更新为新 Key。确定继续？'
                : '将为你生成 1 把仅用于鼠粮收集器的聚合 Key，填进客户端即可自动调度多人余量。',
            }),
            footer: (close) => [
              button('取消', { onclick: close }),
              button('确认生成', {
                variant: 'primary',
                onclick: () => {
                  close();
                  runAction(async () => {
                    const res = await rotateMyPoolCreatorKey();
                    if (!mounted || !isSameSession(viewSnap)) return;
                    if (res.key) {
                      openOneTimeKeyModal({
                        title: '鼠粮收集器聚合 Key（仅展示一次）',
                        plaintextKey: res.key,
                        publicDomain: data.public_domain,
                      });
                    }
                    await loadData();
                  }, rotateBtn);
                },
              }),
            ],
          });
        },
      });

      creatorCard = el('section', { className: 'glass-card card-pad stack-md pool-creator-card' },
        el('div', { className: 'card-title-row' },
          el('h2', { className: 'card-title' }, icon('sparkles', 'sm'), '我的聚合 Key（授权创作者）'),
          badge(myCreator.enabled ? '已授权' : '已暂停', myCreator.enabled ? 'ok' : 'warn', true)
        ),
        el('p', {
          className: 'subtle-text',
          text: '把这 1 把聚合 Key 填进酒馆、Cherry Studio 或脚本，Base URL 保持不变。网关会自动挑选空闲线路并在首包失败前无感切换。',
        }),
        el('div', { className: 'pool-endpoint-row' },
          el('span', { className: 'muted-text', text: 'Base URL：' }),
          el('code', { className: 'mono', text: baseUrl }),
          button('复制', { size: 'sm', variant: 'ghost', icon: 'copy', onclick: () => copyText(baseUrl, '已复制 Base URL') })
        ),
        el('div', { className: 'pool-my-stats' },
          el('span', { className: 'mono', text: `当前 Key：${myCreator.key_prefix || '尚未生成'}` }),
          el('span', { className: 'tabular', text: `并发上限 ${myCreator.max_concurrent} · 今日 ${myCreator.stats?.requests || 0}${myCreator.daily_req_limit ? '/' + myCreator.daily_req_limit : ''} 次` })
        ),
        el('div', { className: 'tag-row' },
          ...(myCreator.allowed_families || []).map((f) => badge(familyLabel(f), 'info'))
        ),
        el('div', { className: 'flex-row pool-actions-row' }, rotateBtn)
      );
    }

    container.replaceChildren(
      el('div', { className: 'stack-lg pool-page' },
        hero,
        privacyNote,
        poolCards,
        creatorCard,
        shareCard
      )
    );
  };

  const renderAdminContent = (data) => {
    if (!data || data.configured === false) {
      renderUnconfigured();
      return;
    }
    const settings = data.settings || { enabled: true, allowed_families: ['gemini-helium', 'gemini-4-hydrogen'], default_max_concurrent: 3 };
    const familiesMeta = Array.isArray(data.families_meta) ? data.families_meta : [];
    const pools = data.pools || {};
    const contributors = Array.isArray(data.contributors) ? data.contributors : [];
    const creators = Array.isArray(data.creators) ? data.creators : [];
    const roster = Array.isArray(data.roster) ? data.roster : [];
    const events = Array.isArray(data.events) ? data.events : [];

    const canDeviceSign = Boolean(data.paired && webauthnSupported());
    const guardDevice = () => {
      if (canDeviceSign) return true;
      openPoolPairingRequiredModal(navigate);
      return false;
    };

    const runSignedAction = (fn, btnEl) => {
      if (!guardDevice()) return;
      return runAction(fn, btnEl);
    };

    const enabledChk = el('input', { type: 'checkbox', className: 'pool-check', checked: Boolean(settings.enabled) });
    const allowSet = new Set(settings.allowed_families || []);
    const famChks = familiesMeta.map((fm) => {
      const cb = el('input', {
        type: 'checkbox',
        className: 'pool-check',
        checked: allowSet.has(fm.id),
        onchange: () => {
          if (cb.checked) allowSet.add(fm.id);
          else allowSet.delete(fm.id);
        },
      });
      return el('label', { className: 'pool-check-label' }, cb, el('span', { text: fm.label }));
    });
    const concInput = el('input', {
      type: 'number',
      min: '1',
      max: '10',
      step: '1',
      className: 'input',
      value: String(settings.default_max_concurrent || 3),
    });

    const saveSettingsBtn = button('保存全局设置（设备验签）', {
      variant: 'primary',
      icon: 'shield',
      onclick: () => runSignedAction(async () => {
        const allowed = [...allowSet];
        if (!allowed.length) {
          toast('请至少保留一个可共享模型家族', 'warn');
          return;
        }
        await saveAdminPoolSettings({
          enabled: enabledChk.checked,
          allowed_families: allowed,
          default_max_concurrent: Math.max(1, Math.min(10, Math.floor(Number(concInput.value) || 3))),
        });
        if (!mounted || !isSameSession(viewSnap)) return;
        toast('鼠粮收集器全局设置已验签保存', 'ok');
        await loadData();
      }, saveSettingsBtn),
    });

    const openCreatorModal = (existingCreator = null) => {
      if (!guardDevice()) return;
      const isEdit = Boolean(existingCreator);
      const selectable = roster.filter((r) => r.id > 1 && r.id < 90000);
      const memberSel = el('select', { className: 'input', disabled: isEdit },
        ...(isEdit
          ? [el('option', { value: String(existingCreator.member_id), text: `${groupName(existingCreator.group)} · ${existingCreator.name} (ID ${existingCreator.member_id})` })]
          : selectable.length
            ? selectable.map((m) => el('option', { value: String(m.id), text: `${groupName(m.group)} · ${m.name} (ID ${m.id})` }))
            : [el('option', { value: '', text: '暂无可选名单成员' })])
      );
      const modalFams = new Set(isEdit ? (existingCreator.allowed_families || []) : (settings.allowed_families || ['gemini-helium', 'gemini-4-hydrogen']));
      const modalFamNodes = familiesMeta.map((fm) => {
        const cb = el('input', {
          type: 'checkbox',
          className: 'pool-check',
          checked: modalFams.has(fm.id),
          onchange: () => {
            if (cb.checked) modalFams.add(fm.id);
            else modalFams.delete(fm.id);
          },
        });
        return el('label', { className: 'pool-check-label' }, cb, el('span', { text: fm.label }));
      });
      const mConc = el('input', { type: 'number', min: '1', max: '10', className: 'input', value: String(isEdit ? (existingCreator.max_concurrent || 3) : (settings.default_max_concurrent || 3)) });
      const mDaily = el('input', { type: 'number', min: '0', max: '10000', className: 'input', value: String(isEdit ? (existingCreator.daily_req_limit || 0) : 0) });

      openModal({
        title: isEdit ? `编辑创作者限额：${existingCreator.name}` : '授权创作者（签发聚合 Key）',
        body: el('div', { className: 'stack-sm' },
          el('div', { className: 'banner banner-info', text: isEdit ? '保存时需管理员设备密钥验签，默认保留原有聚合 Key 不变。' : '授权并签发聚合 Key 需管理员设备密钥验签。' }),
          el('label', { className: 'field-group' },
            el('span', { className: 'field-label', text: '家庭组成员' }),
            memberSel
          ),
          el('div', { className: 'stack-xs' },
            el('span', { className: 'field-label', text: '授权可调用的模型家族' }),
            el('div', { className: 'pool-check-list' }, ...modalFamNodes)
          ),
          el('div', { className: 'pool-form-grid' },
            el('label', { className: 'field-group' },
              el('span', { className: 'field-label', text: '最大并发' }),
              mConc
            ),
            el('label', { className: 'field-group' },
              el('span', { className: 'field-label', text: '每日上限（0=不限）' }),
              mDaily
            )
          )
        ),
        footer: (close) => [
          button('取消', { onclick: close }),
          button(isEdit ? '验签保存限额' : '验签授权并签发 Key', {
            variant: 'primary',
            icon: 'shield',
            onclick: () => {
              const memberId = isEdit ? Number(existingCreator.member_id) : Number(memberSel.value);
              if (!memberId) {
                toast('请选择有效的家庭组成员', 'warn');
                return;
              }
              const fams = [...modalFams];
              if (!fams.length) {
                toast('请至少选择一个模型家族', 'warn');
                return;
              }
              close();
              runSignedAction(async () => {
                const res = await mutateAdminPoolCreator({
                  action: 'upsert',
                  member_id: memberId,
                  allowed_families: fams,
                  max_concurrent: Math.max(1, Math.min(10, Math.floor(Number(mConc.value) || 3))),
                  daily_req_limit: Math.max(0, Math.min(10000, Math.floor(Number(mDaily.value) || 0))),
                  issue_new_key: !isEdit,
                });
                if (!mounted || !isSameSession(viewSnap)) return;
                if (res.key) {
                  openOneTimeKeyModal({
                    title: '已签发聚合共享 Key（仅展示一次）',
                    plaintextKey: res.key,
                    publicDomain: data.public_domain,
                  });
                } else {
                  toast('创作者权限与限额已验签更新', 'ok');
                }
                await loadData();
              });
            },
          }),
        ],
      });
    };

    const pairingBanner = !canDeviceSign
      ? el('div', { className: 'glass-card card-pad-sm pool-tip' },
          icon('shield', 'sm'),
          el('span', {},
            el('b', { text: !webauthnSupported() ? '浏览器不支持设备验签：' : '尚未配对管理设备：' }),
            !webauthnSupported()
              ? '当前浏览器不支持 WebAuthn，只读查看正常；授权创作者、签发 Key 和提高限额请使用新版 Edge / Chrome。'
              : '授权创作者、签发/轮换聚合 Key、提高限额等敏感写操作均受设备密钥保护，请先前往系统与运维完成配对。'
          ),
          webauthnSupported() && typeof navigate === 'function'
            ? button('去配对', { size: 'sm', variant: 'primary', onclick: () => navigate('system') })
            : null
        )
      : null;

    const hero = el('section', { className: 'hero-banner pool-hero' },
      el('div', { className: 'hero-row' },
        el('div', { className: 'stack-xs' },
          el('div', { className: 'hero-kicker', text: '管理员总控 · 跨组调度 · 脱敏审计 · 设备验签保护' }),
          el('div', { className: 'hero-title', text: '鼠粮收集器管理' }),
          el('div', { className: 'hero-sub', text: '管理可共享模型白名单、授权创作者聚合 Key，以及各家庭组成员的受限子令牌健康状态。' })
        ),
        el('div', { className: 'flex-row' },
          badge(canDeviceSign ? '设备已配对' : '需设备配对', canDeviceSign ? 'ok' : 'warn', true),
          button('新增授权创作者', { size: 'sm', variant: 'primary', icon: 'plus', onclick: () => openCreatorModal(null) }),
          button('刷新', { size: 'sm', icon: 'refresh', onclick: loadData })
        )
      )
    );

    const iso = data.channel_isolation && typeof data.channel_isolation === 'object'
      ? data.channel_isolation
      : { audit_configured: false, checked: 0, groups: {} };
    const isoGroupEntries = Object.entries(iso.groups || {});
    const isolationBanner = el('div', { className: 'glass-card card-pad-sm pool-tip' },
      icon('shield', 'sm'),
      el('div', { className: 'stack-xs' },
        el('div', { className: 'flex-row' },
          el('b', { text: '共享渠道 X-Family-Pool 隔离核验：' }),
          badge(
            iso.audit_configured ? '巡检令牌已配置' : '未配置巡检令牌（派发已阻断）',
            iso.audit_configured ? 'ok' : 'err',
            true
          ),
          ...isoGroupEntries.map(([g, info]) => badge(
            `${groupName(g)}：${info.ok ? '隔离已确认' : '未确认已阻断'}`,
            info.ok ? 'ok' : 'warn',
            true
          ))
        ),
        el('span', {
          className: 'muted-text',
          text: '要求所有已启用共享池渠道配置 header_override: {"X-Family-Pool": "{client_header:X-Family-Pool}"}（无尾竖线 |）；任一渠道缺失即 fail closed 阻止共享派发。',
        })
      )
    );

    const summaryCards = el('div', { className: 'pool-summary-grid' },
      ...familiesMeta.map((fm) => {
        const p = pools[fm.id] || { available: 0, total: 0, today_requests: 0, enabled: false };
        return el('section', { className: 'glass-card card-pad stack-xs pool-summary-card' },
          el('div', { className: 'flex-between' },
            el('b', { text: fm.label }),
            badge(p.enabled ? '开放' : '关闭', p.enabled ? 'ok' : 'muted', true)
          ),
          el('div', { className: 'pool-stat-line' },
            el('span', { className: 'pool-big-num tabular', text: `${p.available}` }),
            el('span', { className: 'muted-text', text: `/ ${p.total} 路可用 · 今日 ${p.today_requests} 次` })
          )
        );
      })
    );

    const settingsCard = el('section', { className: 'glass-card card-pad stack-md' },
      el('h2', { className: 'card-title' }, icon('settings', 'sm'), '全局设置'),
      el('label', { className: 'pool-check-label' }, enabledChk, el('b', { text: '启用鼠粮收集器调度总开关' })),
      el('div', { className: 'pool-check-list' }, ...famChks),
      el('div', { className: 'pool-form-grid' },
        el('label', { className: 'field-group' },
          el('span', { className: 'field-label', text: '新建创作者默认并发上限' }),
          concInput
        )
      ),
      el('div', { className: 'flex-row' }, saveSettingsBtn)
    );

    const creatorsCard = el('section', { className: 'glass-card card-pad stack-sm' },
      el('div', { className: 'card-title-row' },
        el('h2', { className: 'card-title' }, icon('key', 'sm'), '授权创作者'),
        badge(`${creators.length} 人`, 'info')
      ),
      creators.length
        ? el('div', { className: 'table-wrap' },
            el('table', { className: 'data-table' },
              el('thead', {}, el('tr', {},
                el('th', { text: '成员' }),
                el('th', { text: '状态' }),
                el('th', { text: 'Key 前缀' }),
                el('th', { text: '并发/日限' }),
                el('th', { text: '今日/累计' }),
                el('th', { text: '操作' })
              )),
              el('tbody', {},
                ...creators.map((cr) => el('tr', {},
                  el('td', {}, el('b', { text: cr.name }), el('div', { className: 'muted-text', text: groupName(cr.group) })),
                  el('td', {}, badge(cr.enabled ? '启用' : '暂停', cr.enabled ? 'ok' : 'warn', true)),
                  el('td', { className: 'mono', text: cr.key_prefix || '未生成' }),
                  el('td', { className: 'tabular', text: `${cr.max_concurrent} / ${cr.daily_req_limit || '不限'}` }),
                  el('td', { className: 'tabular', text: `${cr.stats?.requests || 0} / ${cr.stats?.total_requests || 0}` }),
                  el('td', {},
                    el('div', { className: 'flex-row' },
                      button('编辑限额', {
                        size: 'sm',
                        variant: 'ghost',
                        onclick: () => openCreatorModal(cr),
                      }),
                      button('轮换 Key', {
                        size: 'sm',
                        variant: 'ghost',
                        onclick: () => runSignedAction(async () => {
                          const res = await mutateAdminPoolCreator({ action: 'rotate_key', member_id: cr.member_id });
                          if (!mounted || !isSameSession(viewSnap)) return;
                          if (res.key) {
                            openOneTimeKeyModal({
                              title: `已为「${cr.name}」轮换聚合 Key`,
                              plaintextKey: res.key,
                              publicDomain: data.public_domain,
                            });
                          }
                          await loadData();
                        }),
                      }),
                      button(cr.enabled ? '暂停' : '启用', {
                        size: 'sm',
                        variant: 'ghost',
                        onclick: () => runSignedAction(async () => {
                          await mutateAdminPoolCreator({ action: 'toggle', member_id: cr.member_id, enabled: !cr.enabled });
                          if (mounted && isSameSession(viewSnap)) await loadData();
                        }),
                      }),
                      button('吊销', {
                        size: 'sm',
                        variant: 'danger',
                        onclick: () => runSignedAction(async () => {
                          await mutateAdminPoolCreator({ action: 'revoke', member_id: cr.member_id });
                          if (!mounted || !isSameSession(viewSnap)) return;
                          toast('已吊销创作者授权', 'ok');
                          await loadData();
                        }),
                      })
                    )
                  )
                ))
              )
            )
          )
        : emptyState('尚未授权任何创作者', '点击右上角「新增授权创作者」并签发 1 把聚合 Key。')
    );

    const contribCard = el('section', { className: 'glass-card card-pad stack-sm' },
      el('div', { className: 'card-title-row' },
        el('h2', { className: 'card-title' }, icon('members', 'sm'), '全组贡献者'),
        badge(`${contributors.length} 人`, 'muted')
      ),
      contributors.length
        ? el('div', { className: 'table-wrap' },
            el('table', { className: 'data-table' },
              el('thead', {}, el('tr', {},
                el('th', { text: '成员' }),
                el('th', { text: '分享模型' }),
                el('th', { text: '状态' }),
                el('th', { text: '日限/预留' }),
                el('th', { text: '今日/累计' }),
                el('th', { text: '操作' })
              )),
              el('tbody', {},
                ...contributors.map((c) => {
                  const sm = statusMetaForContributor(c);
                  return el('tr', {},
                    el('td', {}, el('b', { text: c.name }), el('div', { className: 'muted-text', text: groupName(c.group) })),
                    el('td', {}, el('div', { className: 'tag-row' }, ...(c.families || []).map((f) => badge(familyLabel(f), 'info')))),
                    el('td', {}, badge(sm.label, sm.tone, true)),
                    el('td', { className: 'tabular', text: `${c.daily_req_limit || '不限'} / 留 ${c.reserve_pct}%` }),
                    el('td', { className: 'tabular', text: `${c.stats?.requests || 0} / ${c.stats?.total_requests || 0}` }),
                    el('td', {},
                      el('div', { className: 'flex-row' },
                        button(c.enabled ? '暂停' : '启用', {
                          size: 'sm',
                          variant: 'ghost',
                          onclick: () => runSignedAction(async () => {
                            await mutateAdminPoolContributor({ action: 'toggle', member_id: c.member_id, enabled: !c.enabled });
                            if (mounted && isSameSession(viewSnap)) await loadData();
                          }),
                        }),
                        button('清冷却', {
                          size: 'sm',
                          variant: 'ghost',
                          onclick: () => runSignedAction(async () => {
                            await mutateAdminPoolContributor({ action: 'clear_cooldown', member_id: c.member_id });
                            if (mounted && isSameSession(viewSnap)) await loadData();
                          }),
                        }),
                        button('移出', {
                          size: 'sm',
                          variant: 'danger',
                          onclick: () => runSignedAction(async () => {
                            await mutateAdminPoolContributor({ action: 'remove', member_id: c.member_id });
                            if (!mounted || !isSameSession(viewSnap)) return;
                            toast('已将该成员移出鼠粮收集器', 'ok');
                            await loadData();
                          }),
                        })
                      )
                    )
                  );
                })
              )
            )
          )
        : emptyState('暂无成员加入鼠粮收集器', '成员在自己的「鼠粮收集器」页面点击一键加入后会显示在这里。')
    );

    const eventsCard = el('section', { className: 'glass-card card-pad stack-sm' },
      el('div', { className: 'card-title-row' },
        el('h2', { className: 'card-title' }, icon('logs', 'sm'), '最近调度事件（脱敏）'),
        badge(`最近 ${events.length} 条`, 'muted')
      ),
      events.length
        ? el('div', { className: 'table-wrap' },
            el('table', { className: 'data-table' },
              el('thead', {}, el('tr', {},
                el('th', { text: '时间' }),
                el('th', { text: '模型' }),
                el('th', { text: '终态' }),
                el('th', { text: '尝试 / Token' }),
                el('th', { text: '说明' })
              )),
              el('tbody', {},
                ...events.slice(0, 20).map((ev) => el('tr', {},
                  el('td', { className: 'tabular mono', text: formatTs(ev.ts_ms) }),
                  el('td', { className: 'mono', text: ev.model || ev.family || '—' }),
                  el('td', {}, formatEventStatusBadge(ev)),
                  el('td', {
                    className: 'tabular',
                    text: `${ev.attempts ? ev.attempts + ' 路' : '—'}${ev.tokens ? ' · ' + ev.tokens + ' tok' : ''}`,
                  }),
                  el('td', { className: 'subtle-text', text: ev.note || '—' })
                ))
              )
            )
          )
        : emptyState('暂无调度事件', '鼠粮收集器发生调用、冷却或授权变更后会记录脱敏摘要。')
    );

    container.replaceChildren(
      el('div', { className: 'stack-lg pool-page' },
        hero,
        pairingBanner,
        isolationBanner,
        summaryCards,
        settingsCard,
        creatorsCard,
        contribCard,
        eventsCard
      )
    );
  };

  async function loadData() {
    abortActive();
    const ctrl = new AbortController();
    activeCtrl = ctrl;
    renderLoading();
    try {
      const data = admin
        ? await fetchAdminPoolOverview(ctrl.signal)
        : await fetchPoolOverview(ctrl.signal);
      if (!mounted || ctrl.signal.aborted || !isSameSession(viewSnap)) return;
      if (admin) {
        state.adminPoolData = data;
        renderAdminContent(data);
      } else {
        state.poolOverviewData = data;
        renderMemberContent(data);
      }
    } catch (err) {
      if (err?.name === 'AbortError' || ctrl.signal.aborted) return;
      if (guardIdentityErr(err)) return;
      if (!mounted || !isSameSession(viewSnap)) return;
      container.replaceChildren(errorBanner(err?.message || '鼠粮收集器加载失败，请稍后重试', loadData));
    } finally {
      if (activeCtrl === ctrl) activeCtrl = null;
    }
  }

  loadData();
  return () => {
    mounted = false;
    abortActive();
  };
}
