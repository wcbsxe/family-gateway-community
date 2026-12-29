// Pure-JS ISO/IEC 18004 QR Code encoder (Byte UTF-8 mode, ECC L v1-30 & M v1-20).
// Zero external dependencies, strict CSP compliance (createElementNS SVG DOM builder, zero innerHTML).

const SVG_NS = 'http://www.w3.org/2000/svg';

const EXP = new Array(512);
const LOG = new Array(256).fill(0);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}

function gfMul(a, b) {
  return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]];
}

function polyMul(p, q) {
  const out = new Array(p.length + q.length - 1).fill(0);
  for (let i = 0; i < p.length; i++) {
    for (let j = 0; j < q.length; j++) out[i + j] ^= gfMul(p[i], q[j]);
  }
  return out;
}

function rsGenerator(degree) {
  let g = [1];
  for (let i = 0; i < degree; i++) g = polyMul(g, [1, EXP[i]]);
  return g;
}

function rsCompute(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const buf = data.concat(new Array(ecLen).fill(0));
  for (let i = 0; i < data.length; i++) {
    const factor = buf[i];
    if (factor !== 0) {
      for (let j = 0; j < gen.length; j++) buf[i + j] ^= gfMul(gen[j], factor);
    }
  }
  return buf.slice(data.length);
}

// ISO/IEC 18004 Table 9: [ecPerBlock, [[numBlocks, dataCodewords], ...]]
export const RS_BLOCKS = {
  L: [
    null,
    [7, [[1, 19]]],
    [10, [[1, 34]]],
    [15, [[1, 55]]],
    [20, [[1, 80]]],
    [26, [[1, 108]]],
    [18, [[2, 68]]],
    [20, [[2, 78]]],
    [24, [[2, 97]]],
    [30, [[2, 116]]],
    [18, [[2, 68], [2, 69]]],
    [20, [[4, 81]]],
    [24, [[2, 92], [2, 93]]],
    [26, [[4, 107]]],
    [30, [[3, 115], [1, 116]]],
    [22, [[5, 87], [1, 88]]],
    [24, [[5, 98], [1, 99]]],
    [28, [[1, 107], [5, 108]]],
    [30, [[5, 120], [1, 121]]],
    [28, [[3, 113], [4, 114]]],
    [28, [[3, 107], [5, 108]]],
    [28, [[4, 116], [4, 117]]],
    [28, [[2, 111], [7, 112]]],
    [30, [[4, 121], [5, 122]]],
    [30, [[6, 117], [4, 118]]],
    [26, [[8, 106], [4, 107]]],
    [28, [[10, 114], [2, 115]]],
    [30, [[8, 122], [4, 123]]],
    [30, [[3, 117], [10, 118]]],
    [30, [[7, 116], [7, 117]]],
    [30, [[5, 115], [10, 116]]],
  ],
  M: [
    null,
    [10, [[1, 16]]],
    [16, [[1, 28]]],
    [26, [[1, 44]]],
    [18, [[2, 32]]],
    [24, [[2, 43]]],
    [16, [[4, 27]]],
    [18, [[4, 31]]],
    [22, [[2, 38], [2, 39]]],
    [22, [[3, 36], [2, 37]]],
    [26, [[4, 43], [1, 44]]],
    [30, [[1, 50], [4, 51]]],
    [22, [[6, 36], [2, 37]]],
    [22, [[8, 37], [1, 38]]],
    [24, [[4, 40], [5, 41]]],
    [24, [[5, 41], [5, 42]]],
    [28, [[7, 45], [3, 46]]],
    [28, [[10, 46], [1, 47]]],
    [26, [[9, 43], [4, 44]]],
    [26, [[3, 44], [11, 45]]],
    [26, [[3, 41], [13, 42]]],
  ],
};

export const ALIGN_POS = [
  null,
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
  [6, 28, 50, 72, 94],
  [6, 26, 50, 74, 98],
  [6, 30, 54, 78, 102],
  [6, 28, 54, 80, 106],
  [6, 32, 58, 84, 110],
  [6, 30, 58, 86, 114],
  [6, 34, 62, 90, 118],
  [6, 26, 50, 74, 98, 122],
  [6, 30, 54, 78, 102, 126],
  [6, 26, 52, 78, 104, 130],
];

const ECC_FMT_BITS = { L: 1, M: 0 };

function dataCapacityBytes(version, level) {
  const [, blocks] = RS_BLOCKS[level][version];
  return blocks.reduce((acc, [n, d]) => acc + n * d, 0);
}

function chooseVersion(byteLen, level) {
  const maxV = RS_BLOCKS[level].length - 1;
  for (let v = 1; v <= maxV; v++) {
    const ccBits = v <= 9 ? 8 : 16;
    const totalBits = dataCapacityBytes(v, level) * 8;
    if (4 + ccBits + byteLen * 8 <= totalBits) return v;
  }
  throw new Error('内容过长，超出 QR 码最大容量（请改用复制链接导入）');
}

function makeBitBuffer() {
  const bits = [];
  return {
    bits,
    put(val, len) {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    },
  };
}

function encodeCodewords(bytes, version, level) {
  const cap = dataCapacityBytes(version, level);
  const bb = makeBitBuffer();
  bb.put(0b0100, 4); // Byte mode
  bb.put(bytes.length, version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i++) bb.put(bytes[i], 8);
  const term = Math.min(4, cap * 8 - bb.bits.length);
  for (let i = 0; i < term; i++) bb.bits.push(0);
  while (bb.bits.length % 8 !== 0) bb.bits.push(0);
  const data = [];
  for (let i = 0; i < bb.bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bb.bits[i + j];
    data.push(b);
  }
  let padToggle = true;
  while (data.length < cap) {
    data.push(padToggle ? 0xec : 0x11);
    padToggle = !padToggle;
  }

  const [ecLen, groups] = RS_BLOCKS[level][version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, dLen] of groups) {
    for (let i = 0; i < count; i++) {
      const block = data.slice(offset, offset + dLen);
      offset += dLen;
      dataBlocks.push(block);
      ecBlocks.push(rsCompute(block, ecLen));
    }
  }

  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  const result = [];
  for (let i = 0; i < maxDataLen; i++) {
    for (const b of dataBlocks) if (i < b.length) result.push(b[i]);
  }
  for (let i = 0; i < ecLen; i++) {
    for (const b of ecBlocks) result.push(b[i]);
  }
  return result;
}

function bchFormatInfo(data5) {
  let d = data5 << 10;
  const g = 0x537;
  for (let i = 14; i >= 10; i--) {
    if (d & (1 << i)) d ^= (g << (i - 10));
  }
  return ((data5 << 10) | d) ^ 0x5412;
}

function bchVersionInfo(version) {
  let d = version << 12;
  const g = 0x1f25;
  for (let i = 17; i >= 12; i--) {
    if (d & (1 << i)) d ^= (g << (i - 12));
  }
  return (version << 12) | d;
}

function maskBit(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
  return false;
}

function penalty(mat) {
  const n = mat.length;
  let score = 0;
  for (let i = 0; i < n; i++) {
    let rRun = 1;
    let cRun = 1;
    for (let j = 1; j < n; j++) {
      if (mat[i][j] === mat[i][j - 1]) rRun++;
      else { if (rRun >= 5) score += 3 + (rRun - 5); rRun = 1; }
      if (mat[j][i] === mat[j - 1][i]) cRun++;
      else { if (cRun >= 5) score += 3 + (cRun - 5); cRun = 1; }
    }
    if (rRun >= 5) score += 3 + (rRun - 5);
    if (cRun >= 5) score += 3 + (cRun - 5);
  }
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = mat[r][c];
      if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) score += 3;
    }
  }
  const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= n - 11; j++) {
      let m1r = true;
      let m2r = true;
      let m1c = true;
      let m2c = true;
      for (let k = 0; k < 11; k++) {
        if (mat[i][j + k] !== p1[k]) m1r = false;
        if (mat[i][j + k] !== p2[k]) m2r = false;
        if (mat[j + k][i] !== p1[k]) m1c = false;
        if (mat[j + k][i] !== p2[k]) m2c = false;
      }
      if (m1r || m2r) score += 40;
      if (m1c || m2c) score += 40;
    }
  }
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (mat[r][c]) dark++;
  }
  const pct = (dark * 100) / (n * n);
  const prev5 = Math.floor(pct / 5) * 5;
  const next5 = prev5 + 5;
  score += Math.min(Math.abs(prev5 - 50) / 5, Math.abs(next5 - 50) / 5) * 10;
  return score;
}

function buildBase(version) {
  const size = 21 + 4 * (version - 1);
  const mat = Array.from({ length: size }, () => new Array(size).fill(null));
  const isFunc = Array.from({ length: size }, () => new Array(size).fill(false));

  function setFunc(r, c, v) {
    mat[r][c] = v ? 1 : 0;
    isFunc[r][c] = true;
  }

  function placeFinder(tr, tc) {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = tr + r;
        const cc = tc + c;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark = inOuter && (
          r === 0 || r === 6 || c === 0 || c === 6 ||
          (r >= 2 && r <= 4 && c >= 2 && c <= 4)
        );
        setFunc(rr, cc, dark);
      }
    }
  }

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  const pos = ALIGN_POS[version];
  for (const ar of pos) {
    for (const ac of pos) {
      if (isFunc[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  for (let i = 8; i < size - 8; i++) {
    if (!isFunc[6][i]) setFunc(6, i, i % 2 === 0);
    if (!isFunc[i][6]) setFunc(i, 6, i % 2 === 0);
  }

  setFunc(4 * version + 9, 8, true);

  for (let i = 0; i < 9; i++) {
    if (!isFunc[8][i]) setFunc(8, i, false);
    if (!isFunc[i][8]) setFunc(i, 8, false);
  }
  for (let i = 0; i < 8; i++) {
    if (!isFunc[8][size - 1 - i]) setFunc(8, size - 1 - i, false);
    if (!isFunc[size - 1 - i][8]) setFunc(size - 1 - i, 8, false);
  }

  if (version >= 7) {
    const vBits = bchVersionInfo(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFunc(r, c, bit);
      setFunc(c, r, bit);
    }
  }

  return { mat, isFunc, size };
}

function placeFormat(mat, level, mask) {
  const size = mat.length;
  const fmt = bchFormatInfo((ECC_FMT_BITS[level] << 3) | mask);
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >>> i) & 1;
    if (i < 6) mat[i][8] = bit;
    else if (i < 8) mat[i + 1][8] = bit;
    else mat[size - 15 + i][8] = bit;
    if (i < 8) mat[8][size - 1 - i] = bit;
    else if (i < 9) mat[8][15 - i] = bit;
    else mat[8][14 - i] = bit;
  }
  mat[4 * ((size - 17) / 4) + 9][8] = 1;
}

function placeData(base, codewords) {
  const { mat, isFunc, size } = base;
  const bits = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) bits.push((cw >>> i) & 1);
  }
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let rowOff = 0; rowOff < size; rowOff++) {
      const r = upward ? (size - 1 - rowOff) : rowOff;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (!isFunc[r][c]) {
          mat[r][c] = bitIdx < bits.length ? bits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }
}

export function encode(text, preferredLevel) {
  const bytes = Array.from(new TextEncoder().encode(String(text || '')));
  const level = preferredLevel || (bytes.length <= 260 ? 'M' : 'L');
  if (!RS_BLOCKS[level]) {
    throw new Error('不支持的纠错等级：' + level);
  }
  const version = chooseVersion(bytes.length, level);
  const codewords = encodeCodewords(bytes, version, level);
  const base = buildBase(version);
  placeData(base, codewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestMat = null;
  for (let m = 0; m < 8; m++) {
    const cand = base.mat.map((row) => row.slice());
    for (let r = 0; r < base.size; r++) {
      for (let c = 0; c < base.size; c++) {
        if (!base.isFunc[r][c] && maskBit(m, r, c)) cand[r][c] ^= 1;
      }
    }
    placeFormat(cand, level, m);
    const sc = penalty(cand);
    if (sc < bestScore) {
      bestScore = sc;
      bestMask = m;
      bestMat = cand;
    }
  }
  return { version, level, mask: bestMask, size: base.size, byteLen: bytes.length, matrix: bestMat };
}

export function buildPathData(qr, margin = 4) {
  const q = Number.isInteger(margin) && margin >= 0 ? margin : 4;
  const dim = qr.size + q * 2;
  let d = '';
  for (let r = 0; r < qr.size; r++) {
    const row = qr.matrix[r];
    let c = 0;
    while (c < qr.size) {
      if (row[c]) {
        const start = c;
        while (c < qr.size && row[c]) c++;
        d += `M${start + q} ${r + q}h${c - start}v1h-${c - start}z`;
      } else {
        c++;
      }
    }
  }
  return { dim, d };
}

export function toSvgString(qr, margin = 4) {
  const { dim, d } = buildPathData(qr, margin);
  return `<svg xmlns="${SVG_NS}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges"><rect width="${dim}" height="${dim}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

export function toSvgElement(qr, margin = 4) {
  const { dim, d } = buildPathData(qr, margin);
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('xmlns', SVG_NS);
  svg.setAttribute('viewBox', `0 0 ${dim} ${dim}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', '节点导入二维码');
  const rect = document.createElementNS(SVG_NS, 'rect');
  rect.setAttribute('width', String(dim));
  rect.setAttribute('height', String(dim));
  rect.setAttribute('fill', '#ffffff');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#000000');
  svg.append(rect, path);
  return svg;
}

export const QREncoder = { encode, buildPathData, toSvgString, toSvgElement, RS_BLOCKS, ALIGN_POS };
