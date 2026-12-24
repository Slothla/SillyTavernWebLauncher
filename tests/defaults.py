"""A first-time visitor should land on Chat Completion + OpenRouter and be able to chat after supplying a key.
Usage: defaults.py BASE   (the mock model must listen on 127.0.0.1:8020)"""
import json, os, sys, time, urllib.request
from playwright.sync_api import sync_playwright
BASE = sys.argv[1].rstrip('/')
out = {}
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), headless=True, args=['--no-sandbox'])
    page = b.new_context(viewport={'width': 1280, 'height': 900}).new_page()
    page.goto(BASE + '/', wait_until='load')
    page.wait_for_function("() => !!document.getElementById('send_textarea') && !!window.$", timeout=90000); time.sleep(5)
    for _ in range(2):
        ok = page.locator('dialog[open] .popup-button-ok')
        if ok.count(): ok.last.click(); time.sleep(2)
    time.sleep(3)
    out['main_api'] = page.evaluate("() => $('#main_api').val()")
    out['source'] = page.evaluate("() => $('#chat_completion_source').val()")
    # roomier limits than SillyTavern's own 300 / 4095, in the settings and in the built-in Default preset
    # (the pre-installed Tavern Helper raises the context further on its own, so only a lower bound is checked for it)
    out['limits'] = page.evaluate("() => { const o = SillyTavern.getContext().chatCompletionSettings; return [Number(o.openai_max_tokens), Number(o.openai_max_context)]; }")
    out['preset'] = page.evaluate("""async () => { const token = (await (await fetch('csrf-token')).json()).token;
        const all = await (await fetch('api/settings/get', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token }, body: '{}' })).json();
        const p = JSON.parse(all.openai_settings[all.openai_setting_names.indexOf('Default')]); return [p.openai_max_tokens, p.openai_max_context]; }""")
    page.evaluate("""async () => {
        const token = (await (await fetch('csrf-token')).json()).token, H = { 'Content-Type': 'application/json', 'X-CSRF-Token': token };
        await fetch('stweb-data/dev-source', { method: 'POST', headers: H, body: JSON.stringify({ source: 'openrouter', url: 'http://127.0.0.1:8020/v1' }) });
        await fetch('api/secrets/write', { method: 'POST', headers: H, body: JSON.stringify({ key: 'api_key_openrouter', value: 'sk-test-not-real', label: 'test' }) });
    }""")
    page.reload(wait_until='load'); time.sleep(7)
    page.evaluate("() => $('#api_button_openai').trigger('click')"); time.sleep(4)
    out['status'] = page.locator('.online_status_text').first.inner_text()[:30]
    page.evaluate("() => $('.character_select').filter((i,e)=>$(e).find('.ch_name').text().includes('Seraphina')).first().trigger('click')"); time.sleep(4)
    n = page.locator('#chat .mes').count()
    page.fill('#send_textarea', 'hello'); page.evaluate("() => $('#send_but').trigger('click')")
    try:
        page.wait_for_function("(n) => document.querySelectorAll('#chat .mes').length >= n + 2 && getComputedStyle(document.getElementById('mes_stop')).display === 'none'", arg=n, timeout=40000)
        out['reply'] = page.locator('#chat .mes .mes_text').last.inner_text()[:20]
    except Exception as e:
        out['reply'] = 'FAILED ' + str(e)[:100]
    # saved settings that point at an API this build cannot serve are steered back to Chat Completion
    page.evaluate("""async () => {
        const token = (await (await fetch('csrf-token')).json()).token, H = { 'Content-Type': 'application/json', 'X-CSRF-Token': token };
        const s = JSON.parse((await (await fetch('api/settings/get', { method: 'POST', headers: H, body: '{}' })).json()).settings);
        s.main_api = 'textgenerationwebui';
        await fetch('api/settings/save', { method: 'POST', headers: H, body: JSON.stringify(s) });
    }""")
    page.reload(wait_until='load'); time.sleep(7)
    out['guard'] = page.evaluate("() => [$('#main_api').val(), $('#main_api option[value=\"textgenerationwebui\"]').prop('disabled'), $('#chat_completion_source option[value=\"claude\"]').prop('disabled'), $('#chat_completion_source option[value=\"openrouter\"]').prop('disabled')]")
    b.close()
last = json.load(urllib.request.urlopen('http://127.0.0.1:8020/_log'))[-1]
out['title'], out['openrouter_fields'] = last.get('title'), [k for k in last.get('keys', []) if k in ('reasoning', 'plugins', 'provider', 'transforms')]
ok = out['main_api'] == 'openai' and out['source'] == 'openrouter' and '莉娜' in out['reply'] and out['title'] == 'SillyTavern' and 'reasoning' in out['openrouter_fields'] and out['guard'] == ['openai', True, True, False] and out['limits'][0] == 4096 and out['limits'][1] >= 128000 and out['preset'] == [4096, 128000]
print(json.dumps(out, ensure_ascii=False)); print('CHECK', 'PASS' if ok else 'FAIL'); sys.exit(0 if ok else 1)
