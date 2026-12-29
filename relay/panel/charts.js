// Pure SVG data visualizations (zero innerHTML, responsive viewBox, crisp soft gradients).

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}, text) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  }
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function divEl(cls, text) {
  const node = document.createElement('div');
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('zh-CN');
}

function fmtShort(n) {
  const v = Number(n || 0);
  if (v >= 1000000) return (v / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (v >= 10000) return (v / 10000).toFixed(1).replace(/\.0$/, '') + '万';
  if (v >= 1000) return (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(v));
}

export function quotaMeter(label, left, max, conservativeLeft = null) {
  const wrap = divEl('meter-block');
  const head = divEl('meter-head');
  const leftVal = Math.max(0, Number(left || 0));
  const maxVal = Math.max(1, Number(max || 0));
  const pct = Math.max(0, Math.min(100, (100 * leftVal) / maxVal));

  const titleEl = document.createElement('b');
  titleEl.textContent = label + '剩余 ' + fmtNum(leftVal);
  const refEl = document.createElement('span');
  refEl.className = 'muted-text';
  refEl.textContent = '参考上限 ' + fmtNum(max);
  head.append(titleEl, refEl);

  const track = divEl('meter-track');
  const fill = divEl('meter-fill' + (pct <= 10 ? ' err' : pct <= 25 ? ' warn' : ''));
  fill.style.width = pct.toFixed(1) + '%';
  track.append(fill);

  if (conservativeLeft !== null && Number.isFinite(conservativeLeft) && conservativeLeft < leftVal) {
    const cPct = Math.max(0, Math.min(100, (100 * conservativeLeft) / maxVal));
    const marker = divEl('meter-marker');
    marker.style.left = cPct.toFixed(1) + '%';
    marker.title = '扣除无回执估算后保守剩余约 ' + fmtNum(conservativeLeft);
    track.append(marker);
  }

  wrap.append(head, track);
  return wrap;
}

export function timeSeriesChart(series = [], metricKey = 'total_tokens', unitLabel = 'Token') {
  const wrap = divEl('chart-wrap');
  if (!series.length) {
    wrap.append(divEl('empty-state', '当前时间范围内暂无趋势数据'));
    return wrap;
  }
  const W = 760;
  const H = 220;
  const padL = 52;
  const padR = 16;
  const padT = 18;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const vals = series.map((d) => Number(d?.[metricKey] || 0));
  const maxV = Math.max(1, ...vals);
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart-svg', role: 'img', 'aria-label': '趋势图' });

  const defs = svgEl('defs');
  const gradBar = svgEl('linearGradient', { id: 'fgBarGrad', x1: '0', y1: '0', x2: '0', y2: '1' });
  gradBar.append(
    svgEl('stop', { offset: '0%', 'stop-color': '#14b8a6', 'stop-opacity': '0.9' }),
    svgEl('stop', { offset: '100%', 'stop-color': '#38bdf8', 'stop-opacity': '0.55' })
  );
  const gradArea = svgEl('linearGradient', { id: 'fgAreaGrad', x1: '0', y1: '0', x2: '0', y2: '1' });
  gradArea.append(
    svgEl('stop', { offset: '0%', 'stop-color': '#0d9488', 'stop-opacity': '0.2' }),
    svgEl('stop', { offset: '100%', 'stop-color': '#0d9488', 'stop-opacity': '0.01' })
  );
  defs.append(gradBar, gradArea);
  svg.append(defs);

  // Horizontal gridlines
  for (let i = 0; i <= 4; i++) {
    const y = padT + (plotH * i) / 4;
    const v = maxV * (1 - i / 4);
    svg.append(svgEl('line', {
      x1: padL, y1: y, x2: W - padR, y2: y,
      stroke: 'currentColor', 'stroke-opacity': '0.1', 'stroke-dasharray': i === 4 ? '' : '3 4',
    }));
    svg.append(svgEl('text', {
      x: padL - 8, y: y + 4, 'text-anchor': 'end',
      fill: 'currentColor', 'fill-opacity': '0.5', 'font-size': '10.5',
    }, fmtShort(v)));
  }

  const n = series.length;
  const step = plotW / n;
  const barW = Math.max(4, Math.min(28, step * 0.56));
  const pts = [];

  for (let i = 0; i < n; i++) {
    const item = series[i];
    const v = vals[i];
    const h = (v / maxV) * plotH;
    const cx = padL + step * i + step / 2;
    const y = padT + plotH - h;
    pts.push([cx, y]);

    const rect = svgEl('rect', {
      x: cx - barW / 2, y, width: barW, height: Math.max(0, h),
      rx: Math.min(4, barW / 2), fill: 'url(#fgBarGrad)',
    });
    rect.append(svgEl('title', {}, `${item.label || ''}: ${fmtNum(v)} ${unitLabel}`));
    svg.append(rect);
  }

  if (pts.length > 1) {
    const lineD = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    const areaD = `${lineD} L${pts[pts.length - 1][0].toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0][0].toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
    svg.append(svgEl('path', { d: areaD, fill: 'url(#fgAreaGrad)' }));
    svg.append(svgEl('path', { d: lineD, fill: 'none', stroke: '#0d9488', 'stroke-width': '1.8', 'stroke-opacity': '0.7' }));
  }

  const labelStep = Math.max(1, Math.ceil(n / 8));
  for (let i = 0; i < n; i += labelStep) {
    const cx = padL + step * i + step / 2;
    svg.append(svgEl('text', {
      x: cx, y: H - 10, 'text-anchor': 'middle',
      fill: 'currentColor', 'fill-opacity': '0.52', 'font-size': '10.5',
    }, series[i].label || ''));
  }

  wrap.append(svg);
  return wrap;
}

export function horizontalBars(items = [], valueFormatter = (v) => fmtNum(v)) {
  const list = divEl('hbar-list');
  if (!items.length) {
    list.append(divEl('muted-text', '暂无分布数据'));
    return list;
  }
  const maxV = Math.max(1, ...items.map((it) => Number(it.value || 0)));
  for (const item of items) {
    const row = divEl('hbar-row');
    const lbl = divEl('hbar-label', item.label);
    lbl.title = item.label;
    const track = divEl('meter-track');
    const fill = divEl('meter-fill' + (item.tone ? ' ' + item.tone : ''));
    fill.style.width = Math.max(2, Math.min(100, (100 * Number(item.value || 0)) / maxV)).toFixed(1) + '%';
    track.append(fill);
    const val = divEl('hbar-val', valueFormatter(item.value || 0));
    row.append(lbl, track, val);
    list.append(row);
  }
  return list;
}

export function miniRing(pct, color = '#14b8a6', labelText = '') {
  const p = Math.max(0, Math.min(100, Number(pct || 0)));
  const r = 17;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - p / 100);
  const svg = svgEl('svg', { viewBox: '0 0 44 44', class: 'ring-svg', 'aria-label': labelText || `${Math.round(p)}%` });
  svg.append(svgEl('circle', {
    cx: 22, cy: 22, r, fill: 'none', stroke: 'currentColor', 'stroke-opacity': '0.14', 'stroke-width': '4.2',
  }));
  svg.append(svgEl('circle', {
    cx: 22, cy: 22, r, fill: 'none', stroke: color, 'stroke-width': '4.2',
    'stroke-linecap': 'round', 'stroke-dasharray': c.toFixed(2), 'stroke-dashoffset': offset.toFixed(2),
    transform: 'rotate(-90 22 22)',
  }));
  svg.append(svgEl('text', {
    x: 22, y: 25.5, 'text-anchor': 'middle', fill: 'currentColor', 'font-size': '10', 'font-weight': '650',
  }, `${Math.round(p)}%`));
  return svg;
}

export function healthSegmentBar(counts = {}) {
  const order = [
    ['ok', '正常'],
    ['pending', '待验证'],
    ['cooling', '冷却中'],
    ['expired', '已失效'],
    ['paused', '已暂停'],
  ];
  const total = Math.max(1, order.reduce((n, [k]) => n + Math.max(0, Number(counts[k] || 0)), 0));
  const bar = divEl('segment-bar');
  for (const [k, label] of order) {
    const v = Math.max(0, Number(counts[k] || 0));
    if (!v) continue;
    const slice = divEl('segment-slice ' + k);
    slice.style.width = ((100 * v) / total).toFixed(1) + '%';
    slice.title = `${label}：${v}`;
    bar.append(slice);
  }
  return bar;
}
