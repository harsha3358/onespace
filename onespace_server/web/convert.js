// OneSpace converters. Everything runs in the browser: files are end-to-end encrypted, so the
// server never sees their contents and cannot convert them. No libraries, no network.
//   zip (read/write), xlsx (read, edit in place, write), csv, a small formula engine,
//   PDF (vector text + images, raster fallback for non-Latin text), JPEG/PNG/WEBP, docx, pptx text.

const te = new TextEncoder();
const td = new TextDecoder();
export class ConvertError extends Error {}
const fail = (msg) => { throw new ConvertError(msg); };
export const ext = (name) => (name.includes('.') ? name.split('.').pop().toLowerCase() : '');
const baseName = (name) => (name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name);

// ======================================================================= deflate / inflate
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(u8) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
const streamOK = (Ctor, fmt) => { try { new Ctor(fmt); return true; } catch { return false; } };
const pipe = async (u8, stream) => new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(stream)).arrayBuffer());
export const native = {
  inflate: typeof DecompressionStream !== 'undefined' && streamOK(DecompressionStream, 'deflate-raw'),
  deflate: typeof CompressionStream !== 'undefined' && streamOK(CompressionStream, 'deflate-raw'),
  zlib: typeof CompressionStream !== 'undefined' && streamOK(CompressionStream, 'deflate'),
};
export async function inflateRaw(u8) {
  if (native.inflate) { try { return await pipe(u8, new DecompressionStream('deflate-raw')); } catch { /* trailing bytes etc: the JS decoder is more forgiving */ } }
  return jsInflate(u8);
}
async function deflateRaw(u8) { return native.deflate ? pipe(u8, new CompressionStream('deflate-raw')) : null; }

// A small, complete DEFLATE decoder (RFC 1951) for browsers without DecompressionStream('deflate-raw').
const LBASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DBASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DEXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CLORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
function huff(lengths) {
  const counts = new Uint16Array(16), offs = new Uint16Array(16);
  for (const l of lengths) counts[l]++;
  counts[0] = 0;
  for (let i = 1; i < 16; i++) offs[i] = offs[i - 1] + counts[i - 1];
  const symbols = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) if (lengths[s]) symbols[offs[lengths[s]]++] = s;
  return { counts, symbols };
}
export function jsInflate(src) {
  let pos = 0, bitbuf = 0, bitcnt = 0, len = 0, out = new Uint8Array(Math.max(1024, src.length * 4));
  const need = (n) => { if (len + n > out.length) { const b = new Uint8Array(Math.max(out.length * 2, len + n)); b.set(out.subarray(0, len)); out = b; } };
  const bit = () => {
    if (!bitcnt) { if (pos >= src.length) fail('The compressed data ends early (file damaged).'); bitbuf = src[pos++]; bitcnt = 8; }
    const b = bitbuf & 1; bitbuf >>>= 1; bitcnt--; return b;
  };
  const bits = (n) => { let v = 0; for (let i = 0; i < n; i++) v |= bit() << i; return v; };
  const decode = (t) => {
    let code = 0, first = 0, index = 0;
    for (let l = 1; l < 16; l++) {
      code |= bit();
      const c = t.counts[l];
      if (code - c < first) return t.symbols[index + (code - first)];
      index += c; first += c; first <<= 1; code <<= 1;
    }
    return fail('The compressed data is damaged.');
  };
  let fixedL, fixedD, final;
  do {
    final = bit();
    const type = bits(2);
    if (type === 0) {
      bitcnt = 0;
      if (pos + 4 > src.length) fail('The compressed data ends early (file damaged).');
      const n = src[pos] | (src[pos + 1] << 8); pos += 4;
      if (pos + n > src.length) fail('The compressed data ends early (file damaged).');
      need(n); out.set(src.subarray(pos, pos + n), len); len += n; pos += n;
      continue;
    }
    let lt, dt;
    if (type === 1) {
      if (!fixedL) {
        const l = new Array(288).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288);
        fixedL = huff(l); fixedD = huff(new Array(30).fill(5));
      }
      lt = fixedL; dt = fixedD;
    } else if (type === 2) {
      const hlit = bits(5) + 257, hdist = bits(5) + 1, hclen = bits(4) + 4;
      const cl = new Array(19).fill(0);
      for (let i = 0; i < hclen; i++) cl[CLORDER[i]] = bits(3);
      const ct = huff(cl);
      const lens = [];
      while (lens.length < hlit + hdist) {
        const sym = decode(ct);
        if (sym < 16) lens.push(sym);
        else if (sym === 16) { if (!lens.length) fail('The compressed data is damaged.'); const p = lens[lens.length - 1]; for (let r = 3 + bits(2); r; r--) lens.push(p); }
        else if (sym === 17) for (let r = 3 + bits(3); r; r--) lens.push(0);
        else for (let r = 11 + bits(7); r; r--) lens.push(0);
      }
      lt = huff(lens.slice(0, hlit)); dt = huff(lens.slice(hlit, hlit + hdist));
    } else fail('The compressed data is damaged.');
    for (;;) {
      const sym = decode(lt);
      if (sym < 256) { need(1); out[len++] = sym; continue; }
      if (sym === 256) break;
      const li = sym - 257;
      if (li >= 29) fail('The compressed data is damaged.');
      const n = LBASE[li] + bits(LEXT[li]);
      const ds = decode(dt);
      const d = DBASE[ds] + bits(DEXT[ds]);
      if (d > len) fail('The compressed data is damaged.');
      need(n);
      for (let i = 0; i < n; i++, len++) out[len] = out[len - d];
    }
  } while (!final);
  return out.slice(0, len);
}

// ======================================================================= zip
export class Zip {
  constructor(entries) { this.entries = entries; } // Map name -> {method, data, crc, usize}
  static open(u8) {
    if (u8.length < 22) fail('This file is empty or not a valid Office file.');
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let eocd = -1;
    for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) {
      if (u8[0] === 0xD0 && u8[1] === 0xCF) fail('This is an old-style (.xls/.doc) or password-protected Office file. Open it in Office and save it as .xlsx/.docx first.');
      fail('This file is not a valid Office (zip) file.');
    }
    const count = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    if (p === 0xFFFFFFFF || count === 0xFFFF) fail('This file is too large to edit here (zip64).');
    const entries = new Map();
    for (let i = 0; i < count; i++) {
      if (p + 46 > u8.length || dv.getUint32(p, true) !== 0x02014b50) fail('This Office file is damaged.');
      const flags = dv.getUint16(p + 8, true), method = dv.getUint16(p + 10, true), crc = dv.getUint32(p + 16, true);
      const csize = dv.getUint32(p + 20, true), usize = dv.getUint32(p + 24, true);
      const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
      const name = td.decode(u8.subarray(p + 46, p + 46 + nlen)).replace(/^\/+/, '').replace(/\\/g, '/');
      p += 46 + nlen + xlen + clen;
      if (flags & 1) fail('This file is password-protected. Remove the password in Office first.');
      if (off + 30 > u8.length || dv.getUint32(off, true) !== 0x04034b50) fail('This Office file is damaged.');
      const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
      if (start + csize > u8.length) fail('This Office file is damaged (cut short).');
      if (name.endsWith('/')) continue;
      entries.set(name, { method, data: u8.subarray(start, start + csize), crc, usize });
    }
    return new Zip(entries);
  }
  has(name) { return this.entries.has(name); }
  names() { return [...this.entries.keys()]; }
  find(name) { // case-insensitive fallback: some tools write odd casing
    if (this.entries.has(name)) return name;
    const l = name.toLowerCase();
    return this.names().find((n) => n.toLowerCase() === l) || null;
  }
  async bytes(name) {
    const e = this.entries.get(this.find(name));
    if (!e) fail(`Missing part ${name} (file damaged).`);
    if (e.method === 0) return e.data;
    if (e.method === 8) return inflateRaw(e.data);
    return fail('This file uses a compression method OneSpace cannot read.');
  }
  async text(name) { return td.decode(await this.bytes(name)); }
}
function dosTime(d = new Date()) {
  return [((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF,
    (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF];
}
// entries: [{name, data: Uint8Array|string}] or [{name, raw: {method, data, crc, usize}}] (copied untouched)
export async function zip(entries) {
  const parts = [], central = [];
  let off = 0;
  const [tm, dt] = dosTime();
  for (const e of entries) {
    let method, comp, crc, usize;
    if (e.raw) ({ method, data: comp, crc, usize } = e.raw);
    else {
      const d = typeof e.data === 'string' ? te.encode(e.data) : e.data;
      crc = crc32(d); usize = d.length;
      const c = d.length > 100 ? await deflateRaw(d) : null;
      if (c && c.length < d.length) { method = 8; comp = c; } else { method = 0; comp = d; }
    }
    const nb = te.encode(e.name);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x800, true); lh.setUint16(8, method, true);
    lh.setUint16(10, tm, true); lh.setUint16(12, dt, true); lh.setUint32(14, crc, true); lh.setUint32(18, comp.length, true);
    lh.setUint32(22, usize, true); lh.setUint16(26, nb.length, true);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x800, true);
    ch.setUint16(10, method, true); ch.setUint16(12, tm, true); ch.setUint16(14, dt, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, comp.length, true); ch.setUint32(24, usize, true); ch.setUint16(28, nb.length, true); ch.setUint32(42, off, true);
    parts.push(new Uint8Array(lh.buffer), nb, comp);
    central.push(new Uint8Array(ch.buffer), nb);
    off += 30 + nb.length + comp.length;
  }
  const cdSize = central.reduce((s, x) => s + x.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  return concat([...parts, ...central, new Uint8Array(end.buffer)]);
}
function concat(arrs) {
  const out = new Uint8Array(arrs.reduce((s, a) => s + a.length, 0));
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

// ======================================================================= XML helpers
function parseXml(s, what = 'file') {
  const d = new DOMParser().parseFromString(s, 'application/xml');
  if (d.getElementsByTagName('parsererror').length) fail(`This ${what} is damaged (invalid XML).`);
  return d;
}
const kids = (el, name) => (el ? [...el.children].filter((c) => c.localName === name) : []);
const kid = (el, name) => kids(el, name)[0] || null;
const all = (el, name) => (el ? [...el.getElementsByTagNameNS('*', name)] : []);
const xesc = (s) => String(s).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/g, '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
const XMLDECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const serialize = (doc) => { const s = new XMLSerializer().serializeToString(doc); return s.startsWith('<?xml') ? s : XMLDECL + s; };
const attrNS = (el, local) => [...el.attributes].find((a) => a.localName === local && a.namespaceURI)?.value ?? null;
function resolvePath(baseFile, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = baseFile.split('/'); parts.pop();
  for (const seg of target.split('/')) { if (seg === '..') parts.pop(); else if (seg && seg !== '.') parts.push(seg); }
  return parts.join('/');
}
const relsPath = (file) => file.replace(/[^/]*$/, (m) => `_rels/${m}.rels`);
async function readRels(z, file) {
  const map = new Map();
  const p = z.find(relsPath(file));
  if (!p) return map;
  for (const r of all(parseXml(await z.text(p)), 'Relationship')) {
    map.set(r.getAttribute('Id'), { type: r.getAttribute('Type') || '', target: r.getAttribute('TargetMode') === 'External' ? null : resolvePath(file, r.getAttribute('Target') || '') });
  }
  return map;
}
async function mainPart(z, fallback) {
  for (const r of (await readRels(z, '')).values()) if (/\/officeDocument$/.test(r.type) && r.target && z.find(r.target)) return z.find(r.target);
  return z.find(fallback);
}

// ======================================================================= cell references
export function colName(c) { let s = ''; c++; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = (c - 1 - m) / 26; } return s; }
export function colIndex(s) { let n = 0; for (const ch of s.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; }
export function parseRef(ref) { const m = /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(ref || ''); return m ? { r: +m[2] - 1, c: colIndex(m[1]) } : null; }
export const refName = (r, c) => colName(c) + (r + 1);
const TOKEN = /"(?:[^"]|"")*"|'(?:[^']|'')*'|\d+\.?\d*(?:[eE][+-]?\d+)?|(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?![\w(])|[A-Za-z_][\w.]*/g;
// Move the relative references of a formula by (dr, dc), as Excel does for shared formulas.
export function shiftFormula(f, dr, dc) {
  return f.replace(TOKEN, (m, cAbs, col, rAbs, row) => {
    if (col === undefined) return m;
    let c = colIndex(col), r = +row - 1;
    if (!cAbs) c += dc;
    if (!rAbs) r += dr;
    if (c < 0 || r < 0 || c > 16383 || r > 1048575) return '#REF!';
    return `${cAbs}${colName(c)}${rAbs}${r + 1}`;
  });
}

// ======================================================================= dates and number formats
const DATE_IDS = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const TIME_IDS = new Set([18, 19, 20, 21, 32, 33, 45, 46, 47]);
export function fmtKind(code, id) {
  if (code == null) {
    if (id === 22) return 'datetime';
    if (DATE_IDS.has(id)) return 'date';
    if (TIME_IDS.has(id)) return 'time';
    if (id === 9 || id === 10) return 'percent';
    return undefined;
  }
  const c = code.split(';')[0].replace(/"[^"]*"|\\.|_.|\*./g, '').replace(/\[(?![hms]+\])[^\]]*\]/gi, '');
  const date = /[dy]/i.test(c), time = /[hs]/i.test(c) || /\[[hms]+\]/i.test(c);
  if (date && time) return 'datetime';
  if (date) return 'date';
  if (time) return 'time';
  if (/m/i.test(c) && !/[0#?]/.test(c)) return 'date'; // "mmm" alone is a month name
  if (c.includes('%')) return 'percent';
  return undefined;
}
const DAY = 86400000;
export function serialToDate(n, d1904 = false) {
  const base = d1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  return new Date(base + Math.round((n + (!d1904 && n < 61 ? 1 : 0)) * DAY));
}
export function dateToSerial(d, d1904 = false) {
  const n = (d.getTime() - (d1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30))) / DAY;
  return !d1904 && n < 61 ? n - 1 : n;
}
const pad = (n) => String(n).padStart(2, '0');
export function fmtNum(n) {
  if (!Number.isFinite(n)) return '#NUM!';
  if (Number.isInteger(n) && Math.abs(n) < 1e21) return String(n);
  const s = String(parseFloat(n.toPrecision(12)));
  return s;
}
// What a cell shows. kind comes from the cell's number format.
export function display(cell, d1904 = false) {
  if (!cell) return '';
  const v = cell.f != null && cell.calc !== undefined ? cell.calc : cell.v;
  if (v == null) return '';
  if (v instanceof FErr) return v.e;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') {
    if (cell.k === 'percent') return `${fmtNum(round(v * 100, 2))}%`;
    if (cell.k && cell.k !== 'percent' && v > -1 && v < 2958466) {
      const d = serialToDate(v, d1904);
      const ds = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
      const ts = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}${d.getUTCSeconds() ? `:${pad(d.getUTCSeconds())}` : ''}`;
      return cell.k === 'date' ? ds : cell.k === 'time' ? ts : `${ds} ${ts}`;
    }
    return fmtNum(v);
  }
  return String(v);
}
// What the user typed into a cell -> a cell. A leading apostrophe forces text, like Excel.
export function parseInput(s, prev, d1904 = false) {
  s = String(s ?? '');
  if (s === '') return null;
  const keep = prev && prev.s != null ? { s: prev.s } : {};
  if (s[0] === "'") return { ...keep, v: s.slice(1), t: 's', forced: true };
  if (s[0] === '=' && s.length > 1) return { ...keep, f: normalizeFormula(s.slice(1)), v: null, t: 'n', k: prev?.k };
  if (/^(true|false)$/i.test(s)) return { ...keep, v: /^t/i.test(s), t: 'b' };
  const t = s.trim();
  const num = /^[+-]?\d{1,3}(,\d{3})+(\.\d*)?$/.test(t) ? t.replace(/,/g, '') : t;
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(num) && !/^[+-]?0\d/.test(num) && num.replace(/\D/g, '').length <= 15) {
    // Like Excel: a number typed into a % cell means that many percent; date cells keep showing dates.
    if (prev?.k === 'percent') return { ...keep, v: Number(num) / 100, t: 'n', k: 'percent' };
    return { ...keep, v: Number(num), t: 'n', k: keep.s != null ? prev?.k : undefined };
  }
  const pct = /^([+-]?(\d+\.?\d*|\.\d+))\s*%$/.exec(t);
  if (pct) return { ...keep, v: Number(pct[1]) / 100, t: 'n', k: 'percent' };
  const dm = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(t);
  if (dm) {
    const [y, mo, d, hh = 0, mi = 0, ss = 0] = dm.slice(1).map((x) => (x === undefined ? 0 : +x));
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return { ...keep, v: dateToSerial(new Date(Date.UTC(y, mo - 1, d, hh, mi, ss)), d1904), t: 'n', k: dm[4] ? 'datetime' : 'date' };
    }
  }
  return { ...keep, v: s, t: 's' };
}
// Editor entry point: CSV files keep exactly what was typed ("2,5", "007"), workbooks get typed values.
export function cellFromInput(wb, s, prev) {
  s = String(s ?? '');
  if (wb.type === 'csv') {
    if (s === '') return null;
    if (s[0] === '=' && s.length > 1) return { f: normalizeFormula(s.slice(1)), v: null, t: 'n', csv: true };
    return { v: s, t: 's', csv: true };
  }
  return parseInput(s, prev, wb.d1904);
}
// The text to put in the edit box for a cell.
export function rawInput(cell, d1904 = false) {
  if (!cell) return '';
  if (cell.f != null) return `=${cell.f}`;
  if (cell.t === 's' && typeof cell.v === 'string') {
    const looksTyped = cell.v !== '' && parseInput(cell.v, null, d1904)?.t !== 's';
    return looksTyped && !cell.csv ? `'${cell.v}` : cell.v;
  }
  if (typeof cell.v === 'number' && cell.k === 'percent') return `${fmtNum(cell.v * 100)}%`;
  return display(cell, d1904);
}

// ======================================================================= formula engine
export class FErr { constructor(e) { this.e = e; } toString() { return this.e; } }
class Unsupported extends Error {}
const E = { div0: new FErr('#DIV/0!'), value: new FErr('#VALUE!'), ref: new FErr('#REF!'), name: new FErr('#NAME?'), na: new FErr('#N/A'), num: new FErr('#NUM!'), cycle: new FErr('#CYCLE!') };
function tokenize(f) {
  const out = [];
  const re = /\s+|("(?:[^"]|"")*")|('(?:[^']|'')+'|[A-Za-z_][\w.]*)!((?:\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+))|((?:\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+))(?![\w(])|(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)|(#DIV\/0!|#N\/A|#NAME\?|#NULL!|#NUM!|#REF!|#VALUE!)|([A-Za-z_][\w.]*)(?=\s*\()|(TRUE|FALSE)(?![\w(])|(<>|<=|>=|[-+*/^&=<>%(),;:{}])/iy;
  let m;
  re.lastIndex = 0;
  while (re.lastIndex < f.length) {
    const at = re.lastIndex;
    m = re.exec(f);
    if (!m || m.index !== at) throw new Unsupported(`Cannot read formula near “${f.slice(at, at + 10)}”`);
    if (m[1]) out.push({ k: 'str', v: m[1].slice(1, -1).replace(/""/g, '"') });
    else if (m[3]) out.push({ k: 'ref', sheet: m[2].replace(/^'|'$/g, '').replace(/''/g, "'"), v: m[3] });
    else if (m[4]) out.push({ k: 'ref', v: m[4] });
    else if (m[5]) out.push({ k: 'num', v: Number(m[5]) });
    else if (m[6]) out.push({ k: 'err', v: new FErr(m[6].toUpperCase()) });
    else if (m[7]) out.push({ k: 'fn', v: m[7].toUpperCase().replace(/^_XLFN\./, '') });
    else if (m[8]) out.push({ k: 'bool', v: m[8].toUpperCase() === 'TRUE' });
    else if (m[9]) out.push({ k: 'op', v: m[9] === ';' ? ',' : m[9] });
  }
  return out;
}
// Write a typed formula the way Excel stores it: =sum(b2:b7) -> SUM(B2:B7), ";" between arguments -> ",".
// Text in quotes and sheet names stay as typed. Formulas OneSpace cannot read are kept unchanged.
export function normalizeFormula(f) {
  try { tokenize(f); } catch { return f; }
  const re = /(\s+)|("(?:[^"]|"")*")|('(?:[^']|'')+'|[A-Za-z_][\w.]*)!((?:\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+))|((?:\$?[A-Za-z]{1,3}\$?\d+(?::\$?[A-Za-z]{1,3}\$?\d+)?|\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}|\$?\d+:\$?\d+))(?![\w(])|(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+)|(#DIV\/0!|#N\/A|#NAME\?|#NULL!|#NUM!|#REF!|#VALUE!)|([A-Za-z_][\w.]*)(?=\s*\()|(TRUE|FALSE)(?![\w(])|(<>|<=|>=|[-+*/^&=<>%(),;:{}])/iy;
  let out = '', m;
  re.lastIndex = 0;
  while (re.lastIndex < f.length && (m = re.exec(f))) {
    if (m[3]) out += `${m[3]}!${m[4].toUpperCase()}`;
    else if (m[5] || m[7] || m[8] || m[9]) out += m[0].toUpperCase();
    else if (m[10] === ';') out += ',';
    else out += m[0];
  }
  return re.lastIndex >= f.length ? out : f;
}
function parseFormula(f) {
  const t = tokenize(f);
  let i = 0;
  const peek = () => t[i], next = () => t[i++];
  const isOp = (v) => peek()?.k === 'op' && peek().v === v;
  const expect = (v) => { if (!isOp(v)) throw new Unsupported(`Expected ${v}`); i++; };
  const BIN = [['=', '<>', '<', '>', '<=', '>='], ['&'], ['+', '-'], ['*', '/'], ['^']];
  function bin(level) {
    if (level === BIN.length) return unary();
    let left = bin(level + 1);
    while (peek()?.k === 'op' && BIN[level].includes(peek().v)) { const op = next().v; left = { k: 'bin', op, a: left, b: bin(level + 1) }; }
    return left;
  }
  function unary() {
    if (isOp('-')) { i++; return { k: 'neg', a: unary() }; }
    if (isOp('+')) { i++; return unary(); }
    let a = primary();
    while (isOp('%')) { i++; a = { k: 'pct', a }; }
    return a;
  }
  function primary() {
    const tk = next();
    if (!tk) throw new Unsupported('Formula ends early');
    if (tk.k === 'num' || tk.k === 'str' || tk.k === 'bool' || tk.k === 'err') return { k: 'lit', v: tk.v };
    if (tk.k === 'ref') {
      const [a, b] = tk.v.split(':');
      const part = (x, end) => parseRef(x) || (/^\$?\d+$/.test(x) ? { r: +x.replace('$', '') - 1, c: end ? 16383 : 0 } : { r: end ? 1048575 : 0, c: colIndex(x.replace('$', '')) });
      const p = part(a, false), q = b ? part(b, true) : p;
      if (!(p.r >= 0 && q.r >= 0 && p.c >= 0 && q.c >= 0)) throw new Unsupported('Bad cell reference');
      return { k: 'range', sheet: tk.sheet, r1: Math.min(p.r, q.r), c1: Math.min(p.c, q.c), r2: Math.max(p.r, q.r), c2: Math.max(p.c, q.c), single: !b };
    }
    if (tk.k === 'fn') {
      expect('(');
      const args = [];
      if (!isOp(')')) { args.push(bin(0)); while (isOp(',')) { i++; args.push(isOp(',') || isOp(')') ? { k: 'lit', v: null } : bin(0)); } }
      expect(')');
      return { k: 'call', fn: tk.v, args };
    }
    if (tk.k === 'op' && tk.v === '(') { const e = bin(0); expect(')'); return e; }
    throw new Unsupported('Unexpected symbol in formula');
  }
  const ast = bin(0);
  if (i < t.length) throw new Unsupported('Unexpected text after formula');
  return ast;
}
const isErr = (v) => v instanceof FErr;
function num(v) {
  if (isErr(v)) throw v;
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(String(v).replace(/,/g, '').trim());
  if (String(v).trim() === '' || Number.isNaN(n)) throw E.value;
  return n;
}
const str = (v) => { if (isErr(v)) throw v; return v == null ? '' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : typeof v === 'number' ? fmtNum(v) : String(v); };
const bool = (v) => { if (isErr(v)) throw v; if (typeof v === 'string') { if (/^true$/i.test(v)) return true; if (/^false$/i.test(v)) return false; throw E.value; } return !!num(v); };
function cmp(a, b) {
  const rank = (v) => (typeof v === 'number' || v == null ? 0 : typeof v === 'string' ? 1 : 2);
  if (a == null) a = typeof b === 'string' ? '' : 0;
  if (b == null) b = typeof a === 'string' ? '' : 0;
  if (rank(a) !== rank(b)) return rank(a) - rank(b);
  if (typeof a === 'string') { const x = a.toLowerCase(), y = b.toLowerCase(); return x < y ? -1 : x > y ? 1 : 0; }
  return a < b ? -1 : a > b ? 1 : 0;
}
function criteria(c) {
  if (typeof c === 'number' || typeof c === 'boolean') return (v) => cmp(v, c) === 0;
  const m = /^(<=|>=|<>|=|<|>)?(.*)$/.exec(str(c));
  const op = m[1] || '=';
  let target = m[2];
  const n = Number(target);
  if (target !== '' && !Number.isNaN(n)) target = n;
  const wild = typeof target === 'string' && /[*?]/.test(target) ? new RegExp(`^${target.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i') : null;
  return (v) => {
    if (wild) return (op === '<>') !== wild.test(str(v));
    if (typeof target === 'number' && typeof v !== 'number') return op === '<>';
    const r = cmp(v, target);
    return { '=': r === 0, '<>': r !== 0, '<': r < 0, '>': r > 0, '<=': r <= 0, '>=': r >= 0 }[op];
  };
}
const flat = (args) => args.flatMap((a) => (a && a.range ? a.values.flat() : [a]));
const numsOf = (args) => {
  const out = [];
  for (const a of args) {
    if (a && a.range) { for (const v of a.values.flat()) { if (isErr(v)) throw v; if (typeof v === 'number') out.push(v); } } else out.push(num(a));
  }
  return out;
};
const round = (x, d) => { const p = 10 ** d; return Math.round(Math.abs(x) * p + 1e-9) / p * Math.sign(x); };
const FNS = {
  SUM: (a) => numsOf(a).reduce((s, x) => s + x, 0),
  PRODUCT: (a) => numsOf(a).reduce((s, x) => s * x, 1),
  AVERAGE: (a) => { const n = numsOf(a); if (!n.length) throw E.div0; return n.reduce((s, x) => s + x, 0) / n.length; },
  MIN: (a) => { const n = numsOf(a); return n.length ? Math.min(...n) : 0; },
  MAX: (a) => { const n = numsOf(a); return n.length ? Math.max(...n) : 0; },
  MEDIAN: (a) => { const n = numsOf(a).sort((x, y) => x - y); if (!n.length) throw E.num; const h = n.length >> 1; return n.length % 2 ? n[h] : (n[h - 1] + n[h]) / 2; },
  COUNT: (a) => flat(a).filter((v) => typeof v === 'number').length,
  COUNTA: (a) => flat(a).filter((v) => v != null && v !== '').length,
  COUNTBLANK: (a) => flat(a).filter((v) => v == null || v === '').length,
  ROUND: ([x, d]) => round(num(x), num(d ?? 0)),
  ROUNDUP: ([x, d]) => { const p = 10 ** num(d ?? 0), v = num(x); return Math.sign(v) * Math.ceil(Math.abs(v) * p - 1e-9) / p; },
  ROUNDDOWN: ([x, d]) => { const p = 10 ** num(d ?? 0), v = num(x); return Math.sign(v) * Math.floor(Math.abs(v) * p + 1e-9) / p; },
  INT: ([x]) => Math.floor(num(x)),
  ABS: ([x]) => Math.abs(num(x)),
  SQRT: ([x]) => { const v = num(x); if (v < 0) throw E.num; return Math.sqrt(v); },
  POWER: ([x, y]) => num(x) ** num(y),
  MOD: ([x, y]) => { const d = num(y); if (!d) throw E.div0; const v = num(x); return v - d * Math.floor(v / d); },
  IF: ([c, a, b]) => (bool(c) ? (a === undefined ? true : a) : (b === undefined ? false : b)),
  AND: (a) => flat(a).filter((v) => v != null && v !== '').every(bool),
  OR: (a) => flat(a).filter((v) => v != null && v !== '').some(bool),
  NOT: ([x]) => !bool(x),
  CONCAT: (a) => flat(a).map(str).join(''),
  CONCATENATE: (a) => a.map(str).join(''),
  TEXTJOIN: ([d, skip, ...r]) => flat(r).filter((v) => !bool(skip) || (v != null && v !== '')).map(str).join(str(d)),
  LEN: ([x]) => str(x).length,
  UPPER: ([x]) => str(x).toUpperCase(),
  LOWER: ([x]) => str(x).toLowerCase(),
  TRIM: ([x]) => str(x).trim().replace(/ +/g, ' '),
  LEFT: ([x, n]) => str(x).slice(0, n === undefined ? 1 : num(n)),
  RIGHT: ([x, n]) => { const s = str(x), k = n === undefined ? 1 : num(n); return k ? s.slice(-k) : ''; },
  MID: ([x, s, n]) => str(x).substr(num(s) - 1, num(n)),
  TODAY: () => Math.floor(dateToSerial(new Date(Date.UTC(new Date().getFullYear(), new Date().getMonth(), new Date().getDate())))),
  NOW: () => dateToSerial(new Date(Date.now() - new Date().getTimezoneOffset() * 60000)),
  SUMIF: ([r, c, s]) => { const t = criteria(c), rv = r.values, sv = (s || r).values; let sum = 0; rv.forEach((row, i) => row.forEach((v, j) => { if (t(v) && typeof sv[i]?.[j] === 'number') sum += sv[i][j]; })); return sum; },
  COUNTIF: ([r, c]) => { const t = criteria(c); return r.values.flat().filter((v) => t(v)).length; },
  AVERAGEIF: ([r, c, s]) => { const t = criteria(c), rv = r.values, sv = (s || r).values; const n = []; rv.forEach((row, i) => row.forEach((v, j) => { if (t(v) && typeof sv[i]?.[j] === 'number') n.push(sv[i][j]); })); if (!n.length) throw E.div0; return n.reduce((x, y) => x + y, 0) / n.length; },
  IFERROR: ([v, alt]) => (isErr(v) ? alt : v),
  ISBLANK: ([v]) => v == null || v === '',
  ISNUMBER: ([v]) => typeof v === 'number',
  ISTEXT: ([v]) => typeof v === 'string',
  VLOOKUP: ([key, tbl, col, approx]) => {
    const rows = tbl.values, c = num(col) - 1;
    if (c < 0 || c >= (rows[0]?.length || 0)) throw E.ref;
    const exact = approx !== undefined && !bool(approx);
    if (exact) { const i = rows.findIndex((r) => cmp(r[0], key) === 0 || (typeof key === 'string' && criteria(key)(r[0]) && /[*?]/.test(key))); if (i < 0) throw E.na; return rows[i][c]; }
    let hit = -1;
    for (let i = 0; i < rows.length; i++) { if (rows[i][0] == null) continue; if (cmp(rows[i][0], key) <= 0) hit = i; else break; }
    if (hit < 0) throw E.na;
    return rows[hit][c];
  },
  INDEX: ([r, row, col]) => { const v = r.values, i = num(row ?? 1) - 1, j = num(col ?? 1) - 1; if (v.length === 1 && col === undefined) return v[0][i] ?? null; if (!v[i] || j >= v[i].length) throw E.ref; return v[i][j]; },
  MATCH: ([key, r, type]) => { const v = r.values.flat(), t = type === undefined ? 1 : num(type); if (t === 0) { const i = v.findIndex((x) => cmp(x, key) === 0); if (i < 0) throw E.na; return i + 1; } let hit = -1; for (let i = 0; i < v.length; i++) if (t > 0 ? cmp(v[i], key) <= 0 : cmp(v[i], key) >= 0) hit = i; if (hit < 0) throw E.na; return hit + 1; },
};
FNS.AVG = FNS.AVERAGE;
// Evaluate all formulas of a workbook. getCell(sheetIndex, r, c) -> cell. Formulas OneSpace cannot
// evaluate keep the value Excel saved (cell.v), so nothing shown is ever invented.
export function recalc(wb) {
  const byName = new Map(wb.sheets.map((s, i) => [s.name.toLowerCase(), i]));
  const state = new Map(); // key -> 'busy' | 'done'
  const asts = new Map();
  const valueOf = (si, r, c) => {
    const cell = wb.sheets[si]?.rows[r]?.[c];
    if (!cell) return null;
    if (cell.f == null) {
      const v = cell.v;
      if (wb.sheets[si].csv && typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))) return Number(v);
      return v;
    }
    const key = `${si}:${r}:${c}`;
    if (state.get(key) === 'done') return cell.calc;
    if (state.get(key) === 'busy') throw E.cycle;
    state.set(key, 'busy');
    try {
      let ast = asts.get(cell.f);
      if (!ast) { ast = parseFormula(cell.f); asts.set(cell.f, ast); }
      let v = evalNode(ast, si);
      if (v && v.range) v = v.values[0]?.[0] ?? null;
      cell.calc = v == null ? 0 : v;
      cell.unsupported = false;
    } catch (e) {
      if (e instanceof FErr) cell.calc = e;
      else { cell.calc = cell.v instanceof FErr || cell.v != null ? cell.v : E.name; cell.unsupported = true; }
    }
    state.set(key, 'done');
    return cell.calc;
  };
  function evalNode(n, si) {
    switch (n.k) {
      case 'lit': return n.v;
      case 'range': {
        const s = n.sheet == null ? si : byName.get(n.sheet.toLowerCase());
        if (s === undefined) throw E.ref;
        if (n.single) return valueOf(s, n.r1, n.c1);
        const rows = wb.sheets[s].rows;
        const r2 = Math.min(n.r2, rows.length - 1);
        const values = [];
        for (let r = n.r1; r <= Math.max(r2, n.r1); r++) {
          const line = [];
          const width = n.c2 >= 16383 ? Math.max(n.c1, (rows[r]?.length || 1) - 1) : n.c2;
          for (let c = n.c1; c <= width; c++) line.push(valueOf(s, r, c));
          values.push(line);
          if (values.length > 200000) throw E.num;
        }
        return { range: true, values };
      }
      case 'neg': return -num(evalNode(n.a, si));
      case 'pct': return num(evalNode(n.a, si)) / 100;
      case 'bin': {
        let a = evalNode(n.a, si), b = evalNode(n.b, si);
        if (a && a.range) a = a.values[0]?.[0] ?? null;
        if (b && b.range) b = b.values[0]?.[0] ?? null;
        if (isErr(a)) throw a;
        if (isErr(b)) throw b;
        switch (n.op) {
          case '+': return num(a) + num(b);
          case '-': return num(a) - num(b);
          case '*': return num(a) * num(b);
          case '/': { const d = num(b); if (!d) throw E.div0; return num(a) / d; }
          case '^': return num(a) ** num(b);
          case '&': return str(a) + str(b);
          default: { const r = cmp(a, b); return { '=': r === 0, '<>': r !== 0, '<': r < 0, '>': r > 0, '<=': r <= 0, '>=': r >= 0 }[n.op]; }
        }
      }
      case 'call': {
        const fn = FNS[n.fn];
        if (!fn) throw new Unsupported(n.fn);
        if (n.fn === 'IF') { const c = evalNode(n.args[0], si); return fn([c, ...(bool(c) ? [n.args[1] ? evalNode(n.args[1], si) : undefined] : [true, n.args[2] ? evalNode(n.args[2], si) : false])].slice(0, 3)); }
        if (n.fn === 'IFERROR') { let v; try { v = evalNode(n.args[0], si); if (v && v.range) v = v.values[0][0]; } catch (e) { if (!(e instanceof FErr)) throw e; v = e; } return isErr(v) ? evalNode(n.args[1], si) : v; }
        const args = n.args.map((a) => { try { return evalNode(a, si); } catch (e) { if (e instanceof FErr && ['ISBLANK', 'ISNUMBER', 'ISTEXT'].includes(n.fn)) return e; throw e; } });
        const v = fn(args);
        return typeof v === 'number' && !Number.isFinite(v) ? E.num : v;
      }
      default: throw new Unsupported('?');
    }
  }
  wb.sheets.forEach((s, si) => s.rows.forEach((row, r) => row && row.forEach((cell, c) => { if (cell && cell.f != null) valueOf(si, r, c); })));
  return wb;
}

// ======================================================================= xlsx read
export async function readXlsx(u8) {
  const z = Zip.open(u8);
  const wbPath = await mainPart(z, 'xl/workbook.xml');
  if (!wbPath) fail(z.find('word/document.xml') ? 'This is a Word document, not a spreadsheet.' : 'This is not an Excel workbook.');
  const wbDoc = parseXml(await z.text(wbPath), 'workbook');
  const rels = await readRels(z, wbPath);
  const pr = all(wbDoc, 'workbookPr')[0];
  const d1904 = /^(1|true)$/.test(pr?.getAttribute('date1904') || '');
  let sst = [];
  let kinds = [];
  for (const r of rels.values()) {
    if (!r.target || !z.find(r.target)) continue;
    if (/\/sharedStrings$/.test(r.type)) {
      sst = all(parseXml(await z.text(r.target), 'string table'), 'si').map((si) => all(si, 't').filter((t) => t.parentElement.localName !== 'rPh').map((t) => t.textContent).join(''));
    } else if (/\/styles$/.test(r.type)) {
      const sd = parseXml(await z.text(r.target), 'style sheet');
      const fmts = new Map(all(sd, 'numFmt').map((n) => [+n.getAttribute('numFmtId'), n.getAttribute('formatCode')]));
      kinds = kids(all(sd, 'cellXfs')[0], 'xf').map((xf) => { const id = +(xf.getAttribute('numFmtId') || 0); return fmtKind(fmts.has(id) ? fmts.get(id) : null, id); });
    }
  }
  const sheets = [];
  for (const s of all(wbDoc, 'sheet')) {
    const rel = rels.get(attrNS(s, 'id') || s.getAttribute('r:id'));
    if (!rel || !rel.target || !/\/worksheet$/.test(rel.type) || !z.find(rel.target)) continue; // chart sheets, dialogs
    const path = z.find(rel.target);
    const doc = parseXml(await z.text(path), 'worksheet');
    sheets.push({ name: s.getAttribute('name') || `Sheet${sheets.length + 1}`, hidden: !!s.getAttribute('state') && s.getAttribute('state') !== 'visible', path, doc, ...parseSheet(doc, sst, kinds, d1904) });
  }
  if (!sheets.length) fail('This workbook has no sheets OneSpace can show.');
  return { type: 'xlsx', zip: z, wbPath, d1904, sheets, styles: [...rels.values()].find((r) => /\/styles$/.test(r.type))?.target || null, kinds };
}
function parseSheet(doc, sst, kinds, d1904) {
  const sd = all(doc, 'sheetData')[0];
  const rows = [];
  const shared = new Map();
  let r = -1;
  for (const rowEl of kids(sd, 'row')) {
    r = rowEl.hasAttribute('r') ? +rowEl.getAttribute('r') - 1 : r + 1;
    rowEl.setAttribute('r', r + 1);
    const row = rows[r] || (rows[r] = []);
    let c = -1;
    for (const cEl of kids(rowEl, 'c')) {
      const p = parseRef(cEl.getAttribute('r'));
      c = p ? p.c : c + 1;
      if (!p) cEl.setAttribute('r', refName(r, c));
      const t = cEl.getAttribute('t') || 'n';
      const s = cEl.hasAttribute('s') ? +cEl.getAttribute('s') : null;
      const vEl = kid(cEl, 'v'), fEl = kid(cEl, 'f');
      const raw = vEl ? vEl.textContent : null;
      let v = null, type = 'n', k = s != null ? kinds[s] : undefined;
      if (t === 's') { v = raw == null ? '' : (sst[+raw] ?? ''); type = 's'; }
      else if (t === 'inlineStr') { v = all(kid(cEl, 'is'), 't').filter((x) => x.parentElement.localName !== 'rPh').map((x) => x.textContent).join(''); type = 's'; }
      else if (t === 'str') { v = raw ?? ''; type = 's'; }
      else if (t === 'b') { v = raw === '1' || raw === 'true'; type = 'b'; }
      else if (t === 'e') { v = new FErr(raw || '#VALUE!'); type = 'e'; }
      else if (t === 'd') { const d = raw ? new Date(raw) : null; v = d && !Number.isNaN(+d) ? dateToSerial(new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds())), d1904) : null; k = k || 'datetime'; }
      else if (raw != null && raw !== '') { v = Number(raw); if (Number.isNaN(v)) { v = raw; type = 's'; } }
      let f = null;
      if (fEl) {
        const ft = fEl.getAttribute('t'), si = fEl.getAttribute('si');
        if (ft === 'shared' && si != null) {
          if (fEl.textContent) { shared.set(si, { r, c, f: fEl.textContent }); f = fEl.textContent; }
          else { const m = shared.get(si); f = m ? shiftFormula(m.f, r - m.r, c - m.c) : null; }
        } else if (!ft || ft === 'normal' || ft === 'array') f = fEl.textContent || null;
      }
      if (v === null && f === null) { if (s != null) row[c] = { v: null, t: 'n', s, k, blank: true }; continue; }
      row[c] = { v, t: type, ...(f != null ? { f, calc: v } : {}), ...(s != null ? { s } : {}), ...(k ? { k } : {}) };
    }
  }
  const merges = all(doc, 'mergeCell').map((m) => m.getAttribute('ref')).filter(Boolean);
  return { rows, merges };
}
export const sheetSize = (sh) => {
  let w = 0, hgt = 0;
  sh.rows.forEach((row, r) => { if (!row) return; row.forEach((c, j) => { if (c && !(c.blank) && (c.v != null || c.f != null)) { hgt = Math.max(hgt, r + 1); w = Math.max(w, j + 1); } }); });
  return { rows: hgt, cols: w };
};

// ======================================================================= xlsx save (edit in place)
// Only the cells that changed are rewritten. Everything else in the file (styles, charts, merged
// cells, column widths, other sheets, pictures) is copied byte for byte.
export async function saveXlsx(wb, { keep = false } = {}) {
  const z = wb.zip;
  const replaced = new Map();
  const styleCache = new Map();
  let stylesDoc = wb.stylesDoc || null;
  const ensureStyle = async (kind) => {
    if (!wb.styles || !z.find(wb.styles)) return null;
    if (styleCache.has(kind)) return styleCache.get(kind);
    // Kept on the workbook: a second save must still contain styles added by the first.
    stylesDoc = stylesDoc || (wb.stylesDoc ||= parseXml(await z.text(wb.styles), 'style sheet'));
    const xfs = all(stylesDoc, 'cellXfs')[0];
    if (!xfs) return null;
    const id = { date: 14, datetime: 22, time: 21, percent: 10 }[kind];
    const existing = kids(xfs, 'xf').findIndex((x) => +(x.getAttribute('numFmtId') || 0) === id);
    let idx = existing;
    if (idx < 0) {
      const xf = stylesDoc.createElementNS(xfs.namespaceURI, xfs.prefix ? `${xfs.prefix}:xf` : 'xf');
      for (const [a, b] of [['numFmtId', id], ['fontId', 0], ['fillId', 0], ['borderId', 0], ['xfId', 0], ['applyNumberFormat', 1]]) xf.setAttribute(a, b);
      xfs.append(xf);
      idx = kids(xfs, 'xf').length - 1;
      xfs.setAttribute('count', idx + 1);
      wb.kinds[idx] = kind;
    }
    styleCache.set(kind, idx);
    return idx;
  };
  // Formulas whose result changed (because a cell they read was edited) get their stored result
  // rewritten too, so apps that show stored results (phone previews, viewers) are not out of date.
  const same = (a, b) => a === b || (a instanceof FErr && b instanceof FErr && a.e === b.e);
  const stale = [];
  for (const sh of wb.sheets) sh.rows.forEach((row, r) => row?.forEach((cell, c) => {
    if (cell?.f != null && cell.calc !== undefined && !same(cell.calc, cell.v)) { (sh.dirty ||= new Set()).add(`${r},${c}`); stale.push(cell); }
  }));
  for (const sh of wb.sheets) {
    // A sheet changed by an earlier save stays written out (its edits live in sh.doc, not in the zip).
    if (!sh.dirty?.size && !sh.touched) continue;
    sh.touched = true;
    const doc = sh.doc;
    const sd = all(doc, 'sheetData')[0];
    const ns = sd.namespaceURI, pre = sd.prefix ? `${sd.prefix}:` : '';
    const mk = (name) => doc.createElementNS(ns, pre + name);
    // Shared formulas: write each one out in full so editing a "master" cell cannot break others.
    const masters = new Map();
    for (const rowEl of kids(sd, 'row')) for (const cEl of kids(rowEl, 'c')) {
      const fEl = kid(cEl, 'f');
      if (!fEl || fEl.getAttribute('t') !== 'shared') continue;
      const p = parseRef(cEl.getAttribute('r'));
      const si = fEl.getAttribute('si');
      if (fEl.textContent) masters.set(si, { ...p, f: fEl.textContent });
      else { const m = masters.get(si); if (m && p) fEl.textContent = shiftFormula(m.f, p.r - m.r, p.c - m.c); }
      fEl.removeAttribute('t'); fEl.removeAttribute('si'); fEl.removeAttribute('ref');
    }
    const rowEls = new Map(kids(sd, 'row').map((el) => [+el.getAttribute('r') - 1, el]));
    for (const key of sh.dirty || []) {
      const [r, c] = key.split(',').map(Number);
      const cell = sh.rows[r]?.[c] || null;
      let rowEl = rowEls.get(r);
      if (!rowEl) {
        if (!cell || (cell.v == null && cell.f == null)) continue;
        rowEl = mk('row'); rowEl.setAttribute('r', r + 1);
        const after = [...rowEls.keys()].filter((x) => x > r).sort((a, b) => a - b)[0];
        sd.insertBefore(rowEl, after !== undefined ? rowEls.get(after) : null);
        rowEls.set(r, rowEl);
      }
      const ref = refName(r, c);
      let cEl = kids(rowEl, 'c').find((x) => x.getAttribute('r') === ref);
      if (!cEl) {
        if (!cell || (cell.v == null && cell.f == null)) continue;
        cEl = mk('c'); cEl.setAttribute('r', ref);
        const next = kids(rowEl, 'c').find((x) => (parseRef(x.getAttribute('r'))?.c ?? -1) > c);
        rowEl.insertBefore(cEl, next || null);
        const spans = rowEl.getAttribute('spans');
        if (spans) { const [a, b] = spans.split(':').map(Number); rowEl.setAttribute('spans', `${Math.min(a, c + 1)}:${Math.max(b, c + 1)}`); }
      }
      for (const ch of [...cEl.children]) if (['v', 'f', 'is'].includes(ch.localName)) ch.remove();
      cEl.removeAttribute('t');
      if (!cell || (cell.v == null && cell.f == null)) { if (!cEl.hasAttribute('s')) cEl.remove(); continue; }
      const curKind = cEl.hasAttribute('s') ? wb.kinds[+cEl.getAttribute('s')] : undefined;
      if (cell.k && cell.k !== curKind && typeof (cell.f != null ? cell.calc : cell.v) === 'number') {
        const s = await ensureStyle(cell.k);
        if (s != null) cEl.setAttribute('s', s);
      }
      const text = (s) => { const is = mk('is'), t = mk('t'); t.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve'); t.textContent = s; is.append(t); return is; };
      const vEl = (s) => { const v = mk('v'); v.textContent = s; return v; };
      if (cell.f != null) {
        const f = mk('f'); f.textContent = normalizeFormula(cell.f); cEl.append(f);
        const val = cell.calc;
        if (typeof val === 'number' && Number.isFinite(val)) cEl.append(vEl(String(val)));
        else if (typeof val === 'boolean') { cEl.setAttribute('t', 'b'); cEl.append(vEl(val ? '1' : '0')); }
        else if (typeof val === 'string') { cEl.setAttribute('t', 'str'); cEl.append(vEl(val)); }
        else if (val instanceof FErr) { cEl.setAttribute('t', 'e'); cEl.append(vEl(val.e)); }
      } else if (typeof cell.v === 'number') cEl.append(vEl(String(cell.v)));
      else if (typeof cell.v === 'boolean') { cEl.setAttribute('t', 'b'); cEl.append(vEl(cell.v ? '1' : '0')); }
      else if (cell.v instanceof FErr) { cEl.setAttribute('t', 'e'); cEl.append(vEl(cell.v.e)); }
      else { cEl.setAttribute('t', 'inlineStr'); cEl.append(text(String(cell.v).slice(0, 32767))); }
    }
    const { rows, cols } = sheetSize(sh);
    const dim = all(doc, 'dimension')[0];
    if (dim) dim.setAttribute('ref', rows && cols ? `A1:${refName(rows - 1, cols - 1)}` : 'A1');
    replaced.set(sh.path, serialize(doc));
  }
  // Ask Excel to recalculate on open, and drop the calculation chain (it lists cells by position).
  const wbDoc = parseXml(await z.text(wb.wbPath), 'workbook');
  const root = wbDoc.documentElement;
  let calc = kid(root, 'calcPr');
  if (!calc) {
    calc = wbDoc.createElementNS(root.namespaceURI, root.prefix ? `${root.prefix}:calcPr` : 'calcPr');
    const after = ['oleSize', 'customWorkbookViews', 'pivotCaches', 'smartTagPr', 'smartTagTypes', 'webPublishing', 'fileRecoveryPr', 'webPublishObjects', 'extLst'];
    root.insertBefore(calc, [...root.children].find((c) => after.includes(c.localName)) || null);
  }
  calc.setAttribute('fullCalcOnLoad', '1');
  replaced.set(wb.wbPath, serialize(wbDoc));
  if (stylesDoc) replaced.set(z.find(wb.styles), serialize(stylesDoc));
  const drop = new Set();
  const chain = z.names().find((n) => /(^|\/)calcChain\.xml$/i.test(n));
  if (chain) {
    drop.add(chain);
    const rp = z.find(relsPath(wb.wbPath));
    if (rp) {
      const rd = parseXml(await z.text(rp));
      for (const r of all(rd, 'Relationship')) if (/\/calcChain$/.test(r.getAttribute('Type') || '')) r.remove();
      replaced.set(rp, serialize(rd));
    }
    const ctp = z.find('[Content_Types].xml');
    if (ctp) {
      const cd = parseXml(await z.text(ctp));
      for (const o of all(cd, 'Override')) if (/calcChain/i.test(o.getAttribute('PartName') || '')) o.remove();
      replaced.set(ctp, serialize(cd));
    }
  }
  const out = [];
  for (const name of z.names()) {
    if (drop.has(name)) continue;
    if (replaced.has(name)) out.push({ name, data: replaced.get(name) });
    else out.push({ name, raw: z.entries.get(name) });
  }
  const bytes = await zip(out);
  if (!keep) { for (const sh of wb.sheets) sh.dirty?.clear(); for (const cell of stale) cell.v = cell.calc; }
  return bytes;
}

// ======================================================================= xlsx write (new file)
const cleanSheetName = (n, used) => {
  let s = String(n || 'Sheet').replace(/[[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 31) || 'Sheet';
  let k = 2;
  const base = s;
  while (used.has(s.toLowerCase())) s = `${base.slice(0, 28)} (${k++})`;
  used.add(s.toLowerCase());
  return s;
};
// sheets: [{name, rows: (cell|value)[][]}]
export async function writeXlsx(sheets) {
  const used = new Set();
  const STY = { date: 1, datetime: 2, time: 3, percent: 4 };
  let anyFormula = false;
  const sheetXml = sheets.map((sh) => {
    const widths = [];
    const rowsXml = [];
    const rows = sh.rows.slice(0, 1048576);
    rows.forEach((row, r) => {
      if (!row) return;
      const cells = [];
      row.slice(0, 16384).forEach((raw, c) => {
        const cell = raw && typeof raw === 'object' && !(raw instanceof Date) && !(raw instanceof FErr) ? raw : { v: raw };
        let v = cell.v instanceof Date ? dateToSerial(new Date(Date.UTC(cell.v.getFullYear(), cell.v.getMonth(), cell.v.getDate(), cell.v.getHours(), cell.v.getMinutes(), cell.v.getSeconds()))) : cell.v;
        const k = cell.v instanceof Date ? 'datetime' : cell.k;
        const ref = refName(r, c);
        const shown = display(cell);
        widths[c] = Math.max(widths[c] || 0, Math.min(60, shown.length));
        const s = typeof (cell.f != null ? cell.calc : v) === 'number' && STY[k] ? ` s="${STY[k]}"` : '';
        if (cell.f != null) {
          anyFormula = true;
          const val = cell.calc;
          const fx = `<f>${xesc(cell.f)}</f>`;
          if (typeof val === 'number' && Number.isFinite(val)) cells.push(`<c r="${ref}"${s}>${fx}<v>${val}</v></c>`);
          else if (typeof val === 'string') cells.push(`<c r="${ref}" t="str">${fx}<v>${xesc(val)}</v></c>`);
          else if (typeof val === 'boolean') cells.push(`<c r="${ref}" t="b">${fx}<v>${val ? 1 : 0}</v></c>`);
          else cells.push(`<c r="${ref}">${fx}</c>`);
          return;
        }
        if (v == null || v === '') return;
        if (v instanceof FErr) cells.push(`<c r="${ref}" t="e"><v>${xesc(v.e)}</v></c>`);
        else if (typeof v === 'number') { if (Number.isFinite(v)) cells.push(`<c r="${ref}"${s}><v>${v}</v></c>`); }
        else if (typeof v === 'boolean') cells.push(`<c r="${ref}" t="b"><v>${v ? 1 : 0}</v></c>`);
        else cells.push(`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xesc(String(v).slice(0, 32767))}</t></is></c>`);
      });
      if (cells.length) rowsXml.push(`<row r="${r + 1}">${cells.join('')}</row>`);
    });
    const cols = widths.length ? `<cols>${widths.map((w, i) => (w ? `<col min="${i + 1}" max="${i + 1}" width="${Math.max(9, (w || 0) + 2)}" customWidth="1"/>` : '')).join('')}</cols>` : '';
    return `${XMLDECL}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${cols.replace('<cols></cols>', '')}<sheetData>${rowsXml.join('')}</sheetData></worksheet>`;
  });
  const names = sheets.map((s) => cleanSheetName(s.name, used));
  const files = [
    { name: '[Content_Types].xml', data: `${XMLDECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>` },
    { name: '_rels/.rels', data: `${XMLDECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>` },
    { name: 'docProps/app.xml', data: `${XMLDECL}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>OneSpace</Application></Properties>` },
    { name: 'xl/workbook.xml', data: `${XMLDECL}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${xesc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets>${anyFormula ? '<calcPr fullCalcOnLoad="1"/>' : ''}</workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: `${XMLDECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>` },
    { name: 'xl/styles.xml', data: `${XMLDECL}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="22" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="21" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>` },
    ...sheetXml.map((data, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data })),
  ];
  return zip(files);
}

// ======================================================================= CSV
export function parseCsv(text) {
  const bom = text.charCodeAt(0) === 0xFEFF;
  if (bom) text = text.slice(1);
  const eol = /\r\n/.test(text.slice(0, 65536)) ? '\r\n' : '\n';
  const sample = text.slice(0, 65536);
  let delim = ',', best = -1;
  for (const d of [',', ';', '\t', '|']) {
    let n = 0, q = false;
    for (let i = 0; i < sample.length; i++) { const ch = sample[i]; if (ch === '"') q = !q; else if (!q && ch === d) n++; else if (!q && ch === '\n') break; }
    if (n > best) { best = n; delim = d; }
  }
  const rows = [];
  let row = [], field = '', q = false, i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i += 2; continue; } q = false; i++; continue; }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === '') { q = true; i++; continue; }
    if (ch === delim) { row.push(field); field = ''; i++; continue; }
    if (ch === '\r' && text[i + 1] === '\n') { i++; continue; }
    if (ch === '\n' || ch === '\r') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    field += ch; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return { rows, delim, eol, bom };
}
export function toCsv(rows, { delim = ',', eol = '\r\n', bom = false } = {}) {
  const q = (s) => (s === '' || !(new RegExp(`["\\r\\n${delim === '\t' ? '\\t' : delim.replace(/[|]/, '\\|')}]`).test(s)) && !/^\s|\s$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`);
  const width = rows.reduce((w, r) => Math.max(w, r ? r.length : 0), 0);
  const lines = [];
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r] || [];
    const cells = [];
    for (let c = 0; c < width; c++) cells.push(q(String(row[c] ?? '')));
    lines.push(cells.join(delim));
  }
  return (bom ? '﻿' : '') + lines.join(eol) + (lines.length ? eol : '');
}
export function csvWorkbook(text) {
  const p = parseCsv(text);
  return { type: 'csv', csv: p, d1904: false, sheets: [{ name: 'Sheet1', csv: true, rows: p.rows.map((r) => r.map((v) => (v === '' ? null : { v, t: 's', csv: true }))), merges: [] }] };
}
export function saveCsv(wb, { keep = false } = {}) {
  const sh = wb.sheets[0];
  const rows = sh.rows.map((row) => (row || []).map((c) => (!c ? '' : c.f != null ? `=${c.f}` : c.csv || typeof c.v === 'string' ? String(c.v ?? '') : display(c))));
  while (rows.length && rows[rows.length - 1].every((x) => x === '')) rows.pop();
  if (!keep) sh.dirty?.clear();
  return te.encode(toCsv(rows, wb.csv));
}
// CSV text values that are clearly numbers become numbers in Excel (not "007" or long IDs).
const typed = (v) => {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s) && !/^[+-]?0\d/.test(s) && s.replace(/\D/g, '').length <= 15) return Number(s);
  return v;
};

// ======================================================================= docx / pptx text
export async function readDocx(u8) {
  const z = Zip.open(u8);
  const main = await mainPart(z, 'word/document.xml');
  if (!main || !/document/i.test(main)) fail(z.find('xl/workbook.xml') ? 'This is a spreadsheet, not a Word document.' : 'This is not a Word document.');
  const doc = parseXml(await z.text(main), 'document');
  const body = all(doc, 'body')[0];
  const blocks = [];
  const paraText = (p) => {
    let s = '';
    const walk = (el) => {
      for (const ch of el.children) {
        const n = ch.localName;
        if (n === 't') s += ch.textContent;
        else if (n === 'tab') s += '\t';
        else if (n === 'br' || n === 'cr') s += '\n';
        else if (n === 'delText' || n === 'instrText' || n === 'fldChar') continue;
        else walk(ch);
      }
    };
    walk(p);
    return s;
  };
  const visit = (el) => {
    for (const ch of el.children) {
      if (ch.localName === 'p') blocks.push({ p: paraText(ch) });
      else if (ch.localName === 'tbl') blocks.push({ table: kids(ch, 'tr').map((tr) => kids(tr, 'tc').map((tc) => kids(tc, 'p').map(paraText).join('\n'))) });
      else if (['sdt', 'sdtContent', 'customXml', 'ins', 'smartTag'].includes(ch.localName)) visit(ch);
    }
  };
  if (body) visit(body);
  return blocks;
}
export async function readPptx(u8) {
  const z = Zip.open(u8);
  const main = await mainPart(z, 'ppt/presentation.xml');
  if (!main) fail('This is not a PowerPoint file.');
  const pres = parseXml(await z.text(main));
  const rels = await readRels(z, main);
  const slides = [];
  for (const s of all(pres, 'sldId')) {
    const r = rels.get(attrNS(s, 'id'));
    if (!r?.target || !z.find(r.target)) continue;
    const d = parseXml(await z.text(z.find(r.target)));
    slides.push(all(d, 'p').filter((p) => p.namespaceURI?.includes('drawingml')).map((p) => all(p, 't').map((t) => t.textContent).join('')).filter((x) => x.trim()));
  }
  return slides;
}
export async function writeDocx({ text, tables }) {
  const para = (s, bold = false) => `<w:p>${String(s).split('\t').map((part, i) => `${i ? '<w:r><w:tab/></w:r>' : ''}<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}<w:t xml:space="preserve">${xesc(part)}</w:t></w:r>`).join('')}</w:p>`;
  let body = '';
  if (text != null) body += String(text).replace(/\r\n?/g, '\n').split('\n').map((l) => para(l)).join('');
  for (const t of tables || []) {
    if (t.title) body += para(t.title, true);
    const width = t.rows.reduce((w, r) => Math.max(w, r.length), 0) || 1;
    body += `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((b) => `<w:${b} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`).join('')}</w:tblBorders></w:tblPr><w:tblGrid>${'<w:gridCol/>'.repeat(width)}</w:tblGrid>`;
    body += t.rows.map((r, i) => `<w:tr>${Array.from({ length: width }, (_, c) => `<w:tc><w:tcPr><w:tcW w:w="0" w:type="auto"/></w:tcPr>${para(r[c] ?? '', i === 0)}</w:tc>`).join('')}</w:tr>`).join('');
    body += '</w:tbl><w:p/>';
  }
  const files = [
    { name: '[Content_Types].xml', data: `${XMLDECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>` },
    { name: '_rels/.rels', data: `${XMLDECL}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>` },
    { name: 'word/document.xml', data: `${XMLDECL}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body || '<w:p/>'}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>` },
  ];
  return zip(files);
}

// ======================================================================= PDF text (best effort)
export async function readPdfText(u8) {
  if (td.decode(u8.subarray(0, 5)) !== '%PDF-') fail('This is not a PDF file.');
  let s = '';
  for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode.apply(null, u8.subarray(i, i + 32768));
  if (/\/Encrypt\s/.test(s)) fail('This PDF is password-protected or encrypted, so its text cannot be read here.');
  const out = [];
  const re = /<<((?:[^<>]|<<(?:[^<>]|<<[^<>]*>>)*>>|<[^<>]*>)*)>>\s*stream\r?\n/g;
  let m;
  while ((m = re.exec(s))) {
    const dict = m[1];
    const start = re.lastIndex;
    const lenM = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
    let end = lenM ? start + +lenM[1] : -1;
    if (end < 0 || s.slice(end, end + 30).indexOf('endstream') < 0) end = s.indexOf('endstream', start);
    if (end < 0) break;
    re.lastIndex = end;
    if (/\/Subtype\s*\/Image|\/Type\s*\/XObject|\/Length1|\/FontFile|\/Type\s*\/(XRef|ObjStm|Metadata)/.test(dict)) continue;
    let data = u8.subarray(start, end);
    const filters = (/\/Filter\s*(\[[^\]]*\]|\/\w+)/.exec(dict)?.[1] || '').match(/\/\w+/g) || [];
    try {
      for (const f of filters) {
        if (f === '/FlateDecode' || f === '/Fl') data = await inflateRaw(data.subarray(2));
        else throw new Error('skip');
      }
    } catch { continue; }
    const content = String.fromCharCode.apply(null, data.subarray(0, Math.min(data.length, 4e6)));
    if (!/\bBT\b/.test(content)) continue;
    out.push(contentText(content));
  }
  const text = out.join('\n\f\n').replace(/[ \t]+\n/g, '\n').trim();
  const visible = text.replace(/\s/g, '');
  const good = (visible.match(/[\p{L}\p{N}\p{P}\p{S}]/gu) || []).length;
  if (!visible.length) fail('This PDF has no readable text (it may be a scan or a picture).');
  if (good / visible.length < 0.85 || /[\x00-\x08\x0E-\x1F]/.test(visible.slice(0, 2000))) fail('This PDF stores its text in a way OneSpace cannot read (special fonts). Try “Original file”.');
  return text;
}
const WIN = { 128: '€', 130: '‚', 131: 'ƒ', 132: '„', 133: '…', 134: '†', 135: '‡', 136: 'ˆ', 137: '‰', 138: 'Š', 139: '‹', 140: 'Œ', 142: 'Ž', 145: '‘', 146: '’', 147: '“', 148: '”', 149: '•', 150: '–', 151: '—', 152: '˜', 153: '™', 154: 'š', 155: '›', 156: 'œ', 158: 'ž', 159: 'Ÿ' };
function contentText(c) {
  let out = '', i = 0, line = '';
  const n = c.length;
  const stack = [];
  const flush = () => { out += `${line}\n`; line = ''; };
  const decodeStr = (b) => {
    if (b.length >= 2 && b.charCodeAt(0) === 0xFE && b.charCodeAt(1) === 0xFF) { let s = ''; for (let k = 2; k + 1 < b.length; k += 2) s += String.fromCharCode((b.charCodeAt(k) << 8) | b.charCodeAt(k + 1)); return s; }
    let s = '';
    for (const ch of b) { const code = ch.charCodeAt(0); s += WIN[code] || ch; }
    return s;
  };
  while (i < n) {
    const ch = c[i];
    if (ch === '(') {
      let depth = 1, s = '';
      i++;
      while (i < n && depth) {
        const x = c[i];
        if (x === '\\') {
          const y = c[i + 1];
          const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
          if (y in map) { s += map[y]; i += 2; }
          else if (/[0-7]/.test(y)) { const o = /^[0-7]{1,3}/.exec(c.slice(i + 1, i + 4))[0]; s += String.fromCharCode(parseInt(o, 8)); i += 1 + o.length; }
          else if (y === '\r' || y === '\n') { i += c[i + 2] === '\n' && y === '\r' ? 3 : 2; }
          else { s += y || ''; i += 2; }
          continue;
        }
        if (x === '(') depth++;
        if (x === ')') { depth--; if (!depth) { i++; break; } }
        s += x; i++;
      }
      stack.push({ s: decodeStr(s) });
      continue;
    }
    if (ch === '<' && c[i + 1] !== '<') {
      const j = c.indexOf('>', i);
      const hx = c.slice(i + 1, j).replace(/\s/g, '');
      let b = '';
      for (let k = 0; k < hx.length; k += 2) b += String.fromCharCode(parseInt((hx.slice(k, k + 2) + '0').slice(0, 2), 16));
      stack.push({ s: decodeStr(b) });
      i = j + 1;
      continue;
    }
    if (ch === '[') { stack.push({ arr: true }); i++; continue; }
    if (ch === ']') {
      const parts = [];
      while (stack.length && !stack[stack.length - 1].arr) parts.unshift(stack.pop());
      stack.pop();
      stack.push({ tj: parts });
      i++;
      continue;
    }
    if (/\s/.test(ch)) { i++; continue; }
    const tok = /^[^\s()<>[\]{}/%]+|^\/[^\s()<>[\]{}/%]*|^%[^\n]*/.exec(c.slice(i, i + 200))?.[0] || ch;
    i += tok.length;
    if (tok[0] === '%' || tok[0] === '/') { stack.push({ name: tok }); continue; }
    const numv = Number(tok);
    if (!Number.isNaN(numv)) { stack.push({ n: numv }); continue; }
    switch (tok) {
      case 'Tj': { const a = stack.pop(); if (a?.s != null) line += a.s; break; }
      case "'": case '"': { const a = stack.pop(); flush(); if (a?.s != null) line += a.s; break; }
      case 'TJ': {
        const a = stack.pop();
        for (const p of a?.tj || []) { if (p.s != null) line += p.s; else if (p.n != null && p.n < -180 && !line.endsWith(' ')) line += ' '; }
        break;
      }
      case 'Td': case 'TD': { const ty = stack[stack.length - 1]?.n, tx = stack[stack.length - 2]?.n; if (ty && Math.abs(ty) > 0.5) flush(); else if (tx > 0 && line && !line.endsWith(' ')) line += '  '; break; }
      case 'T*': flush(); break;
      case 'Tm': { if (line) flush(); break; }
      case 'ET': break;
      default: break;
    }
    if (!['Tj', 'TJ'].includes(tok)) stack.length = 0;
    else stack.length = 0;
  }
  if (line) flush();
  return out.replace(/\n{3,}/g, '\n\n');
}

// ======================================================================= page layout (shared by PDF and images)
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
export const pdfMeasure = (s, size, bold, mono) => {
  if (mono) return s.length * 0.6 * size;
  let w = 0;
  for (const ch of s) { const c = ch.charCodeAt(0); w += c >= 32 && c <= 126 ? HELV[c - 32] : 556; }
  return (w * size / 1000) * (bold ? 1.08 : 1);
};
const SANS = '-apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif';
const MONO = 'ui-monospace, Menlo, Consolas, "Courier New", monospace';
const fontOf = (size, bold, mono) => `${bold ? 'bold ' : ''}${size}px ${mono ? MONO : SANS}`;
function canvasMeasure() {
  const ctx = document.createElement('canvas').getContext('2d');
  return (s, size, bold, mono) => { ctx.font = fontOf(size, bold, mono); return ctx.measureText(s).width; };
}
function fit(s, w, measure, size, bold, mono) {
  if (measure(s, size, bold, mono) <= w) return s;
  let lo = 0, hi = s.length;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (measure(`${s.slice(0, mid)}…`, size, bold, mono) <= w) lo = mid; else hi = mid - 1; }
  return lo ? `${s.slice(0, lo)}…` : '';
}
const oneLine = (v) => String(v ?? '').replace(/\s*[\r\n\t]+\s*/g, ' ');
const A4 = [595.28, 841.89];
const MAX_AREA = 16e6; // iPhone Safari refuses canvases bigger than ~16.7 million pixels
// tables: [{title, rows: string[][], numeric: boolean[][]}]
export function layoutTables(tables, measure, { single = false } = {}) {
  const pages = [];
  const M = 36;
  for (const t of tables) {
    const nCols = t.rows.reduce((w, r) => Math.max(w, r.length), 0);
    let size = 9;
    const titleH = t.title ? 22 : 0;
    if (!nCols) {
      pages.push({ w: A4[0], h: single ? 140 : A4[1], ops: [...(t.title ? [{ t: 'text', x: M, y: M + 12, s: t.title, size: 13, bold: true }] : []), { t: 'text', x: M, y: M + titleH + 20, s: '(empty)', size: 10, gray: 0.5 }] });
      continue;
    }
    let widths = Array.from({ length: nCols }, (_, c) => {
      let w = 0;
      for (let r = 0; r < Math.min(t.rows.length, 400); r++) w = Math.max(w, measure(oneLine(t.rows[r][c]), size, r === 0, false));
      return Math.min(220, Math.max(26, w + 10));
    });
    let total = widths.reduce((a, b) => a + b, 0);
    let W, H;
    if (single) {
      W = Math.min(total, 2400) + 2 * M;
      if (total > 2400) { const s = 2400 / total; widths = widths.map((w) => w * s); }
    } else {
      [W, H] = total > A4[0] - 2 * M ? [A4[1], A4[0]] : A4;
      if (total > W - 2 * M) { const s = Math.max(7 / 9, (W - 2 * M) / total); size *= s; widths = widths.map((w) => w * s); }
    }
    total = widths.reduce((a, b) => a + b, 0);
    const usable = W - 2 * M;
    const groups = [];
    for (let c = 0; c < nCols;) {
      let w = 0, e = c;
      while (e < nCols && (e === c || w + widths[e] <= usable + 0.01)) w += widths[e++];
      groups.push([c, e]);
      c = e;
    }
    const rh = size * 1.75, padX = size * 4 / 9;
    for (const [c0, c1] of groups) {
      const label = t.title ? (groups.length > 1 ? `${t.title}  (columns ${colName(c0)}–${colName(c1 - 1)})` : t.title) : '';
      let maxRows = t.rows.length;
      if (single) {
        const scale = 2;
        const capRows = Math.floor((MAX_AREA / (W * scale * scale) - (2 * M + titleH + 30) ) / rh);
        maxRows = Math.max(2, Math.min(t.rows.length, capRows, 3000));
        H = 2 * M + titleH + rh * maxRows + (maxRows < t.rows.length ? 24 : 0);
      }
      let page = null, y = 0;
      const newPage = (first) => {
        page = { w: W, h: H, ops: [] };
        pages.push(page);
        y = M;
        if (label && (first || !single)) { page.ops.push({ t: 'text', x: M, y: y + 12, s: label, size: 13, bold: true }); y += titleH; }
      };
      const drawRow = (r, header) => {
        let x = M;
        const row = t.rows[r] || [];
        if (header) page.ops.push({ t: 'rect', x: M, y, w: widths.slice(c0, c1).reduce((a, b) => a + b, 0), h: rh, gray: 0.92 });
        for (let c = c0; c < c1; c++) {
          const s = fit(oneLine(row[c]), widths[c] - padX * 2, measure, size, header, false);
          if (s) {
            const right = !header && t.numeric?.[r]?.[c];
            const tw = right ? measure(s, size, header, false) : 0;
            page.ops.push({ t: 'text', x: right ? x + widths[c] - padX - tw : x + padX, y: y + rh * 0.68, s, size, bold: header });
          }
          x += widths[c];
        }
        page.ops.push({ t: 'line', x1: M, y1: y + rh, x2: x, y2: y + rh, gray: 0.82 });
        y += rh;
      };
      newPage(true);
      const headerRow = t.rows.length > 1;
      for (let r = 0; r < maxRows; r++) {
        if (!single && y + rh > H - M - 14) { newPage(false); if (headerRow && r > 0) drawRow(0, true); }
        drawRow(r, headerRow && r === 0);
      }
      if (single && maxRows < t.rows.length) page.ops.push({ t: 'text', x: M, y: y + 16, s: `… ${t.rows.length - maxRows} more rows. Export as PDF or Excel to get everything.`, size: 9, gray: 0.45 });
    }
  }
  return pages;
}
export function layoutText(text, measure, { mono = false, single = false, title = '' } = {}) {
  const size = mono ? 9 : 10.5, lh = size * 1.5, M = 48;
  const [W, H0] = A4;
  const usable = W - 2 * M;
  const lines = [];
  for (const raw of String(text).replace(/\r\n?/g, '\n').replace(/\f/g, '\n').split('\n')) {
    const s = raw.replace(/\t/g, '    ');
    if (measure(s, size, false, mono) <= usable) { lines.push(s); continue; }
    let cur = '';
    for (const word of s.split(/(\s+)/)) {
      if (measure(cur + word, size, false, mono) <= usable) { cur += word; continue; }
      if (cur.trim()) lines.push(cur.replace(/\s+$/, ''));
      cur = word.replace(/^\s+/, '');
      while (measure(cur, size, false, mono) > usable) {
        let k = cur.length;
        while (k > 1 && measure(cur.slice(0, k), size, false, mono) > usable) k = Math.floor(k * 0.9);
        lines.push(cur.slice(0, k)); cur = cur.slice(k);
      }
    }
    lines.push(cur);
  }
  const pages = [];
  const perPage = Math.floor((H0 - 2 * M - (title ? 24 : 0)) / lh);
  if (single) {
    const cap = Math.min(lines.length, Math.floor((MAX_AREA / (W * 4) - 2 * M - 40) / lh));
    const H = 2 * M + (title ? 24 : 0) + lh * Math.max(cap, 1) + (cap < lines.length ? 24 : 0);
    const page = { w: W, h: H, ops: [] };
    let y = M;
    if (title) { page.ops.push({ t: 'text', x: M, y: y + 12, s: title, size: 13, bold: true }); y += 24; }
    for (let i = 0; i < cap; i++) { page.ops.push({ t: 'text', x: M, y: y + size, s: lines[i], size, mono }); y += lh; }
    if (cap < lines.length) page.ops.push({ t: 'text', x: M, y: y + 16, s: `… ${lines.length - cap} more lines. Export as PDF to get everything.`, size: 9, gray: 0.45 });
    return [page];
  }
  for (let i = 0; i < Math.max(lines.length, 1); i += perPage) {
    const page = { w: W, h: H0, ops: [] };
    let y = M;
    if (title && i === 0) { page.ops.push({ t: 'text', x: M, y: y + 12, s: title, size: 13, bold: true }); y += 24; }
    for (const l of lines.slice(i, i + perPage)) { if (l) page.ops.push({ t: 'text', x: M, y: y + size, s: l, size, mono }); y += lh; }
    pages.push(page);
  }
  return pages;
}

// ======================================================================= canvas rendering
function newCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  return c;
}
function paint(page, scale = 2) {
  const s = Math.min(scale, Math.sqrt(MAX_AREA / (page.w * page.h)));
  const c = newCanvas(page.w * s, page.h * s);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.scale(s, s);
  ctx.textBaseline = 'alphabetic';
  for (const o of page.ops) {
    if (o.t === 'rect') { ctx.fillStyle = gray(o.gray); ctx.fillRect(o.x, o.y, o.w, o.h); }
    else if (o.t === 'line') { ctx.strokeStyle = gray(o.gray ?? 0.75); ctx.lineWidth = 0.5; ctx.beginPath(); ctx.moveTo(o.x1, o.y1); ctx.lineTo(o.x2, o.y2); ctx.stroke(); }
    else if (o.t === 'text') { ctx.fillStyle = gray(o.gray ?? 0.1); ctx.font = fontOf(o.size, o.bold, o.mono); ctx.fillText(o.s, o.x, o.y); }
  }
  return c;
}
const gray = (g) => { const v = Math.round(g * 255); return `rgb(${v},${v},${v})`; };
function canvasBlob(c, type, q = 0.92) {
  return new Promise((res, rej) => c.toBlob((b) => {
    if (!b) return rej(new ConvertError('This image is too large for this browser to convert.'));
    if (b.type !== type) return rej(new ConvertError(`This browser cannot create ${type.split('/')[1].toUpperCase()} images. Try JPEG or PNG.`));
    res(b);
  }, type, q));
}
export async function loadImage(blob) {
  try { if (typeof createImageBitmap === 'function' && !/svg/.test(blob.type)) return await createImageBitmap(blob); } catch { /* fall back to <img> */ }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } catch {
    throw new ConvertError(/heic|heif/i.test(blob.type) ? 'This browser cannot read HEIC photos. Open it on the iPhone, or export from Photos as JPEG.' : 'This image could not be read (unsupported or damaged).');
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
async function imageCanvas(blob, { background = null } = {}) {
  const img = await loadImage(blob);
  let w = img.naturalWidth || img.width || 1024, h0 = img.naturalHeight || img.height || 1024;
  const s = Math.min(1, Math.sqrt(MAX_AREA / (w * h0)), 16384 / Math.max(w, h0));
  const c = newCanvas(w * s, h0 * s);
  const ctx = c.getContext('2d');
  if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, c.width, c.height); }
  ctx.drawImage(img, 0, 0, c.width, c.height);
  img.close?.();
  return { canvas: c, scaled: s < 1 };
}

// ======================================================================= PDF writer
const WIN_REV = Object.fromEntries(Object.entries(WIN).map(([k, v]) => [v, +k]));
export const winAnsiOK = (s) => { for (const ch of s) { const c = ch.codePointAt(0); if (!((c >= 32 && c <= 126) || (c >= 160 && c <= 255) || WIN_REV[ch] || c === 9 || c === 10 || c === 13)) return false; } return true; };
const pdfStr = (s) => {
  let o = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    const b = (c >= 32 && c <= 126) || (c >= 160 && c <= 255) ? c : WIN_REV[ch] || 63;
    o += b === 40 || b === 41 || b === 92 ? `\\${String.fromCharCode(b)}` : String.fromCharCode(b);
  }
  return o;
};
const f2 = (n) => (Math.round(n * 100) / 100).toString();
const latin1 = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };
async function zlib(u8) { return native.zlib ? pipe(u8, new CompressionStream('deflate')) : null; }
// pages: [{w, h, ops}] or [{w, h, jpeg: {bytes, w, h, x, y, dw, dh}}]
export async function buildPdf(pages, { title = 'OneSpace export' } = {}) {
  const objs = [];
  const add = (dict, stream) => { objs.push({ dict, stream }); return objs.length; };
  const catalog = add(''), pagesId = add('');
  const fonts = { F1: add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'), F2: add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>'), F3: add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>') };
  const kidsIds = [];
  for (const [pi, p] of pages.entries()) {
    let content = '';
    let xo = '';
    if (p.jpeg) {
      const im = add(`<< /Type /XObject /Subtype /Image /Width ${p.jpeg.w} /Height ${p.jpeg.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.bytes.length} >>`, p.jpeg.bytes);
      xo = `/XObject << /Im1 ${im} 0 R >>`;
      content = `q ${f2(p.jpeg.dw)} 0 0 ${f2(p.jpeg.dh)} ${f2(p.jpeg.x)} ${f2(p.h - p.jpeg.y - p.jpeg.dh)} cm /Im1 Do Q\n`;
    } else {
      for (const o of p.ops) {
        if (o.t === 'rect') content += `${f2(o.gray)} g ${f2(o.x)} ${f2(p.h - o.y - o.h)} ${f2(o.w)} ${f2(o.h)} re f\n`;
        else if (o.t === 'line') content += `${f2(o.gray ?? 0.75)} G 0.5 w ${f2(o.x1)} ${f2(p.h - o.y1)} m ${f2(o.x2)} ${f2(p.h - o.y2)} l S\n`;
        else if (o.t === 'text') content += `${f2(o.gray ?? 0.1)} g BT /${o.mono ? 'F3' : o.bold ? 'F2' : 'F1'} ${f2(o.size)} Tf ${f2(o.x)} ${f2(p.h - o.y)} Td (${pdfStr(o.s)}) Tj ET\n`;
      }
    }
    if (pages.length > 1) content += `0.55 g BT /F1 8 Tf ${f2(p.w / 2 - 14)} 18 Td (${pi + 1} / ${pages.length}) Tj ET\n`;
    let body = latin1(content);
    const z = body.length > 512 ? await zlib(body) : null;
    const cs = z ? add(`<< /Length ${z.length} /Filter /FlateDecode >>`, z) : add(`<< /Length ${body.length} >>`, body);
    kidsIds.push(add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${f2(p.w)} ${f2(p.h)}] /Resources << /Font << /F1 ${fonts.F1} 0 R /F2 ${fonts.F2} 0 R /F3 ${fonts.F3} 0 R >> ${xo} >> /Contents ${cs} 0 R >>`));
  }
  objs[catalog - 1].dict = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objs[pagesId - 1].dict = `<< /Type /Pages /Kids [${kidsIds.map((k) => `${k} 0 R`).join(' ')}] /Count ${kidsIds.length} >>`;
  const info = add(`<< /Producer (OneSpace) /Title (${pdfStr(title)}) >>`);
  const parts = [latin1('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n')];
  let off = parts[0].length;
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(off);
    const head = latin1(`${i + 1} 0 obj\n${o.dict}\n${o.stream ? 'stream\n' : ''}`);
    const tail = latin1(o.stream ? '\nendstream\nendobj\n' : 'endobj\n');
    parts.push(head); off += head.length;
    if (o.stream) { parts.push(o.stream); off += o.stream.length; }
    parts.push(tail); off += tail.length;
  });
  let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) xref += `${String(o).padStart(10, '0')} 00000 n \n`;
  xref += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${off}\n%%EOF\n`;
  parts.push(latin1(xref));
  return concat(parts);
}
// Vector PDF when every character fits the built-in PDF fonts; otherwise each page is drawn with
// the device's own fonts (any language, emoji) and embedded as a picture.
async function pagesToPdf(build, allText, title) {
  if (winAnsiOK(allText)) return buildPdf(build(pdfMeasure), { title });
  const pages = build(canvasMeasure());
  const out = [];
  for (const p of pages) {
    const c = paint(p, 2);
    const bytes = new Uint8Array(await (await canvasBlob(c, 'image/jpeg', 0.9)).arrayBuffer());
    out.push({ w: p.w, h: p.h, jpeg: { bytes, w: c.width, h: c.height, x: 0, y: 0, dw: p.w, dh: p.h } });
  }
  return buildPdf(out, { title: winAnsiOK(title) ? title : 'OneSpace export' });
}

// ======================================================================= sources -> neutral models
const SHEET_EXT = ['xlsx', 'xlsm', 'csv', 'tsv'];
const LEGACY_SHEET = ['xls', 'ods', 'numbers'];
const IMG_EXT = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic', 'heif', 'ico'];
const TEXT_EXT = ['txt', 'md', 'markdown', 'log', 'json', 'xml', 'yaml', 'yml', 'toml', 'ini', 'html', 'htm', 'css', 'js', 'mjs', 'ts', 'py', 'java', 'c', 'h', 'cpp', 'cs', 'rs', 'go', 'sh', 'ps1', 'bat', 'sql', 'rb', 'php', 'swift', 'kt', 'r', 'tex', 'rtf'];
const MONO_EXT = new Set(TEXT_EXT.filter((e) => !['txt', 'md', 'markdown', 'rtf'].includes(e)));
export const editable = (name) => ['xlsx', 'xlsm', 'csv', 'tsv'].includes(ext(name));
export const isLegacySheet = (name) => LEGACY_SHEET.includes(ext(name));

export async function openWorkbook(blob, name) {
  const e = ext(name);
  const u8 = new Uint8Array(await blob.arrayBuffer());
  if (e === 'csv' || e === 'tsv') return csvWorkbook(decodeText(u8));
  if (e === 'xlsx' || e === 'xlsm') return recalc(await readXlsx(u8));
  if (LEGACY_SHEET.includes(e)) fail(`.${e} files cannot be opened here. Save it as .xlsx in Excel first.`);
  return fail('This file is not a spreadsheet.');
}
export function decodeText(u8) {
  if (u8[0] === 0xFF && u8[1] === 0xFE) return new TextDecoder('utf-16le').decode(u8.subarray(2));
  if (u8[0] === 0xFE && u8[1] === 0xFF) return new TextDecoder('utf-16be').decode(u8.subarray(2));
  const s = new TextDecoder('utf-8', { fatal: false }).decode(u8);
  if ((s.match(/�/g) || []).length > Math.max(3, s.length / 200)) return new TextDecoder('windows-1252').decode(u8);
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}
const visibleSheets = (wb, only) => (only != null ? [wb.sheets[only]] : wb.sheets.filter((s) => !s.hidden).length ? wb.sheets.filter((s) => !s.hidden) : wb.sheets);
// A workbook as plain tables of shown text (for PDF, images, Word).
export function workbookTables(wb, only) {
  return visibleSheets(wb, only).map((sh) => {
    const { rows, cols } = sheetSize(sh);
    const out = [], numeric = [];
    for (let r = 0; r < rows; r++) {
      const line = [], nl = [];
      for (let c = 0; c < cols; c++) {
        const cell = sh.rows[r]?.[c];
        line.push(display(cell, wb.d1904));
        const v = cell && (cell.f != null ? cell.calc : cell.v);
        nl.push(typeof v === 'number' || (sh.csv && typeof v === 'string' && typeof typed(v) === 'number'));
      }
      out.push(line); numeric.push(nl);
    }
    return { title: wb.sheets.length > 1 || only != null ? sh.name : '', rows: out, numeric };
  });
}
// Text -> rows: tab-separated lines and Markdown tables become columns.
function textRows(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.filter((l) => !/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l)).map((l) => {
    if (l.includes('\t')) return l.split('\t');
    if (/^\s*\|.*\|\s*$/.test(l)) return l.trim().slice(1, -1).split('|').map((x) => x.trim());
    return [l];
  });
}
function jsonTables(text) {
  let data;
  try { data = JSON.parse(text); } catch { return null; }
  const cell = (v) => (v == null ? null : typeof v === 'object' ? JSON.stringify(v) : v);
  if (Array.isArray(data) && data.length && data.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
    const keys = [...new Set(data.flatMap((x) => Object.keys(x)))];
    return [{ name: 'Data', rows: [keys, ...data.map((x) => keys.map((k) => cell(x[k])))] }];
  }
  if (Array.isArray(data) && data.every(Array.isArray)) return [{ name: 'Data', rows: data.map((r) => r.map(cell)) }];
  if (Array.isArray(data)) return [{ name: 'Data', rows: [['value'], ...data.map((v) => [cell(v)])] }];
  if (data && typeof data === 'object') return [{ name: 'Data', rows: [['key', 'value'], ...Object.entries(data).map(([k, v]) => [k, cell(v)])] }];
  return [{ name: 'Data', rows: [[cell(data)]] }];
}
async function sourceText(blob, name) {
  const e = ext(name);
  const u8 = new Uint8Array(await blob.arrayBuffer());
  if (e === 'docx') { const blocks = await readDocx(u8); return blocks.map((b) => (b.p != null ? b.p : b.table.map((r) => r.join('\t')).join('\n'))).join('\n'); }
  if (e === 'pptx') { const slides = await readPptx(u8); return slides.map((s, i) => `Slide ${i + 1}\n${s.join('\n')}`).join('\n\n'); }
  if (e === 'pdf') return readPdfText(u8);
  if (e === 'rtf') return decodeText(u8).replace(/\\par[d]?/g, '\n').replace(/\{\\\*[^{}]*\}|\\[a-z]+-?\d* ?|[{}]/gi, '').trim();
  return decodeText(u8);
}

// ======================================================================= export
export const FORMATS = {
  xlsx: { label: 'Excel workbook', ext: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  pdf: { label: 'PDF document', ext: 'pdf', mime: 'application/pdf' },
  csv: { label: 'CSV (comma-separated)', ext: 'csv', mime: 'text/csv' },
  jpeg: { label: 'JPEG image', ext: 'jpg', mime: 'image/jpeg' },
  png: { label: 'PNG image', ext: 'png', mime: 'image/png' },
  webp: { label: 'WEBP image', ext: 'webp', mime: 'image/webp' },
  docx: { label: 'Word document', ext: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  txt: { label: 'Plain text', ext: 'txt', mime: 'text/plain' },
  json: { label: 'JSON data', ext: 'json', mime: 'application/json' },
};
export function exportFormats(name) {
  const e = ext(name);
  if (['xlsx', 'xlsm'].includes(e)) return ['xlsx', 'pdf', 'csv', 'jpeg', 'png', 'docx', 'json', 'txt'];
  if (e === 'csv' || e === 'tsv') return ['xlsx', 'pdf', 'csv', 'jpeg', 'png', 'docx', 'json', 'txt'];
  if (IMG_EXT.includes(e)) return ['jpeg', 'png', 'webp', 'pdf'];
  if (e === 'json') return ['xlsx', 'pdf', 'csv', 'docx', 'txt', 'jpeg', 'png'];
  if (TEXT_EXT.includes(e)) return ['pdf', 'xlsx', 'docx', 'txt', 'jpeg', 'png'];
  if (e === 'docx') return ['pdf', 'xlsx', 'txt', 'jpeg', 'png', 'docx'];
  if (e === 'pptx') return ['pdf', 'docx', 'txt', 'xlsx', 'jpeg', 'png'];
  if (e === 'pdf') return ['txt', 'docx', 'xlsx'];
  return [];
}
// Convert a file. wb: an already-open (possibly edited) workbook; sheet: only that sheet for one-sheet formats.
export async function convert(blob, name, fmt, { wb = null, sheet = null } = {}) {
  const F = FORMATS[fmt];
  if (!F) fail('Unknown export format.');
  const e = ext(name);
  const outName = `${baseName(name)}.${F.ext}`;
  const done = (data, note) => ({ blob: data instanceof Blob ? data : new Blob([data], { type: F.mime }), name: outName, note });
  const title = baseName(name);
  // Images
  if (IMG_EXT.includes(e)) {
    if (fmt === 'pdf') {
      const { canvas, scaled } = await imageCanvas(blob, { background: '#fff' });
      const bytes = new Uint8Array(await (await canvasBlob(canvas, 'image/jpeg', 0.92)).arrayBuffer());
      const land = canvas.width > canvas.height;
      const [W, H] = land ? [A4[1], A4[0]] : A4;
      const M = 24, s = Math.min((W - 2 * M) / canvas.width, (H - 2 * M) / canvas.height);
      const dw = canvas.width * s, dh = canvas.height * s;
      return done(await buildPdf([{ w: W, h: H, jpeg: { bytes, w: canvas.width, h: canvas.height, x: (W - dw) / 2, y: (H - dh) / 2, dw, dh } }], { title: winAnsiOK(title) ? title : 'Image' }), scaled ? 'The picture was scaled down to fit.' : '');
    }
    if (['jpeg', 'png', 'webp'].includes(fmt)) {
      const { canvas, scaled } = await imageCanvas(blob, { background: fmt === 'jpeg' ? '#fff' : null });
      return done(await canvasBlob(canvas, F.mime, 0.92), scaled ? 'The picture was scaled down to fit this device.' : '');
    }
    fail('Pictures can be exported as JPEG, PNG, WEBP or PDF.');
  }
  // Spreadsheets
  if (SHEET_EXT.includes(e) || wb) {
    wb = wb || await openWorkbook(blob, name);
    const one = sheet != null ? sheet : null;
    if (fmt === 'xlsx') {
      if (wb.type === 'xlsx' && blob && !wb.sheets.some((s) => s.dirty?.size)) return done(blob.slice(0, blob.size, F.mime));
      if (wb.type === 'xlsx') return done(await saveXlsx(wb, { keep: true }));
      return done(await writeXlsx(wb.sheets.map((s) => ({ name: 'Sheet1', rows: s.rows.map((r) => (r || []).map((c) => (!c ? null : c.f != null ? c : { v: typed(c.v) }))) }))));
    }
    const tables = workbookTables(wb, fmt === 'csv' || fmt === 'jpeg' || fmt === 'png' ? (one ?? 0) : one);
    const firstSheetNote = wb.sheets.length > 1 && ['csv', 'jpeg', 'png'].includes(fmt) ? `Only the sheet “${tables[0].title || wb.sheets[one ?? 0].name}” was exported (one sheet per file).` : '';
    if (fmt === 'csv') {
      if (wb.type === 'csv') return done(saveCsv(wb, { keep: true }));
      return done(toCsv(tables[0].rows, { bom: true }), firstSheetNote);
    }
    if (fmt === 'pdf') {
      const allText = tables.map((t) => t.title + t.rows.flat().join('')).join('');
      return done(await pagesToPdf((m) => layoutTables(tables, m), allText, title));
    }
    if (fmt === 'jpeg' || fmt === 'png') {
      const page = layoutTables(tables.slice(0, 1), canvasMeasure(), { single: true })[0];
      return done(await canvasBlob(paint(page, 2), F.mime), firstSheetNote);
    }
    if (fmt === 'docx') return done(await writeDocx({ tables: tables.map((t) => ({ title: t.title, rows: t.rows })) }));
    if (fmt === 'txt') return done(tables.map((t) => (t.title ? `${t.title}\n` : '') + t.rows.map((r) => r.join('\t')).join('\n')).join('\n\n'));
    if (fmt === 'json') {
      const obj = tables.map((t) => {
        const [head = [], ...rest] = t.rows;
        const keys = head.map((k, i) => k || colName(i));
        return { sheet: t.title || wb.sheets[0].name, rows: rest.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? '']))) };
      });
      return done(JSON.stringify(obj.length === 1 ? obj[0].rows : obj, null, 2));
    }
    fail('This format is not available for spreadsheets.');
  }
  // Documents and text
  if (TEXT_EXT.includes(e) || ['docx', 'pptx', 'pdf'].includes(e)) {
    if (fmt === 'docx' && e === 'docx') return done(blob.slice(0, blob.size, F.mime));
    if (fmt === 'pdf' && e === 'pdf') return done(blob.slice(0, blob.size, F.mime));
    const text = await sourceText(blob, name);
    const mono = MONO_EXT.has(e);
    const note = e === 'pdf' ? 'Text taken from a PDF is best effort: layout and pictures are not kept.' : '';
    if (fmt === 'txt') return done(text, note);
    if (fmt === 'pdf') return done(await pagesToPdf((m) => layoutText(text, m, { mono }), text, title), note);
    if (fmt === 'jpeg' || fmt === 'png') return done(await canvasBlob(paint(layoutText(text, canvasMeasure(), { mono, single: true })[0], 2), F.mime), note);
    if (fmt === 'xlsx' || fmt === 'csv') {
      let sheets;
      if (e === 'json') sheets = jsonTables(text);
      if (!sheets && e === 'docx') {
        const blocks = await readDocx(new Uint8Array(await blob.arrayBuffer()));
        const tbls = blocks.filter((b) => b.table);
        sheets = tbls.length ? tbls.map((b, i) => ({ name: `Table ${i + 1}`, rows: b.table })) : null;
      }
      if (!sheets && e === 'pdf') sheets = [{ name: 'Text', rows: text.split('\n').map((l) => l.split(/\t| {2,}/).map((x) => x.trim())) }];
      if (!sheets && e === 'pptx') { const slides = await readPptx(new Uint8Array(await blob.arrayBuffer())); sheets = [{ name: 'Slides', rows: [['Slide', 'Text'], ...slides.flatMap((s, i) => s.map((t) => [i + 1, t]))] }]; }
      if (!sheets) sheets = [{ name: 'Text', rows: textRows(text) }];
      sheets = sheets.map((s) => ({ ...s, rows: s.rows.map((r) => r.map(typed)) }));
      if (fmt === 'csv') return done(toCsv(sheets[0].rows.map((r) => r.map((v) => (v == null ? '' : String(v)))), { bom: true }), note);
      return done(await writeXlsx(sheets), note);
    }
    if (fmt === 'docx') return done(await writeDocx({ text }), note);
    fail('This format is not available for this file.');
  }
  return fail('This file type cannot be converted. Use “Original file”.');
}
