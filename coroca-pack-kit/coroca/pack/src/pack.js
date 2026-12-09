// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// ステージB: 構造パック (project.json → コンパクトなバイナリ → 汎用圧縮器へ)
//
// 入力は compactProject() 済み(IDが連番・辞書が走査順)のproject.jsonを想定する。
// ランダムなIDは汎用圧縮器にとって「ほぼ圧縮不能なノイズ」なので、まず構造から消すのが最も効く。
//
//   ・ブロックは辞書順(= 先行順DFS)に並んでいるので、IDも next / parent も「並び」から復元できる → 保存しない
//   ・ブロックの形(opcode + 入力名/種別 + フィールド名/種別)を「シェイプ表」にして、1ブロックはシェイプ番号1個 + 値だけ
//   ・文字列は文字列表で1回だけ保存。"10" のような整数文字列は文字列表に入れず数値で保存
//   ・変数参照 [名前, ID] は「ペア表」の番号1個
//   ・スプライトの既定値(x=0, volume=100 …)や md5ext(= assetId.dataFormat)は省略して復元
//   ・同種の配列(リストの中身など)は整数配列/文字列配列として密に保存
//
// 想定外の構造に出会ったターゲットは「汎用エンコード」に切り替える(情報は絶対に落とさない)。
// 再帰を使うのは浅い汎用値だけ。ブロック木は明示スタックで処理するので、10万段の一本鎖でも安全。

import { mintBlock } from './ids.js';

const VERSION = 1;
const MAX_INT = 2 ** 52;
const ENC = new TextEncoder();
const DEC = new TextDecoder();

class Unsupported extends Error {}
const corrupt = (what) => new Error('coroca-pack: corrupt data (' + what + ')');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function setKey(o, k, v) {
  if (k === '__proto__') Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  else o[k] = v;
}

// ------------------------------------------------------------------ bytes
const F64 = new Float64Array(1);
const F64DV = new DataView(F64.buffer);
const F64B = new Uint8Array(F64.buffer);

class Writer {
  constructor(cap = 1 << 16) {
    this.buf = new Uint8Array(cap);
    this.len = 0;
  }
  grow(n) {
    let cap = this.buf.length * 2;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  u8(b) {
    if (this.len + 1 > this.buf.length) this.grow(1);
    this.buf[this.len++] = b;
  }
  uvar(n) {
    if (this.len + 8 > this.buf.length) this.grow(8);
    const b = this.buf;
    let l = this.len;
    while (n >= 128) {
      b[l++] = (n % 128) | 128;
      n = Math.floor(n / 128);
    }
    b[l++] = n;
    this.len = l;
  }
  svar(n) {
    this.uvar(n >= 0 ? n * 2 : -n * 2 - 1);
  }
  f64(x) {
    if (this.len + 8 > this.buf.length) this.grow(8);
    F64DV.setFloat64(0, x, true);
    this.buf.set(F64B, this.len);
    this.len += 8;
  }
  bytes(u8) {
    if (this.len + u8.length > this.buf.length) this.grow(u8.length);
    this.buf.set(u8, this.len);
    this.len += u8.length;
  }
  result() {
    return this.buf.subarray(0, this.len);
  }
}

class Reader {
  constructor(b, p = 0) {
    this.b = b;
    this.p = p;
  }
  remaining() {
    return this.b.length - this.p;
  }
  u8() {
    if (this.p >= this.b.length) throw new RangeError('coroca-pack: unexpected end of data');
    return this.b[this.p++];
  }
  uvar() {
    let r = 0;
    let m = 1;
    let c;
    do {
      if (this.p >= this.b.length) throw new RangeError('coroca-pack: unexpected end of data');
      c = this.b[this.p++];
      r += (c & 127) * m;
      m *= 128;
    } while (c & 128);
    return r;
  }
  svar() {
    const z = this.uvar();
    return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
  }
  f64() {
    const b = this.bytes(8);
    for (let i = 0; i < 8; i++) F64B[i] = b[i];
    return F64DV.getFloat64(0, true);
  }
  bytes(n) {
    if (n < 0 || this.p + n > this.b.length) throw new RangeError('coroca-pack: unexpected end of data');
    const s = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return s;
  }
}

const SCRATCH = new Uint8Array(4096 * 3);
function writeStr(w, s) {
  if (s.length <= 4096) {
    const { written } = ENC.encodeInto(s, SCRATCH);
    w.uvar(written);
    w.bytes(SCRATCH.subarray(0, written));
  } else {
    const e = ENC.encode(s);
    w.uvar(e.length);
    w.bytes(e);
  }
}
const readStr = (r) => DEC.decode(r.bytes(r.uvar()));

const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const MD5_RE = /^[0-9a-f]{32}$/;
function writeHex(w, h) {
  for (let i = 0; i < 32; i += 2) w.u8(parseInt(h.substr(i, 2), 16));
}
function readHex(r) {
  const b = r.bytes(16);
  let s = '';
  for (let i = 0; i < 16; i++) s += HEX[b[i]];
  return s;
}

// ------------------------------------------------------------------ contexts
class EncCtx {
  constructor() {
    this.strMap = new Map();
    this.strs = [];
    this.pairMap = new Map();
    this.pairs = []; // [a0, b0, a1, b1, ...] (文字列表の番号)
    this.shapeMap = new Map();
    this.shapes = [];
  }
  str(s) {
    let i = this.strMap.get(s);
    if (i === undefined) {
      i = this.strs.length;
      this.strs.push(s);
      this.strMap.set(s, i);
    }
    return i;
  }
  pair(a, b) {
    const ia = this.str(a);
    const ib = this.str(b);
    const k = ia + ',' + ib;
    let i = this.pairMap.get(k);
    if (i === undefined) {
      i = this.pairs.length / 2;
      this.pairs.push(ia, ib);
      this.pairMap.set(k, i);
    }
    return i;
  }
}

// ------------------------------------------------------------------ generic values
const T_NULL = 0;
const T_FALSE = 1;
const T_TRUE = 2;
const T_INT = 3;
const T_F64 = 4;
const T_STR = 5;
const T_ARR = 6;
const T_OBJ = 7;
const T_ISTR = 8; // 正規形の整数文字列 ("10", "-5")
const T_EMPTY = 9; // 空文字列
const T_IARR = 10; // 整数だけの配列
const T_SARR = 11; // 文字列だけの配列 (整数文字列を含まない)
const T_ISARR = 12; // 整数文字列だけの配列
const T_DEFAULT = 14;
const T_ABSENT = 15;
const T_TARGETS = 20;

function isIntString(s) {
  const n = s.length;
  if (n === 0 || n > 15) return false;
  let i = 0;
  if (s.charCodeAt(0) === 45) {
    if (n === 1) return false;
    i = 1;
  }
  const f = s.charCodeAt(i);
  if (f === 48) return n === 1; // "0" のみ ("-0" や "01" は不可)
  if (f < 49 || f > 57) return false;
  for (let j = i + 1; j < n; j++) {
    const c = s.charCodeAt(j);
    if (c < 48 || c > 57) return false;
  }
  return true;
}
const isSafeInt = (x) => typeof x === 'number' && Number.isInteger(x) && x >= -MAX_INT && x <= MAX_INT;

function writeString(w, s, cx) {
  if (s.length === 0) w.u8(T_EMPTY);
  else if (isIntString(s)) {
    w.u8(T_ISTR);
    w.svar(+s);
  } else {
    w.u8(T_STR);
    w.uvar(cx.str(s));
  }
}

function writeArray(w, a, cx) {
  const n = a.length;
  if (n >= 4) {
    let kind = -1; // 1: 整数のみ, 2: 文字列のみ, 0: 混在
    let allI = true;
    let anyI = false;
    for (let i = 0; i < n; i++) {
      const x = a[i];
      let k;
      if (isSafeInt(x)) k = 1;
      else if (typeof x === 'string') {
        k = 2;
        if (isIntString(x)) anyI = true;
        else allI = false;
      } else k = 0;
      if (kind === -1) kind = k;
      else if (kind !== k) kind = 0;
      if (kind === 0) break;
    }
    if (kind === 1) {
      w.u8(T_IARR);
      w.uvar(n);
      for (let i = 0; i < n; i++) w.svar(a[i]);
      return;
    }
    if (kind === 2 && allI) {
      w.u8(T_ISARR);
      w.uvar(n);
      for (let i = 0; i < n; i++) w.svar(+a[i]);
      return;
    }
    if (kind === 2 && !anyI) {
      w.u8(T_SARR);
      w.uvar(n);
      for (let i = 0; i < n; i++) w.uvar(cx.str(a[i]));
      return;
    }
  }
  w.u8(T_ARR);
  w.uvar(n);
  for (let i = 0; i < n; i++) writeValue(w, a[i], cx);
}

function writeObject(w, o, cx) {
  const keys = Object.keys(o);
  let n = 0;
  for (const k of keys) if (o[k] !== undefined) n++;
  w.u8(T_OBJ);
  w.uvar(n);
  for (const k of keys) {
    const v = o[k];
    if (v === undefined) continue;
    w.uvar(cx.str(k));
    writeValue(w, v, cx);
  }
}

function writeValue(w, v, cx) {
  switch (typeof v) {
    case 'string':
      writeString(w, v, cx);
      return;
    case 'number':
      if (isSafeInt(v)) {
        w.u8(T_INT);
        w.svar(v);
      } else {
        w.u8(T_F64);
        w.f64(v);
      }
      return;
    case 'boolean':
      w.u8(v ? T_TRUE : T_FALSE);
      return;
    case 'undefined':
      w.u8(T_NULL);
      return;
    case 'object':
      if (v === null) w.u8(T_NULL);
      else if (Array.isArray(v)) writeArray(w, v, cx);
      else writeObject(w, v, cx);
      return;
    default:
      throw new Unsupported('value type ' + typeof v);
  }
}

function getStr(cx, i) {
  const s = cx.strs[i];
  if (s === undefined) throw corrupt('string index');
  return s;
}

function readTagged(r, cx, t) {
  switch (t) {
    case T_NULL:
      return null;
    case T_FALSE:
      return false;
    case T_TRUE:
      return true;
    case T_INT:
      return r.svar();
    case T_F64:
      return r.f64();
    case T_STR:
      return getStr(cx, r.uvar());
    case T_EMPTY:
      return '';
    case T_ISTR:
      return String(r.svar());
    case T_ARR: {
      const n = r.uvar();
      if (n > r.remaining()) throw corrupt('array length');
      const a = new Array(n);
      for (let i = 0; i < n; i++) a[i] = readValue(r, cx);
      return a;
    }
    case T_OBJ: {
      const n = r.uvar();
      if (n > r.remaining()) throw corrupt('object size');
      const o = {};
      for (let i = 0; i < n; i++) {
        const k = getStr(cx, r.uvar());
        setKey(o, k, readValue(r, cx));
      }
      return o;
    }
    case T_IARR:
    case T_ISARR:
    case T_SARR: {
      const n = r.uvar();
      if (n > r.remaining()) throw corrupt('array length');
      const a = new Array(n);
      if (t === T_IARR) for (let i = 0; i < n; i++) a[i] = r.svar();
      else if (t === T_ISARR) for (let i = 0; i < n; i++) a[i] = String(r.svar());
      else for (let i = 0; i < n; i++) a[i] = getStr(cx, r.uvar());
      return a;
    }
    default:
      throw corrupt('tag ' + t);
  }
}
const readValue = (r, cx) => readTagged(r, cx, r.u8());

// ------------------------------------------------------------------ blocks (structured)
//
// ブロックレコード: shapeId(uvar) flags(u8) [x y] [parent] 入力の値… フィールドの値… [mutation] [comment] [extras]
//   shapeId 0 = 辞書内のプリミティブ配列 ([12, name, id, x, y] など) をそのまま保存
//   flags: 1 shadow / 2 topLevel / 4 next有り / 8 mutation / 16 comment / 32 parent上書き / 64 extras / 128 x,y有り
//
// 子ブロックはストリーム上で「次に来るレコード」として暗黙に表現する。
// 保留スロットを積むスタックで親子関係を復元する(エンコーダも同じ手順をシミュレートして整合性を検証)。

function slotKind(v) {
  if (v === null) return 0; // 空
  if (typeof v === 'string') return 1; // 子ブロック (ストリームの次レコード)
  if (Array.isArray(v)) {
    const t = v[0];
    if (v.length === 2 && typeof t === 'number' && Number.isInteger(t) && t >= 4 && t <= 10) return 2 | (t << 3); // [型, 値]
    if (v.length === 3 && (t === 11 || t === 12 || t === 13) && typeof v[1] === 'string' && typeof v[2] === 'string')
      return 3 | (t << 3); // [11|12|13, 名前, ID]
  }
  return 4; // 汎用
}
function inputCode(a) {
  if (!Array.isArray(a)) return 0;
  const s = a[0];
  if ((s !== 1 && s !== 2 && s !== 3) || a.length !== (s === 3 ? 3 : 2)) return 0;
  const x = slotKind(a[1]);
  return s === 3 ? s | (x << 2) | (slotKind(a[2]) << 9) : s | (x << 2);
}
function fieldCode(f) {
  if (!Array.isArray(f)) return 3;
  if (f.length === 1) return 0; // [値]
  if (f.length === 2) {
    if (f[1] === null) return 1; // [値, null]
    if (typeof f[0] === 'string' && typeof f[1] === 'string') return 2; // [名前, ID]
  }
  return 3;
}

function writeSlot(bw, v, code, cx, kids) {
  switch (code & 7) {
    case 0:
      return;
    case 1:
      kids.push(v);
      return;
    case 2:
      writeValue(bw, v[1], cx);
      return;
    case 3:
      bw.uvar(cx.pair(v[1], v[2]));
      return;
    default:
      writeValue(bw, v, cx);
  }
}

function encodeBlocks(bw, blocks, base, cx) {
  const keys = Object.keys(blocks);
  const n = keys.length;
  bw.uvar(n);
  const stIds = [];
  const stParents = [];
  const kids = [];
  const icodes = [];
  const fcodes = [];

  for (let i = 0; i < n; i++) {
    const id = keys[i];
    if (id !== mintBlock(base + i)) throw new Unsupported('non-canonical block id');
    let expectParent = null;
    if (stIds.length) {
      const claimed = stIds.pop();
      expectParent = stParents.pop();
      if (claimed !== id) throw new Unsupported('block order');
    }
    const b = blocks[id];
    if (Array.isArray(b)) {
      bw.uvar(0);
      writeValue(bw, b, cx);
      continue;
    }
    if (!isObj(b)) throw new Unsupported('block type');
    const { opcode, next, parent, inputs, fields, shadow, topLevel } = b;
    if (typeof opcode !== 'string' || typeof shadow !== 'boolean' || typeof topLevel !== 'boolean')
      throw new Unsupported('block header');
    if ((next !== null && typeof next !== 'string') || (parent !== null && typeof parent !== 'string'))
      throw new Unsupported('next/parent type');

    let extras = null;
    let hasMut = false;
    let hasCom = false;
    for (const k in b) {
      switch (k) {
        case 'opcode':
        case 'next':
        case 'parent':
        case 'inputs':
        case 'fields':
        case 'shadow':
        case 'topLevel':
        case 'x':
        case 'y':
          break;
        case 'mutation':
          hasMut = true;
          break;
        case 'comment':
          hasCom = true;
          break;
        default:
          if (extras === null) extras = {};
          extras[k] = b[k];
      }
    }
    const hasXY = 'x' in b;
    if (hasXY !== 'y' in b) throw new Unsupported('x/y');

    // シェイプ署名
    let sig = opcode + '\u0000';
    let ni = -1;
    if (inputs === undefined) sig += '-';
    else if (isObj(inputs)) {
      ni = 0;
      for (const name in inputs) {
        const c = inputCode(inputs[name]);
        icodes[ni++] = c;
        sig += name + '\u0002' + c + '\u0001';
      }
    } else throw new Unsupported('inputs type');
    sig += '\u0000';
    let nf = -1;
    if (fields === undefined) sig += '-';
    else if (isObj(fields)) {
      nf = 0;
      for (const name in fields) {
        const c = fieldCode(fields[name]);
        fcodes[nf++] = c;
        sig += name + '\u0002' + c + '\u0001';
      }
    } else throw new Unsupported('fields type');

    let sid = cx.shapeMap.get(sig);
    if (sid === undefined) {
      const sh = { op: cx.str(opcode), inputs: null, fields: null };
      if (ni >= 0) {
        sh.inputs = [];
        let j = 0;
        for (const name in inputs) sh.inputs.push({ name: cx.str(name), code: icodes[j++] });
      }
      if (nf >= 0) {
        sh.fields = [];
        let j = 0;
        for (const name in fields) sh.fields.push({ name: cx.str(name), code: fcodes[j++] });
      }
      cx.shapes.push(sh);
      sid = cx.shapes.length;
      cx.shapeMap.set(sig, sid);
    }

    let flags = 0;
    if (shadow) flags |= 1;
    if (topLevel) flags |= 2;
    if (next !== null) flags |= 4;
    if (hasMut) flags |= 8;
    if (hasCom) flags |= 16;
    if (parent !== expectParent) flags |= 32;
    if (extras !== null) flags |= 64;
    if (hasXY) flags |= 128;

    bw.uvar(sid);
    bw.u8(flags);
    if (hasXY) {
      writeValue(bw, b.x, cx);
      writeValue(bw, b.y, cx);
    }
    if (flags & 32) writeValue(bw, parent, cx);

    kids.length = 0;
    if (ni > 0) {
      let j = 0;
      for (const name in inputs) {
        const a = inputs[name];
        const code = icodes[j++];
        const state = code & 3;
        if (state === 0) {
          writeValue(bw, a, cx);
          continue;
        }
        writeSlot(bw, a[1], (code >> 2) & 127, cx, kids);
        if (state === 3) writeSlot(bw, a[2], (code >> 9) & 127, cx, kids);
      }
    }
    if (nf > 0) {
      let j = 0;
      for (const name in fields) {
        const f = fields[name];
        switch (fcodes[j++]) {
          case 0:
          case 1:
            writeValue(bw, f[0], cx);
            break;
          case 2:
            bw.uvar(cx.pair(f[0], f[1]));
            break;
          default:
            writeValue(bw, f, cx);
        }
      }
    }
    if (hasMut) writeValue(bw, b.mutation, cx);
    if (hasCom) writeValue(bw, b.comment, cx);
    if (extras !== null) writeValue(bw, extras, cx);
    if (next !== null) kids.push(next);
    for (let k = kids.length - 1; k >= 0; k--) {
      stIds.push(kids[k]);
      stParents.push(id);
    }
  }
  if (stIds.length) throw new Unsupported('unclaimed child blocks');
}

function readSlot(r, code, arr, pos, cx, kOwner, kIdx) {
  switch (code & 7) {
    case 0:
      arr[pos] = null;
      return;
    case 1:
      kOwner.push(arr);
      kIdx.push(pos);
      return;
    case 2:
      arr[pos] = [code >> 3, readValue(r, cx)];
      return;
    case 3: {
      const i = r.uvar();
      const a = cx.pairA[i];
      if (a === undefined) throw corrupt('pair index');
      arr[pos] = [code >> 3, a, cx.pairB[i]];
      return;
    }
    default:
      arr[pos] = readValue(r, cx);
  }
}

function decodeBlocks(r, st, cx) {
  const n = r.uvar();
  if (n > r.remaining()) throw corrupt('block count');
  const base = st.blockBase;
  st.blockBase += n;
  const blocks = {};
  const strs = cx.strs;
  const stOwner = [];
  const stIdx = [];
  const stPid = [];
  const kOwner = [];
  const kIdx = [];

  for (let i = 0; i < n; i++) {
    const id = mintBlock(base + i);
    let parentId = null;
    if (stOwner.length) {
      const owner = stOwner.pop();
      const oi = stIdx.pop();
      parentId = stPid.pop();
      if (oi < 0) owner.next = id;
      else owner[oi] = id;
    }
    const sid = r.uvar();
    if (sid === 0) {
      blocks[id] = readValue(r, cx);
      continue;
    }
    const sh = cx.shapes[sid - 1];
    if (sh === undefined) throw corrupt('shape id');
    const flags = r.u8();
    const b = { opcode: strs[sh.op], next: null, parent: parentId };
    if (sh.inputs !== null) b.inputs = {};
    if (sh.fields !== null) b.fields = {};
    b.shadow = (flags & 1) !== 0;
    b.topLevel = (flags & 2) !== 0;
    if (flags & 128) {
      b.x = readValue(r, cx);
      b.y = readValue(r, cx);
    }
    if (flags & 32) b.parent = readValue(r, cx);

    kOwner.length = 0;
    kIdx.length = 0;
    if (sh.inputs !== null) {
      const inputs = b.inputs;
      for (const d of sh.inputs) {
        const state = d.code & 3;
        const name = strs[d.name];
        if (state === 0) {
          setKey(inputs, name, readValue(r, cx));
          continue;
        }
        const arr = state === 3 ? [3, null, null] : [state, null];
        readSlot(r, (d.code >> 2) & 127, arr, 1, cx, kOwner, kIdx);
        if (state === 3) readSlot(r, (d.code >> 9) & 127, arr, 2, cx, kOwner, kIdx);
        setKey(inputs, name, arr);
      }
    }
    if (sh.fields !== null) {
      const fields = b.fields;
      for (const d of sh.fields) {
        const name = strs[d.name];
        switch (d.code) {
          case 0:
            setKey(fields, name, [readValue(r, cx)]);
            break;
          case 1:
            setKey(fields, name, [readValue(r, cx), null]);
            break;
          case 2: {
            const k = r.uvar();
            const a = cx.pairA[k];
            if (a === undefined) throw corrupt('pair index');
            setKey(fields, name, [a, cx.pairB[k]]);
            break;
          }
          default:
            setKey(fields, name, readValue(r, cx));
        }
      }
    }
    if (flags & 8) b.mutation = readValue(r, cx);
    if (flags & 16) b.comment = readValue(r, cx);
    if (flags & 64) {
      const ex = readValue(r, cx);
      for (const k of Object.keys(ex)) setKey(b, k, ex[k]);
    }
    if (flags & 4) {
      kOwner.push(b);
      kIdx.push(-1);
    }
    for (let k = kOwner.length - 1; k >= 0; k--) {
      stOwner.push(kOwner[k]);
      stIdx.push(kIdx[k]);
      stPid.push(id);
    }
    blocks[id] = b;
  }
  if (stOwner.length) throw corrupt('unfinished block tree');
  return blocks;
}

// ------------------------------------------------------------------ targets
const EMPTY = Symbol('empty');
const PROPS = [
  ['currentCostume', 0],
  ['volume', 100],
  ['tempo', 60],
  ['videoTransparency', 50],
  ['videoState', 'on'],
  ['textToSpeechLanguage', null],
  ['visible', true],
  ['x', 0],
  ['y', 0],
  ['size', 100],
  ['direction', 90],
  ['draggable', false],
  ['rotationStyle', 'all around'],
  ['variables', EMPTY],
  ['lists', EMPTY],
  ['broadcasts', EMPTY],
  ['comments', EMPTY],
];
const SPECIAL = new Set(['blocks', 'costumes', 'sounds', ...PROPS.map((p) => p[0])]);

function isDefault(v, def) {
  if (def === EMPTY) {
    if (!isObj(v)) return false;
    for (const k in v) return false; // eslint-disable-line no-unused-vars
    return true;
  }
  return v === def;
}

function writeAsset(w, a, cx) {
  if (!isObj(a)) {
    w.u8(0x80);
    writeValue(w, a, cx);
    return;
  }
  const id = a.assetId;
  let flags = 0;
  if (id === undefined) flags |= 4;
  else if (typeof id === 'string' && MD5_RE.test(id)) flags |= 2;
  if (typeof id === 'string' && typeof a.dataFormat === 'string' && a.md5ext === id + '.' + a.dataFormat) flags |= 1;
  w.u8(flags);
  if (flags & 2) writeHex(w, id);
  else if (!(flags & 4)) writeValue(w, id, cx);
  const rest = {};
  for (const k of Object.keys(a)) {
    if (k === 'assetId') continue;
    if (flags & 1 && k === 'md5ext') continue;
    rest[k] = a[k];
  }
  writeValue(w, rest, cx);
}
function readAsset(r, cx) {
  const flags = r.u8();
  if (flags === 0x80) return readValue(r, cx);
  const a = {};
  if (flags & 2) a.assetId = readHex(r);
  else if (!(flags & 4)) a.assetId = readValue(r, cx);
  const rest = readValue(r, cx);
  for (const k of Object.keys(rest)) setKey(a, k, rest[k]);
  if (flags & 1) a.md5ext = a.assetId + '.' + a.dataFormat;
  return a;
}
function writeAssets(w, arr, cx) {
  if (arr === undefined) w.u8(0);
  else if (Array.isArray(arr)) {
    w.u8(1);
    w.uvar(arr.length);
    for (const a of arr) writeAsset(w, a, cx);
  } else {
    w.u8(2);
    writeValue(w, arr, cx);
  }
}
function readAssets(r, cx) {
  const k = r.u8();
  if (k === 0) return undefined;
  if (k === 2) return readValue(r, cx);
  const n = r.uvar();
  if (n > r.remaining()) throw corrupt('asset count');
  const arr = new Array(n);
  for (let i = 0; i < n; i++) arr[i] = readAsset(r, cx);
  return arr;
}

function writeTarget(w, t, cx, st, structured, ti) {
  const blocks = t.blocks;
  if (isObj(blocks)) {
    let done = false;
    if (structured) {
      const bw = new Writer(1 << 16);
      try {
        encodeBlocks(bw, blocks, st.blockBase, cx);
        w.u8(0);
        w.bytes(bw.result());
        done = true;
      } catch (e) {
        if (!(e instanceof Unsupported)) throw e;
        st.fallbacks.push({ target: ti, reason: e.message });
      }
    }
    if (!done) {
      w.u8(1);
      writeValue(w, blocks, cx);
    }
    st.blockBase += Object.keys(blocks).length;
  } else if (blocks === undefined) {
    w.u8(2);
  } else {
    w.u8(3);
    writeValue(w, blocks, cx);
  }
  for (const [key, def] of PROPS) {
    const v = t[key];
    if (v === undefined) w.u8(T_ABSENT);
    else if (isDefault(v, def)) w.u8(T_DEFAULT);
    else writeValue(w, v, cx);
  }
  writeAssets(w, t.costumes, cx);
  writeAssets(w, t.sounds, cx);
  const extras = {};
  for (const k of Object.keys(t)) if (!SPECIAL.has(k)) extras[k] = t[k];
  writeValue(w, extras, cx);
}

function readTarget(r, cx, st) {
  const t = {};
  const mode = r.u8();
  let blocks;
  if (mode === 0) blocks = decodeBlocks(r, st, cx);
  else if (mode === 1) {
    blocks = readValue(r, cx);
    if (isObj(blocks)) st.blockBase += Object.keys(blocks).length;
  } else if (mode === 3) blocks = readValue(r, cx);
  else if (mode !== 2) throw corrupt('blocks mode');
  const props = [];
  for (const [key, def] of PROPS) {
    const tag = r.u8();
    if (tag === T_ABSENT) continue;
    props.push(key, tag === T_DEFAULT ? (def === EMPTY ? {} : def) : readTagged(r, cx, tag));
  }
  const costumes = readAssets(r, cx);
  const sounds = readAssets(r, cx);
  const extras = readValue(r, cx);
  for (const k of Object.keys(extras)) setKey(t, k, extras[k]);
  for (let i = 0; i < props.length; i += 2) t[props[i]] = props[i + 1];
  if (mode !== 2) t.blocks = blocks;
  if (costumes !== undefined) t.costumes = costumes;
  if (sounds !== undefined) t.sounds = sounds;
  return t;
}

// ------------------------------------------------------------------ public
/**
 * project.json オブジェクトをバイナリへ。
 * @param {object} project   通常は compactProject() 済みのもの
 * @param {{structured?: boolean}} [opts]  structured=false: ブロックも汎用エンコード(安全モード)
 * @returns {{bytes: Uint8Array, info: object}}
 */
export function encodePack(project, opts = {}) {
  const structured = opts.structured !== false;
  const cx = new EncCtx();
  const w = new Writer(1 << 20);
  const st = { blockBase: 0, fallbacks: [] };
  const keys = Object.keys(project);
  w.uvar(keys.length);
  for (const k of keys) {
    w.uvar(cx.str(k));
    const v = project[k];
    if (k === 'targets' && Array.isArray(v)) {
      w.u8(T_TARGETS);
      w.uvar(v.length);
      for (let ti = 0; ti < v.length; ti++) {
        const t = v[ti];
        if (isObj(t)) {
          w.u8(1);
          writeTarget(w, t, cx, st, structured, ti);
        } else {
          w.u8(0);
          writeValue(w, t, cx);
        }
      }
    } else {
      writeValue(w, v, cx);
    }
  }

  const hw = new Writer(1 << 16);
  hw.u8(VERSION);
  hw.uvar(cx.strs.length);
  for (const s of cx.strs) writeStr(hw, s);
  hw.uvar(cx.pairs.length / 2);
  for (const x of cx.pairs) hw.uvar(x);
  hw.uvar(cx.shapes.length);
  for (const s of cx.shapes) {
    hw.uvar(s.op);
    hw.uvar(s.inputs === null ? 0 : s.inputs.length + 1);
    if (s.inputs) for (const d of s.inputs) (hw.uvar(d.name), hw.uvar(d.code));
    hw.uvar(s.fields === null ? 0 : s.fields.length + 1);
    if (s.fields) for (const d of s.fields) (hw.uvar(d.name), hw.uvar(d.code));
  }
  const head = hw.result();
  const body = w.result();
  const bytes = new Uint8Array(head.length + body.length);
  bytes.set(head, 0);
  bytes.set(body, head.length);
  return {
    bytes,
    info: {
      fallbacks: st.fallbacks,
      strings: cx.strs.length,
      pairs: cx.pairs.length / 2,
      shapes: cx.shapes.length,
      tableBytes: head.length,
      bodyBytes: body.length,
    },
  };
}

/** encodePack() の逆変換。 */
export function decodePack(bytes) {
  const r = new Reader(bytes);
  const ver = r.u8();
  if (ver !== VERSION) throw new Error('coroca-pack: unsupported pack version ' + ver);
  const ns = r.uvar();
  if (ns > r.remaining()) throw corrupt('string count');
  const strs = new Array(ns);
  for (let i = 0; i < ns; i++) strs[i] = readStr(r);
  const np = r.uvar();
  if (np > r.remaining()) throw corrupt('pair count');
  const pairA = new Array(np);
  const pairB = new Array(np);
  for (let i = 0; i < np; i++) {
    const a = strs[r.uvar()];
    const b = strs[r.uvar()];
    if (a === undefined || b === undefined) throw corrupt('pair string');
    pairA[i] = a;
    pairB[i] = b;
  }
  const nsh = r.uvar();
  if (nsh > r.remaining()) throw corrupt('shape count');
  const shapes = new Array(nsh);
  for (let i = 0; i < nsh; i++) {
    const op = r.uvar();
    if (strs[op] === undefined) throw corrupt('shape opcode');
    const readList = () => {
      const c = r.uvar();
      if (c === 0) return null;
      if (c - 1 > r.remaining()) throw corrupt('shape size');
      const list = new Array(c - 1);
      for (let j = 0; j < c - 1; j++) {
        const name = r.uvar();
        if (strs[name] === undefined) throw corrupt('shape name');
        list[j] = { name, code: r.uvar() };
      }
      return list;
    };
    const inputs = readList();
    const fields = readList();
    shapes[i] = { op, inputs, fields };
  }
  const cx = { strs, pairA, pairB, shapes };
  const st = { blockBase: 0 };
  const nk = r.uvar();
  if (nk > r.remaining()) throw corrupt('key count');
  const project = {};
  for (let i = 0; i < nk; i++) {
    const key = getStr(cx, r.uvar());
    const tag = r.u8();
    if (tag === T_TARGETS) {
      const n = r.uvar();
      if (n > r.remaining()) throw corrupt('target count');
      const arr = new Array(n);
      for (let j = 0; j < n; j++) arr[j] = r.u8() === 1 ? readTarget(r, cx, st) : readValue(r, cx);
      setKey(project, key, arr);
    } else {
      setKey(project, key, readTagged(r, cx, tag));
    }
  }
  return project;
}

// コンテナ層(container.js)で使うバイト入出力ヘルパー
export { Writer, Reader, writeStr, readStr, writeHex, readHex };
