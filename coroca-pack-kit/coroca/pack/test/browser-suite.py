#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
# Copyright (c) 2026 coroca contributors
"""coroca-pack ブラウザ検証・計測 (Chromium / Firefox / WebKit)

browser-suite.html を各エンジンで開いて、
  ・正しさの検証(意味の一致・境界ケース・深いネスト・コンテナの往復・破損入力)
  ・性能の計測(保存側 compact/pack、読み込み側 unpack、deflate、コンテナ)
を行い、エンジンごとの比較表を作る。WebKit は Safari と同じ描画/JSエンジン(JavaScriptCore)なので、
手元にSafariが無くても、エンジンの違いによる問題や速度差を見つけられる。

使い方: python3 test/browser-suite.py [--blocks 100000] [--out coroca-pack-browsers] [--engines chromium,firefox,webkit]
終了コード: 0 = 動いたエンジンはすべて正常 / 1 = 検証の失敗・ページのエラーあり / 2 = どのエンジンも起動できなかった
(起動できないエンジンは「利用不可」として報告するだけで、失敗にはしない)
"""
import argparse
import functools
import http.server
import json
import os
import socketserver
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

MIME = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json', '.css': 'text/css; charset=utf-8',
}


class Handler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def guess_type(self, path):
        return MIME.get(os.path.splitext(path)[1].lower()) or super().guess_type(path)


def serve(root):
    socketserver.ThreadingTCPServer.allow_reuse_address = True
    srv = socketserver.ThreadingTCPServer(('127.0.0.1', 0), functools.partial(Handler, directory=str(root)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


def run_engine(p, name, url, timeout_s):
    res = {'engine': name}
    try:
        browser = getattr(p, name).launch()
    except Exception as e:  # ブラウザが入っていない・依存ライブラリが足りない、など
        res['unavailable'] = str(e).split('\n')[0][:200]
        return res
    try:
        res['version'] = browser.version
        page = browser.new_page()
        logs = []
        page.on('console', lambda m, logs=logs: logs.append(f'[console.error] {m.text}') if m.type == 'error' else None)
        page.on('pageerror', lambda e, logs=logs: logs.append(f'[pageerror] {e}'))
        page.goto(url, wait_until='load', timeout=120_000)
        page.wait_for_function('window.__result !== undefined', timeout=timeout_s * 1000)
        res['result'] = page.evaluate('window.__result')
        res['logs'] = logs[:20]
    except Exception as e:
        res['error'] = str(e).split('\n')[0][:300]
    finally:
        browser.close()
    return res


def ms(x):
    return '-' if x is None else f'{x:,.0f} ms'


def kb(n):
    return '-' if n is None else f'{n / 1024:,.0f} KB'


def build_table(results):
    ran = [r for r in results if 'result' in r]
    cols = [r['engine'] for r in results]

    def row(label, f):
        cells = []
        for r in results:
            if 'result' in r:
                try:
                    cells.append(str(f(r['result'])))
                except Exception:
                    cells.append('-')
            elif 'unavailable' in r:
                cells.append('利用不可')
            else:
                cells.append('エラー')
        return f'| {label} | ' + ' | '.join(cells) + ' |'

    lines = ['| 項目 | ' + ' | '.join(cols) + ' |', '|---|' + '---|' * len(cols)]
    lines.append('| ブラウザ版 | ' + ' | '.join((r.get('version') or '-') if 'result' in r else '-' for r in results) + ' |')
    lines.append(row('検証(成功 / 全体)', lambda x: f"{sum(c['ok'] for c in x['checks'])} / {len(x['checks'])}"))
    lines.append(row('コア数 / CompressionStream', lambda x: f"{x['cores']} / {x['compressionStream']}"))
    lines.append(row('計測したブロック数', lambda x: f"{x['bench']['blocks']:,}"))
    lines.append(row('**保存側** compactProject(ID短縮)', lambda x: ms(x['bench']['compactMs'])))
    lines.append(row('**保存側** encodePack(構造パック)', lambda x: ms(x['bench']['packMs'])))
    lines.append(row('保存側 verifyProject(自己検証)', lambda x: ms(x['bench']['verifyMs'])))
    lines.append(row('**読み込み側** decodePack', lambda x: ms(x['bench']['unpackMs'])))
    lines.append(row('(比較) JSON.stringify', lambda x: ms(x['bench']['stringifyMs'])))
    lines.append(row('(比較) JSON.parse', lambda x: ms(x['bench']['parseMs'])))
    lines.append(row('deflate圧縮: 元のJSON', lambda x: ms(x['bench']['deflate']['originalCompressMs'])))
    lines.append(row('deflate圧縮: パック後', lambda x: ms(x['bench']['deflate']['packedCompressMs'])))
    lines.append(row('deflate展開: 元のJSON', lambda x: ms(x['bench']['deflate']['originalDecompressMs'])))
    lines.append(row('deflate展開: パック後', lambda x: ms(x['bench']['deflate']['packedDecompressMs'])))
    lines.append(row('サイズ: 元のJSON → deflate', lambda x: f"{kb(x['bench']['sizes']['originalJson'])} → {kb(x['bench']['deflate']['originalZ'])}"))
    lines.append(row('サイズ: パック → deflate', lambda x: f"{kb(x['bench']['sizes']['packed'])} → {kb(x['bench']['deflate']['packedZ'])}"))
    lines.append(row('コンテナ 保存 / 読込(fast)', lambda x: f"{ms(x['bench']['container']['saveMs'])} / {ms(x['bench']['container']['loadMs'])}"))
    lines.append(row('使われたコーデック', lambda x: x['bench']['container']['codec']))
    return '\n'.join(lines), ran


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--blocks', type=int, default=100000)
    ap.add_argument('--out', default='coroca-pack-browsers')
    ap.add_argument('--engines', default='chromium,firefox,webkit')
    ap.add_argument('--timeout', type=int, default=900, help='1エンジンあたりの待ち秒数')
    args = ap.parse_args()

    root = Path(__file__).resolve().parent.parent  # パッケージのルート(src/ と test/ がある場所)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    srv = serve(root)
    url = f'http://127.0.0.1:{srv.server_address[1]}/test/browser-suite.html?blocks={args.blocks}'
    print('serving', root, '→', url)

    results = []
    with sync_playwright() as p:
        for name in [e.strip() for e in args.engines.split(',') if e.strip()]:
            print(f'--- {name} ...', flush=True)
            r = run_engine(p, name, url, args.timeout)
            results.append(r)
            if 'unavailable' in r:
                print(f'    利用不可: {r["unavailable"]}')
            elif 'error' in r:
                print(f'    エラー: {r["error"]}')
            else:
                x = r['result']
                bad = [c for c in x['checks'] if not c['ok']]
                print(f'    {r["version"]}: 検証 {len(x["checks"]) - len(bad)}/{len(x["checks"])} 成功', ('/ FATAL: ' + x['fatal'][:200]) if x.get('fatal') else '')
    srv.shutdown()

    table, ran = build_table(results)
    failures = []
    for r in results:
        if 'error' in r:
            failures.append(f'{r["engine"]}: {r["error"]}')
        if 'result' in r:
            x = r['result']
            for c in x['checks']:
                if not c['ok']:
                    failures.append(f'{r["engine"]}: 検証「{c["name"]}」に失敗: {c.get("error", "")[:200]}')
            if x.get('fatal'):
                failures.append(f'{r["engine"]}: 計測中に例外: {x["fatal"][:200]}')
            elif not x.get('bench', {}).get('verifyOk', False):
                failures.append(f'{r["engine"]}: 自己検証(verifyProject)が不一致')
            for l in r.get('logs', []):
                if l.startswith('[pageerror]'):
                    failures.append(f'{r["engine"]}: {l[:200]}')

    (out / 'bench-report.json').write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding='utf-8')
    note = '※ 単位はms。CIの共有ランナーでの計測なので、数値は目安(同じエンジンどうしの比較や、エンジン間の「傾向」を見るもの)。'
    md = ['### coroca-pack ブラウザ検証・計測', '', table, '', note, '', '結果: ' + ('**NG**\n' + '\n'.join('- ' + f for f in failures) if failures else '**OK**')]
    if not ran:
        md.append('\n(どのエンジンも起動できませんでした)')
    text = '\n'.join(md)
    (out / 'bench-table.md').write_text(text + '\n', encoding='utf-8')
    print('\n' + text)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as f:
            f.write(text + '\n')
    if not ran:
        return 2
    return 1 if failures else 0


if __name__ == '__main__':
    sys.exit(main())
