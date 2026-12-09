// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// 保存前の自己検証: 「パックしたものをデコードして、元のproject.jsonと完全に一致するか」を調べる。
// オブジェクトのキー順は比較しない(JSONとして等価)。ただしブロック辞書のキー順だけは別途比較する
// (トップレベルスクリプトの順序 = 同一イベントでの実行順に影響し得るため)。

export function jsonEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!jsonEqual(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!jsonEqual(a[k], b[k])) return false;
  }
  return true;
}

function sameKeyOrder(a, b) {
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return false;
  return true;
}

export function verifyProject(original, decoded) {
  if (!jsonEqual(original, decoded)) return false;
  const ta = original && original.targets;
  const tb = decoded && decoded.targets;
  if (Array.isArray(ta) && Array.isArray(tb)) {
    for (let i = 0; i < ta.length; i++) {
      const ba = ta[i] && ta[i].blocks;
      const bb = tb[i] && tb[i].blocks;
      if (ba && bb && typeof ba === 'object' && typeof bb === 'object' && !sameKeyOrder(ba, bb)) return false;
    }
  }
  return true;
}
