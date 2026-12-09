// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 coroca contributors
// Node.js用コーデック。テスト・サーバー・デスクトップ版(Electron)で使う。ブラウザのバンドルには含めない。
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { registerCodec } from './codec.js';

const toU8 = (b) => new Uint8Array(b.buffer, b.byteOffset, b.length);

export function registerNodeCodecs() {
  const C = zlib.constants;
  const deflateRaw = promisify(zlib.deflateRaw);
  const inflateRaw = promisify(zlib.inflateRaw);
  registerCodec({
    id: 1,
    name: 'deflate-raw',
    compress: async (u8, level = 6) => toU8(await deflateRaw(u8, { level })),
    decompress: async (u8) => toU8(await inflateRaw(u8)),
  });

  const br = promisify(zlib.brotliCompress);
  const unbr = promisify(zlib.brotliDecompress);
  registerCodec({
    id: 2,
    name: 'brotli',
    compress: async (u8, level = 11) =>
      toU8(
        await br(u8, {
          params: {
            [C.BROTLI_PARAM_QUALITY]: level,
            [C.BROTLI_PARAM_LGWIN]: 24,
            [C.BROTLI_PARAM_SIZE_HINT]: u8.length,
          },
        })
      ),
    decompress: async (u8) => toU8(await unbr(u8)),
  });

  if (typeof zlib.zstdCompress === 'function' && C.ZSTD_c_compressionLevel !== undefined) {
    const zs = promisify(zlib.zstdCompress);
    const unzs = promisify(zlib.zstdDecompress);
    registerCodec({
      id: 3,
      name: 'zstd',
      compress: async (u8, level = 9) => toU8(await zs(u8, { params: { [C.ZSTD_c_compressionLevel]: level } })),
      decompress: async (u8) => toU8(await unzs(u8)),
    });
  }
}

registerNodeCodecs();
