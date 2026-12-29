// Interactive Architecture Workbench: pannable/zoomable dot-grid canvas, glass nodes, animated SVG links, spotlight & inspector.

import { icon } from './icons.js';
import { state } from './state.js';
import { mutateRegistry } from './api.js';
import {
  el,
  button,
  badge,
  toast,
  emptyState,
  openModal,
  confirmDialog,
  formatApprox,
  formatTokens,
  groupNumber,
  scopeLabel,
  availableGroupScopes,
} from './components.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const NODE_W = 236;
const NODE_H = 128;

const CATEGORY_META = {
  client: { label: '客户端', icon: 'globe' },
  entry: { label: '入口层', icon: 'shield' },
  relay: { label: '中继节点', icon: 'activity' },
  gateway: { label: '网关/NewAPI', icon: 'cpu' },
  backend: { label: '家庭组后端', icon: 'server' },
  egress: { label: '出口节点', icon: 'globe' },
  proxy: { label: '代理层', icon: 'link' },
  other: { label: '其他节点', icon: 'server' },
};

const PROTOCOL_LABELS = {
  https: 'HTTPS',
  http: 'HTTP',
  tcp: 'L4 TCP',
  wireguard: 'WireGuard',
  unix_socket: 'Unix Socket',
  tunnel: 'Tunnel',
  other: 'Other',
};

const STATUS_META = {
  online: ['在线', 'ok'],
  degraded: ['告警', 'warn'],
  offline: ['离线', 'err'],
  standby: ['备用', 'info'],
  maintenance: ['维护中', 'muted'],
};

function appendSafe(parent, ...items) {
  parent.append(...items.filter((x) => x !== null && x !== undefined && x !== false));
}

// Pure layered left-to-right auto-layout algorithm (deterministic, zero overlaps, finite coordinates).
export function autoLayoutNodes(nodes = [], links = []) {
  if (!Array.isArray(nodes) || !nodes.length) return [];
  const colOrder = {
    client: 0,
    entry: 1,
    relay: 2,
    gateway: 3,
    backend: 4,
    proxy: 5,
    egress: 6,
    other: 7,
  };
  const nodeIds = new Set(nodes.map((n) => n.id));
  const adj = new Map();
  const indeg = new Map();
  for (const n of nodes) {
    adj.set(n.id, []);
    indeg.set(n.id, 0);
  }
  for (const l of links || []) {
    if (!nodeIds.has(l.source_id) || !nodeIds.has(l.target_id) || l.source_id === l.target_id) continue;
    adj.get(l.source_id).push(l.target_id);
    indeg.set(l.target_id, (indeg.get(l.target_id) || 0) + 1);
  }

  // Kahn's topological layering with fallback to category column for cycles/isolated nodes
  const layer = new Map();
  const queue = [];
  for (const n of nodes) {
    if ((indeg.get(n.id) || 0) === 0) {
      queue.push(n.id);
      layer.set(n.id, 0);
    }
  }
  const visited = new Set();
  while (queue.length) {
    const id = queue.shift();
    visited.add(id);
    const curL = layer.get(id) || 0;
    for (const nxt of adj.get(id) || []) {
      const nextL = Math.max(layer.get(nxt) || 0, curL + 1);
      layer.set(nxt, nextL);
      indeg.set(nxt, (indeg.get(nxt) || 0) - 1);
      if (indeg.get(nxt) === 0) queue.push(nxt);
    }
  }

  // Ensure every node has a finite non-negative layer
  for (const n of nodes) {
    if (!visited.has(n.id) || !Number.isFinite(layer.get(n.id))) {
      layer.set(n.id, colOrder[n.category] ?? 3);
    }
  }

  // Group into columns
  const buckets = new Map();
  for (const n of nodes) {
    const col = Math.max(0, Math.round(layer.get(n.id) || 0));
    if (!buckets.has(col)) buckets.set(col, []);
    buckets.get(col).push(n);
  }

  const sortedCols = [...buckets.keys()].sort((a, b) => a - b);
  const gapX = 330;
  const gapY = 175;
  const startX = 60;
  const baseCenterY = 300;
  const result = [];

  sortedCols.forEach((col, colIdx) => {
    const items = buckets.get(col).sort((a, b) => {
      const ca = colOrder[a.category] ?? 7;
      const cb = colOrder[b.category] ?? 7;
      if (ca !== cb) return ca - cb;
      return String(a.id).localeCompare(String(b.id));
    });
    const totalH = (items.length - 1) * gapY;
    const startY = Math.max(56, Math.round(baseCenterY - totalH / 2));
    items.forEach((n, rowIdx) => {
      const pos_x = startX + colIdx * gapX;
      const pos_y = startY + rowIdx * gapY;
      result.push({ id: n.id, pos_x, pos_y });
    });
  });

  return result;
}

function getConnectedSubgraph(startNodeId, links) {
  const nodes = new Set([startNodeId]);
  const edges = new Set();
  if (!startNodeId) return { nodes, edges };

  // Walk downstream and upstream separately so we spotlight full path cleanly
  const walk = (dir) => {
    const seen = new Set([startNodeId]);
    const stack = [startNodeId];
    while (stack.length) {
      const cur = stack.pop();
      for (const l of links) {
        const match = dir === 'out' ? l.source_id === cur : l.target_id === cur;
        if (!match) continue;
        edges.add(l.id);
        const other = dir === 'out' ? l.target_id : l.source_id;
        nodes.add(other);
        if (!seen.has(other)) {
          seen.add(other);
          stack.push(other);
        }
      }
    }
  };
  walk('out');
  walk('in');
  return { nodes, edges };
}

function liveGroupStatsForNode(node) {
  if (!state.overview) return null;
  let view = null;
  if (Array.isArray(state.overview.groups)) {
    const idMatch = /^fg-backend-(\d{2})$/.exec(String(node.id || ''));
    const targetGroup = idMatch ? ('family' + idMatch[1]) : (node.category === 'backend' && groupNumber(node.group_scope) ? node.group_scope : null);
    if (targetGroup) {
      view = state.overview.groups.find((g) => g.group === targetGroup) || null;
    }
  } else if (node.category === 'backend') {
    view = state.overview;
  }
  if (!view) return null;
  if (view.offline) return { offline: true };
  const active = (view.lines || []).reduce((n, l) => n + (l.active || 0), 0);
  const tokens = (view.lines || []).reduce(
    (sum, l) => sum + Object.values(l.quota?.pools || {}).reduce((s, p) => s + (p.personal?.total_tokens || 0), 0),
    0
  );
  const issues = (view.accounts || []).filter(
    (a) => a.health?.state === 'expired' || a.health?.state === 'missing'
  ).length;
  return {
    offline: false,
    bound: (view.lines || []).length,
    capacity: view.capacity || 0,
    active,
    tokens,
    issues,
  };
}

function nodeFormModal({ existing = null, onSaved }) {
  const isEdit = Boolean(existing);
  const idInput = el('input', { className: 'input', value: existing?.id || '', disabled: isEdit, placeholder: '如 demo-relay-b' });
  const nameInput = el('input', { className: 'input', value: existing?.name || '', placeholder: '显示名称' });
  const catSel = el('select', { className: 'select' },
    ...Object.entries(CATEGORY_META).map(([k, m]) => el('option', { value: k, selected: (existing?.category || 'relay') === k, text: m.label }))
  );
  const scopeOptions = availableGroupScopes(state.overview, state.registryData?.nodes || []);
  const scopeSel = el('select', { className: 'select' },
    ...scopeOptions.map((k) => el('option', { value: k, selected: (existing?.group_scope || 'shared') === k, text: scopeLabel(k) }))
  );
  const statusSel = el('select', { className: 'select' },
    ...Object.entries(STATUS_META).map(([k, [v]]) => el('option', { value: k, selected: (existing?.status || 'online') === k, text: v }))
  );
  const roleInput = el('input', { className: 'input', value: existing?.role || '', placeholder: '如 入口反代 / 出站节点' });
  const sshInput = el('input', { className: 'input', value: existing?.ssh_alias || '', placeholder: 'SSH 别名（用于体检匹配）' });
  const providerInput = el('input', { className: 'input', value: existing?.provider || '', placeholder: '如 Cloudflare / Bandwagon' });
  const regionInput = el('input', { className: 'input', value: existing?.region || '', placeholder: '如 US-LAX / HK' });
  const endpointInput = el('input', { className: 'input', value: existing?.endpoint_label || '', placeholder: '脱敏标签，如 relay-hk' });
  const notesInput = el('textarea', { className: 'textarea', rows: 2, value: existing?.notes || '', placeholder: '备注（严禁填写私钥/令牌/密码）' });
  const errEl = el('div', { className: 'err-text' });

  const body = el('div', { className: 'stack-md' },
    el('div', { className: 'form-grid-2' },
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '节点 ID（slug）' }), idInput),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '名称' }), nameInput),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '类别' }), catSel),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '归属范围' }), scopeSel),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '状态' }), statusSel),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '角色说明' }), roleInput),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: 'SSH 别名' }), sshInput),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '服务商' }), providerInput),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '地区' }), regionInput),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '端点标签' }), endpointInput)
    ),
    el('label', { className: 'field' }, el('span', { className: 'field-label', text: '备注' }), notesInput),
    errEl
  );

  openModal({
    title: isEdit ? '编辑架构节点' : '新增架构节点',
    body,
    wide: true,
    footer: (close) => [
      button('取消', { onclick: close }),
      button(isEdit ? '保存更改' : '创建节点', {
        variant: 'primary',
        onclick: async () => {
          const payload = {
            id: idInput.value.trim(),
            name: nameInput.value.trim(),
            category: catSel.value,
            group_scope: scopeSel.value,
            status: statusSel.value,
            role: roleInput.value.trim(),
            ssh_alias: sshInput.value.trim(),
            provider: providerInput.value.trim(),
            provider_url: existing?.provider_url || '',
            region: regionInput.value.trim(),
            endpoint_label: endpointInput.value.trim(),
            notes: notesInput.value.trim(),
            pos_x: existing ? existing.pos_x : 180,
            pos_y: existing ? existing.pos_y : 180,
            services: existing?.services || [],
            metrics: existing?.metrics || {},
            spec_cpu: existing?.spec_cpu || '',
            spec_ram: existing?.spec_ram || '',
            spec_disk: existing?.spec_disk || '',
            bandwidth_limit_gb: existing?.bandwidth_limit_gb ?? null,
            bandwidth_used_gb: existing?.bandwidth_used_gb ?? null,
            billing_cycle: existing?.billing_cycle || 'monthly',
            cost_label: existing?.cost_label || '',
            expire_date: existing?.expire_date || '',
          };
          if (!payload.id || !payload.name) {
            errEl.textContent = '请填写节点 ID 和名称。';
            return;
          }
          try {
            await mutateRegistry('node_upsert', payload, state.selectedGroup);
            toast(isEdit ? '节点已更新' : '节点已创建', 'ok');
            close();
            if (onSaved) await onSaved(payload.id);
          } catch (e) {
            errEl.textContent = e.message || '保存失败';
          }
        },
      }),
    ],
  });
}

function linkFormModal({ nodes, existing = null, defaultSource = '', onSaved }) {
  const isEdit = Boolean(existing);
  const idInput = el('input', {
    className: 'input',
    value: existing?.id || ('lnk-' + Math.random().toString(36).slice(2, 8)),
    disabled: isEdit,
  });
  const srcSel = el('select', { className: 'select' },
    ...nodes.map((n) => el('option', { value: n.id, selected: (existing?.source_id || defaultSource) === n.id, text: `${n.name} (${n.id})` }))
  );
  const tgtSel = el('select', { className: 'select' },
    ...nodes.map((n) => el('option', { value: n.id, selected: existing?.target_id === n.id, text: `${n.name} (${n.id})` }))
  );
  const labelInput = el('input', { className: 'input', value: existing?.label || '', placeholder: '如 HTTPS / WG 隧道' });
  const protoSel = el('select', { className: 'select' },
    ...Object.entries(PROTOCOL_LABELS).map(([k, v]) => el('option', { value: k, selected: (existing?.protocol || 'https') === k, text: v }))
  );
  const statusSel = el('select', { className: 'select' },
    el('option', { value: 'active', selected: (existing?.status || 'active') === 'active', text: '活跃' }),
    el('option', { value: 'standby', selected: existing?.status === 'standby', text: '备用' }),
    el('option', { value: 'degraded', selected: existing?.status === 'degraded', text: '降级' }),
    el('option', { value: 'down', selected: existing?.status === 'down', text: '断开' })
  );
  const animChk = el('input', { type: 'checkbox', checked: existing ? Boolean(existing.animated) : true });
  const notesInput = el('textarea', { className: 'textarea', rows: 2, value: existing?.notes || '' });
  const errEl = el('div', { className: 'err-text' });

  openModal({
    title: isEdit ? '编辑连线' : '新增连线',
    body: el('div', { className: 'stack-md' },
      el('div', { className: 'form-grid-2' },
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '连线 ID' }), idInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '协议' }), protoSel),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '起始节点' }), srcSel),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '目标节点' }), tgtSel),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '标签' }), labelInput),
        el('label', { className: 'field' }, el('span', { className: 'field-label', text: '状态' }), statusSel)
      ),
      el('label', { className: 'check-row' }, animChk, el('span', { text: '启用流光虚线动画' })),
      el('label', { className: 'field' }, el('span', { className: 'field-label', text: '备注' }), notesInput),
      errEl
    ),
    footer: (close) => [
      button('取消', { onclick: close }),
      button(isEdit ? '保存连线' : '创建连线', {
        variant: 'primary',
        onclick: async () => {
          if (srcSel.value === tgtSel.value) {
            errEl.textContent = '起始节点与目标节点不能相同。';
            return;
          }
          const payload = {
            id: idInput.value.trim(),
            source_id: srcSel.value,
            target_id: tgtSel.value,
            label: labelInput.value.trim(),
            protocol: protoSel.value,
            status: statusSel.value,
            animated: animChk.checked,
            notes: notesInput.value.trim(),
          };
          try {
            await mutateRegistry('link_upsert', payload, state.selectedGroup);
            toast(isEdit ? '连线已更新' : '连线已创建', 'ok');
            close();
            if (onSaved) await onSaved(payload.id);
          } catch (e) {
            errEl.textContent = e.message || '保存失败';
          }
        },
      }),
    ],
  });
}

export function openHealthImportModal(onSaved) {
  const area = el('textarea', {
    className: 'textarea mono',
    rows: 8,
    placeholder: '粘贴 python tools/health_check.py --json 的输出结果，或点击下方选择 .json 文件',
  });
  const fileInput = el('input', { type: 'file', accept: '.json,application/json', hidden: true });
  const msg = el('div', { className: 'subtle-text' });
  fileInput.onchange = async () => {
    const f = fileInput.files?.[0];
    fileInput.value = '';
    if (!f) return;
    if (f.size > 128 * 1024) {
      msg.textContent = '文件超过 128KB 限制。';
      return;
    }
    area.value = await f.text();
    msg.textContent = '已载入文件：' + f.name;
  };
  openModal({
    title: '导入体检快照（health_check.py --json）',
    wide: true,
    body: el('div', { className: 'stack-md' },
      el('p', { className: 'subtle-text', text: '按 ssh_alias 或节点 ID 自动匹配现有节点，更新负载、内存、磁盘、流量、WireGuard 状态与告警级别。' }),
      area,
      el('div', { className: 'flex-row' },
        fileInput,
        button('选择 JSON 文件', { size: 'sm', icon: 'upload', onclick: () => fileInput.click() }),
        msg
      )
    ),
    footer: (close) => [
      button('取消', { onclick: close }),
      button('导入并更新', {
        variant: 'primary',
        onclick: async () => {
          let parsed;
          try {
            parsed = JSON.parse(area.value.trim());
          } catch {
            msg.textContent = 'JSON 格式无效，请检查粘贴内容。';
            return;
          }
          try {
            const res = await mutateRegistry('health_snapshot_import', parsed, state.selectedGroup);
            const updated = res?.updated_nodes?.length ?? res?.result?.updated_nodes?.length ?? 0;
            toast('体检快照导入完成，已更新 ' + updated + ' 个节点', 'ok');
            close();
            if (onSaved) await onSaved();
          } catch (e) {
            msg.textContent = e.message || '导入失败';
          }
        },
      }),
    ],
  });
}

export function renderWorkbench(container, { reloadRegistry, navigate }) {
  const registry = state.registryData || { nodes: [], links: [], supported: true };
  let nodes = (registry.nodes || []).map((n) => ({ ...n }));
  let links = (registry.links || []).map((l) => ({ ...l }));

  let scopeFilter = 'all';
  let selectedType = null; // 'node' | 'link' | null
  let selectedId = state.highlightNodeId || null;
  if (selectedId) {
    selectedType = 'node';
    state.highlightNodeId = null;
  }
  let hoverNodeId = null;
  let dirty = false;
  let scale = 0.92;
  let panX = 24;
  let panY = 24;

  const wrap = el('div', { className: 'workbench-wrap' });
  const toolbar = el('div', { className: 'glass-card workbench-toolbar' });
  const stage = el('div', { className: 'workbench-stage' });
  const canvas = el('div', { className: 'workbench-canvas' });
  const viewport = el('div', { className: 'wb-viewport' });
  const svgLayer = document.createElementNS(SVG_NS, 'svg');
  svgLayer.setAttribute('class', 'wb-links-svg');
  const labelLayer = el('div');
  const nodeLayer = el('div');
  const zoomBadge = el('div', { className: 'wb-zoom-badge' });
  const inspector = el('aside', { className: 'glass-card wb-inspector' });

  viewport.append(svgLayer, labelLayer, nodeLayer);
  canvas.append(viewport, zoomBadge);
  stage.append(canvas, inspector);

  const saveBtn = button('保存布局', {
    size: 'sm',
    variant: 'primary',
    icon: 'check',
    disabled: true,
    onclick: async () => {
      try {
        await mutateRegistry(
          'layout_save',
          { positions: nodes.map((n) => ({ id: n.id, pos_x: Math.round(n.pos_x), pos_y: Math.round(n.pos_y) })) },
          state.selectedGroup
        );
        dirty = false;
        saveBtn.disabled = true;
        saveBtn.classList.remove('pulse-dirty');
        toast('工作台布局已保存', 'ok');
        await reloadRegistry();
      } catch (e) {
        toast(e.message || '保存布局失败', 'err');
      }
    },
  });

  function markDirty() {
    dirty = true;
    saveBtn.disabled = false;
    saveBtn.classList.add('pulse-dirty');
  }

  function applyTransform() {
    viewport.style.transform = `translate(${panX}px, ${panY}px) scale(${scale})`;
    zoomBadge.replaceChildren(
      button('缩小', { icon: 'zoomOut', iconOnly: true, variant: 'ghost', size: 'sm', className: 'wb-zoom-btn', onclick: () => setZoom(scale - 0.12) }),
      el('span', { className: 'wb-zoom-readout tabular', text: Math.round(scale * 100) + '%' }),
      button('放大', { icon: 'zoomIn', iconOnly: true, variant: 'ghost', size: 'sm', className: 'wb-zoom-btn', onclick: () => setZoom(scale + 0.12) }),
      button('适应视图', { icon: 'fit', iconOnly: true, variant: 'ghost', size: 'sm', className: 'wb-zoom-btn', onclick: fitToView })
    );
  }

  function setZoom(next, cx = null, cy = null) {
    const clamped = Math.max(0.5, Math.min(1.6, next));
    if (cx !== null && cy !== null) {
      const ratio = clamped / scale;
      panX = cx - (cx - panX) * ratio;
      panY = cy - (cy - panY) * ratio;
    }
    scale = clamped;
    applyTransform();
  }

  function fitToView() {
    const visible = getVisibleNodes();
    if (!visible.length) {
      scale = 1;
      panX = 24;
      panY = 24;
      applyTransform();
      return;
    }
    const minX = Math.min(...visible.map((n) => n.pos_x));
    const maxX = Math.max(...visible.map((n) => n.pos_x + NODE_W));
    const minY = Math.min(...visible.map((n) => n.pos_y));
    const maxY = Math.max(...visible.map((n) => n.pos_y + NODE_H));
    const rect = canvas.getBoundingClientRect();
    const cw = Math.max(320, rect.width || 900);
    const ch = Math.max(320, rect.height || 600);
    const pad = 48;
    const sx = (cw - pad * 2) / Math.max(100, maxX - minX);
    const sy = (ch - pad * 2) / Math.max(100, maxY - minY);
    scale = Math.max(0.5, Math.min(1.25, Math.min(sx, sy)));
    panX = Math.round((cw - (maxX - minX) * scale) / 2 - minX * scale);
    panY = Math.round((ch - (maxY - minY) * scale) / 2 - minY * scale);
    applyTransform();
  }

  function getVisibleNodes() {
    if (scopeFilter === 'all') return nodes;
    return nodes.filter((n) => n.group_scope === scopeFilter || n.group_scope === 'shared');
  }

  function renderInspector() {
    inspector.replaceChildren();
    if (selectedType === 'node') {
      const node = nodes.find((n) => n.id === selectedId);
      if (!node) {
        selectedType = null;
        selectedId = null;
        return renderInspector();
      }
      const [statusText, statusTone] = STATUS_META[node.status] || ['未知', 'muted'];
      const cat = CATEGORY_META[node.category] || CATEGORY_META.other;
      const live = liveGroupStatsForNode(node);
      appendSafe(inspector,
        el('div', { className: 'flex-between' },
          el('div', { className: 'card-title' }, icon(cat.icon, 'sm'), node.name),
          badge(statusText, statusTone, true)
        ),
        el('div', { className: 'muted-text mono', text: node.id }),
        node.role ? el('p', { className: 'subtle-text', text: node.role }) : null,
        el('div', { className: 'flex-row' },
          badge(cat.label, 'info'),
          badge(scopeLabel(node.group_scope), 'muted'),
          node.region ? badge(node.region, 'muted') : null
        ),
        el('div', { className: 'divider' }),
        el('div', { className: 'stack-sm subtle-text' },
          node.provider ? el('div', { text: '服务商：' + node.provider }) : null,
          node.ssh_alias ? el('div', { text: 'SSH 别名：' + node.ssh_alias }) : null,
          node.endpoint_label ? el('div', { text: '端点标签：' + node.endpoint_label }) : null,
          node.expire_date ? el('div', { text: '到期时间：' + node.expire_date }) : null,
          node.bandwidth_limit_gb
            ? el('div', { text: `月流量：${node.bandwidth_used_gb ?? 0} / ${node.bandwidth_limit_gb} GB` })
            : null,
          node.metrics?.load1 !== undefined
            ? el('div', { text: `负载：${node.metrics.load1} · 磁盘：${node.metrics.disk_pct ?? '—'}%` })
            : null
        ),
        live && !live.offline
          ? el('div', { className: 'pool-mini stack-sm' },
              el('b', { text: '实时后端指标' }),
              el('div', { text: `绑定：${live.bound} / ${live.capacity} · 在途：${live.active}` }),
              el('div', { text: `已确认：${formatApprox(live.tokens)} Token · 异常账号：${live.issues}` })
            )
          : null,
        node.notes ? el('p', { className: 'muted-text', text: '备注：' + node.notes }) : null,
        el('div', { className: 'divider' }),
        el('div', { className: 'stack-sm' },
          (typeof node.provider_url === 'string' && /^https?:\/\/[^\s@]+$/i.test(node.provider_url.trim()))
            ? el('a', {
                className: 'btn btn-sm',
                href: node.provider_url.trim(),
                target: '_blank',
                rel: 'noopener noreferrer',
              }, icon('external', 'sm'), '前往服务商官网')
            : null,
          button('编辑属性', { size: 'sm', icon: 'edit', onclick: () => nodeFormModal({ existing: node, onSaved: reloadRegistry }) }),
          button('从此处添加连线', { size: 'sm', icon: 'link', onclick: () => linkFormModal({ nodes, defaultSource: node.id, onSaved: reloadRegistry }) }),
          node.category === 'backend'
            ? button('前往成员与线路', { size: 'sm', icon: 'members', onclick: () => navigate('members') })
            : button('前往 VPS 台账', { size: 'sm', icon: 'vps', onclick: () => navigate('vps') }),
          button('删除节点', {
            size: 'sm',
            variant: 'danger',
            icon: 'trash',
            onclick: async () => {
              const ok = await confirmDialog({
                title: '删除节点',
                message: `确定删除节点「${node.name}」及其关联连线？`,
                confirmText: '确认删除',
                danger: true,
              });
              if (!ok) return;
              try {
                await mutateRegistry('node_delete', { id: node.id }, state.selectedGroup);
                toast('已删除节点', 'ok');
                await reloadRegistry();
              } catch (e) {
                toast(e.message || '删除失败', 'err');
              }
            },
          })
        )
      );
      return;
    }

    if (selectedType === 'link') {
      const link = links.find((l) => l.id === selectedId);
      if (!link) {
        selectedType = null;
        selectedId = null;
        return renderInspector();
      }
      const src = nodes.find((n) => n.id === link.source_id);
      const tgt = nodes.find((n) => n.id === link.target_id);
      appendSafe(inspector,
        el('div', { className: 'card-title' }, icon('link', 'sm'), link.label || '连线详情'),
        el('div', { className: 'muted-text mono', text: link.id }),
        el('div', { className: 'pool-mini' },
          el('div', { text: '起点：' + (src?.name || link.source_id) }),
          el('div', { text: '终点：' + (tgt?.name || link.target_id) })
        ),
        el('div', { className: 'flex-row' },
          badge(PROTOCOL_LABELS[link.protocol] || link.protocol, 'info'),
          badge(link.status === 'active' ? '活跃' : link.status === 'standby' ? '备用' : link.status === 'degraded' ? '降级' : '断开', link.status === 'active' ? 'ok' : link.status === 'degraded' ? 'warn' : link.status === 'down' ? 'err' : 'muted')
        ),
        link.notes ? el('p', { className: 'muted-text', text: link.notes }) : null,
        el('div', { className: 'divider' }),
        el('div', { className: 'stack-sm' },
          button('编辑连线', { size: 'sm', icon: 'edit', onclick: () => linkFormModal({ nodes, existing: link, onSaved: reloadRegistry }) }),
          button('删除连线', {
            size: 'sm',
            variant: 'danger',
            icon: 'trash',
            onclick: async () => {
              const ok = await confirmDialog({
                title: '删除连线',
                message: `确定删除连线「${link.label || link.id}」？`,
                confirmText: '确认删除',
                danger: true,
              });
              if (!ok) return;
              try {
                await mutateRegistry('link_delete', { id: link.id }, state.selectedGroup);
                toast('已删除连线', 'ok');
                await reloadRegistry();
              } catch (e) {
                toast(e.message || '删除失败', 'err');
              }
            },
          })
        )
      );
      return;
    }

    inspector.append(
      el('div', { className: 'card-title' }, icon('workbench', 'sm'), '属性检查器'),
      el('p', { className: 'subtle-text', text: '点击画布上的任意节点或连线查看详情、实时指标并编辑属性。' }),
      el('div', { className: 'divider' }),
      el('div', { className: 'stack-sm subtle-text' },
        el('div', { text: `当前节点：${nodes.length} 个` }),
        el('div', { text: `当前连线：${links.length} 条` }),
        el('div', { text: '操作提示：拖动空白画布可平移，滚轮缩放，拖动节点自动对齐 10px 网格。' }),
        el('div', { text: '选中或悬停节点时会自动高亮整条上下游链路。' })
      )
    );
  }

  function renderLinks() {
    svgLayer.replaceChildren();
    labelLayer.replaceChildren();
    const visible = getVisibleNodes();
    const visibleMap = new Map(visible.map((n) => [n.id, n]));
    const activeFocus = hoverNodeId || (selectedType === 'node' ? selectedId : null);
    const sub = activeFocus ? getConnectedSubgraph(activeFocus, links) : null;

    for (const link of links) {
      const src = visibleMap.get(link.source_id);
      const tgt = visibleMap.get(link.target_id);
      if (!src || !tgt) continue;
      const x1 = src.pos_x + NODE_W;
      const y1 = src.pos_y + NODE_H / 2;
      const x2 = tgt.pos_x;
      const y2 = tgt.pos_y + NODE_H / 2;
      const dx = Math.max(48, Math.abs(x2 - x1) * 0.48);
      const d = `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`;

      const isSelected = selectedType === 'link' && selectedId === link.id;
      const isDimmed = sub && !sub.edges.has(link.id);

      const pathCls = [
        'wb-link-path',
        link.status || 'active',
        link.animated && link.status === 'active' ? 'animated' : '',
        isSelected ? 'selected' : '',
        isDimmed ? 'dimmed' : '',
      ].filter(Boolean).join(' ');

      const hit = document.createElementNS(SVG_NS, 'path');
      hit.setAttribute('d', d);
      hit.setAttribute('class', 'wb-link-hit');
      hit.addEventListener('click', (ev) => {
        ev.stopPropagation();
        selectedType = 'link';
        selectedId = link.id;
        renderGraph();
      });

      const vis = document.createElementNS(SVG_NS, 'path');
      vis.setAttribute('d', d);
      vis.setAttribute('class', pathCls);
      svgLayer.append(vis, hit);

      const midX = (x1 + x2) / 2;
      const midY = (y1 + y2) / 2;
      const lbl = el('div', {
        className: 'wb-link-label' + (isSelected ? ' selected' : '') + (isDimmed ? ' dimmed' : ''),
        style: { left: midX + 'px', top: midY + 'px' },
        text: link.label || PROTOCOL_LABELS[link.protocol] || link.protocol,
        onclick: (ev) => {
          ev.stopPropagation();
          selectedType = 'link';
          selectedId = link.id;
          renderGraph();
        },
      });
      labelLayer.append(lbl);
    }
  }

  function renderNodes() {
    nodeLayer.replaceChildren();
    const visible = getVisibleNodes();
    const activeFocus = hoverNodeId || (selectedType === 'node' ? selectedId : null);
    const sub = activeFocus ? getConnectedSubgraph(activeFocus, links) : null;

    for (const node of visible) {
      const cat = CATEGORY_META[node.category] || CATEGORY_META.other;
      const [, statusTone] = STATUS_META[node.status] || ['未知', 'muted'];
      const isSelected = selectedType === 'node' && selectedId === node.id;
      const isDimmed = sub && !sub.nodes.has(node.id);
      const live = liveGroupStatsForNode(node);

      let liveBlock = null;
      if (live) {
        liveBlock = el('div', { className: 'wb-node-live' },
          live.offline
            ? el('span', { className: 'err-text', text: '后端暂时离线' })
            : el('span', { text: `${live.bound}/${live.capacity} 绑定 · ${live.active} 在途 · ${formatApprox(live.tokens)}` }),
          !live.offline && live.issues > 0
            ? el('span', { className: 'err-text', text: `${live.issues} 个账号需关注` })
            : null
        );
      } else if (node.metrics && (node.metrics.load1 !== undefined || node.metrics.disk_pct !== undefined || node.metrics.mem_total_mb)) {
        const memPct = node.metrics.mem_total_mb
          ? Math.round((100 * (node.metrics.mem_total_mb - (node.metrics.mem_avail_mb || 0))) / node.metrics.mem_total_mb)
          : null;
        const parts = [];
        if (node.metrics.load1 !== undefined) parts.push('Load ' + node.metrics.load1);
        if (memPct !== null) parts.push('RAM ' + memPct + '%');
        if (node.metrics.disk_pct !== undefined) parts.push('Disk ' + node.metrics.disk_pct + '%');
        const bwPct = node.bandwidth_limit_gb
          ? Math.min(100, Math.round((100 * (node.bandwidth_used_gb || 0)) / node.bandwidth_limit_gb))
          : null;
        liveBlock = el('div', { className: 'wb-node-live' },
          parts.length ? el('span', { text: parts.join(' · ') }) : null,
          bwPct !== null
            ? el('div', { className: 'meter-track' },
                el('div', { className: 'meter-fill' + (bwPct >= 85 ? ' err' : bwPct >= 70 ? ' warn' : ''), style: { width: bwPct + '%' } })
              )
            : null,
          node.metrics.wg_age_sec !== undefined && node.metrics.wg_age_sec !== null
            ? el('span', { className: 'muted-text', text: 'WG 握手 ' + node.metrics.wg_age_sec + 's 前' })
            : null
        );
      }

      const card = el('div', {
        className: 'wb-node' + (isSelected ? ' selected' : '') + (isDimmed ? ' dimmed' : ''),
        style: { left: node.pos_x + 'px', top: node.pos_y + 'px' },
        dataset: { nodeId: node.id },
      },
        el('div', { className: 'wb-node-head' },
          el('div', { className: 'wb-node-icon' }, icon(cat.icon, 'sm')),
          el('div', { className: 'wb-node-title', text: node.name, title: node.name }),
          el('span', { className: 'status-dot ' + statusTone })
        ),
        el('div', { className: 'wb-node-role', text: node.role || cat.label }),
        el('div', { className: 'wb-node-meta' },
          badge(scopeLabel(node.group_scope), 'muted'),
          node.region ? el('span', { className: 'chip', text: node.region }) : null,
          node.provider ? el('span', { className: 'chip', text: node.provider }) : null
        ),
        liveBlock
      );

      card.addEventListener('pointerenter', () => {
        if (draggingNode) return;
        hoverNodeId = node.id;
        renderLinks();
        for (const elNode of nodeLayer.children) {
          const nid = elNode.dataset.nodeId;
          const s = getConnectedSubgraph(node.id, links);
          elNode.classList.toggle('dimmed', !s.nodes.has(nid));
        }
      });
      card.addEventListener('pointerleave', () => {
        hoverNodeId = null;
        renderGraph();
      });

      card.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) return;
        ev.stopPropagation();
        selectedType = 'node';
        selectedId = node.id;
        draggingNode = {
          node,
          el: card,
          startX: ev.clientX,
          startY: ev.clientY,
          origX: node.pos_x,
          origY: node.pos_y,
          moved: false,
        };
        card.classList.add('dragging');
        card.setPointerCapture?.(ev.pointerId);
      });

      nodeLayer.append(card);
    }
  }

  function renderGraph() {
    renderLinks();
    renderNodes();
    renderInspector();
    applyTransform();
  }

  let draggingNode = null;
  let panning = null;

  canvas.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return;
    if (ev.target === canvas || ev.target === viewport) {
      selectedType = null;
      selectedId = null;
      panning = { startX: ev.clientX, startY: ev.clientY, origX: panX, origY: panY };
      canvas.classList.add('panning');
      canvas.setPointerCapture?.(ev.pointerId);
      renderGraph();
    }
  });

  canvas.addEventListener('pointermove', (ev) => {
    if (draggingNode) {
      const dx = (ev.clientX - draggingNode.startX) / scale;
      const dy = (ev.clientY - draggingNode.startY) / scale;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) draggingNode.moved = true;
      const nx = Math.round((draggingNode.origX + dx) / 10) * 10;
      const ny = Math.round((draggingNode.origY + dy) / 10) * 10;
      draggingNode.node.pos_x = Math.max(-200, Math.min(3200, nx));
      draggingNode.node.pos_y = Math.max(-200, Math.min(2000, ny));
      draggingNode.el.style.left = draggingNode.node.pos_x + 'px';
      draggingNode.el.style.top = draggingNode.node.pos_y + 'px';
      renderLinks();
    } else if (panning) {
      panX = panning.origX + (ev.clientX - panning.startX);
      panY = panning.origY + (ev.clientY - panning.startY);
      applyTransform();
    }
  });

  const endPointer = () => {
    if (draggingNode) {
      draggingNode.el.classList.remove('dragging');
      if (draggingNode.moved) markDirty();
      draggingNode = null;
      renderGraph();
    }
    if (panning) {
      canvas.classList.remove('panning');
      panning = null;
    }
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', endPointer);

  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const cx = ev.clientX - rect.left;
    const cy = ev.clientY - rect.top;
    const delta = ev.deltaY < 0 ? 0.1 : -0.1;
    setZoom(scale + delta, cx, cy);
  }, { passive: false });

  // Toolbar controls
  const scopePills = el('div', { className: 'filter-pills' });
  const renderScopePills = () => {
    const dynamicGroups = availableGroupScopes(state.overview, nodes).filter((k) => k !== 'shared');
    const items = [['all', '全部'], ...dynamicGroups.map((k) => [k, scopeLabel(k)])];
    scopePills.replaceChildren(
      ...items.map(([k, lbl]) =>
        el('button', {
          type: 'button',
          className: 'pill-btn' + (scopeFilter === k ? ' active' : ''),
          text: lbl,
          onclick: () => {
            scopeFilter = k;
            renderScopePills();
            renderGraph();
          },
        })
      )
    );
  };
  renderScopePills();

  toolbar.append(
    el('div', { className: 'flex-row' },
      button('新增节点', { size: 'sm', icon: 'plus', onclick: () => nodeFormModal({ onSaved: reloadRegistry }) }),
      button('新增连线', { size: 'sm', icon: 'link', disabled: nodes.length < 2, onclick: () => linkFormModal({ nodes, onSaved: reloadRegistry }) }),
      button('自动排版', {
        size: 'sm',
        icon: 'layout',
        disabled: !nodes.length,
        onclick: () => {
          const layout = autoLayoutNodes(nodes, links);
          const posMap = new Map(layout.map((p) => [p.id, p]));
          for (const n of nodes) {
            const p = posMap.get(n.id);
            if (p) {
              n.pos_x = p.pos_x;
              n.pos_y = p.pos_y;
            }
          }
          markDirty();
          renderGraph();
          fitToView();
          toast('已完成自动分层排版，请点击“保存布局”生效', 'info');
        },
      }),
      button('适应视图', { size: 'sm', icon: 'fit', onclick: fitToView }),
      saveBtn
    ),
    el('div', { className: 'flex-row' },
      scopePills,
      button('导入体检 JSON', { size: 'sm', icon: 'upload', onclick: () => openHealthImportModal(reloadRegistry) }),
      button('初始化默认拓扑', {
        size: 'sm',
        variant: 'ghost',
        icon: 'sparkles',
        onclick: async () => {
          try {
            const res = await mutateRegistry('topology_seed', { force: false }, state.selectedGroup);
            const seeded = res?.seeded ?? res?.result?.seeded;
            toast(seeded ? '已初始化默认架构拓扑' : '已有节点存在，未覆盖现有布局', seeded ? 'ok' : 'info');
            await reloadRegistry();
          } catch (e) {
            toast(e.message || '初始化失败', 'err');
          }
        },
      })
    )
  );

  wrap.append(toolbar);

  if (!registry.supported) {
    wrap.append(el('div', { className: 'glass-card' },
      emptyState('后端暂未启用台账接口', '请升级后端服务后即可使用交互式架构工作台。')
    ));
  } else if (!nodes.length) {
    wrap.append(el('div', { className: 'glass-card' },
      emptyState(
        '尚未配置架构拓扑',
        '一键生成标准架构拓扑（客户端 → 入口 → 中继 → 网关 → 各组后端 → 出口），或手动新增节点。',
        el('div', { className: 'flex-row' },
          button('初始化默认架构拓扑', {
            variant: 'primary',
            icon: 'sparkles',
            onclick: async () => {
              try {
                await mutateRegistry('topology_seed', { force: false }, state.selectedGroup);
                toast('已生成默认架构拓扑', 'ok');
                await reloadRegistry();
              } catch (e) {
                toast(e.message || '初始化失败', 'err');
              }
            },
          }),
          button('手动新增节点', { icon: 'plus', onclick: () => nodeFormModal({ onSaved: reloadRegistry }) })
        )
      )
    ));
  } else {
    wrap.append(stage);
    renderGraph();
    requestAnimationFrame(() => {
      fitToView();
      requestAnimationFrame(() => fitToView());
    });
  }

  container.replaceChildren(wrap);
}
