"""The "starting up" notice: shown while a card's frames and libraries are still loading, silent for ordinary cards.
Usage: loadingcheck.py BASE   (plain static hosting is enough; needs the pre-installed Tavern Helper to render frames)"""
import json, os, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright
BASE = sys.argv[1].rstrip('/')
HERE = Path(__file__).resolve().parent
SLOW_PORT, SLOW_SECONDS = 8056, 5
results = []
def check(name, ok, detail=''):
    results.append(bool(ok)); print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  -> ' + str(detail)[:400]), flush=True)

class Slow(BaseHTTPRequestHandler):                              # a library that takes its time, like a far-away CDN
    def do_GET(self):
        time.sleep(SLOW_SECONDS)
        self.send_response(200); self.send_header('Content-Type', 'application/javascript'); self.send_header('Access-Control-Allow-Origin', '*'); self.end_headers()
        self.wfile.write(b'window.slowLibraryLoaded = true;')
    def log_message(self, *args): pass
threading.Thread(target=ThreadingHTTPServer(('127.0.0.1', SLOW_PORT), Slow).serve_forever, daemon=True).start()

HEAVY = {'spec': 'chara_card_v3', 'spec_version': '3.0', 'data': {'name': 'Heavy', 'description': 'synthetic test card', 'personality': '', 'scenario': '', 'mes_example': '',
    'first_mes': '界面测试：\n```html\n<html><body><div id="o">frame</div><script src="http://127.0.0.1:%d/slow.js"></script></body></html>\n```' % SLOW_PORT,
    'creator_notes': '', 'system_prompt': '', 'post_history_instructions': '', 'alternate_greetings': [], 'tags': [], 'creator': 'test', 'character_version': '1', 'extensions': {}}}
LIGHT = json.loads(json.dumps(HEAVY)); LIGHT['data']['name'] = 'Light'; LIGHT['data']['first_mes'] = '你好，这是一张普通的卡。'
STATE = "() => { const p = document.getElementById('stweb-loading'); return { active: window.__stwebLoading.active, shown: window.__stwebLoading.shown, runs: window.__stwebLoading.runs, visible: !!p && getComputedStyle(p).display !== 'none', text: p ? p.innerText : '', frames: document.querySelectorAll('#chat iframe').length }; }"
OPEN = "(name) => $('.character_select').filter((i, e) => $(e).find('.ch_name').text().trim() === name).first().trigger('click')"

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), headless=True, args=['--no-sandbox'])
    page = browser.new_context(viewport={'width': 1280, 'height': 900}).new_page()
    page.goto(BASE + '/', wait_until='load')
    page.wait_for_function("() => !!document.getElementById('send_textarea') && !!window.$ && !!window.__stwebLoading", timeout=120000); time.sleep(5)
    for _ in range(2):
        ok = page.locator('dialog[open] .popup-button-ok')
        try:
            if ok.count(): ok.last.click(timeout=3000); time.sleep(1.5)
        except Exception: pass
    page.evaluate("""async (cards) => { const token = (await (await fetch('csrf-token')).json()).token;
        for (const card of cards) { const fd = new FormData(); fd.append('avatar', new File([JSON.stringify(card)], card.data.name + '.json', { type: 'application/json' })); fd.append('file_type', 'json');
            await fetch('api/characters/import', { method: 'POST', headers: { 'X-CSRF-Token': token }, body: fd }); }
        await SillyTavern.getContext().getCharacters?.(); }""", [HEAVY, LIGHT])
    page.reload(wait_until='load')
    page.wait_for_function("() => !!document.getElementById('send_textarea') && !!window.$ && !!window.__stwebLoading && document.querySelectorAll('.character_select').length >= 2", timeout=120000); time.sleep(6)
    before = page.evaluate(STATE)

    # an ordinary card: opened in a blink, nothing to announce
    page.evaluate(OPEN, 'Light'); time.sleep(6)      # SillyTavern's own saving goes on for about 2.5 s, then 1.5 s of quiet ends the run
    light = page.evaluate(STATE)
    check('ordinary card: a run was started and ended without showing anything', light['runs'] == before['runs'] + 1 and light['shown'] == before['shown'] and not light['active'] and not light['visible'], (before, light))

    # a card whose in-message frame waits for a slow library
    page.evaluate(OPEN, 'Heavy')
    seen = []
    for _ in range(12):
        time.sleep(0.5); seen.append(page.evaluate(STATE))
    during = next((s for s in seen if s['visible'] and '启动中' in s['text']), None)
    check('heavy card: the notice appears while the frame is still loading', during is not None and during['frames'] >= 1, seen[-1])
    check('heavy card: it says something is still loading', during is not None and '在加载' in during['text'], during)
    check('heavy card: still shown shortly before the slow library arrives', seen[6]['active'] and seen[6]['visible'], seen[6])
    try: page.wait_for_function("() => !window.__stwebLoading.active && getComputedStyle(document.getElementById('stweb-loading')).display === 'none'", timeout=20000); gone = True
    except Exception: gone = False
    after = page.evaluate(STATE)
    check('heavy card: the notice goes away once everything has loaded', gone and after['shown'] == light['shown'] + 1, after)
    loaded = page.evaluate("() => [...document.querySelectorAll('#chat iframe')].some(f => { try { return f.contentWindow.slowLibraryLoaded === true; } catch { return false; } })")
    check('heavy card: and by then the slow library really is there', loaded, loaded)

    # the notice can be dismissed, and sending a message ends it
    page.evaluate(OPEN, 'Light'); time.sleep(2); page.evaluate(OPEN, 'Heavy'); time.sleep(2.5)
    shown = page.evaluate(STATE)
    page.evaluate("() => document.getElementById('stweb-loading').click()"); time.sleep(0.5)
    dismissed = page.evaluate(STATE)
    check('clicking the notice dismisses it', shown['visible'] and not dismissed['visible'] and not dismissed['active'], (shown, dismissed))
    browser.close()
print('CHECK', 'PASS' if all(results) else 'FAIL', f'{sum(results)}/{len(results)}'); sys.exit(0 if all(results) else 1)
