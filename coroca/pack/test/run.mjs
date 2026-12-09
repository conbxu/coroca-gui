// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// 実行: node test/run.mjs
import assert from 'node:assert/strict';
import '../src/codec-node.js';
import { makeProject, Synth } from './synth.js';
import { diffPath, canon, countBlocks, clone, bareProject, blk, chainProject, nestedProject, weirdProject, structuredWeirdProject, sharedChildProjects, listsProject } from './oracle.js';
import { compactProject, encodePack, decodePack, jsonEqual, verifyProject, saveCoroca, loadCoroca, isCoroca, listCodecs, ids } from '../src/index.js';

// ------------------------------------------------------------ tiny harness
const results = [];
async function test(name, fn) {
  const t0 = performance.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: performance.now() - t0 });
    console.log(`  ok   ${name}  (${Math.round(performance.now() - t0)} ms)`);
  } catch (e) {
    results.push({ name, ok: false });
    console.log(`  FAIL ${name}\n       ${String(e && e.stack ? e.stack : e).split('\n').slice(0, 6).join('\n       ')}`);
  }
}
function assertSame(a, b, msg = '') {
  const d = diffPath(a, b);
  if (d) assert.fail(`${msg} ${d}`);
}

// ------------------------------------------------------------ tests
console.log('coroca-pack tests  (codecs: ' + listCodecs().join(', ') + ')');

await test('ids: 一意・英字始まり・整数風でない・キー順が保たれる', () => {
  const seen = new Set();
  for (let i = 0; i < 300000; i++) {
    const id = ids.mintBlock(i);
    assert.ok(!seen.has(id));
    seen.add(id);
    assert.match(id, /^[a-z][A-Za-z0-9]*$/);
  }
  assert.equal(ids.mintBlock(0), 'a');
  assert.equal(ids.mintBlock(26).length, 2);
  assert.equal(ids.mintBlock(26 + 1612).length, 3);
  const o = {};
  for (let i = 0; i < 5000; i++) o[ids.mintBlock(i)] = i;
  const keys = Object.keys(o);
  for (let i = 0; i < 5000; i++) assert.equal(keys[i], ids.mintBlock(i));
  // 名前空間が互いに素
  const first = (f) => new Set(Array.from({ length: 200 }, (_, i) => f(i)[0]));
  const sets = [first(ids.mintBlock), first(ids.mintVar), first(ids.mintComment), first(ids.mintDangling)];
  for (let a = 0; a < 4; a++) for (let b = a + 1; b < 4; b++) for (const c of sets[a]) assert.ok(!sets[b].has(c));
});

for (const [label, opt] of [['順序どおり', { blocks: 6000, sprites: 4, seed: 11 }], ['シャッフル', { blocks: 6000, sprites: 4, seed: 12, shuffle: true }], ['スプライト多め', { blocks: 4000, sprites: 30, seed: 13, shuffle: true }]]) {
  await test(`ステージA: 意味が変わらない・冪等・入力を壊さない (${label})`, () => {
    const p = makeProject(opt);
    const before = JSON.stringify(p);
    const { project: c, report } = compactProject(p);
    assert.equal(JSON.stringify(p), before, '入力を変更した');
    assertSame(canon(p), canon(c), '意味が変化:');
    assert.equal(countBlocks(c), countBlocks(p));
    const again = compactProject(c).project;
    assert.ok(verifyProject(c, again), '冪等でない');
    assert.ok(report.blocks > 1000 && report.variables > 0 && report.broadcasts === 4 && report.dangling === 0, JSON.stringify(report));
    // 元のIDは1つも残っていない
    const orig = new Set();
    for (const t of p.targets) Object.keys(t.blocks).forEach((k) => orig.add(k));
    for (const t of c.targets) for (const k of Object.keys(t.blocks)) assert.ok(!orig.has(k));
  });
}

await test('ステージA: オプション単体 (ブロックIDのみ / 変数IDのみ / コメントIDのみ)', () => {
  const p = makeProject({ blocks: 3000, sprites: 3, seed: 21, shuffle: true });
  for (const o of [{ blockIds: false }, { variableIds: false }, { commentIds: false }, { blockIds: false, variableIds: false, commentIds: false }]) {
    const c = compactProject(p, o).project;
    assertSame(canon(p), canon(c), JSON.stringify(o));
  }
  const noBlock = compactProject(p, { blockIds: false }).project;
  assert.deepEqual(Object.keys(noBlock.targets[1].blocks), Object.keys(p.targets[1].blocks), 'blockIds:false でキー順が変わった');
  const none = compactProject(p, { blockIds: false, variableIds: false, commentIds: false }).project;
  assert.ok(verifyProject(none, p), '全オプションoffなら無変更のはず');
});

await test('ステージA: モニターのIDが追従する', () => {
  const p = makeProject({ blocks: 1500, sprites: 2, seed: 22 });
  const c = compactProject(p).project;
  const v = c.monitors.filter((m) => m.opcode === 'data_variable');
  assert.equal(v.length, 2);
  const stage = c.targets[0];
  assert.ok(v[0].id in stage.variables);
  assert.ok(v[1].id in c.targets.find((t) => t.name === v[1].spriteName).variables);
  assert.equal(c.monitors.find((m) => m.opcode === 'sensing_timer').id, 'timer');
});

for (const [label, opt] of [['順序どおり', { blocks: 8000, sprites: 5, seed: 31 }], ['シャッフル', { blocks: 8000, sprites: 5, seed: 32, shuffle: true }]]) {
  await test(`ステージB: 構造パックの往復が完全一致・汎用フォールバック無し (${label})`, () => {
    const p = makeProject(opt);
    const c = compactProject(p).project;
    const { bytes, info } = encodePack(c);
    assert.deepEqual(info.fallbacks, []);
    const back = decodePack(bytes);
    assertSame(c, back, '復元結果が不一致:');
    assert.ok(verifyProject(c, back));
    assertSame(canon(p), canon(back), '元との意味比較:');
    const generic = decodePack(encodePack(c, { structured: false }).bytes);
    assertSame(c, generic, '汎用モード:');
  });
}

await test('ステージB: 境界ケース(孤児・トップレベル変数・宙ぶらりん参照・親の不整合・変則入力)', () => {
  const p = weirdProject();
  const c = compactProject(p).project;
  assertSame(canon(p), canon(c), 'ステージA:');
  const { bytes, info } = encodePack(c);
  const back = decodePack(bytes);
  assertSame(c, back, 'ステージB:');
  assert.ok(verifyProject(c, back));
  // 宙ぶらりんのnext/入力があるのでこのターゲットは汎用エンコードに切り替わる(情報は落ちない)
  assert.equal(info.fallbacks.length, 1, JSON.stringify(info.fallbacks));
});

await test('ステージB: 構造パックできる変則形(親の上書き・孤児・変数プリミティブ・x/y・未知キー)は汎用に落とさない', () => {
  const p = structuredWeirdProject();
  const c = compactProject(p).project;
  const { bytes, info } = encodePack(c);
  assert.deepEqual(info.fallbacks, []);
  assertSame(c, decodePack(bytes), 'ステージB:');
});

await test('ステージB: 2つの親が同じ子を主張 / 並びが壊れている → 汎用にフォールバックして一致', () => {
  const { shared, unordered } = sharedChildProjects();
  const c = compactProject(shared).project;
  const { bytes, info } = encodePack(c);
  assert.equal(info.fallbacks.length, 1);
  assertSame(c, decodePack(bytes));
  // 辞書順がDFS順でない(ステージAを通していない)入力
  const r2 = encodePack(unordered);
  assert.equal(r2.info.fallbacks.length, 1);
  assertSame(unordered, decodePack(r2.bytes));
});

await test('スケール: 15万ブロックの一本鎖 (再帰しない)', () => {
  const p = chainProject(150000);
  const c = compactProject(p).project;
  const { bytes, info } = encodePack(c);
  assert.deepEqual(info.fallbacks, []);
  assert.ok(verifyProject(c, decodePack(bytes)));
  assert.equal(countBlocks(c), 150000);
});

await test('スケール: 3万段の深いネスト (再帰しない)', () => {
  const p = nestedProject(30000);
  const c = compactProject(p).project;
  const { bytes, info } = encodePack(c);
  assert.deepEqual(info.fallbacks, []);
  assert.ok(verifyProject(c, decodePack(bytes)));
});

await test('汎用値: 大きなリスト・数値/文字列/浮動小数/混在・Unicode・長い文字列', () => {
  const p = listsProject();
  const c = compactProject(p).project;
  const { bytes } = encodePack(c);
  assertSame(c, decodePack(bytes));
});

await test('コンテナ: 全コーデック・全レベルで 保存→読込 が一致 (アセットのバイト列も)', async () => {
  const p = makeProject({ blocks: 3000, sprites: 3, seed: 61, shuffle: true });
  const S = new Synth(62);
  const assets = new Map();
  const rnd = (n) => Uint8Array.from({ length: n }, () => S.r(256));
  const svg = (k) => new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="100">' + `<path d="M${k} 1 L 40 40 L 90 10 z" fill="#ffab19" stroke="#cf8b17"/>`.repeat(20) + '</svg>');
  const wav = new Uint8Array(20000).map((_, i) => 128 + Math.round(60 * Math.sin(i / 9)));
  const mk = (data, ext) => assets.set(S.md5() + '.' + ext, data);
  for (let i = 0; i < 12; i++) mk(svg(i), 'svg');
  mk(wav, 'wav');
  mk(rnd(5000), 'png');
  mk(rnd(3000), 'mp3');
  assets.set('weird name.txt', new TextEncoder().encode('hello'));
  const expected = compactProject(p).project;
  for (const level of ['fast', 'balanced', 'max']) {
    for (const [compact, pack, solidAssets] of [[true, true, true], [true, true, false], [true, false, true], [false, false, false]]) {
      const { data, report } = await saveCoroca(p, assets, { level, compact, pack, solidAssets });
      assert.ok(isCoroca(data));
      const loaded = await loadCoroca(data);
      assertSame(canon(p), canon(loaded.project), `${level}/${compact}/${pack}:`);
      if (compact && pack) assertSame(expected, loaded.project);
      assert.equal(loaded.assets.size, assets.size);
      for (const [name, bytes] of assets) assert.deepEqual(Buffer.from(loaded.assets.get(name)), Buffer.from(bytes), name);
      assert.ok(report.sizes.total === data.length);
    }
  }
  for (const codec of listCodecs().filter((c) => c !== 'none')) {
    const { data, report } = await saveCoroca(p, assets, { level: 'fast', codec });
    assert.equal(report.codec, codec);
    assertSame(canon(p), canon((await loadCoroca(data)).project), codec);
  }
});

await test('コンテナ: 壊れた入力 (サロゲート単体のJSON文字列) は安全な方式に切り替わって失われない', async () => {
  const p = makeProject({ blocks: 500, sprites: 1, seed: 63 });
  p.targets[1].name = 'bad\ud800name'; // 孤立サロゲート: UTF-8では表現できない
  const { data, report } = await saveCoroca(p, [], { level: 'fast' });
  assert.equal(report.projectMode, 'json', JSON.stringify(report.notes));
  const back = (await loadCoroca(data)).project;
  assert.equal(back.targets[1].name, 'bad\ud800name');
  assertSame(canon(p), canon(back));
});

await test('コンテナ: 不正なファイルを拒否 (形式違い・未知コーデック・切り詰め)', async () => {
  const p = makeProject({ blocks: 800, sprites: 2, seed: 64 });
  await assert.rejects(() => loadCoroca(new Uint8Array([1, 2, 3, 4, 5, 6])), /coroca形式/);
  const { data } = await saveCoroca(p, [], { level: 'fast' });
  assert.ok(isCoroca(data));
  const bad = data.slice();
  bad[5] = 1;
  bad[6] = 9; // プロジェクト部のコーデックIDを未登録の値へ
  await assert.rejects(() => loadCoroca(bad), /コーデック|corrupt|length/);
  for (let cut = 0; cut < data.length; cut += Math.max(1, Math.floor(data.length / 60))) {
    await assert.rejects(() => loadCoroca(data.slice(0, cut)), undefined, `cut=${cut}`);
  }
});

await test('ステージB: 切り詰め・ランダム破損でも例外で終わる (ハングや巨大確保をしない)', () => {
  const p = makeProject({ blocks: 600, sprites: 2, seed: 71 });
  const { bytes } = encodePack(compactProject(p).project);
  for (let cut = 0; cut < bytes.length; cut += 7) assert.throws(() => decodePack(bytes.subarray(0, cut)), undefined, `cut=${cut}`);
  const S = new Synth(72);
  let threw = 0;
  let ok = 0;
  const t0 = performance.now();
  for (let i = 0; i < 400; i++) {
    const m = bytes.slice();
    for (let k = 0; k < 1 + S.r(4); k++) m[S.r(m.length)] = S.r(256);
    try {
      decodePack(m);
      ok++;
    } catch (e) {
      threw++;
    }
  }
  assert.ok(performance.now() - t0 < 20000, '破損データの処理が遅すぎる');
  console.log(`       (破損400件: 例外 ${threw} / 復元できてしまった ${ok})`);
});

/** webpack 4(= フォークのビルド。ES2019までしか読めないパーサー)が失敗する構文を探す。コメントと文字列は除いてから調べる */
function findModernSyntax(text) {
  const t = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
  const bad = [[/\?\.(?!\d)/, 'オプショナルチェーン ?.'], [/\?\?/, 'Null合体 ??'], [/export\s+\*\s+as\b/, 'export * as'], [/import\.meta/, 'import.meta'],
               [/(^|[^\w$.])\d+n\b/, 'BigIntリテラル'], [/(^|[^\w$])#[A-Za-z_]/, 'プライベートフィールド #x'], [/\bimport\s*\(/, '動的import']];
  return bad.filter(([re]) => re.test(t)).map(([, name]) => name);
}
await test('互換性: ブラウザ向けモジュールに、webpack 4 が読めない構文(?. ?? export * as など)が無い', async () => {
  const fs = await import('node:fs');
  // 検出器の自己確認(わざと混ぜた構文を見つけられる / 文字列やコメントの中は無視する)
  assert.deepEqual(findModernSyntax('const a = b?.c; const d = e ?? f;'), ['オプショナルチェーン ?.', 'Null合体 ??']);
  assert.deepEqual(findModernSyntax('export * as ns from "./x.js";'), ['export * as']);
  assert.deepEqual(findModernSyntax("// a?.b\nconst s = 'x ?? y'; const t = a ? .5 : 1;"), []);
  for (const f of ['ids.js', 'compact.js', 'pack.js', 'codec.js', 'container.js', 'verify.js', 'index.js']) {
    const found = findModernSyntax(fs.readFileSync(new URL('../src/' + f, import.meta.url), 'utf8'));
    assert.deepEqual(found, [], `${f}: ${found.join(', ')}`);
  }
});

await test('検証器の自己テスト: わざと壊した結果を必ず検出できる (甘い検証でないことの確認)', () => {
  const p = makeProject({ blocks: 4000, sprites: 3, seed: 81 });
  const c = compactProject(p).project;
  const base = canon(c);
  assertSame(canon(p), base);
  const S = new Synth(82);
  const mutants = {
    opcode変更: (x) => { const t = x.targets[1]; const k = Object.keys(t.blocks).find((id) => t.blocks[id].opcode === 'motion_movesteps'); t.blocks[k].opcode = 'motion_turnleft'; },
    next付け替え: (x) => { const t = x.targets[1]; const ks = Object.keys(t.blocks).filter((id) => t.blocks[id].next); t.blocks[ks[3]].next = ks[9]; },
    変数の参照先変更: (x) => { const t = x.targets[1]; const k = Object.keys(t.blocks).find((id) => t.blocks[id].fields && t.blocks[id].fields.VARIABLE); const other = Object.keys(x.targets[0].variables)[2]; t.blocks[k].fields.VARIABLE[1] = other; },
    リテラル値変更: (x) => { const t = x.targets[1]; const k = Object.keys(t.blocks).find((id) => t.blocks[id].inputs && t.blocks[id].inputs.STEPS && Array.isArray(t.blocks[id].inputs.STEPS[1])); t.blocks[k].inputs.STEPS[1][1] = 'CHANGED'; },
    スクリプト順入替: (x) => { const t = x.targets[1]; const ks = Object.keys(t.blocks); const tops = ks.filter((id) => t.blocks[id].topLevel); const [i, j] = [tops[0], tops[1]]; const nb = {}; for (const id of ks) nb[id === i ? j : id === j ? i : id] = null; const rebuilt = {}; for (const id of Object.keys(nb)) rebuilt[id] = t.blocks[id]; t.blocks = rebuilt; },
    コメント削除: (x) => { const t = x.targets[1]; delete t.comments[Object.keys(t.comments)[0]]; },
    リスト要素変更: (x) => { x.targets[0].lists[Object.keys(x.targets[0].lists)[0]][1][5] = 'zzz'; },
    モニターID変更: (x) => { x.monitors[0].id = 'Mxx'; },
  };
  for (const [name, mutate] of Object.entries(mutants)) {
    const m = clone(c);
    mutate(m);
    assert.ok(diffPath(base, canon(m)) !== null || !verifyProject(c, m), `検出できなかった: ${name}`);
  }
  // jsonEqual / verifyProject 自体
  const m = clone(c);
  m.targets[2].blocks[Object.keys(m.targets[2].blocks)[5]].shadow = true;
  assert.ok(!jsonEqual(c, m));
  const order = clone(c);
  const t = order.targets[1];
  const ks = Object.keys(t.blocks);
  const re = {};
  [ks[1], ks[0], ...ks.slice(2)].forEach((id) => (re[id] = t.blocks[id]));
  t.blocks = re;
  assert.ok(jsonEqual(c, order), 'キー順だけの違いはJSONとして等価');
  assert.ok(!verifyProject(c, order), 'ブロック辞書のキー順の違いは検出する');
  // 往復後に1か所壊れていれば保存時の自己検証が落とす
  const { bytes } = encodePack(c);
  const back = decodePack(bytes);
  back.targets[1].blocks[Object.keys(back.targets[1].blocks)[7]].opcode = 'x';
  assert.ok(!verifyProject(c, back));
});

// ------------------------------------------------------------ summary
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
