import os
from pathlib import Path
HERE = Path(__file__).resolve().parent
import json, sys, time
from playwright.sync_api import sync_playwright
BASE = sys.argv[1].rstrip('/')
out, errs, failed = {}, [], []
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), headless=True, args=['--no-sandbox'])
    page = b.new_context(viewport={'width': 1280, 'height': 900}).new_page()
    page.on('pageerror', lambda e: errs.append(str(e)[:200]))
    page.on('requestfailed', lambda r: failed.append(r.url[:90]))
    page.goto(BASE + '/', wait_until='load')
    page.wait_for_function("() => !!document.getElementById('send_textarea') && !!window.$", timeout=90000); time.sleep(5)
    for _ in range(2):
        ok = page.locator('dialog[open] .popup-button-ok')
        if ok.count(): ok.last.click(); time.sleep(2)
    time.sleep(4)
    out['TavernHelper'] = page.evaluate("() => typeof window.TavernHelper")
    out['helperKeys'] = page.evaluate("() => window.TavernHelper ? Object.keys(window.TavernHelper).length : 0")
    out['extPanel'] = page.evaluate("() => /酒馆助手|Tavern.?Helper/i.test(document.body.innerText) || !!document.querySelector('[id*=tavern_helper],[class*=tavern-helper],[id*=TH-]')")
    out['toasts'] = page.evaluate("() => [...document.querySelectorAll('#toast-container .toast')].map(t => t.innerText.slice(0,80))")
    page.set_input_files('#character_import_file', str(HERE / 'testcard2.json')); time.sleep(3)
    page.evaluate("() => $('.character_select').filter((i,e)=>$(e).find('.ch_name').text().includes('Rune')).first().trigger('click')"); time.sleep(3)
    for _ in range(3):
        ok = page.locator('dialog[open] .popup-button-ok')
        if ok.count(): ok.last.click(); time.sleep(1)
    time.sleep(6)
    out['iframes'] = page.locator('#chat iframe').count()
    texts = []
    for f in page.frames:
        if f == page.main_frame: continue
        try: texts.append(f.evaluate("() => document.body ? document.body.innerText.slice(0,80) : ''"))
        except Exception as e: texts.append('ERR ' + str(e)[:40])
    out['frameTexts'] = texts
    out['unhandled'] = page.evaluate("async () => (await fetch('/stweb-data/unhandled')).json().catch(() => 'n/a')") 
    page.screenshot(path=str(HERE / ('ext_' + BASE[-4:] + '.png')))
    b.close()
out['pageerrors'] = list(dict.fromkeys(errs))[:5]; out['failedRequests'] = list(dict.fromkeys(failed))[:6]
print(json.dumps(out, ensure_ascii=False, indent=1))
