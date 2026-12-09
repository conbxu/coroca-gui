// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// ステージA: 互換圧縮 (ID短縮 + ブロック辞書の整列)
//
// 出力は「標準のproject.jsonと同じ形」のまま。IDは不透明な文字列なので、リネームしても意味は変わらない。
//   ・ブロックID / 変数ID / リストID / ブロードキャストID / コメントID を短い連番IDへ置換
//   ・ブロック辞書を「スクリプト単位の深さ優先・先行順」に並べ替え(IDが連番になり圧縮しやすい)
//   ・トップレベルスクリプトの相対順序は維持する(同じイベントで動くスクリプトの実行順は辞書順に依存し得るため)
//   ・入力は破壊しない
//
// 参照先が存在しないID(壊れたプロジェクト)は専用の名前空間へ写像し、「存在しない」ままにする。

import { mintBlock, mintVar, mintComment, mintDangling } from './ids.js';

export const DEFAULT_COMPACT = Object.freeze({
  blockIds: true,
  variableIds: true, // 変数・リスト・ブロードキャスト
  commentIds: true,
});

const VAR_FIELD_NAMES = new Set(['VARIABLE', 'LIST', 'BROADCAST_OPTION']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isVarPrim = (x) =>
  Array.isArray(x) && (x[0] === 11 || x[0] === 12 || x[0] === 13) && typeof x[2] === 'string';

/**
 * ブロック辞書の正規順序(古いIDの配列)を返す。再帰を使わない(数十万ブロックの一本鎖でも安全)。
 * 順序: トップレベル(またはプリミティブ配列)の各ルートを辞書順に、各ルートの子孫を
 *       「自分 → 入力の子(宣言順, 影 → 本体) → next」の先行順で。残り(孤児)は最後に辞書順。
 */
export function orderBlocks(blocks) {
  const keys = Object.keys(blocks);
  const visited = new Set();
  const order = [];
  const stack = [];
  const kids = [];

  const visitFrom = (rootId) => {
    stack.push(rootId);
    while (stack.length) {
      const id = stack.pop();
      if (visited.has(id)) continue;
      const b = blocks[id];
      if (b === undefined) continue;
      visited.add(id);
      order.push(id);
      if (!isObj(b)) continue;
      kids.length = 0;
      const inp = b.inputs;
      if (isObj(inp)) {
        for (const name in inp) {
          const a = inp[name];
          if (Array.isArray(a)) {
            if (typeof a[1] === 'string') kids.push(a[1]);
            if (typeof a[2] === 'string') kids.push(a[2]);
          }
        }
      }
      if (typeof b.next === 'string') kids.push(b.next);
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  };

  for (const id of keys) {
    const b = blocks[id];
    if (Array.isArray(b) || (isObj(b) && b.topLevel === true)) visitFrom(id);
  }
  for (const id of keys) visitFrom(id);
  return order;
}

function rewriteInputs(inputs, c) {
  if (!isObj(inputs)) return inputs;
  const o = {};
  for (const name of Object.keys(inputs)) {
    const a = inputs[name];
    if (!Array.isArray(a)) {
      o[name] = a;
      continue;
    }
    const na = a.slice();
    for (let i = 1; i < na.length; i++) {
      const x = na[i];
      if (typeof x === 'string') {
        na[i] = c.mb(x);
      } else if (isVarPrim(x)) {
        const nx = x.slice();
        nx[2] = c.rv(x[2]);
        na[i] = nx;
      }
    }
    o[name] = na;
  }
  return o;
}

function rewriteFields(fields, c) {
  if (!isObj(fields)) return fields;
  const o = {};
  for (const name of Object.keys(fields)) {
    const f = fields[name];
    if (Array.isArray(f) && typeof f[1] === 'string') {
      let nid;
      if (VAR_FIELD_NAMES.has(name)) nid = c.rv(f[1]);
      else nid = c.rvOpt(f[1]); // 変数以外のフィールドは、宣言済みIDに一致した場合だけ置換
      if (nid !== undefined) {
        const nf = f.slice();
        nf[1] = nid;
        o[name] = nf;
        continue;
      }
    }
    o[name] = f;
  }
  return o;
}

function rewriteBlock(b, c) {
  if (Array.isArray(b)) {
    if (isVarPrim(b)) {
      const nb = b.slice();
      nb[2] = c.rv(b[2]);
      return nb;
    }
    return b;
  }
  if (!isObj(b)) return b;
  const nb = {};
  for (const k of Object.keys(b)) {
    const v = b[k];
    if (k === 'next' || k === 'parent') nb[k] = typeof v === 'string' ? c.mb(v) : v;
    else if (k === 'comment') nb[k] = typeof v === 'string' ? c.mc(v) : v;
    else if (k === 'inputs') nb[k] = rewriteInputs(v, c);
    else if (k === 'fields') nb[k] = rewriteFields(v, c);
    else nb[k] = v;
  }
  return nb;
}

/**
 * @param {object} project  パース済みの project.json
 * @param {Partial<typeof DEFAULT_COMPACT>} [options]
 * @returns {{project: object, report: object}}
 */
export function compactProject(project, options = {}) {
  const opt = { ...DEFAULT_COMPACT, ...options };
  const targets = Array.isArray(project && project.targets) ? project.targets : null;
  if (!targets) return { project, report: { skipped: 'no targets' } };

  const report = { blocks: 0, variables: 0, lists: 0, broadcasts: 0, comments: 0, dangling: 0 };
  let vCount = 0;
  let cCount = 0;
  let bCount = 0;
  let dCount = 0;
  const dangling = new Map();
  const dangle = (ns, id) => {
    const k = ns + '\0' + id;
    let v = dangling.get(k);
    if (v === undefined) {
      v = mintDangling(dCount++);
      dangling.set(k, v);
      report.dangling++;
    }
    return v;
  };

  // ---- パス1: 変数・リスト・ブロードキャストの宣言(ステージ → スプライト順)
  const G = new Map(); // ステージ(グローバル)スコープ
  const locals = new Map(); // ターゲット番号 → Map
  const decls = new Map(); // ターゲット番号 → {variables, lists, broadcasts} (新しいキーで作り直した辞書)
  if (opt.variableIds) {
    const declareTarget = (t, ti) => {
      const map = t.isStage ? G : new Map();
      if (!t.isStage) locals.set(ti, map);
      const nd = {};
      for (const kind of ['variables', 'lists', 'broadcasts']) {
        const dict = t[kind];
        if (!isObj(dict)) continue;
        const out = {};
        for (const id of Object.keys(dict)) {
          const nid = mintVar(vCount++);
          map.set(id, nid);
          out[nid] = dict[id];
          report[kind]++;
        }
        nd[kind] = out;
      }
      decls.set(ti, nd);
    };
    targets.forEach((t, ti) => {
      if (isObj(t) && t.isStage) declareTarget(t, ti);
    });
    targets.forEach((t, ti) => {
      if (isObj(t) && !t.isStage) declareTarget(t, ti);
    });
  }

  // ---- パス2: ターゲットごとにブロック・コメントを書き換え
  const outTargets = targets.map((t, ti) => {
    if (!isObj(t)) return t;
    const nt = { ...t };
    const L = opt.variableIds ? (t.isStage ? G : locals.get(ti)) : null;

    const lookup = (id) => {
      let v = L.get(id);
      if (v === undefined && L !== G) v = G.get(id);
      return v;
    };
    const rvOpt = opt.variableIds ? lookup : () => undefined;
    const rv = opt.variableIds
      ? (id) => {
          const v = lookup(id);
          return v !== undefined ? v : dangle('v', id);
        }
      : (id) => id;

    if (opt.variableIds) {
      const nd = decls.get(ti) || {};
      for (const kind of Object.keys(nd)) nt[kind] = nd[kind];
    }

    // ブロックID
    const blocks = isObj(t.blocks) ? t.blocks : null;
    let order = null;
    let idMap = null;
    if (blocks) {
      if (opt.blockIds) {
        order = orderBlocks(blocks);
        idMap = new Map();
        for (let i = 0; i < order.length; i++) idMap.set(order[i], mintBlock(bCount + i));
        bCount += order.length;
      } else {
        order = Object.keys(blocks);
      }
    }
    const mb = opt.blockIds
      ? (id) => {
          const v = idMap && idMap.get(id);
          return v !== undefined ? v : dangle('b', id);
        }
      : (id) => id;

    // コメントID
    let cMap = null;
    if (opt.commentIds && isObj(t.comments)) {
      cMap = new Map();
      for (const id of Object.keys(t.comments)) cMap.set(id, mintComment(cCount++));
    }
    const mc = opt.commentIds
      ? (id) => {
          const v = cMap && cMap.get(id);
          return v !== undefined ? v : dangle('c', id);
        }
      : (id) => id;

    const ctx = { mb, mc, rv, rvOpt };

    if (blocks) {
      const nb = {};
      for (const oid of order) nb[idMap ? idMap.get(oid) : oid] = rewriteBlock(blocks[oid], ctx);
      nt.blocks = nb;
      report.blocks += order.length;
    }
    if (isObj(t.comments)) {
      const nc = {};
      for (const id of Object.keys(t.comments)) {
        const cm = t.comments[id];
        nc[mc(id)] = isObj(cm) && typeof cm.blockId === 'string' ? { ...cm, blockId: mb(cm.blockId) } : cm;
        report.comments++;
      }
      nt.comments = nc;
    }
    return nt;
  });

  // ---- モニター: 変数/リストのモニターは id が変数ID
  let monitors = project.monitors;
  if (opt.variableIds && Array.isArray(monitors)) {
    const byName = new Map();
    targets.forEach((t, i) => {
      if (isObj(t) && !t.isStage && typeof t.name === 'string') byName.set(t.name, locals.get(i));
    });
    monitors = monitors.map((m) => {
      if (!isObj(m) || typeof m.id !== 'string') return m;
      const Lm = typeof m.spriteName === 'string' ? byName.get(m.spriteName) : null;
      let nid = Lm ? Lm.get(m.id) : undefined;
      if (nid === undefined) nid = G.get(m.id);
      return nid !== undefined ? { ...m, id: nid } : m;
    });
  }

  const out = { ...project, targets: outTargets };
  if (monitors !== undefined) out.monitors = monitors;
  return { project: out, report };
}
