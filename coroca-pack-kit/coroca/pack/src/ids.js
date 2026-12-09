// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// 短縮ID生成。
//
// ・名前空間ごとに先頭文字の集合を分け、ブロック/変数/コメント/宙ぶらりんIDが互いに衝突しないようにする。
// ・先頭は必ず英字にする。"123" のような整数風キーはJSオブジェクトで挿入順ではなく数値順に
//   並び替えられてしまい、ブロック辞書の順序(= スクリプトの実行順)が変わる恐れがあるため。
// ・n 番目のIDは n だけから決まる(デコーダが同じIDを再生成できる)。

const REST = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'; // 62文字

export const NS_BLOCK = 'abcdefghijklmnopqrstuvwxyz'; // 26
export const NS_VAR = 'ABCDEFGHIJKLM'; // 13 (変数・リスト・ブロードキャスト)
export const NS_COMMENT = 'NOPQRSTUVWX'; // 11
export const NS_DANGLING = 'YZ'; // 2  (参照先が存在しないID用)

export function mintId(n, first) {
  let len = 1;
  let span = first.length;
  let offset = 0;
  while (n >= offset + span) {
    offset += span;
    span *= 62;
    len++;
  }
  let r = n - offset;
  let tail = '';
  for (let i = 1; i < len; i++) {
    tail = REST[r % 62] + tail;
    r = Math.floor(r / 62);
  }
  return first[r] + tail;
}

export const mintBlock = (n) => mintId(n, NS_BLOCK);
export const mintVar = (n) => mintId(n, NS_VAR);
export const mintComment = (n) => mintId(n, NS_COMMENT);
export const mintDangling = (n) => mintId(n, NS_DANGLING);
