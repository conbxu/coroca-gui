// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// coroca 圧縮保存コンテナ (拡張子は仮に .coroca)
//
//   "CRCA" | version(1) | projectMode(1) | セクション3つ [codec, rawLen, storedLen] | rawGroupLen | 本体
//   セクション: ① project (構造パック or JSON文字列) ② アセット索引 ③ solidグループ
//   本体は ①②③ の保存バイト列 + 無圧縮グループ(PNG/JPEG/MP3など、すでに圧縮済みの形式)
//
//   ・solidグループ: 圧縮しやすいアセット(SVG, WAV …)を拡張子順にまとめて1本の圧縮ストリームにする。
//     ZIPは1ファイルずつ圧縮するので似たSVGどうしの重複を活かせないが、solidなら活かせる。
//   ・コーデックは各セクションがIDを持つ。読み込み側に無いコーデックのファイルは、わかりやすいエラーで拒否する。

import { compactProject } from './compact.js';
import { encodePack, decodePack, Writer, Reader, writeStr, readStr, writeHex, readHex } from './pack.js';
import { verifyProject } from './verify.js';
import { getCodec, pickCodec } from './codec.js';

const MAGIC = [0x43, 0x52, 0x43, 0x41]; // "CRCA"
const FORMAT_VERSION = 1;
const ENC = new TextEncoder();
const DEC = new TextDecoder();
const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const STORE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'mp3', 'ogg', 'opus', 'm4a', 'aac', 'mp4', 'webm', 'zip', 'gz', 'br', 'woff2']);
const ASSET_NAME_RE = /^([0-9a-f]{32})\.([A-Za-z0-9]{1,8})$/;
const extOf = (name) => {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
};
const toU8 = (d) => (d instanceof Uint8Array ? d : new Uint8Array(d));

function normalizeAssets(assets) {
  if (!assets) return [];
  let list;
  if (assets instanceof Map) list = [...assets].map(([name, data]) => ({ name, data }));
  else if (Array.isArray(assets)) list = assets;
  else list = Object.entries(assets).map(([name, data]) => ({ name, data }));
  return list.map((a) => ({ name: a.name, data: toU8(a.data) }));
}

function concat(parts, total) {
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}

async function compressSection(raw, codec, level) {
  if (codec.id === 0 || raw.length === 0) return { codec: 0, raw: raw.length, data: raw };
  const out = await codec.compress(raw, level);
  return out.length < raw.length
    ? { codec: codec.id, raw: raw.length, data: out }
    : { codec: 0, raw: raw.length, data: raw };
}

async function decompressSection(sec, data) {
  if (sec.codec === 0) return data;
  const out = await getCodec(sec.codec).decompress(data, sec.raw);
  if (out.length !== sec.raw) throw new Error('coroca-pack: corrupt section (length mismatch)');
  return out;
}

function encodeIndex(entries) {
  const w = new Writer(1024);
  w.uvar(entries.length);
  for (const e of entries) {
    const m = ASSET_NAME_RE.exec(e.name);
    w.u8((m ? 1 : 0) | (e.solid ? 2 : 0));
    if (m) {
      writeHex(w, m[1]);
      writeStr(w, m[2]);
    } else {
      writeStr(w, e.name);
    }
    w.uvar(e.data.length);
  }
  return w.result();
}

function decodeIndex(bytes) {
  const r = new Reader(bytes);
  const n = r.uvar();
  if (n > r.remaining()) throw new Error('coroca-pack: corrupt asset index');
  const entries = new Array(n);
  for (let i = 0; i < n; i++) {
    const flags = r.u8();
    let name;
    if (flags & 1) {
      const hex = readHex(r);
      name = hex + '.' + readStr(r);
    } else {
      name = readStr(r);
    }
    entries[i] = { name, length: r.uvar(), solid: (flags & 2) !== 0 };
  }
  return entries;
}

/**
 * @param {object} project   パース済みの project.json
 * @param {Map<string,Uint8Array>|Array<{name:string,data:Uint8Array}>|Record<string,Uint8Array>} [assets]
 * @param {object} [options]
 * @param {'fast'|'balanced'|'max'} [options.level='balanced']  圧縮強度(使えるコーデックの中から自動選択)
 * @param {string} [options.codec='auto']     コーデックを名前で固定 ('deflate-raw' | 'brotli' | 'zstd')
 * @param {boolean|object} [options.compact=true]  ステージA: ID短縮。オブジェクトなら { blockIds, variableIds, commentIds }
 * @param {boolean} [options.pack=true]        ステージB: 構造パック。falseならJSON文字列を圧縮するだけ
 * @param {boolean} [options.structured=true]  ブロックを構造パックする(falseなら汎用エンコード)
 * @param {boolean} [options.verify=true]      保存前にデコードして元と一致するか確認(推奨)。失敗したら安全な方式へ切替
 * @param {boolean} [options.solidAssets=true] 圧縮しやすいアセットを1本にまとめて圧縮
 * @returns {Promise<{data: Uint8Array, report: object}>}
 */
export async function saveCoroca(project, assets = [], options = {}) {
  const o = {
    level: 'balanced',
    codec: 'auto',
    compact: true,
    pack: true,
    structured: true,
    verify: true,
    solidAssets: true,
    ...options,
  };
  const report = { notes: [], ms: {} };
  let t = now();
  const lap = (k) => {
    const n = now();
    report.ms[k] = Math.round(n - t);
    t = n;
  };

  // ステージA
  let work = project;
  if (o.compact) {
    const r = compactProject(project, typeof o.compact === 'object' ? o.compact : {});
    work = r.project;
    report.compact = r.report;
  }
  lap('compact');

  // ステージB (失敗・不一致なら 構造パック → 汎用パック → JSON文字列 の順に安全側へ)
  let mode = 0;
  let projRaw = null;
  if (o.pack) {
    const attempts = o.structured ? [true, false] : [false];
    for (const structured of attempts) {
      try {
        const { bytes, info } = encodePack(work, { structured });
        if (o.verify && !verifyProject(work, decodePack(bytes))) {
          report.notes.push('verify failed: ' + (structured ? 'structured' : 'generic'));
          continue;
        }
        report.pack = info;
        report.projectMode = structured ? (info.fallbacks.length ? 'pack (一部ターゲットは汎用)' : 'pack') : 'pack (汎用)';
        mode = 1;
        projRaw = bytes;
        break;
      } catch (e) {
        report.notes.push('pack failed: ' + e.message);
      }
    }
  }
  if (projRaw === null) {
    projRaw = ENC.encode(JSON.stringify(work));
    report.projectMode = 'json';
  }
  lap('pack');

  // コーデック選択 + プロジェクト部の圧縮
  const { codec, level } = pickCodec(o.level, o.codec);
  report.codec = codec.name;
  report.codecLevel = level;
  const proj = await compressSection(projRaw, codec, level);
  lap('compress-project');

  // アセット
  const list = normalizeAssets(assets);
  const solid = [];
  const rawGroup = [];
  for (const a of list) (o.solidAssets && !STORE_EXT.has(extOf(a.name)) ? solid : rawGroup).push(a);
  solid.sort((a, b) => {
    const ea = extOf(a.name);
    const eb = extOf(b.name);
    if (ea !== eb) return ea < eb ? -1 : 1;
    return a.data.length - b.data.length || (a.name < b.name ? -1 : 1);
  });
  const entries = [...solid.map((e) => ({ ...e, solid: true })), ...rawGroup.map((e) => ({ ...e, solid: false }))];
  const solidRaw = concat(solid.map((e) => e.data), solid.reduce((s, e) => s + e.data.length, 0));
  const rawBlob = concat(rawGroup.map((e) => e.data), rawGroup.reduce((s, e) => s + e.data.length, 0));
  const idx = await compressSection(encodeIndex(entries), codec, level);
  const sol = await compressSection(solidRaw, codec, level);
  lap('compress-assets');

  // 組み立て
  const hw = new Writer(128);
  hw.bytes(Uint8Array.from(MAGIC));
  hw.u8(FORMAT_VERSION);
  hw.u8(mode);
  for (const s of [proj, idx, sol]) {
    hw.uvar(s.codec);
    hw.uvar(s.raw);
    hw.uvar(s.data.length);
  }
  hw.uvar(rawBlob.length);
  const head = hw.result();
  const parts = [head, proj.data, idx.data, sol.data, rawBlob];
  const data = concat(parts, parts.reduce((s, p) => s + p.length, 0));

  report.sizes = {
    projectRaw: projRaw.length,
    projectStored: proj.data.length,
    assetsSolidRaw: solidRaw.length,
    assetsSolidStored: sol.data.length,
    assetsRawGroup: rawBlob.length,
    total: data.length,
  };
  return { data, report };
}

export function isCoroca(data) {
  const u8 = toU8(data);
  return u8.length >= 5 && MAGIC.every((b, i) => u8[i] === b);
}

/** @returns {Promise<{project: object, assets: Map<string, Uint8Array>, report: object}>} */
export async function loadCoroca(data) {
  const u8 = toU8(data);
  if (!isCoroca(u8)) throw new Error('coroca-pack: coroca形式のファイルではありません');
  const r = new Reader(u8, 4);
  const ver = r.u8();
  if (ver !== FORMAT_VERSION) throw new Error('coroca-pack: 未対応のバージョン ' + ver + ' (このビルドは ' + FORMAT_VERSION + ' まで)');
  const mode = r.u8();
  const secs = [];
  for (let i = 0; i < 3; i++) secs.push({ codec: r.uvar(), raw: r.uvar(), stored: r.uvar() });
  const rawLen = r.uvar();
  const body = [];
  for (const s of secs) body.push(r.bytes(s.stored));
  const rawBlob = r.bytes(rawLen);

  const projBytes = await decompressSection(secs[0], body[0]);
  const project = mode === 1 ? decodePack(projBytes) : JSON.parse(DEC.decode(projBytes));
  const entries = decodeIndex(await decompressSection(secs[1], body[1]));
  const solidBytes = await decompressSection(secs[2], body[2]);

  const assets = new Map();
  let ps = 0;
  let pr = 0;
  for (const e of entries) {
    if (e.solid) {
      if (ps + e.length > solidBytes.length) throw new Error('coroca-pack: corrupt asset data');
      assets.set(e.name, solidBytes.subarray(ps, ps + e.length));
      ps += e.length;
    } else {
      if (pr + e.length > rawBlob.length) throw new Error('coroca-pack: corrupt asset data');
      assets.set(e.name, rawBlob.subarray(pr, pr + e.length));
      pr += e.length;
    }
  }
  return { project, assets, report: { projectMode: mode === 1 ? 'pack' : 'json', assets: assets.size } };
}
