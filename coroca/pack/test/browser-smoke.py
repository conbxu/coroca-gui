# SPDX-License-Identifier: GPL-3.0-only
# Copyright (c) 2026 coroca contributors
# 実行: python3 test/browser-smoke.py   (Playwright + Chromium が必要)
import json, subprocess, sys, time, os
from playwright.sync_api import sync_playwright
root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
port = '8765'
srv = subprocess.Popen([sys.executable, '-m', 'http.server', port, '--bind', '127.0.0.1'], cwd=root, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1.0)
try:
    with sync_playwright() as p:
        b = p.chromium.launch()
        pg = b.new_page()
        logs = []
        pg.on('console', lambda m: logs.append(m.text))
        pg.on('pageerror', lambda e: logs.append('pageerror: ' + str(e)))
        pg.goto(f'http://127.0.0.1:{port}/test/browser-smoke.html')
        pg.wait_for_function('window.__result !== undefined', timeout=120000)
        res = pg.evaluate('window.__result')
        b.close()
    print(json.dumps(res, ensure_ascii=False, indent=2))
    if logs: print('console:', logs[:5])
    ok = res.get('packOk') and res.get('containerOk') and not res.get('error')
    sys.exit(0 if ok else 1)
finally:
    srv.terminate()
