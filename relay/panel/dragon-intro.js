// WhiteDragon (白龙) 2D Planar Luminous-Particle → Solid A2 Emblem Intro Engine
// Strict PANEL_CSP & zero-XSS compliant (zero innerHTML / eval / inline style attributes / CDN).

export const INTRO_SEEN_KEY = 'wd_intro_seen';
export const INTRO_DISABLED_KEY = 'wd_intro_disabled';

const A2_GEO = {"viewBox":512,"union":[{"hole":false,"region":"outer","segs":[[[244.0,99.82],[242.96,104.01],[243.22,108.41],[243.93,112.68]],[[243.93,112.68],[246.57,128.51],[256.77,141.85],[268.99,151.78]],[[268.99,151.78],[276.55,157.93],[287.81,163.1],[290.09,173.45]],[[290.09,173.45],[287.42,171.64],[284.89,169.44],[282.05,167.75]],[[282.05,167.75],[278.76,165.79],[275.21,164.3],[271.8,162.56]],[[271.8,162.56],[262.34,157.77],[257.87,153.46],[250.31,146.49]],[[250.31,146.49],[242.63,146.19],[234.55,147.61],[227.05,149.25]],[[227.05,149.25],[187.75,157.82],[153.55,184.96],[136.07,221.15]],[[136.07,221.15],[119.63,255.18],[118.08,296.38],[133.23,331.18]],[[133.23,331.18],[136.73,339.21],[142.25,350.6],[148.09,357.04]],[[148.09,357.04],[147.63,353.97],[149.15,359.85],[148.2,356.19]],[[148.2,356.19],[147.38,352.98],[145.2,349.28],[144.05,346.01]],[[144.05,346.01],[141.74,339.44],[139.9,332.58],[138.82,325.71]],[[138.82,325.71],[133.8,293.8],[142.16,261.36],[162.26,236.03]],[[162.26,236.03],[182.4,210.66],[211.92,195.81],[244.1,193.63]],[[244.1,193.63],[253.34,193.01],[269.19,193.72],[277.68,197.13]],[[277.68,197.13],[282.12,206.17],[286.41,212.98],[295.89,217.5]],[[295.89,217.5],[302.34,220.58],[309.04,220.12],[315.91,221.12]],[[315.91,221.12],[326.94,222.74],[338.48,226.98],[345.61,235.96]],[[345.61,235.96],[348.53,239.64],[349.6,243.83],[351.2,248.07]],[[351.2,248.07],[368.16,248.33],[389.72,230.56],[382.01,212.21]],[[382.01,212.21],[378.82,211.46],[375.45,211.45],[372.28,210.28]],[[372.28,210.28],[364.8,207.52],[358.49,201.94],[352.83,196.5]],[[352.83,196.5],[351.69,195.41],[350.17,194.29],[349.38,192.91]],[[349.38,192.91],[347.73,190.0],[350.1,182.64],[347.5,178.77]],[[347.5,178.77],[344.75,174.67],[334.14,168.23],[330.47,164.14]],[[330.47,164.14],[328.97,162.48],[328.26,159.95],[327.17,158.0]],[[327.17,158.0],[325.22,154.5],[322.91,151.24],[320.23,148.25]],[[320.23,148.25],[312.68,139.84],[302.51,134.86],[294.17,127.35]],[[294.17,127.35],[286.37,120.33],[283.06,114.24],[278.02,105.34]],[[278.02,105.34],[276.92,107.94],[278.27,102.98],[277.43,106.01]],[[277.43,106.01],[276.64,108.87],[277.1,112.6],[277.5,115.48]],[[277.5,115.48],[278.46,122.38],[282.12,131.11],[287.53,135.72]],[[287.53,135.72],[289.55,137.43],[292.05,138.58],[294.26,140.02]],[[294.26,140.02],[300.84,144.32],[308.79,150.91],[309.7,159.1]],[[309.7,159.1],[304.91,155.68],[301.73,151.82],[296.1,148.37]],[[296.1,148.37],[282.86,140.27],[273.66,137.61],[261.95,126.03]],[[261.95,126.03],[256.41,120.55],[251.8,113.99],[248.04,107.18]],[[248.04,107.18],[246.68,104.72],[245.62,102.01],[244.0,99.82]]]},{"hole":true,"region":"eye","segs":[[[303.38,175.5],[305.84,176.89],[308.21,178.4],[310.88,179.4]],[[310.88,179.4],[320.22,182.91],[329.47,182.7],[336.02,191.42]],[[336.02,191.42],[337.84,193.83],[339.28,196.49],[340.0,199.35]],[[340.0,199.35],[338.87,198.47],[337.53,197.64],[336.55,196.56]],[[336.55,196.56],[335.56,195.45],[334.92,194.04],[333.98,192.88]],[[333.98,192.88],[330.93,189.16],[325.94,186.36],[321.13,185.71]],[[321.13,185.71],[318.04,185.29],[323.09,185.98],[320.23,185.95]],[[320.23,185.95],[321.53,190.32],[323.91,192.1],[327.21,194.6]],[[327.21,194.6],[318.69,193.37],[318.7,187.8],[314.7,184.14]],[[314.7,184.14],[310.96,180.71],[307.19,181.45],[303.38,175.5]]]},{"hole":false,"region":"outer","segs":[[[153.65,342.34],[170.98,392.0],[222.74,418.71],[273.57,411.46]],[[273.57,411.46],[283.69,410.01],[293.42,407.29],[302.93,403.57]],[[302.93,403.57],[304.39,403.0],[311.78,400.06],[312.4,399.09]],[[312.4,399.09],[312.45,399.01],[312.24,398.88],[312.31,398.82]],[[312.31,398.82],[308.07,399.11],[303.77,400.22],[299.53,400.93]],[[299.53,400.93],[291.12,402.36],[282.08,402.4],[273.6,401.57]],[[273.6,401.57],[232.91,397.57],[196.19,371.32],[182.01,332.47]],[[182.01,332.47],[167.69,293.25],[177.6,249.22],[210.09,222.18]],[[210.09,222.18],[217.93,215.66],[226.94,210.75],[236.44,207.13]],[[236.44,207.13],[238.92,206.18],[241.47,205.48],[243.92,204.48]],[[243.92,204.48],[233.75,202.89],[213.07,210.24],[203.78,214.99]],[[203.78,214.99],[157.1,238.87],[136.52,293.25],[153.65,342.34]]]},{"hole":false,"region":"outer","segs":[[[193.5,261.1],[188.11,269.73],[185.9,285.74],[185.78,295.88]],[[185.78,295.88],[185.16,347.93],[227.99,388.88],[278.87,391.54]],[[278.87,391.54],[288.63,392.05],[298.12,390.99],[307.6,388.72]],[[307.6,388.72],[345.19,379.7],[371.99,352.91],[383.74,316.48]],[[383.74,316.48],[386.9,306.71],[390.84,282.27],[387.86,272.99]],[[387.86,272.99],[386.74,276.22],[386.15,279.75],[385.25,283.11]],[[385.25,283.11],[382.83,292.24],[379.33,301.24],[374.57,309.43]],[[374.57,309.43],[355.12,342.91],[318.6,363.95],[279.85,363.9]],[[279.85,363.9],[241.3,363.86],[205.43,339.62],[195.06,301.69]],[[195.06,301.69],[192.43,292.06],[191.41,281.94],[192.38,271.99]],[[192.38,271.99],[192.74,268.36],[193.55,264.7],[193.5,261.1]]]}],"ribbons":[[[[151.1,332.28],[151.12,332.12],[151.41,332.13],[151.48,331.98]],[[151.48,331.98],[151.85,331.22],[151.25,329.33],[151.18,328.5]],[[151.18,328.5],[150.77,323.41],[150.87,318.12],[151.04,313.02]],[[151.04,313.02],[151.35,303.63],[153.3,294.04],[156.18,285.1]],[[156.18,285.1],[157.31,281.58],[158.85,278.31],[160.38,274.96]],[[160.38,274.96],[164.32,266.34],[166.25,263.33],[171.78,255.69]],[[171.78,255.69],[173.65,253.11],[175.35,250.51],[177.53,248.16]],[[177.53,248.16],[179.45,246.09],[181.71,244.35],[183.76,242.4]],[[183.76,242.4],[186.29,239.98],[188.76,237.52],[191.54,235.38]],[[191.54,235.38],[195.38,232.41],[199.72,230.26],[203.67,227.47]],[[203.67,227.47],[207.45,224.8],[210.82,221.52],[214.55,218.74]],[[214.55,218.74],[224.15,211.55],[232.81,208.94],[243.43,204.5]],[[243.43,204.5],[233.84,204.11],[223.84,206.72],[214.89,210.15]],[[214.89,210.15],[177.05,224.63],[148.75,260.9],[147.72,302.03]],[[147.72,302.03],[147.67,304.19],[147.32,306.3],[147.34,308.48]],[[147.34,308.48],[147.39,315.39],[148.63,325.91],[151.1,332.28]]],[[[193.0,262.01],[190.0,267.96],[188.42,274.43],[187.16,280.95]],[[187.16,280.95],[182.73,303.95],[188.46,328.53],[201.39,347.93]],[[201.39,347.93],[204.05,351.92],[206.88,355.9],[210.23,359.34]],[[210.23,359.34],[213.71,362.92],[217.19,366.51],[221.06,369.68]],[[221.06,369.68],[234.68,380.82],[251.93,388.29],[269.37,390.67]],[[269.37,390.67],[271.68,390.98],[274.0,391.03],[276.31,391.31]],[[276.31,391.31],[284.46,392.34],[296.04,391.65],[303.98,389.53]],[[303.98,389.53],[304.74,389.32],[304.71,388.67],[304.9,388.54]],[[304.9,388.54],[302.59,388.43],[300.3,388.78],[297.97,388.79]],[[297.97,388.79],[288.22,388.83],[278.21,388.22],[268.74,385.72]],[[268.74,385.72],[256.97,382.62],[248.12,378.27],[238.06,371.58]],[[238.06,371.58],[235.57,369.92],[233.0,368.35],[230.71,366.41]],[[230.71,366.41],[228.66,364.69],[226.94,362.65],[225.01,360.82]],[[225.01,360.82],[222.13,358.1],[219.16,355.29],[216.72,352.17]],[[216.72,352.17],[214.86,349.79],[213.45,347.16],[211.8,344.65]],[[211.8,344.65],[209.51,341.19],[207.07,337.77],[205.29,334.0]],[[205.29,334.0],[203.54,330.3],[202.38,326.15],[201.06,322.26]],[[201.06,322.26],[200.14,319.57],[199.0,317.01],[198.27,314.25]],[[198.27,314.25],[197.76,312.32],[197.67,310.3],[197.2,308.36]],[[197.2,308.36],[196.92,307.22],[196.42,306.17],[196.08,305.06]],[[196.08,305.06],[194.17,298.85],[192.47,292.12],[192.26,285.6]],[[192.26,285.6],[192.12,281.36],[191.82,276.82],[192.35,272.61]],[[192.35,272.61],[192.56,270.94],[193.65,263.9],[193.53,262.77]],[[193.53,262.77],[193.14,259.11],[193.72,265.69],[193.0,262.01]]]],"eyeshadow":[[[[296.5,163.64],[296.96,167.68],[295.53,160.4],[296.35,164.58]],[[296.35,164.58],[296.87,167.2],[298.97,169.84],[300.65,171.84]],[[300.65,171.84],[309.52,182.41],[318.7,179.69],[329.36,185.46]],[[329.36,185.46],[335.0,188.51],[336.28,192.55],[339.87,197.12]],[[339.87,197.12],[339.96,193.99],[338.92,191.35],[337.32,188.48]],[[337.32,188.48],[331.24,177.57],[321.15,178.46],[311.11,173.89]],[[311.11,173.89],[303.96,170.63],[302.24,168.22],[296.5,163.64]]]],"colors":{"ribbon":"#93e3f2","shadowL":"#98dfed","shadowR":"#89a3ca"},"shadowBox":[296.3,163.6,340.1,197.2]};

// Unhurried, silky overlapping timeline (4.70s @ 1.0x, C2 quintic easing)
const TL = {
  AWAKE_END: 0.65,
  FLOW_START: 0.35,
  STAGGER: 0.90,
  JITTER: 0.08,
  FLIGHT: 1.25,
  FLOURISH_START: 1.40,
  FLOURISH_FLIGHT: 1.20,
  CRYS_START: 2.02,
  CRYS_DUR: 1.06,
  SHEEN_START: 2.98,
  SHEEN_DUR: 0.80,
  WM_IN: 2.85,
  WM_IN_DUR: 0.65,
  REVEAL_START: 3.80,
  REVEAL_DUR: 0.90,
  TOTAL: 4.70,
  SKIP_FADE: 0.22,
};

const DEFAULT_SPREAD = 0.70;
const FEATHER = 0.22;
const TAU = Math.PI * 2;
const G2 = 1.324717957244746;
const CORE_FRAC = 0.18;
const WORK_SIZE = 768;

const PIVOT = [279, 306];
const TAIL = [388.5, 272.5];
const TH_TAIL = Math.atan2(TAIL[1] - PIVOT[1], TAIL[0] - PIVOT[0]);
const CRYS_START_ANG = TH_TAIL - 0.14;
const FLOW_SPAN = (345 / 360) * TAU;

const K = { BODY: 0, RIBBON: 1, CONTOUR: 2, RIBBON_EDGE: 3, EYESHADOW: 4, EYE_RIM: 5 };
const H = { PEARL: 0, ICE: 1, GLACIER: 2, SH_C: 3, SH_M: 4, SH_I: 5, SILVER: 6 };
const TRAIL_LEVELS = [0.14, 0.26, 0.40];

const SOLID_PAL = {
  dark: {
    body: '#ffffff',
    ribbon: A2_GEO.colors.ribbon || '#93e3f2',
    shadowL: A2_GEO.colors.shadowL || '#98dfed',
    shadowR: A2_GEO.colors.shadowR || '#89a3ca',
  },
  light: {
    body: '#1f2b4d',
    ribbon: '#5cc8e6',
    shadowL: '#67d3ee',
    shadowR: '#7c8ce0',
  },
};

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
const smoother = (x) => {
  const t = clamp(x, 0, 1);
  return t * t * t * (t * (t * 6 - 15) + 10);
};
const r2 = (i) => [(0.5 + i / G2) % 1, (0.5 + i / (G2 * G2)) % 1];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function safeLocalGet(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeLocalSet(key, val) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (val === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(val));
  } catch {
    // ignore storage restrictions
  }
}

function safeSessionGet(key) {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeSessionSet(key, val) {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, String(val));
  } catch {
    // ignore storage restrictions
  }
}

function prefersReducedMotion() {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  } catch {
    return false;
  }
}

export function isIntroDisabled() {
  return safeLocalGet(INTRO_DISABLED_KEY) === '1';
}

export function setIntroDisabled(flag) {
  safeLocalSet(INTRO_DISABLED_KEY, flag ? '1' : null);
}

export function shouldPlayIntro({ search, forceReplay = false } = {}) {
  const qs = typeof search === 'string'
    ? search
    : (typeof window !== 'undefined' && window.location && typeof window.location.search === 'string'
      ? window.location.search
      : '');
  let introParam = '';
  try {
    introParam = new URLSearchParams(qs).get('intro') || '';
  } catch {
    introParam = '';
  }
  if (introParam === '0') return false;
  if (forceReplay) return true;
  if (prefersReducedMotion()) return false;
  if (introParam === '1') return true;
  if (isIntroDisabled()) return false;
  if (safeSessionGet(INTRO_SEEN_KEY) === '1') return false;
  return true;
}

// =============================================================================
// Lazy Canvas 2D Engine Cache (never touches Canvas/Path2D at module import time)
// =============================================================================
let cachedEngine = null;

function cubicAt(s, t) {
  const u = 1 - t;
  const a = u * u * u;
  const b = 3 * u * u * t;
  const c = 3 * u * t * t;
  const d = t * t * t;
  return [
    a * s[0][0] + b * s[1][0] + c * s[2][0] + d * s[3][0],
    a * s[0][1] + b * s[1][1] + c * s[2][1] + d * s[3][1],
  ];
}

function flatten(segs, steps = 24) {
  const out = [];
  for (const s of segs) {
    for (let i = 0; i < steps; i++) out.push(cubicAt(s, i / steps));
  }
  return out;
}

function resampleClosed(pts, spacing) {
  const n = pts.length;
  const cum = [0];
  for (let i = 1; i <= n; i++) {
    const a = pts[i - 1];
    const b = pts[i % n];
    cum.push(cum[i - 1] + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const L = cum[n];
  const m = Math.max(6, Math.round(L / spacing));
  const out = [];
  let j = 0;
  for (let k = 0; k < m; k++) {
    const target = (k / m) * L;
    while (j < n - 1 && cum[j + 1] < target) j++;
    const a = pts[j];
    const b = pts[(j + 1) % n];
    const f = (target - cum[j]) / ((cum[j + 1] - cum[j]) || 1);
    out.push([lerp(a[0], b[0], f), lerp(a[1], b[1], f)]);
  }
  return out;
}

function pathOf(loops) {
  const p = new Path2D();
  for (const segs of loops) {
    p.moveTo(segs[0][0][0], segs[0][0][1]);
    for (const s of segs) {
      p.bezierCurveTo(s[1][0], s[1][1], s[2][0], s[2][1], s[3][0], s[3][1]);
    }
    p.closePath();
  }
  return p;
}

function makeSprite(stops, size = 64) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const g = c.getContext('2d');
  const h = size / 2;
  const gr = g.createRadialGradient(h, h, 0, h, h, h);
  for (const [o, col] of stops) gr.addColorStop(o, col);
  g.fillStyle = gr;
  g.fillRect(0, 0, size, size);
  return c;
}

function makeDot(core, halo, ha) {
  return makeSprite([
    [0, core],
    [CORE_FRAC * 0.8, core],
    [CORE_FRAC * 1.15, `rgba(${halo},${ha})`],
    [0.45, `rgba(${halo},${ha * 0.32})`],
    [1, `rgba(${halo},0)`],
  ]);
}

function makeSheenStrip(stops) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 16;
  const g = c.getContext('2d');
  const gr = g.createLinearGradient(0, 0, 256, 0);
  for (const [o, col] of stops) gr.addColorStop(o, col);
  g.fillStyle = gr;
  g.fillRect(0, 0, 256, 16);
  return c;
}

function paintSolidA2(g, pal, paths, sb) {
  g.fillStyle = pal.body;
  g.fill(paths.unionPath, 'evenodd');
  g.save();
  g.clip(paths.unionPath, 'evenodd');
  g.fillStyle = pal.ribbon;
  g.fill(paths.ribbonPath);
  const sg = g.createLinearGradient(sb[0], sb[1], sb[2], sb[3]);
  sg.addColorStop(0, pal.shadowL);
  sg.addColorStop(1, pal.shadowR);
  g.fillStyle = sg;
  g.fill(paths.shadowPath);
  g.restore();
}

function ensureEngine() {
  if (cachedEngine) return cachedEngine;
  if (typeof document === 'undefined' || typeof Path2D !== 'function') return null;

  const probeCanvas = document.createElement('canvas');
  if (typeof probeCanvas.getContext !== 'function') return null;
  const probe = probeCanvas.getContext('2d');
  if (!probe || typeof probe.isPointInPath !== 'function') return null;

  const unionPath = pathOf(A2_GEO.union.map((u) => u.segs));
  const ribbonPath = pathOf(A2_GEO.ribbons);
  const shadowPath = pathOf(A2_GEO.eyeshadow);
  const paths = { unionPath, ribbonPath, shadowPath };
  const sb = A2_GEO.shadowBox;

  const inUnion = (x, y) => probe.isPointInPath(unionPath, x, y, 'evenodd');
  const inRibbon = (x, y) => probe.isPointInPath(ribbonPath, x, y);
  const inShadow = (x, y) => probe.isPointInPath(shadowPath, x, y);
  const dirs = Array.from({ length: 8 }, (_, i) => [Math.cos((i / 8) * TAU), Math.sin((i / 8) * TAU)]);
  const deepIn = (fn, x, y, r) => {
    for (const d of dirs) {
      if (!fn(x + d[0] * r, y + d[1] * r)) return false;
    }
    return fn(x, y);
  };
  const shadowHue = (x, rand) => {
    const t = clamp((x - sb[0]) / (sb[2] - sb[0]), 0, 1) + (rand() - 0.5) * 0.18;
    return t < 0.42 ? H.SH_C : t < 0.74 ? H.SH_M : H.SH_I;
  };

  // Sample 2,323 semantic particles directly from A2 vector masks
  const rand = mulberry32(512002);
  const particles = [];
  const add = (x, y, kind, hue, size, bright) => particles.push({ x, y, kind, hue, size, bright });

  for (const u of A2_GEO.union) {
    const isEye = u.region === 'eye';
    const pts = resampleClosed(flatten(u.segs), isEye ? 1.45 : 2.5);
    const n = pts.length;
    for (let i = 0; i < n; i++) {
      const [x, y] = pts[i];
      const a = pts[(i + n - 1) % n];
      const b = pts[(i + 1) % n];
      let nx = -(b[1] - a[1]);
      let ny = b[0] - a[0];
      const nl = Math.hypot(nx, ny) || 1;
      nx /= nl;
      ny /= nl;
      if (!inUnion(x + nx * 1.3, y + ny * 1.3)) {
        nx = -nx;
        ny = -ny;
      }
      if (isEye) {
        add(x, y, K.EYE_RIM, H.PEARL, 0.78, 1.0);
        continue;
      }
      const ix = x + nx * 1.6;
      const iy = y + ny * 1.6;
      if (inShadow(ix, iy)) add(x, y, K.EYESHADOW, shadowHue(x, rand), 0.82, 1.0);
      else if (inRibbon(ix, iy)) add(x, y, K.CONTOUR, H.ICE, 0.90, 1.0);
      else add(x, y, K.CONTOUR, H.PEARL, 0.92 + rand() * 0.16, 1.0);
    }
  }

  for (const [loops, isShadow] of [[A2_GEO.ribbons, false], [A2_GEO.eyeshadow, true]]) {
    for (const segs of loops) {
      for (const [x, y] of resampleClosed(flatten(segs), isShadow ? 1.6 : 2.3)) {
        if (!deepIn(inUnion, x, y, 1.5)) continue;
        if (isShadow) add(x, y, K.EYESHADOW, shadowHue(x, rand), 0.80, 1.0);
        else add(x, y, K.RIBBON_EDGE, H.ICE, 0.82, 0.95);
      }
    }
  }

  let body = 0;
  let rib = 0;
  let sh = 0;
  for (let i = 1; i < 60000 && (body < 820 || rib < 210 || sh < 46); i++) {
    const [q1, q2] = r2(i);
    const x = 110 + q1 * 300;
    const y = 90 + q2 * 330;
    if (!inUnion(x, y)) continue;
    if (inShadow(x, y)) {
      if (sh < 46 && deepIn(inShadow, x, y, 0.8) && deepIn(inUnion, x, y, 1.0)) {
        add(x, y, K.EYESHADOW, shadowHue(x, rand), 0.62, 0.90);
        sh += 1;
      }
    } else if (inRibbon(x, y)) {
      if (rib < 210 && deepIn(inRibbon, x, y, 1.1) && deepIn(inUnion, x, y, 1.6)) {
        add(x, y, K.RIBBON, rand() < 0.75 ? H.ICE : H.GLACIER, 0.60 + rand() * 0.16, 0.62);
        rib += 1;
      }
    } else if (
      body < 820
      && deepIn(inUnion, x, y, 2.1)
      && !inRibbon(x + 1.2, y)
      && !inRibbon(x - 1.2, y)
      && !inShadow(x, y + 1.5)
    ) {
      const r = rand();
      add(x, y, K.BODY, r < 0.80 ? H.PEARL : r < 0.92 ? H.GLACIER : H.SILVER, 0.50 + rand() * 0.20, 0.50);
      body += 1;
    }
  }

  let bx0 = Infinity;
  let by0 = Infinity;
  let bx1 = -Infinity;
  let by1 = -Infinity;
  let shX = 0;
  let shY = 0;
  let shN = 0;

  for (const p of particles) {
    if (p.x < bx0) bx0 = p.x;
    if (p.x > bx1) bx1 = p.x;
    if (p.y < by0) by0 = p.y;
    if (p.y > by1) by1 = p.y;
    if (p.kind === K.EYESHADOW) {
      shX += p.x;
      shY += p.y;
      shN += 1;
    }
    const dx = p.x - PIVOT[0];
    const dy = p.y - PIVOT[1];
    p.rT = Math.hypot(dx, dy);
    p.thT = Math.atan2(dy, dx);
    p.ang = ((((p.thT - CRYS_START_ANG) % TAU) + TAU) % TAU) / TAU;
    let o = (((p.thT - TH_TAIL) % TAU) + TAU) % TAU / FLOW_SPAN;
    o = clamp(o + (p.rT - 150) * 0.0004, 0, 1);
    p.flourish = p.kind === K.EYESHADOW || p.kind === K.EYE_RIM;
    p.start = p.flourish
      ? TL.FLOURISH_START + rand() * TL.JITTER + (p.kind === K.EYE_RIM ? 0.06 : 0)
      : TL.FLOW_START + o * TL.STAGGER + rand() * TL.JITTER;
    p.flight = p.flourish ? TL.FLOURISH_FLIGHT : TL.FLIGHT;
    const sLag = rand();
    const sExp = rand();
    const sJit = rand();
    const sDrift = rand();
    p.thS = p.thT - DEFAULT_SPREAD * (0.30 + 0.42 * sLag);
    p.rS = p.rT * (1 + DEFAULT_SPREAD * (0.035 + 0.11 * sExp)) + DEFAULT_SPREAD * (sJit - 0.5) * 12;
    p.dA = DEFAULT_SPREAD * (2.2 + 3.4 * sDrift);
    p.wake = rand() * 0.28;
    p.w1 = 0.55 + rand() * 0.70;
    p.w2 = 0.50 + rand() * 0.75;
    p.ph1 = rand() * TAU;
    p.ph2 = rand() * TAU;
    p.twPh = rand() * TAU;
    p.twSp = 1.1 + rand() * 1.8;
  }
  particles.sort((a, b) => a.kind - b.kind);

  const bbox = {
    cx: (bx0 + bx1) / 2,
    cy: (by0 + by1) / 2,
    span: Math.max(bx1 - bx0, by1 - by0),
    bottom: by1,
  };
  const offX = PIVOT[0] - bbox.cx;
  const offY = PIVOT[1] - bbox.cy;
  const shadowCenter = [shN ? shX / shN - bbox.cx : 0, shN ? shY / shN - bbox.cy : 0];

  // Pre-rendered solid buffers (2x native 512) + reusable wipe canvas
  const buildSolidBuf = (pal) => {
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = 1024;
    const g = c.getContext('2d');
    g.scale(2, 2);
    paintSolidA2(g, pal, paths, sb);
    return c;
  };
  const solidBuf = {
    dark: buildSolidBuf(SOLID_PAL.dark),
    light: buildSolidBuf(SOLID_PAL.light),
  };

  const workCanvas = document.createElement('canvas');
  workCanvas.width = WORK_SIZE;
  workCanvas.height = WORK_SIZE;
  const workCtx = workCanvas.getContext('2d');

  // Pre-rendered particle sprites, halo, reveal bloom, eyeshadow polish, and sheen strip
  const sprites = {
    dark: [
      makeDot('rgba(255,255,255,1)', '214,236,255', 0.42),
      makeDot('rgba(236,253,255,1)', '125,226,246', 0.50),
      makeDot('rgba(239,246,255,1)', '147,197,253', 0.42),
      makeDot('rgba(240,253,255,1)', '120,220,242', 0.56),
      makeDot('rgba(238,242,255,1)', '150,170,240', 0.56),
      makeDot('rgba(236,236,255,1)', '139,145,232', 0.58),
      makeDot('rgba(238,240,255,1)', '165,180,252', 0.36),
    ],
    light: [
      makeDot('rgba(31,43,77,1)', '71,85,140', 0.16),
      makeDot('rgba(14,150,190,1)', '56,189,248', 0.20),
      makeDot('rgba(56,86,140,1)', '96,140,200', 0.14),
      makeDot('rgba(20,160,200,1)', '56,189,248', 0.22),
      makeDot('rgba(70,110,210,1)', '120,150,240', 0.22),
      makeDot('rgba(92,96,210,1)', '129,140,248', 0.24),
      makeDot('rgba(80,96,150,1)', '120,130,190', 0.14),
    ],
  };

  const trails = {
    dark: ['rgb(214,236,255)', 'rgb(125,226,246)', 'rgb(147,197,253)', 'rgb(120,220,242)', 'rgb(150,170,240)', 'rgb(139,145,232)', 'rgb(165,180,252)'],
    light: ['rgb(31,43,77)', 'rgb(14,150,190)', 'rgb(56,86,140)', 'rgb(20,160,200)', 'rgb(70,110,210)', 'rgb(92,96,210)', 'rgb(80,96,150)'],
  };

  const halo = {
    dark: makeSprite([[0, 'rgba(125,211,252,0.16)'], [0.45, 'rgba(129,140,248,0.07)'], [1, 'rgba(11,17,28,0)']], 256),
    light: makeSprite([[0, 'rgba(56,189,248,0.10)'], [0.45, 'rgba(99,102,241,0.045)'], [1, 'rgba(242,247,252,0)']], 256),
  };

  const bloom = {
    dark: makeSprite([[0, 'rgba(224,242,254,0.48)'], [0.55, 'rgba(165,243,252,0.20)'], [1, 'rgba(129,140,248,0)']], 256),
    light: makeSprite([[0, 'rgba(255,255,255,0.75)'], [0.55, 'rgba(204,251,241,0.35)'], [1, 'rgba(224,231,255,0)']], 256),
  };

  const eyePolish = {
    dark: makeSprite([[0, 'rgba(186,240,255,0.52)'], [0.40, 'rgba(140,170,250,0.22)'], [1, 'rgba(129,140,248,0)']], 128),
    light: makeSprite([[0, 'rgba(56,189,248,0.32)'], [0.40, 'rgba(99,102,241,0.14)'], [1, 'rgba(99,102,241,0)']], 128),
  };

  const sheenStrip = {
    dark: makeSheenStrip([
      [0, 'rgba(165,243,252,0)'],
      [0.34, 'rgba(165,243,252,0.16)'],
      [0.50, 'rgba(224,250,255,0.30)'],
      [0.66, 'rgba(165,180,252,0.14)'],
      [1, 'rgba(165,180,252,0)'],
    ]),
    light: makeSheenStrip([
      [0, 'rgba(255,255,255,0)'],
      [0.34, 'rgba(224,247,255,0.18)'],
      [0.50, 'rgba(255,255,255,0.38)'],
      [0.66, 'rgba(186,230,253,0.16)'],
      [1, 'rgba(255,255,255,0)'],
    ]),
  };

  const n = particles.length;
  cachedEngine = {
    particles,
    n,
    paths,
    sb,
    bbox,
    offX,
    offY,
    shadowCenter,
    solidBuf,
    workCanvas,
    workCtx,
    workPivotX: PIVOT[0] * (WORK_SIZE / 512),
    workPivotY: PIVOT[1] * (WORK_SIZE / 512),
    sprites,
    trails,
    halo,
    bloom,
    eyePolish,
    sheenStrip,
    px: new Float32Array(n),
    py: new Float32Array(n),
    pa: new Float32Array(n),
    pr: new Float32Array(n),
    ph: new Uint8Array(n),
    tb: new Int16Array(n),
    tx: new Float32Array(n),
    ty: new Float32Array(n),
    out: new Float32Array(4),
  };
  return cachedEngine;
}

function resolveTheme(explicitTheme) {
  if (explicitTheme === 'dark' || explicitTheme === 'light') return explicitTheme;
  try {
    const attr = document.documentElement && typeof document.documentElement.getAttribute === 'function'
      ? document.documentElement.getAttribute('data-theme')
      : '';
    return attr === 'dark' ? 'dark' : 'light';
  } catch {
    return 'dark';
  }
}

function buildIntroDom() {
  const overlay = document.createElement('div');
  overlay.className = 'wd-intro';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', 'WhiteDragon 白龙入场动画');

  const canvas = document.createElement('canvas');
  canvas.className = 'wd-intro-canvas';
  canvas.setAttribute('aria-hidden', 'true');

  const wordmark = document.createElement('div');
  wordmark.className = 'wd-intro-wordmark';

  const brandRow = document.createElement('div');
  brandRow.className = 'wd-intro-brand-row';

  const brandEn = document.createElement('span');
  brandEn.className = 'wd-intro-brand-en';
  brandEn.textContent = 'WhiteDragon';

  const brandSep = document.createElement('span');
  brandSep.className = 'wd-intro-brand-sep';
  brandSep.setAttribute('aria-hidden', 'true');

  const brandZh = document.createElement('span');
  brandZh.className = 'wd-intro-brand-zh';
  brandZh.textContent = '白龙';

  brandRow.append(brandEn, brandSep, brandZh);

  const brandRule = document.createElement('div');
  brandRule.className = 'wd-intro-brand-rule';
  brandRule.setAttribute('aria-hidden', 'true');

  const brandSub = document.createElement('div');
  brandSub.className = 'wd-intro-brand-sub';
  brandSub.textContent = 'Family Gateway · New API';

  wordmark.append(brandRow, brandRule, brandSub);

  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.className = 'wd-intro-skip';
  skipBtn.setAttribute('aria-label', '跳过入场动画');

  const skipText = document.createElement('span');
  skipText.textContent = '跳过 · Skip';
  const skipKbd = document.createElement('span');
  skipKbd.className = 'wd-intro-skip-kbd';
  skipKbd.textContent = 'Esc';
  skipBtn.append(skipText, skipKbd);

  overlay.append(canvas, wordmark, skipBtn);
  return { overlay, canvas, wordmark, skipBtn };
}

export function mountDragonIntro({
  root,
  theme,
  forceReplay = false,
  onReveal,
  onDone,
} = {}) {
  const noop = { skip() {}, destroy() {}, setTheme() {}, active: false };
  if (!root || typeof document === 'undefined') {
    if (typeof onReveal === 'function') onReveal();
    if (typeof onDone === 'function') onDone();
    return noop;
  }
  if (!forceReplay && !shouldPlayIntro({ forceReplay: false })) {
    if (typeof onReveal === 'function') onReveal();
    if (typeof onDone === 'function') onDone();
    return noop;
  }

  // Record seen immediately on start so reload/tab-switch never replays automatically
  safeSessionSet(INTRO_SEEN_KEY, '1');

  const dom = buildIntroDom();
  root.replaceChildren(dom.overlay);

  const docEl = document.documentElement;
  const bodyEl = document.body;
  if (docEl && docEl.classList) docEl.classList.add('wd-intro-active');
  if (bodyEl && bodyEl.classList) bodyEl.classList.add('wd-intro-active');

  let explicitTheme = theme === 'dark' || theme === 'light' ? theme : null;
  let destroyed = false;
  let revealFired = false;
  let doneFired = false;
  let rafId = 0;
  let skipTimer = 0;
  let skipping = false;
  let skipElapsed = 0;
  let time = 0;
  let amb = 0;
  let lastTs = 0;

  const fireReveal = () => {
    if (revealFired) return;
    revealFired = true;
    if (typeof onReveal === 'function') onReveal();
  };

  const fireDone = () => {
    if (doneFired) return;
    doneFired = true;
    if (typeof onDone === 'function') onDone();
  };

  const engine = ensureEngine();
  const ctx = engine && typeof dom.canvas.getContext === 'function'
    ? dom.canvas.getContext('2d')
    : null;

  const shadowGrad = ctx && engine ? {
    dark: (() => {
      const g = ctx.createLinearGradient(engine.sb[0], engine.sb[1], engine.sb[2], engine.sb[3]);
      g.addColorStop(0, SOLID_PAL.dark.shadowL);
      g.addColorStop(1, SOLID_PAL.dark.shadowR);
      return g;
    })(),
    light: (() => {
      const g = ctx.createLinearGradient(engine.sb[0], engine.sb[1], engine.sb[2], engine.sb[3]);
      g.addColorStop(0, SOLID_PAL.light.shadowL);
      g.addColorStop(1, SOLID_PAL.light.shadowR);
      return g;
    })(),
  } : null;

  let viewW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280;
  let viewH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
  let dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);

  function resize() {
    if (destroyed) return;
    viewW = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280;
    viewH = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
    dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);
    dom.canvas.width = Math.round(viewW * dpr);
    dom.canvas.height = Math.round(viewH * dpr);
  }

  function evalPos(p, t, out) {
    const pr = clamp((t - p.start) / p.flight, 0, 1);
    const e = smoother(pr);
    const er = smoother(clamp(pr * 1.12, 0, 1));
    const th = p.thS + (p.thT - p.thS) * e;
    const r = p.rS + (p.rT - p.rS) * er;
    const d = p.dA * (1 - e);
    out[0] = r * Math.cos(th) + d * Math.sin(t * p.w1 + p.ph1);
    out[1] = r * Math.sin(th) + d * Math.cos(t * p.w2 + p.ph2);
    out[2] = pr;
    out[3] = e;
  }

  function composeWipedSolid(front, dark) {
    const wc = engine.workCtx;
    wc.globalCompositeOperation = 'source-over';
    wc.clearRect(0, 0, WORK_SIZE, WORK_SIZE);
    wc.drawImage(dark ? engine.solidBuf.dark : engine.solidBuf.light, 0, 0, WORK_SIZE, WORK_SIZE);
    wc.globalCompositeOperation = 'destination-in';

    if (typeof wc.createConicGradient === 'function') {
      const cg = wc.createConicGradient(CRYS_START_ANG, engine.workPivotX, engine.workPivotY);
      const a0 = clamp(front - FEATHER, 0, 1);
      const a1 = clamp(front, 0, 1);
      const startAlpha = smoother(clamp(front / FEATHER, 0, 1));
      const endAlpha = front > 1 ? smoother(clamp((front - 1) / FEATHER, 0, 1)) : 0;
      cg.addColorStop(0, `rgba(255,255,255,${startAlpha.toFixed(4)})`);
      if (a0 > 0.001 && a0 < 0.999) cg.addColorStop(a0, 'rgba(255,255,255,1)');
      if (a1 - a0 > 0.015) {
        for (let k = 1; k <= 3; k++) {
          const stopPos = lerp(a0, a1, k / 4);
          const alphaVal = smoother(clamp((front - stopPos) / FEATHER, 0, 1));
          cg.addColorStop(stopPos, `rgba(255,255,255,${alphaVal.toFixed(4)})`);
        }
      }
      if (a1 < 0.999) cg.addColorStop(a1, 'rgba(255,255,255,0)');
      cg.addColorStop(1, `rgba(255,255,255,${endAlpha.toFixed(4)})`);
      wc.fillStyle = cg;
      wc.fillRect(0, 0, WORK_SIZE, WORK_SIZE);
    } else {
      // Fallback for older Canvas2D without conic gradients: smooth global melt
      const flatAlpha = smoother(clamp(front / (1 + FEATHER), 0, 1));
      wc.fillStyle = `rgba(255,255,255,${flatAlpha.toFixed(4)})`;
      wc.fillRect(0, 0, WORK_SIZE, WORK_SIZE);
    }
    wc.globalCompositeOperation = 'source-over';
  }

  function drawSolidVector(cx, cy, scale, dark, alpha, sheenP) {
    const pal = dark ? SOLID_PAL.dark : SOLID_PAL.light;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(cx, cy);
    ctx.scale(scale, scale);
    ctx.translate(-engine.bbox.cx, -engine.bbox.cy);

    ctx.fillStyle = pal.body;
    ctx.fill(engine.paths.unionPath, 'evenodd');

    ctx.clip(engine.paths.unionPath, 'evenodd');
    ctx.fillStyle = pal.ribbon;
    ctx.fill(engine.paths.ribbonPath);
    ctx.fillStyle = dark ? shadowGrad.dark : shadowGrad.light;
    ctx.fill(engine.paths.shadowPath);

    if (sheenP > 0.001 && sheenP < 0.999) {
      const env = Math.sin(Math.PI * sheenP);
      ctx.save();
      ctx.translate(engine.bbox.cx, engine.bbox.cy);
      ctx.rotate(-0.56);
      const sweepX = lerp(-340, 340, smoother(sheenP));
      ctx.globalAlpha = alpha * env * (dark ? 0.80 : 0.85);
      ctx.globalCompositeOperation = 'source-atop';
      ctx.drawImage(dark ? engine.sheenStrip.dark : engine.sheenStrip.light, sweepX - 72, -260, 144, 520);
      ctx.restore();
    }
    ctx.restore();
  }

  function renderFrame(t, ambTime, skipFadeP) {
    if (!ctx || !engine) return;
    const dark = resolveTheme(explicitTheme) === 'dark';
    const ePx = clamp(Math.min(viewW * 0.36, viewH * 0.48), 210, 440);
    const cx = viewW * 0.5;
    const cy = viewH * 0.43;
    const sc = ePx / engine.bbox.span;
    const sizeK = ePx / 430;

    const rv = smoother((t - TL.REVEAL_START) / TL.REVEAL_DUR);
    const totalOut = Math.max(rv, skipFadeP);
    if (rv > 0.001) fireReveal();

    dom.overlay.style.opacity = (1 - totalOut).toFixed(3);
    dom.overlay.style.transform = totalOut > 0.001 ? `scale(${(1 + totalOut * 0.018).toFixed(4)})` : '';

    const wIn = smoother((t - TL.WM_IN) / TL.WM_IN_DUR);
    const wOut = 1 - Math.max(smoother((t - TL.REVEAL_START) / 0.5), skipFadeP);
    const wmY = (engine.bbox.bottom - engine.bbox.cy) * sc + (cy - viewH * 0.5) + 34;
    dom.wordmark.style.opacity = (wIn * wOut).toFixed(3);
    dom.wordmark.style.transform = `translate(-50%, ${(wmY + (1 - wIn) * 10 - (1 - wOut) * 6).toFixed(1)}px)`;
    dom.wordmark.style.filter = wIn < 0.98 ? `blur(${((1 - wIn) * 5).toFixed(1)}px)` : '';

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, viewW, viewH);

    const awake = smoothstep(0, TL.AWAKE_END, t);
    const formed = smoothstep(1.2, 2.9, t);
    const holdEnv = smoothstep(2.8, 3.25, t);
    const breath = 1 + 0.004 * Math.sin(ambTime * 2.2) * holdEnv;
    const scaleNow = sc * breath * (1 + 0.036 * totalOut);
    const fade = Math.pow(1 - totalOut, 1.25);

    const crysP = clamp((t - TL.CRYS_START) / TL.CRYS_DUR, 0, 1);
    const crysFront = crysP > 0 ? lerp(-0.01, 1.0 + FEATHER + 0.03, smoother(crysP)) : -1;
    const fullySolid = crysP >= 1;

    // 1. Calm ambient mist halo
    const hr = ePx * (0.64 + 0.10 * formed + 0.36 * totalOut);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = awake * (0.55 + 0.45 * formed) * (1 - totalOut);
    ctx.drawImage(dark ? engine.halo.dark : engine.halo.light, cx - hr, cy - hr, hr * 2, hr * 2);

    // 2. Solid A2 emblem layer (clockwise melt -> 100% native vector)
    if (fullySolid) {
      const sheenP = clamp((t - TL.SHEEN_START) / TL.SHEEN_DUR, 0, 1);
      drawSolidVector(cx, cy, scaleNow, dark, fade, sheenP);

      const eyeGlow = Math.sin(Math.PI * sheenP) * fade;
      if (eyeGlow > 0.01) {
        const gx = cx + engine.shadowCenter[0] * scaleNow;
        const gy = cy + engine.shadowCenter[1] * scaleNow;
        const gw = 46 * scaleNow;
        const gh = 22 * scaleNow;
        ctx.save();
        ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
        ctx.globalAlpha = eyeGlow * (dark ? 0.55 : 0.42);
        ctx.drawImage(dark ? engine.eyePolish.dark : engine.eyePolish.light, gx - gw, gy - gh, gw * 2, gh * 2);
        ctx.restore();
      }
    } else if (crysP > 0) {
      composeWipedSolid(crysFront, dark);
      const dx = cx - engine.bbox.cx * scaleNow;
      const dy = cy - engine.bbox.cy * scaleNow;
      const dw = 512 * scaleNow;
      ctx.globalAlpha = fade;
      ctx.drawImage(engine.workCanvas, dx, dy, dw, dw);
    }

    // 3. Luminous particle layer (completely dissolves to 0 once fullySolid)
    if (!fullySolid) {
      const bs = breath * (1 + 0.036 * totalOut);
      const { particles, n, px, py, pa, pr, ph, tb, tx, ty, out, offX, offY } = engine;
      for (let i = 0; i < n; i++) {
        const p = particles[i];
        const melt = crysP > 0 ? smoother(clamp((crysFront - p.ang) / FEATHER, 0, 1)) : 0;
        if (melt >= 0.995) {
          pa[i] = 0;
          tb[i] = -1;
          continue;
        }
        evalPos(p, t, out);
        const x = out[0];
        const y = out[1];
        const prog = out[2];
        const e = out[3];
        const X = cx + (x + offX) * sc * bs;
        const Y = cy + (y + offY) * sc * bs;

        let a = p.bright * smoothstep(p.wake, p.wake + 0.5, t) * awake * lerp(0.4, 1, e);
        a *= 0.9 + 0.1 * Math.sin(ambTime * p.twSp + p.twPh);

        let fuseBoost = 0;
        if (crysP > 0) {
          const frontDist = (crysFront - p.ang) / FEATHER;
          if (frontDist > -0.35 && frontDist < 0.85) {
            const d = (frontDist - 0.18) / 0.30;
            fuseBoost = Math.exp(-d * d) * 0.48;
          }
          const dissolve = 1 - smoother(clamp((melt - 0.15) / 0.85, 0, 1));
          a = Math.min(1, a + fuseBoost) * dissolve;
        }
        a *= fade;
        px[i] = X;
        py[i] = Y;
        pa[i] = a;
        pr[i] = (p.size * sizeK * (1 + fuseBoost * 0.45) * (dark ? 1 : 1.18)) / CORE_FRAC;
        ph[i] = fuseBoost > 0.25 && !p.flourish && p.hue !== H.ICE ? H.PEARL : p.hue;

        const fly = Math.sin(Math.PI * prog);
        tb[i] = -1;
        if (fly > 0.08 && a > 0.05 && p.kind !== K.BODY) {
          evalPos(p, t - 0.1, out);
          const X2 = cx + (out[0] + offX) * sc * bs;
          const Y2 = cy + (out[1] + offY) * sc * bs;
          const dx2 = X - X2;
          const dy2 = Y - Y2;
          if (dx2 * dx2 + dy2 * dy2 > 1.5) {
            const lvl = a * fly > 0.55 ? 2 : a * fly > 0.28 ? 1 : 0;
            tb[i] = ph[i] * 3 + lvl;
            tx[i] = X2;
            ty[i] = Y2;
          }
        }
      }

      ctx.globalCompositeOperation = dark ? 'lighter' : 'source-over';
      ctx.lineCap = 'round';
      ctx.lineWidth = Math.max(0.6, 0.95 * sizeK);
      const trailStyles = dark ? engine.trails.dark : engine.trails.light;
      for (let b = 0; b < 21; b++) {
        let any = false;
        for (let i = 0; i < n; i++) {
          if (tb[i] !== b) continue;
          if (!any) {
            ctx.beginPath();
            any = true;
          }
          ctx.moveTo(tx[i], ty[i]);
          ctx.lineTo(px[i], py[i]);
        }
        if (any) {
          ctx.globalAlpha = TRAIL_LEVELS[b % 3] * (dark ? 0.75 : 0.55);
          ctx.strokeStyle = trailStyles[(b / 3) | 0];
          ctx.stroke();
        }
      }

      const spr = dark ? engine.sprites.dark : engine.sprites.light;
      for (let i = 0; i < n; i++) {
        const a = pa[i];
        if (a < 0.012) continue;
        const r = pr[i];
        ctx.globalAlpha = a > 1 ? 1 : a;
        ctx.drawImage(spr[ph[i]], px[i] - r, py[i] - r, r * 2, r * 2);
      }
    }

    // 4. Soft radiance bloom during reveal
    ctx.globalCompositeOperation = 'source-over';
    if (totalOut > 0.001 && totalOut < 0.999) {
      const br = ePx * (0.4 + totalOut * 1.5);
      ctx.globalAlpha = Math.sin(Math.PI * totalOut) * (dark ? 0.42 : 0.50);
      ctx.drawImage(dark ? engine.bloom.dark : engine.bloom.light, cx - br, cy - br, br * 2, br * 2);
    }
    ctx.globalAlpha = 1;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (rafId && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = 0;
    if (skipTimer) {
      clearTimeout(skipTimer);
      skipTimer = 0;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', resize);
      window.removeEventListener('keydown', onKeyDown);
    }
    dom.overlay.removeEventListener('click', onOverlayClick);
    dom.skipBtn.removeEventListener('click', onSkipClick);
    if (docEl && docEl.classList) docEl.classList.remove('wd-intro-active');
    if (bodyEl && bodyEl.classList) bodyEl.classList.remove('wd-intro-active');
    if (typeof root.replaceChildren === 'function') {
      root.replaceChildren();
    }
    fireReveal();
    fireDone();
  }

  function skip() {
    if (destroyed || skipping) return;
    skipping = true;
    skipElapsed = 0;
    dom.overlay.classList.add('is-skipping');
    fireReveal();
    // If Canvas 2D RAF loop is not running (e.g. headless DOM test shim), finish cleanly
    if (!ctx || typeof requestAnimationFrame !== 'function') {
      destroy();
    }
  }

  function onOverlayClick(e) {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    skip();
  }

  function onSkipClick(e) {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    skip();
  }

  function onKeyDown(e) {
    if (destroyed) return;
    const key = e && e.key;
    if (key === 'Escape' || key === ' ' || key === 'Enter') {
      if (e.repeat) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      skip();
    }
  }

  dom.overlay.addEventListener('click', onOverlayClick);
  dom.skipBtn.addEventListener('click', onSkipClick);
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', resize);
    window.addEventListener('keydown', onKeyDown);
  }

  if (ctx && engine && typeof requestAnimationFrame === 'function') {
    resize();
    lastTs = nowMs();
    renderFrame(0, 0, 0);

    const tick = (now) => {
      if (destroyed) return;
      const ts = typeof now === 'number' ? now : nowMs();
      const dt = Math.min(Math.max((ts - lastTs) / 1000, 0), 0.033);
      lastTs = ts;
      amb += dt;

      if (skipping) {
        skipElapsed += dt;
        const sp = smoother(clamp(skipElapsed / TL.SKIP_FADE, 0, 1));
        renderFrame(time, amb, sp);
        if (skipElapsed >= TL.SKIP_FADE) {
          destroy();
          return;
        }
      } else {
        time += dt;
        if (time >= TL.TOTAL) {
          renderFrame(TL.TOTAL, amb, 1);
          destroy();
          return;
        }
        renderFrame(time, amb, 0);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  return {
    skip,
    destroy,
    setTheme(nextTheme) {
      explicitTheme = nextTheme === 'dark' || nextTheme === 'light' ? nextTheme : null;
      if (!destroyed && ctx && engine) {
        renderFrame(time, amb, skipping ? smoother(clamp(skipElapsed / TL.SKIP_FADE, 0, 1)) : 0);
      }
    },
    get active() {
      return !destroyed;
    },
  };
}
