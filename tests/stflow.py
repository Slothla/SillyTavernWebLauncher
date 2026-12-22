"""Drive SillyTavern's UI through: boot -> onboarding -> import card -> open chat -> connect mock API -> send -> reload.
Usage: stflow.py BASE OUTPREFIX [--no-reload]
Works against the real Node server and against the static + Service Worker build alike."""
import os
from pathlib import Path
HERE = Path(__file__).resolve().parent

import base64, json, os, sys, time
from playwright.sync_api import sync_playwright

BASE, OUT = sys.argv[1].rstrip('/'), sys.argv[2]
PUBLIC = os.environ.get('ST_PUBLIC', 'SillyTavern/public')
CARD = str(HERE / 'testcard.json')
MOCK = 'http://127.0.0.1:8020/v1'
info, errors = {}, []


def ready(page):
    page.wait_for_function("() => { const p = document.getElementById('preloader'); return !!window.$ && !!document.getElementById('send_textarea') && (!p || getComputedStyle(p).display === 'none'); }", timeout=90000)
    time.sleep(2)


def popups(page, rounds=4):
    seen = []
    for _ in range(rounds):
        ok = page.locator('dialog[open] .popup-button-ok')
        if ok.count() == 0:
            break
        seen.append(page.locator('dialog[open]').last.inner_text()[:60].replace('\n', ' '))
        ok.last.click()
        time.sleep(1)
    return seen


def main():
    with sync_playwright() as p:
        b = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), headless=True, args=['--no-sandbox'])
        ctx = b.new_context(viewport={'width': 1280, 'height': 900}, record_har_path=OUT + '.har', record_har_content='embed')
        page = ctx.new_page()
        page.on('pageerror', lambda e: errors.append('pageerror: ' + str(e)[:240]))
        page.on('console', lambda m: errors.append('console.error: ' + m.text[:240]) if m.type == 'error' else None)
        page.goto(BASE + '/', wait_until='load')
        # the static build shows a bootstrap page first and reloads once the worker controls it
        page.wait_for_function("() => !!document.getElementById('send_textarea')", timeout=90000)
        ready(page)
        info['sw'] = page.evaluate("() => !!(navigator.serviceWorker && navigator.serviceWorker.controller)")
        info['onboarding'] = popups(page)
        time.sleep(2)
        info['chars_at_boot'] = page.locator('.character_select').count()
        try:
            page.set_input_files('#character_import_file', CARD)
            page.wait_for_function("() => [...document.querySelectorAll('.character_select .ch_name')].some(e => e.textContent.includes('Lina'))", timeout=20000)
            info['imported'] = True
        except Exception as e:
            info['imported'] = 'FAILED ' + str(e)[:120]
        info['import_popups'] = popups(page)
        try:
            page.evaluate("() => $('.character_select').filter((i,e)=>$(e).find('.ch_name').text().includes('Lina')).first().trigger('click')")
            page.wait_for_function("() => document.querySelectorAll('#chat .mes').length > 0 && [...document.querySelectorAll('#chat .mes .ch_name')].some(e=>e.textContent.includes('Lina'))", timeout=20000)
            time.sleep(1)
            info['open_popups'] = popups(page)
            info['first_mes'] = page.locator('#chat .mes .mes_text').first.inner_text()[:60]
        except Exception as e:
            info['first_mes'] = 'FAILED ' + str(e)[:120]
        page.evaluate("""(url) => {
            $('#main_api').val('openai').trigger('change');
            $('#chat_completion_source').val('custom').trigger('change');
            $('#custom_api_url_text').val(url).trigger('input');
            $('#api_key_custom').val('sk-test-not-real').trigger('input');
            $('#custom_model_id').val('mock-model').trigger('input');
            $('#api_button_openai').trigger('click');
        }""", MOCK)
        time.sleep(4)
        info['api_status'] = page.locator('.online_status_text').first.inner_text()[:40]
        try:
            before = page.locator('#chat .mes').count()
            page.fill('#send_textarea', '我回来了，灯塔还亮着吗？')
            page.evaluate("() => $('#send_but').trigger('click')")
            page.wait_for_function("(n) => document.querySelectorAll('#chat .mes').length >= n + 2 && getComputedStyle(document.getElementById('mes_stop')).display === 'none'", arg=before, timeout=40000)
            time.sleep(2)
            info['reply'] = page.locator('#chat .mes .mes_text').last.inner_text()[:90]
            info['status_bars'] = page.locator('#chat .lina-status').count()
        except Exception as e:
            info['reply'] = 'FAILED ' + str(e)[:160]
        info['mes_count'] = page.locator('#chat .mes').count()
        page.evaluate("() => { const d = document.getElementById('WorldInfo'); if (d && d.classList.contains('openDrawer')) $('#WI-SP-button .drawer-toggle').trigger('click'); }")
        time.sleep(1.5)
        page.screenshot(path=OUT + '_chat.png')
        if '--no-reload' not in sys.argv:
            time.sleep(2)
            page.reload(wait_until='load')
            ready(page)
            popups(page)
            time.sleep(2)
            info['after_reload_has_lina'] = page.locator('.character_select', has_text='Lina').count() > 0
            try:
                if page.locator('#chat .mes').count() < 3:
                    page.evaluate("() => $('.character_select').filter((i,e)=>$(e).find('.ch_name').text().includes('Lina')).first().trigger('click')")
                    time.sleep(3)
                info['after_reload_mes'] = page.locator('#chat .mes').count()
                info['after_reload_api'] = page.locator('.online_status_text').first.inner_text()[:40]
            except Exception as e:
                info['after_reload_mes'] = 'FAILED ' + str(e)[:120]
            page.screenshot(path=OUT + '_reload.png')
        ctx.close(); b.close()
    calls = []
    for e in json.load(open(OUT + '.har'))['log']['entries']:
        rq, rs = e['request'], e['response']; url = rq['url']
        if not url.startswith(BASE):
            calls.append({'ext': url[:100], 'm': rq['method'], 's': rs['status']}); continue
        path = url[len(BASE):]; bare = path.split('?')[0]
        if rq['method'] == 'GET' and os.path.isfile(PUBLIC + bare) and bare != '/lib.js':
            continue
        c = rs.get('content', {}); text = c.get('text', ''); mime = c.get('mimeType', '')
        if c.get('encoding') == 'base64':
            raw = base64.b64decode(text); ln = len(raw)
            text = raw.decode('utf-8', 'replace') if ('json' in mime or 'text' in mime) else None
        else:
            ln = len(text.encode('utf-8'))
        pd = rq.get('postData') or {}
        calls.append({'m': rq['method'], 'p': path, 's': rs['status'], 'ct': mime, 'rct': pd.get('mimeType', ''), 'req': pd.get('text'), 'len': ln, 'body': text})
    json.dump({'info': info, 'errors': errors, 'calls': calls}, open(OUT + '.json', 'w'), ensure_ascii=False)
    print(json.dumps(info, ensure_ascii=False, indent=1))
    print('errors', len(errors))
    for e in list(dict.fromkeys(errors))[:10]:
        print('  ', e)
    if '--check' in sys.argv:
        ok = info.get('sw') and info.get('imported') is True and '莉娜' in str(info.get('reply')) and 'FAILED' not in str(info.get('first_mes'))
        if '--no-reload' not in sys.argv:
            ok = ok and info.get('after_reload_mes') == info.get('mes_count')
        print('CHECK', 'PASS' if ok else 'FAIL')
        sys.exit(0 if ok else 1)


main()
