// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// 汎用圧縮コーデックの登録簿 (ブラウザでも動く部分)。
//
//   id 0 none         : そのまま
//   id 1 deflate-raw  : ブラウザ標準の CompressionStream (Chrome/Edge/Firefox/Safari の現行版で利用可)。レベル指定は不可
//   id 2 brotli       : 高圧縮。ブラウザはWASM版(brotli-wasm 等)を registerCodec で登録する。Nodeは ./codec-node.js
//   id 3 zstd         : 高速 + 高圧縮。同上 (zstd-wasm 等)
//
// 互換性: 新しいコーデックを足してもファイル側はコーデックIDを持つので、古いファイルはそのまま読める。

const byName = new Map();
const byId = new Map();

export function registerCodec(codec) {
  // codec = { id, name, compress(u8, level) => Promise<Uint8Array>, decompress(u8, rawLength) => Promise<Uint8Array> }
  byName.set(codec.name, codec);
  byId.set(codec.id, codec);
}

export const listCodecs = () => [...byName.keys()];
export const hasCodec = (name) => byName.has(name);

export function getCodec(nameOrId) {
  const c = typeof nameOrId === 'number' ? byId.get(nameOrId) : byName.get(nameOrId);
  if (!c) {
    const hint = {
      2: 'brotli (WASM版を registerCodec() で登録するか、Nodeなら coroca-pack/node を読み込んでください)',
      3: 'zstd (WASM版を registerCodec() で登録するか、Node 22.15+ なら coroca-pack/node を読み込んでください)',
    }[nameOrId] || String(nameOrId);
    throw new Error('coroca-pack: コーデックが利用できません: ' + hint);
  }
  return c;
}

registerCodec({ id: 0, name: 'none', compress: async (u8) => u8, decompress: async (u8) => u8 });

async function viaStream(u8, transform) {
  const stream = new Blob([u8]).stream().pipeThrough(transform);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

if (typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined') {
  let ok = true;
  try {
    new CompressionStream('deflate-raw');
  } catch (e) {
    ok = false;
  }
  if (ok) {
    registerCodec({
      id: 1,
      name: 'deflate-raw',
      compress: (u8) => viaStream(u8, new CompressionStream('deflate-raw')),
      decompress: (u8) => viaStream(u8, new DecompressionStream('deflate-raw')),
    });
  }
}

/** 圧縮強度のプリセット: 先頭から順に「登録済みの最初のコーデック」を使う */
export const LEVEL_PRESETS = {
  fast: [['deflate-raw', 6]],
  balanced: [['zstd', 9], ['brotli', 9], ['deflate-raw', 9]],
  max: [['brotli', 11], ['zstd', 19], ['deflate-raw', 9]],
};

export function pickCodec(level = 'balanced', codecName = 'auto') {
  const prefs = LEVEL_PRESETS[level];
  if (!prefs) throw new Error('coroca-pack: unknown level ' + level);
  if (codecName !== 'auto') {
    const found = prefs.find((p) => p[0] === codecName);
    return { codec: getCodec(codecName), level: found ? found[1] : undefined };
  }
  for (const [name, lv] of prefs) if (byName.has(name)) return { codec: byName.get(name), level: lv };
  return { codec: getCodec('none'), level: undefined };
}
