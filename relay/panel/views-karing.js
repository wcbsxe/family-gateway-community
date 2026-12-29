// Admin Karing Quick-Import Menu ("点菜式菜单") styled in soft frosted-glass design.
// Zero innerHTML, strict CSP compliance, URIs loaded exclusively from admin-gated backend JSON.

import { icon } from './icons.js';
import { state } from './state.js';
import { miniRing } from './charts.js';
import { encode as qrEncode, toSvgElement, toSvgString } from './qr.js';
import {
  el,
  button,
  badge,
  toast,
  copyText,
  emptyState,
  errorBanner,
  openModal,
} from './components.js';

export const QR_WARN_BYTES = 480;

const WARN_TAG_RE = /慎|风险|警戒|告警|限流|超限|高危/;

export function isWarnTag(tag) {
  return typeof tag === 'string' && WARN_TAG_RE.test(tag);
}

export function resolveVpsForKaringNode(node, group, vpsNodes = []) {
  if (!node || !Array.isArray(vpsNodes) || !vpsNodes.length) return null;
  const byId = new Map();
  for (const v of vpsNodes) {
    if (!v || typeof v !== 'object') continue;
    if (v.id) byId.set(String(v.id), v);
    if (v.ssh_alias) byId.set(String(v.ssh_alias), v);
  }

  const explicitNode = String(node.vps_id || '').trim();
  if (explicitNode && byId.has(explicitNode)) return byId.get(explicitNode);

  if (/香港|hk/i.test(String(node.hop || '')) || /-hk$/i.test(String(node.id || ''))) {
    if (byId.has('demo-relay-a')) return byId.get('demo-relay-a');
  }

  const explicitGroup = String(group?.vps_id || '').trim();
  if (explicitGroup && byId.has(explicitGroup)) return byId.get(explicitGroup);

  const key = `${node.group || ''} ${node.id || ''}`.toLowerCase();
  const candidates = [
    [/(?:^|[\s_-])(?:us1|family01)(?:$|[\s_-])/, 'demo-node-a'],
    [/(?:^|[\s_-])(?:us2|family02)(?:$|[\s_-])/, 'demo-node-b'],
    [/(?:^|[\s_-])(?:us3|family03)(?:$|[\s_-])/, 'demo-node-c'],
    [/(?:^|[\s_-])(?:bd|dhaka)(?:$|[\s_-])/, 'demo-node-e'],
    [/(?:^|[\s_-])(?:lax|opt|cn2)(?:$|[\s_-])/, 'demo-node-d'],
  ];
  for (const [re, targetId] of candidates) {
    if (re.test(key) && byId.has(targetId)) return byId.get(targetId);
  }
  return null;
}

export function formatKaringRemainBw(vpsNode) {
  const limit = Number(vpsNode?.bandwidth_limit_gb);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const rawUsed = Number(vpsNode?.bandwidth_used_gb);
  const used = Number.isFinite(rawUsed) && rawUsed >= 0 ? rawUsed : 0;
  const remainGb = Math.max(0, limit - used);
  const remainPct = Math.max(0, Math.min(100, Math.round((100 * remainGb) / limit)));
  const color = remainPct <= 15 ? '#f43f5e' : remainPct <= 30 ? '#f59e0b' : '#14b8a6';
  const textTone = remainPct <= 15 ? 'err-text' : remainPct <= 30 ? 'warn-text' : '';

  let shortLabel;
  if (remainGb >= 1000) shortLabel = `余 ${(remainGb / 1000).toFixed(1).replace(/\.0$/, '')}T`;
  else if (remainGb >= 100) shortLabel = `余 ${remainGb.toFixed(0)}G`;
  else shortLabel = `余 ${remainGb.toFixed(1).replace(/\.0$/, '')}G`;

  const fmtGb = (v) => (v >= 100 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, ''));
  const tooltip = `${vpsNode.name || vpsNode.id} · 剩余 ${fmtGb(remainGb)} / ${fmtGb(limit)} GB（余 ${remainPct}%）`;
  return { remainGb, limitGb: limit, remainPct, color, textTone, shortLabel, tooltip };
}

function utf8ByteLength(text) {
  if (!text) return 0;
  return new TextEncoder().encode(String(text)).length;
}

export function buildSelectionSummary(nodes = [], selectedIds = new Set()) {
  const chosen = [];
  const idSet = selectedIds instanceof Set ? selectedIds : new Set(selectedIds || []);
  for (const n of nodes) {
    if (n && idSet.has(n.id) && n.uri) chosen.push(n);
  }
  const text = chosen.map((n) => n.uri).join('\n');
  const bytes = utf8ByteLength(text);
  return {
    count: chosen.length,
    bytes,
    text,
    tooDenseForQr: bytes > QR_WARN_BYTES,
    nodes: chosen,
  };
}

function downloadSvg(svgText, filename) {
  if (!svgText || !svgText.startsWith('<svg')) return;
  const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'karing-qr.svg';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function openKaringQrModal({ title, text, filename = 'karing-qr.svg' }) {
  const safeText = String(text || '');
  const bytes = utf8ByteLength(safeText);
  const lines = safeText.split('\n').filter(Boolean).length;

  let svgText = '';
  const qrFrame = el('div', { className: 'karing-qr-frame' });
  const metaEl = el('div', { className: 'muted-text tabular' });
  let warnEl = null;

  try {
    const qr = qrEncode(safeText);
    svgText = toSvgString(qr, 4);
    qrFrame.append(toSvgElement(qr, 4));
    metaEl.textContent = `${lines} 条链接 · ${bytes} 字节 · QR v${qr.version}（${qr.level} 纠错）`;
    if (bytes > QR_WARN_BYTES) {
      warnEl = el('div', {
        className: 'banner banner-warn karing-qr-warn',
        text: `提醒：这段合集共 ${bytes} 字节，二维码密度较高，部分手机摄像头可能难扫。推荐直接点下方「复制这段内容」，在 Karing 中从剪贴板导入更稳。`,
      });
    }
  } catch (err) {
    qrFrame.append(
      el('div', {
        className: 'karing-qr-fallback',
        text: '内容超出二维码容量，请直接点下方按钮复制链接导入。',
      })
    );
    metaEl.textContent = `${lines} 条链接 · ${bytes} 字节`;
    warnEl = el('div', {
      className: 'banner banner-warn karing-qr-warn',
      text: err?.message || '内容过长，请改用剪贴板导入。',
    });
  }

  openModal({
    title: title || '扫码导入',
    body: el('div', { className: 'karing-qr-body' }, metaEl, warnEl, qrFrame),
    footer: (close) => [
      button('复制这段内容', {
        variant: 'primary',
        icon: 'copy',
        onclick: () => copyText(safeText, '已复制二维码对应链接'),
      }),
      svgText
        ? button('下载 SVG', {
            icon: 'download',
            onclick: () => {
              downloadSvg(svgText, filename);
              toast('已下载 SVG 二维码', 'ok');
            },
          })
        : null,
      button('关闭', { onclick: close }),
    ],
  });
}

function protocolBadge(protocol) {
  const label = String(protocol || '其他');
  const isHy2 = /hysteria|hy2/i.test(label);
  const isVless = /vless|reality/i.test(label);
  return badge(label, isHy2 ? 'info' : isVless ? 'purple' : 'muted');
}

function hopBadge(hop) {
  const label = String(hop || '');
  if (!label) return null;
  return badge(label, label === '直连' ? 'ok' : 'muted');
}

function flashCopied(btn, originalText) {
  if (!btn) return;
  if (btn._copyTimer) clearTimeout(btn._copyTimer);
  btn.replaceChildren(icon('check', 'sm'), '已复制');
  btn.classList.add('is-copied');
  btn._copyTimer = setTimeout(() => {
    btn._copyTimer = null;
    btn.replaceChildren(icon('copy', 'sm'), originalText);
    btn.classList.remove('is-copied');
  }, 1500);
}

export function renderKaringMenu(container, { onRefresh } = {}) {
  const data = state.karingMenuData;
  if (!data) {
    container.replaceChildren(
      el('div', { className: 'glass-card' }, emptyState('正在加载节点导入菜单…', '仅管理员登录后由服务端受限配置下发。'))
    );
    return;
  }

  if (data.error) {
    container.replaceChildren(
      errorBanner(data.error, onRefresh)
    );
    return;
  }

  if (data.configured === false) {
    container.replaceChildren(
      el('div', { className: 'glass-card card-pad stack-md' },
        emptyState(
          '暂未配置服务端节点菜单',
          '请在服务器设置受限只读 JSON 文件（环境变量 FAMILY_KARING_MENU_FILE，权限 0640，严禁提交到仓库）。配置后刷新即可使用一键套菜与离线扫码导入。'
        ),
        el('div', { className: 'karing-empty-actions' },
          button('重新检查配置', { size: 'sm', variant: 'primary', icon: 'refresh', onclick: onRefresh })
        )
      )
    );
    return;
  }

  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  const groups = Array.isArray(data.groups) ? data.groups : [];
  const presets = Array.isArray(data.presets) ? data.presets : [];
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const vpsNodes = Array.isArray(state.registryData?.nodes) ? state.registryData.nodes : [];

  if (!nodes.length) {
    container.replaceChildren(
      el('div', { className: 'glass-card card-pad' },
        emptyState('节点菜单为空', '当前服务端 JSON 未包含任何可用节点。')
      )
    );
    return;
  }

  let activeGroup = 'all';
  let searchTerm = '';
  const selectedIds = state.karingSelectedIds instanceof Set
    ? state.karingSelectedIds
    : (state.karingSelectedIds = new Set());
  for (const id of [...selectedIds]) {
    if (!nodeMap.has(id)) selectedIds.delete(id);
  }

  const effectiveGroups = groups.length
    ? groups.map((g) => ({ ...g }))
    : [];
  const declaredGroupIds = new Set(effectiveGroups.map((g) => g.id));
  for (const n of nodes) {
    const gid = String(n.group || '');
    if (!declaredGroupIds.has(gid)) {
      declaredGroupIds.add(gid);
      effectiveGroups.push({
        id: gid,
        short: gid || '未分组',
        title: gid || '未分组节点',
        warn: '',
      });
    }
  }

  const getFilteredNodes = () => nodes.filter((n) => {
    if (activeGroup !== 'all' && n.group !== activeGroup) return false;
    if (!searchTerm) return true;
    const hay = [n.title, n.protocol, n.hop, n.endpoint, n.note, n.tag].join(' ').toLowerCase();
    return hay.includes(searchTerm);
  });

  // Hero & usage tip
  const heroCard = el('section', { className: 'hero-banner karing-hero' },
    el('div', { className: 'hero-row' },
      el('div', { className: 'stack-xs' },
        el('div', { className: 'hero-kicker', text: '仅管理员可见 · 离线 SVG 二维码 · 不回显密钥原文' }),
        el('div', { className: 'hero-title', text: 'Karing 节点快速导入' }),
        el('div', {
          className: 'hero-sub',
          text: `共 ${nodes.length} 条节点 · ${effectiveGroups.length} 个分组` + (data.generated_at ? ` · 更新于 ${data.generated_at}` : ''),
        })
      ),
      el('div', { className: 'flex-row' },
        button('刷新菜单', { size: 'sm', icon: 'refresh', onclick: onRefresh })
      )
    )
  );

  const tipBanner = el('div', { className: 'glass-card card-pad-sm karing-tip' },
    icon('shield', 'sm'),
    el('span', {},
      el('b', { text: '导入方式：' }),
      '点「复制链接」后打开 Karing → 添加配置 → 从剪贴板导入（支持一次导入多条）；单条或短合集可直接「扫码导入」。页面不会展示任何节点密码或密钥原文，切后台超过 5 分钟自动清空内存。'
    )
  );

  // Presets panel
  const presetSection = presets.length
    ? el('section', { className: 'glass-card card-pad stack-sm' },
        el('div', { className: 'card-title-row' },
          el('h2', { className: 'card-title' }, icon('sparkles', 'sm'), '快捷套菜（一键复制 / 扫码）'),
          badge(`${presets.length} 套组合`, 'muted')
        ),
        el('div', { className: 'karing-preset-grid' },
          ...presets.map((p) => {
            const pNodes = (p.ids || []).map((id) => nodeMap.get(id)).filter(Boolean);
            const uris = pNodes.map((n) => n.uri).join('\n');
            const copyBtn = button('复制', {
              size: 'sm',
              variant: 'primary',
              icon: 'copy',
              onclick: async () => {
                if (!uris) return;
                const ok = await copyText(uris, `已复制「${p.label}」（${pNodes.length} 条）`);
                if (ok) flashCopied(copyBtn, '复制');
              },
            });
            return el('div', { className: 'karing-preset-card' + (p.warn ? ' is-warn' : '') },
              el('div', { className: 'karing-preset-head' },
                el('span', { className: 'karing-preset-title', text: p.label }),
                badge(`${pNodes.length} 条`, p.warn ? 'warn' : 'muted')
              ),
              el('div', { className: 'karing-preset-actions' },
                copyBtn,
                button('扫码', {
                  size: 'sm',
                  icon: 'qr',
                  onclick: () => {
                    if (!uris) return;
                    openKaringQrModal({
                      title: p.label,
                      text: uris,
                      filename: `karing-${p.key || 'preset'}.svg`,
                    });
                  },
                })
              )
            );
          })
        )
      )
    : null;

  // Filter toolbar
  const pillsWrap = el('div', { className: 'filter-pills' });
  const searchInput = el('input', {
    className: 'input',
    placeholder: '搜索节点名称、协议、端口标签或备注…',
    oninput: () => {
      searchTerm = searchInput.value.trim().toLowerCase();
      renderGroups();
    },
  });

  const groupsWrap = el('div', { className: 'stack-md' });
  const selCountEl = el('b', { className: 'karing-dock-count tabular', text: '已选 0 条' });
  const selBytesEl = el('span', { className: 'muted-text karing-dock-sub', text: '勾选任意节点卡片即可自定义打包导入' });

  const updateDock = () => {
    const summary = buildSelectionSummary(nodes, selectedIds);
    selCountEl.textContent = `已选 ${summary.count} 条`;
    if (!summary.count) {
      selBytesEl.className = 'muted-text karing-dock-sub';
      selBytesEl.textContent = '勾选任意节点卡片即可自定义打包导入';
    } else if (summary.tooDenseForQr) {
      selBytesEl.className = 'warn-text karing-dock-sub';
      selBytesEl.textContent = `合计 ${summary.bytes} 字节（建议直接复制剪贴板导入）`;
    } else {
      selBytesEl.className = 'subtle-text karing-dock-sub';
      selBytesEl.textContent = `合计 ${summary.bytes} 字节（复制或扫码都清晰）`;
    }
  };

  const renderPills = () => {
    const items = [
      { id: 'all', label: `全部 (${nodes.length})` },
      ...effectiveGroups.map((g) => {
        const count = nodes.filter((n) => n.group === g.id).length;
        return { id: g.id, label: `${g.short || g.title || g.id} (${count})` };
      }),
    ];
    pillsWrap.replaceChildren(
      ...items.map((item) =>
        el('button', {
          type: 'button',
          className: 'pill-btn' + (activeGroup === item.id ? ' active' : ''),
          text: item.label,
          onclick: () => {
            activeGroup = item.id;
            renderPills();
            renderGroups();
          },
        })
      )
    );
  };

  const renderGroups = () => {
    const filtered = getFilteredNodes();
    if (!filtered.length) {
      groupsWrap.replaceChildren(
        el('div', { className: 'glass-card' }, emptyState('没有匹配的节点', '尝试调整分组或清空搜索词。'))
      );
      return;
    }

    const toShow = activeGroup === 'all'
      ? effectiveGroups
      : effectiveGroups.filter((g) => g.id === activeGroup);

    const blocks = [];
    for (const g of toShow) {
      const gNodes = filtered.filter((n) => String(n.group || '') === String(g.id || ''));
      if (!gNodes.length) continue;

      const gCopyBtn = button(`复制本组 (${gNodes.length} 条)`, {
        size: 'sm',
        icon: 'copy',
        onclick: async () => {
          const ok = await copyText(
            gNodes.map((n) => n.uri).join('\n'),
            `已复制「${g.short || g.title}」全部 ${gNodes.length} 条`
          );
          if (ok) flashCopied(gCopyBtn, `复制本组 (${gNodes.length} 条)`);
        },
      });

      const grid = el('div', { className: 'karing-node-grid' },
        ...gNodes.map((n) => {
          const isSel = selectedIds.has(n.id);
          const warnTag = isWarnTag(n.tag);
          const cardWarn = Boolean(g.warn) || warnTag;
          const vpsNode = resolveVpsForKaringNode(n, g, vpsNodes);
          const bw = formatKaringRemainBw(vpsNode);
          const card = el('article', {
            className: 'glass-card karing-node-card' + (isSel ? ' is-selected' : '') + (cardWarn ? ' is-warn' : ''),
          });
          const cb = el('input', {
            type: 'checkbox',
            className: 'karing-node-check',
            checked: isSel,
            'aria-label': `选择 ${n.title}`,
            onchange: () => {
              if (cb.checked) selectedIds.add(n.id);
              else selectedIds.delete(n.id);
              card.classList.toggle('is-selected', cb.checked);
              updateDock();
            },
          });

          const copyBtn = button('复制链接', {
            size: 'sm',
            variant: 'primary',
            icon: 'copy',
            onclick: async () => {
              const ok = await copyText(n.uri, `已复制：${n.title}`);
              if (ok) flashCopied(copyBtn, '复制链接');
            },
          });

          const bwRing = bw
            ? el('div', { className: 'karing-bw-ring', title: bw.tooltip },
                miniRing(bw.remainPct, bw.color, bw.tooltip),
                el('span', { className: 'karing-bw-label tabular' + (bw.textTone ? ' ' + bw.textTone : ''), text: bw.shortLabel })
              )
            : null;

          card.append(
            el('div', { className: 'karing-node-top' },
              cb,
              el('div', { className: 'karing-node-info' },
                el('div', { className: 'karing-node-title', text: n.title || n.id }),
                el('div', { className: 'tag-row' },
                  protocolBadge(n.protocol),
                  hopBadge(n.hop),
                  n.tag ? badge(n.tag, warnTag ? 'warn' : 'muted', warnTag) : null
                ),
                n.endpoint ? el('div', { className: 'karing-node-endpoint mono', text: n.endpoint }) : null,
                n.note ? el('div', { className: 'karing-node-note', text: n.note }) : null
              ),
              bwRing
            ),
            el('div', { className: 'karing-node-actions' },
              copyBtn,
              button('扫码导入', {
                size: 'sm',
                icon: 'qr',
                onclick: () => openKaringQrModal({
                  title: n.title || n.id,
                  text: n.uri,
                  filename: `karing-${n.id}.svg`,
                }),
              })
            )
          );
          return card;
        })
      );

      blocks.push(
        el('section', { className: 'stack-sm' },
          el('div', { className: 'karing-group-head' },
            el('div', { className: 'flex-row' },
              el('h2', { className: 'card-title', text: g.title || g.short || g.id }),
              g.warn ? badge(g.warn, 'warn', true) : null
            ),
            gCopyBtn
          ),
          grid
        )
      );
    }

    groupsWrap.replaceChildren(...blocks);
  };

  // Sticky glass multi-select dock
  const dock = el('div', { className: 'karing-dock glass-card' },
    el('div', { className: 'karing-dock-info' }, selCountEl, selBytesEl),
    el('div', { className: 'karing-dock-actions' },
      button('全选当前视图', {
        size: 'sm',
        onclick: () => {
          for (const n of getFilteredNodes()) selectedIds.add(n.id);
          renderGroups();
          updateDock();
        },
      }),
      button('清空选择', {
        size: 'sm',
        variant: 'ghost',
        onclick: () => {
          selectedIds.clear();
          renderGroups();
          updateDock();
        },
      }),
      button('生成已选二维码', {
        size: 'sm',
        icon: 'qr',
        onclick: () => {
          const summary = buildSelectionSummary(nodes, selectedIds);
          if (!summary.count) {
            toast('请先勾选至少 1 条节点', 'warn');
            return;
          }
          openKaringQrModal({
            title: `自定义合集（${summary.count} 条）`,
            text: summary.text,
            filename: `karing-custom-${summary.count}.svg`,
          });
        },
      }),
      button('复制已选链接', {
        size: 'sm',
        variant: 'primary',
        icon: 'copy',
        onclick: () => {
          const summary = buildSelectionSummary(nodes, selectedIds);
          if (!summary.count) {
            toast('请先勾选至少 1 条节点', 'warn');
            return;
          }
          copyText(summary.text, `已复制已选 ${summary.count} 条链接`);
        },
      })
    )
  );

  renderPills();
  renderGroups();
  updateDock();

  container.replaceChildren(
    el('div', { className: 'stack-md karing-page' },
      heroCard,
      tipBanner,
      presetSection,
      el('div', { className: 'glass-card card-pad-sm flex-between' },
        el('div', { className: 'flex-row', style: { flex: '1', minWidth: '0' } },
          el('div', { className: 'search-box' }, icon('search', 'sm'), searchInput),
          pillsWrap
        )
      ),
      groupsWrap,
      dock
    )
  );
}
