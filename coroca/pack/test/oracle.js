// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// テスト共通部品: 独立した意味比較の検証器(IDに依存しない正規形)と、テスト用プロジェクトの生成。
// Node でもブラウザ(Chromium / Firefox / WebKit)でも動く(Node専用のAPIは使わない)。
import { jsonEqual } from '../src/verify.js';
import { Synth } from './synth.js';

export function diffPath(a, b, path = '$') {
  if (jsonEqual(a, b)) return null;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return `${path}: ${JSON.stringify(a)?.slice(0, 80)} !== ${JSON.stringify(b)?.slice(0, 80)}`;
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array/object mismatch`;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (!(k in a)) return `${path}.${k}: missing in left`;
    if (!(k in b)) return `${path}.${k}: missing in right`;
    const d = diffPath(a[k], b[k], `${path}.${k}`);
    if (d) return d;
  }
  return `${path}: unknown difference`;
}

// ------------------------------------------------------------ independent oracle
// IDを一切使わない「意味だけの正規形」を作る。元のproject.jsonと、圧縮→復元したものが同じ正規形なら、
// リネーム以外の変化(構造・opcode・値・変数の参照先・コメント・スクリプト順)が無いと言える。
const VARF = new Set(['VARIABLE', 'LIST', 'BROADCAST_OPTION']);
const isVarPrim = (x) => Array.isArray(x) && [11, 12, 13].includes(x[0]) && typeof x[2] === 'string';
export function canon(project) {
  const T = project.targets;
  const declare = (t, scope, map) => {
    for (const kind of ['variables', 'lists', 'broadcasts']) Object.keys(t[kind] || {}).forEach((id, i) => map.set(id, `${scope}|${kind}|${i}`));
  };
  const G = new Map();
  const stage = T.find((t) => t.isStage);
  if (stage) declare(stage, 'G', G);
  const locals = T.map((t, ti) => {
    const L = new Map();
    if (!t.isStage) declare(t, 'L' + ti, L);
    return L;
  });
  const byName = new Map();
  T.forEach((t, ti) => !t.isStage && byName.set(t.name, locals[ti]));

  const out = { targets: [], monitors: [], rest: {} };
  T.forEach((t, ti) => {
    const L = t.isStage ? G : locals[ti];
    const resOpt = (id) => L.get(id) ?? G.get(id);
    const res = (id) => resOpt(id) ?? '?';
    const blocks = t.blocks || {};
    const keys = Object.keys(blocks);
    const index = new Map();
    const queue = [];
    const enq = (id) => {
      if (!(id in blocks)) return '?';
      if (!index.has(id)) {
        index.set(id, queue.length);
        queue.push(id);
      }
      return index.get(id);
    };
    for (const k of keys) if (Array.isArray(blocks[k]) || blocks[k].topLevel === true) enq(k);
    const recs = [];
    const drain = (from) => {
      for (let qi = from; qi < queue.length; qi++) {
        const id = queue[qi];
        const b = blocks[id];
        if (Array.isArray(b)) {
          recs[qi] = ['prim', b[0], b[1], isVarPrim(b) ? res(b[2]) : b[2], b[3], b[4]];
          continue;
        }
        const r = { op: b.opcode, shadow: b.shadow, top: b.topLevel, x: b.x, y: b.y, mutation: b.mutation };
        r.next = b.next == null ? null : enq(b.next);
        r.parent = b.parent == null ? null : enq(b.parent);
        if (b.inputs !== undefined) {
          r.inputs = {};
          for (const [n, a] of Object.entries(b.inputs)) {
            r.inputs[n] = Array.isArray(a)
              ? a.map((x, i) => (i === 0 ? x : typeof x === 'string' ? enq(x) : isVarPrim(x) ? [x[0], x[1], res(x[2])] : x))
              : a;
          }
        }
        if (b.fields !== undefined) {
          r.fields = {};
          for (const [n, f] of Object.entries(b.fields)) {
            if (Array.isArray(f) && typeof f[1] === 'string') {
              const v = VARF.has(n) ? res(f[1]) : resOpt(f[1]);
              r.fields[n] = v !== undefined ? [f[0], v] : f;
            } else r.fields[n] = f;
          }
        }
        if ('comment' in b) r.comment = b.comment === null ? null : t.comments && t.comments[b.comment] ? { ...t.comments[b.comment], blockId: undefined } : '?';
        for (const k of Object.keys(b)) if (!['opcode', 'next', 'parent', 'inputs', 'fields', 'shadow', 'topLevel', 'x', 'y', 'mutation', 'comment'].includes(k)) r['extra:' + k] = b[k];
        recs[qi] = r;
      }
    };
    drain(0);
    const roots = queue.length;
    for (const k of keys) {
      if (!index.has(k)) {
        enq(k);
        drain(roots);
      }
    }
    const meta = {};
    for (const [k, v] of Object.entries(t)) if (!['blocks', 'comments', 'variables', 'lists', 'broadcasts'].includes(k)) meta[k] = v;
    out.targets.push({
      meta,
      variables: Object.values(t.variables || {}),
      lists: Object.values(t.lists || {}),
      broadcasts: Object.values(t.broadcasts || {}),
      blocks: recs,
      comments: Object.values(t.comments || {}).map((c) => ({ ...c, blockId: c.blockId == null ? c.blockId : index.has(c.blockId) ? index.get(c.blockId) : '?' })),
    });
  });
  for (const m of project.monitors || []) {
    const Lm = typeof m.spriteName === 'string' ? byName.get(m.spriteName) : null;
    out.monitors.push({ ...m, id: (Lm && Lm.get(m.id)) ?? G.get(m.id) ?? m.id });
  }
  for (const [k, v] of Object.entries(project)) if (k !== 'targets' && k !== 'monitors') out.rest[k] = v;
  return out;
}
export const countBlocks = (p) => p.targets.reduce((s, t) => s + Object.keys(t.blocks || {}).length, 0);
export const clone = (x) => JSON.parse(JSON.stringify(x));

// ------------------------------------------------------------ hand-made helpers
export function bareProject(S, blocks, extraTarget = {}) {
  return {
    targets: [
      { isStage: true, name: 'Stage', variables: {}, lists: {}, broadcasts: {}, blocks: {}, comments: {}, currentCostume: 0, costumes: [], sounds: [], volume: 100, layerOrder: 0, tempo: 60, videoTransparency: 50, videoState: 'on', textToSpeechLanguage: null },
      { isStage: false, name: 'S1', variables: {}, lists: {}, broadcasts: {}, blocks, comments: {}, currentCostume: 0, costumes: [], sounds: [], volume: 100, layerOrder: 1, visible: true, x: 0, y: 0, size: 100, direction: 90, draggable: false, rotationStyle: 'all around', ...extraTarget },
    ],
    monitors: [],
    extensions: [],
    meta: { semver: '3.0.0' },
  };
}
export const blk = (S, o) => ({ opcode: 'motion_movesteps', next: null, parent: null, inputs: { STEPS: [1, [4, '10']] }, fields: {}, shadow: false, topLevel: false, ...o });

export function chainProject(n, seed = 7) {
  const S = new Synth(seed);
  const idv = Array.from({ length: n }, () => S.uid());
  const blocks = {};
  for (let i = 0; i < n; i++) {
    blocks[idv[i]] = blk(S, { next: i + 1 < n ? idv[i + 1] : null, parent: i ? idv[i - 1] : null, topLevel: i === 0, ...(i === 0 ? { x: 10, y: 20 } : {}) });
  }
  return bareProject(S, blocks);
}
export function nestedProject(n, seed = 8) {
  const S = new Synth(seed);
  const idv = Array.from({ length: n }, () => S.uid());
  const blocks = {};
  for (let i = 0; i < n; i++) {
    blocks[idv[i]] = blk(S, { opcode: 'control_forever', inputs: i + 1 < n ? { SUBSTACK: [2, idv[i + 1]] } : {}, parent: i ? idv[i - 1] : null, topLevel: i === 0, ...(i === 0 ? { x: 0, y: 0 } : {}) });
  }
  return bareProject(S, blocks);
}


// ------------------------------------------------------------ 境界ケースなどのプロジェクト(テストとブラウザ検証で共用)
/** 孤児・トップレベル変数・宙ぶらりん参照・親の不整合・変則入力を詰め込んだプロジェクト(1ターゲットは汎用エンコードに切り替わる) */
export function weirdProject(seed = 41) {
  const S = new Synth(seed);
  const blocks = {};
  const a = S.uid(), b = S.uid(), orphan = S.uid(), prim = S.uid(), prim2 = S.uid(), weird = S.uid(), noio = S.uid(), badParent = S.uid(), ghost = S.uid();
  blocks[a] = blk(S, { topLevel: true, x: 1.5, y: -2, next: b, inputs: { STEPS: [3, ghost, [4, '10']] } }); // ghost = 存在しないブロックを参照(宙ぶらりん)
  blocks[b] = blk(S, { parent: a });
  blocks[orphan] = blk(S, { opcode: 'motion_turnright', inputs: { DEGREES: [1, [4, '15']] } }); // 親も参照元も無い孤児
  blocks[prim] = [12, '変数', 'varX', 100, 200]; // トップレベルの変数リポーター
  blocks[prim2] = [13, 'リスト', 'listY', 5, 6];
  blocks[weird] = blk(S, { topLevel: true, x: 0, y: 0, inputs: { A: [1, 5], B: [1, [4, '1'], 'extra'], C: { not: 'array' }, D: [3, [12, 'v', 'varX'], [10, 'abc']], E: [1, [99, 'unknown-type']], F: [2, null], G: [1, [4, 1.5]], H: [1, [4, -0.25e-7]] }, fields: { X: ['a'], Y: ['b', null], Z: ['c', 'someid'], W: [5, 'n'], V: 'raw', VARIABLE: ['v', 'varX'], BROADCAST_OPTION: ['msg', 'bcast'] }, mutation: { tagName: 'mutation', children: [{ tagName: 'x', attributes: {}, children: [] }], flag: true } });
  blocks[noio] = { opcode: 'x_custom', next: null, parent: null, shadow: false, topLevel: true, x: 1, y: 2, extraKey: { deep: [1, 2, { z: null }] } }; // inputs/fields 無し + 未知キー
  blocks[badParent] = blk(S, { topLevel: true, x: 3, y: 4, parent: 'someone-else', comment: 'ghostComment' });
  const p = bareProject(S, blocks);
  p.targets[0].variables = { varX: ['グローバル', 5] };
  p.targets[0].lists = { listY: ['L', ['a', 'b', 1, 2, 3]] };
  p.targets[0].broadcasts = { bcast: 'msg' };
  p.targets[1].comments = { cm: { blockId: null, x: 0, y: 0, width: 1, height: 2, minimized: true, text: 't' }, cm2: { blockId: ghost, x: 0, y: 0, width: 1, height: 2, minimized: false, text: 'dangling' } };
  return p;
}

/** 変則だが構造パックできる形(親の上書き・孤児・変数プリミティブ・x/y・未知キー)。汎用に落ちてはいけない */
export function structuredWeirdProject(seed = 42) {
  const S = new Synth(seed);
  const blocks = {};
  const a = S.uid(), b = S.uid(), orphan = S.uid(), prim = S.uid(), noio = S.uid(), badParent = S.uid();
  blocks[a] = blk(S, { topLevel: true, x: 1.5, y: -2, next: b, inputs: { STEPS: [3, [12, 'v', 'varX'], [4, '10']], T: [1, [10, 'こんにちは']] }, fields: { VARIABLE: ['v', 'varX'], K: ['space', null] } });
  blocks[b] = blk(S, { parent: a, mutation: { tagName: 'mutation', children: [], proccode: 'x %s' } });
  blocks[orphan] = blk(S, { opcode: 'motion_turnright' });
  blocks[prim] = [12, 'v', 'varX', 100, 200];
  blocks[noio] = { opcode: 'x_custom', next: null, parent: null, shadow: false, topLevel: true, x: 1, y: 2, extraKey: { deep: [1, 2, { z: null }] } };
  blocks[badParent] = blk(S, { topLevel: true, x: 3, y: 4, parent: 'someone-else', comment: 'ghostComment' });
  const p = bareProject(S, blocks);
  p.targets[0].variables = { varX: ['v', 5] };
  return p;
}

/** 2つの親が同じ子を主張 / 辞書順がDFS順でない(ステージAを通していない)入力。どちらも汎用にフォールバックする */
export function sharedChildProjects(seed = 43) {
  const S = new Synth(seed);
  const x = S.uid(), y = S.uid(), z = S.uid();
  const shared = bareProject(S, {
    [x]: blk(S, { topLevel: true, x: 0, y: 0, next: z }),
    [y]: blk(S, { topLevel: true, x: 0, y: 0, next: z }),
    [z]: blk(S, { parent: x }),
  });
  const unordered = bareProject(S, { [z]: blk(S, { parent: x }), [x]: blk(S, { topLevel: true, x: 0, y: 0, next: z }) });
  return { shared, unordered };
}

/** 大きなリストと、数値/文字列/浮動小数/混在/Unicode/長い文字列(n = 大きなリストの要素数) */
export function listsProject(seed = 51, n = 200000) {
  const S = new Synth(seed);
  const lists = {
    a: ['整数', Array.from({ length: n }, (_, i) => (i * 7919) % 100003)],
    b: ['整数文字列', Array.from({ length: n }, (_, i) => String((i * 104729) % 1000003 - 500))],
    c: ['文字列', Array.from({ length: n }, (_, i) => 'item' + (i % 1000))],
    d: ['浮動小数', Array.from({ length: 1000 }, (_, i) => i / 7)],
    e: ['混在', ['a', 1, '2', 3.5, null, true, false, '', '-0', '007', '+5', ' 5', '9999999999999999', 2 ** 60, -(2 ** 53), { k: [1] }, [[]]]],
    f: ['unicode', ['😀', 'こんにちは', '\u0000\u0001\u0002', 'a'.repeat(10000), '𠮷野家', '\n\t"\\']],
  };
  const p = bareProject(S, {});
  p.targets[0].lists = lists;
  p.targets[0].variables = { v1: ['x', 10], v2: ['y', '10'], v3: ['z', 'text'], v4: ['w', 0.5], v5: ['u', false] };
  p.meta.extra = { numbers: [0, -1, 1e21, 1e-7, 123456789012] };
  return p;
}
