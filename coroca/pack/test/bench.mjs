// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// 実行: node test/bench.mjs [ブロック数=100000] [スプライト数=40]
//
// 比較するのは project.json 部分だけ(アセットはどの方式でも別枠)。
//   標準 .sb3     : JSON文字列 → deflate(ZIPの標準圧縮。JSZip既定はレベル6)
//   互換圧縮 .sb3 : ステージA(ID短縮+整列) → JSON文字列 → deflate。本家Scratchでも開ける
//   coroca        : ステージA + ステージB(構造パック) → 汎用圧縮
// 合成データなので、数値は「実プロジェクトの目安」。ID由来のノイズ(本物と同じ形式のランダムID)の性質は実物と同じ。
import '../src/codec-node.js';
import { makeProject } from './synth.js';
import { compactProject, encodePack, decodePack, verifyProject, getCodec } from '../src/index.js';

const N = Number(process.argv[2] || 100000);
const SPR = Number(process.argv[3] || 40);
const ms = (f) => {
  const t = performance.now();
  const r = f();
  return [r, performance.now() - t];
};
const msA = async (f) => {
  const t = performance.now();
  const r = await f();
  return [r, performance.now() - t];
};
const kb = (n) => (n / 1024).toFixed(n > 1048576 ? 0 : 1).padStart(9) + ' KB';
const fmt = (x) => String(Math.round(x)).padStart(6) + ' ms';

console.log(`合成プロジェクト生成中 (約${N}ブロック, スプライト${SPR}) ...`);
const [p] = ms(() => makeProject({ blocks: N, sprites: SPR, seed: 2024, listItems: 20000 }));
const nBlocks = p.targets.reduce((s, t) => s + Object.keys(t.blocks).length, 0);
const [orig, tStr] = ms(() => JSON.stringify(p));
const [, tParse] = ms(() => JSON.parse(orig));
const origBytes = new TextEncoder().encode(orig);
console.log(`ブロック数 ${nBlocks} / project.json ${kb(origBytes.length)}  (stringify ${fmt(tStr)}, parse ${fmt(tParse)})\n`);

const [{ project: compact }, tCompact] = ms(() => compactProject(p));
const compactBytes = new TextEncoder().encode(JSON.stringify(compact));
const [{ bytes: packed, info }, tPack] = ms(() => encodePack(compact));
const [back, tUnpack] = ms(() => decodePack(packed));
const [ok, tVerify] = ms(() => verifyProject(compact, back));
console.log('--- 中間サイズ (圧縮前) ---');
console.log(`元のJSON            ${kb(origBytes.length)}`);
console.log(`ステージA後のJSON   ${kb(compactBytes.length)}   compact ${fmt(tCompact)}`);
console.log(`ステージB後のバイナリ${kb(packed.length)}   pack    ${fmt(tPack)}   unpack ${fmt(tUnpack)}   verify ${fmt(tVerify)}  一致=${ok}`);
console.log(`  (文字列 ${info.strings} / ペア ${info.pairs} / シェイプ ${info.shapes} / 表 ${kb(info.tableBytes)} / 本体 ${kb(info.bodyBytes)} / 汎用に落ちたターゲット ${info.fallbacks.length})\n`);

const deflate = getCodec('deflate-raw');
const brotli = getCodec('brotli');
const zstd = getCodec('zstd');
const rows = [];
const run = async (label, codec, bytes, level) => {
  const [out, tc] = await msA(() => codec.compress(bytes, level));
  const [, td] = await msA(() => codec.decompress(out, bytes.length));
  rows.push({ label, size: out.length, tc, td });
};
await run('標準 .sb3        (JSON → deflate 6)', deflate, origBytes, 6);
await run('標準 .sb3        (JSON → deflate 9)', deflate, origBytes, 9);
await run('互換圧縮 .sb3    (A → deflate 9)', deflate, compactBytes, 9);
await run('coroca  (A+B → deflate 9)', deflate, packed, 9);
await run('coroca  (A+B → zstd 9)', zstd, packed, 9);
await run('coroca  (A+B → zstd 19)', zstd, packed, 19);
await run('coroca  (A+B → brotli 9)', brotli, packed, 9);
await run('coroca  (A+B → brotli 11)', brotli, packed, 11);

const base = rows[0].size;
console.log('--- project.json 部の保存サイズ ---');
console.log('方式'.padEnd(40) + '保存サイズ'.padStart(14) + '  標準比' + '   圧縮時間' + '   展開時間');
for (const r of rows) {
  console.log(r.label.padEnd(36) + kb(r.size) + ((r.size / base) * 100).toFixed(1).padStart(7) + '%' + fmt(r.tc) + ' ' + fmt(r.td));
}
console.log(`\n読み込み(ブロック辞書の復元)の目安: 標準=JSON.parse ${fmt(tParse)} / coroca=decodePack ${fmt(tUnpack)} (展開時間は別)`);
console.log(`1ブロックあたり(圧縮前): 元 ${(origBytes.length / nBlocks).toFixed(0)} B / A ${(compactBytes.length / nBlocks).toFixed(0)} B / B ${(packed.length / nBlocks).toFixed(1)} B`);
