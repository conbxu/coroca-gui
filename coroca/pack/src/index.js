// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// coroca-pack: Scratchプロジェクトの圧縮保存
//
//   ステージA  compactProject()   … 標準のproject.jsonのまま、IDを短縮して並べ替える(.sb3として本家でも開ける)
//   ステージB  encodePack()       … 構造をバイナリ化(coroca専用)
//   コンテナ   saveCoroca()       … A + B + 汎用圧縮(brotli/zstd/deflate) + アセットのsolid圧縮 を1ファイルに
//
export { compactProject, orderBlocks, DEFAULT_COMPACT } from './compact.js';
export { encodePack, decodePack } from './pack.js';
export { jsonEqual, verifyProject } from './verify.js';
export { registerCodec, getCodec, hasCodec, listCodecs, pickCodec, LEVEL_PRESETS } from './codec.js';
export { saveCoroca, loadCoroca, isCoroca } from './container.js';
import * as ids from './ids.js';
export { ids };
