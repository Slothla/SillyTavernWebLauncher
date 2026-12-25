"""Cross-device sync, end to end: several separate browser profiles ("devices") against one local cloud.
Usage: synccheck.py BASE MOCK
  BASE: the built site served by `wrangler dev` with TEAM_DOMAIN=MOCK and POLICY_AUD=test-aud
  MOCK: tests/accessmock.mjs, the stand-in for the e-mail sign-in
Only synthetic data and fake keys are used."""
import json, os, sys, time, urllib.parse, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright
BASE, MOCK = sys.argv[1].rstrip('/'), sys.argv[2].rstrip('/')
HOST = urllib.parse.urlparse(BASE).hostname
CARD = (Path(__file__).resolve().parent / 'testcard.json').read_text(encoding='utf-8')
results = []
def check(name, ok, detail=''):
    results.append(bool(ok)); print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  -> ' + str(detail)[:400]), flush=True)
def mint(email, **extra):
    return urllib.request.urlopen(MOCK + '/mint?' + urllib.parse.urlencode({'email': email, **extra})).read().decode()

HELPERS = r"""
window.T = {
  async H() { return { 'Content-Type': 'application/json', 'X-CSRF-Token': (await (await fetch('csrf-token')).json()).token }; },
  async post(p, b) { return fetch(p, { method: 'POST', headers: await T.H(), body: JSON.stringify(b ?? {}) }); },
  async json(p, b) { return (await T.post(p, b)).json(); },
  async form(p, fields) { const fd = new FormData(); for (const [k, v] of Object.entries(fields)) fd.append(k, v); return fetch(p, { method: 'POST', headers: { 'X-CSRF-Token': (await T.H())['X-CSRF-Token'] }, body: fd }); },
  async status() { return (await fetch('stweb-data/sync/status')).json(); },
  async tick(list) { return (await fetch('stweb-data/sync/tick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ list }) })).json(); },
  async cloudList() { return (await fetch('cloud/list')).json(); },
  async cloudBytes(id) {
    const r = await fetch('cloud/o/' + id.split('/').map(encodeURIComponent).join('/'));
    let bytes = new Uint8Array(await r.arrayBuffer());
    if (r.headers.get('X-Stweb-Enc') === 'gzip') bytes = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    return bytes;
  },
  async cloudText(id) { return new TextDecoder('latin1').decode(await T.cloudBytes(id)); },
  async settings() { return JSON.parse((await T.json('api/settings/get')).settings); },
  async chat(name) { return T.json('api/chats/get', { avatar_url: 'Lina.png', file_name: name }); },
  async saveChat(name, lines) { return T.post('api/chats/save', { avatar_url: 'Lina.png', file_name: name, chat: [{ user_name: 'User', character_name: 'Lina', create_date: 'test', chat_metadata: {} }, ...lines.map(mes => ({ name: 'Lina', is_user: false, mes, send_date: 'test' }))] }); },
  async names() { return (await T.json('api/characters/all')).map(c => c.name).sort(); },
  // change settings the way the app does, so its own next save does not undo the change
  async mark(marker) { const c = SillyTavern.getContext(); c.powerUserSettings.sync_marker = marker; c.saveSettingsDebounced(); await new Promise(r => setTimeout(r, 2500)); },
  // a reverse-proxy preset, typed in the way a user would
  async proxy(name, url, password) { $('#openai_reverse_proxy_name').val(name); $('#openai_reverse_proxy').val(url).trigger('input'); $('#openai_proxy_access_key').val(password).trigger('input'); $('#save_proxy').trigger('click'); SillyTavern.getContext().saveSettingsDebounced(); await new Promise(r => setTimeout(r, 2500)); },
  async proxyState() { const s = await T.settings(), p = (s.proxies || []).find(x => x.name === 'TestProxy') || {}; return { marker: s.power_user.sync_marker, url: p.url, listed: p.password, selected: s.selected_proxy?.password, field: $('#openai_proxy_access_key').val() }; },
};
"""

def device(browser, email=None, token=None):
    context = browser.new_context(viewport={'width': 1280, 'height': 900})
    if email or token: context.add_cookies([{'name': 'CF_Authorization', 'value': token or mint(email), 'domain': HOST, 'path': '/'}])
    context.add_init_script(HELPERS)
    return context, context.new_page()
def boot(page):
    page.goto(BASE + '/', wait_until='load')
    page.wait_for_function("() => !!document.getElementById('send_textarea') && !!window.$ && !!window.T", timeout=120000)
    time.sleep(4)
    for _ in range(2):
        ok = page.locator('dialog[open] .popup-button-ok')
        try:
            if ok.count(): ok.last.click(timeout=3000); time.sleep(1.5)
        except Exception: pass                                   # the popup closed by itself
    time.sleep(2)
def settle(page, limit=90):
    """Upload everything this device still has to send."""
    last = None
    for _ in range(limit):
        last = page.evaluate("() => T.tick(false)")
        if last['state'] != 'ok' or (last['pending'] == 0 and not last['phase']): return last
        time.sleep(1)
    return last
def lines(chat): return [m.get('mes') for m in chat[1:]] if isinstance(chat, list) else chat

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), headless=True, args=['--no-sandbox'])

    # ---- device A: first device of a@, creates everything ----
    ctxA, A = device(browser, 'a@example.invalid'); boot(A)
    st = settle(A)
    check('A: signed in and syncing', st['state'] == 'ok' and st['joined'] and st['account'] == 'a@example.invalid', st)
    A.evaluate("""async (CARD) => {
        // a card with a real picture: import the JSON, export it as PNG, and import that instead
        let r = await (await T.form('api/characters/import', { avatar: new File([CARD], 'Lina.json', { type: 'application/json' }), file_type: 'json' })).json();
        const png = await (await T.post('api/characters/export', { format: 'png', avatar_url: r.file_name + '.png' })).blob();
        await T.post('api/characters/delete', { avatar_url: r.file_name + '.png', delete_chats: true });
        await T.form('api/characters/import', { avatar: new File([png], 'Lina.png', { type: 'image/png' }), file_type: 'png' });
        await T.saveChat('sync test', ['hello from A']);
        await T.post('api/worldinfo/edit', { name: 'Sync Lore', data: { entries: { 0: { uid: 0, key: ['x'], content: 'lore from A' } } } });
        await T.post('api/presets/save', { apiId: 'openai', name: 'SyncPreset', preset: { temperature: 0.42 } });
        await T.form('api/avatars/upload', { avatar: new File([png], 'p.png', { type: 'image/png' }), overwrite_name: 'sync-persona.png' });
        await T.post('api/secrets/write', { key: 'api_key_openrouter', value: 'sk-test-not-real', label: 'test' });
        await T.proxy('TestProxy', 'https://proxy.example.invalid/v1', 'pw-not-real-A'); await T.mark('A1');
    }""", CARD)
    st = settle(A)
    check('A: everything uploaded, and the used space is known without asking the cloud again', st['pending'] == 0 and st['state'] == 'ok' and st['used'] > 1000, st)
    listing = A.evaluate("() => T.cloudList()")
    ids = sorted(i['id'] for i in listing['items'] if not i['deleted'])
    want = ['characters/Lina.png', 'charpng/Lina.png', 'chats/Lina/sync test', 'worlds/Sync Lore', 'files/User Avatars/sync-persona.png', 'kv/settings', 'kv/presets']
    check('cloud holds card, picture, chat, lorebook, persona picture, settings and presets', all(w in ids for w in want), ids)
    check('nothing about keys is in the cloud listing', not any('secret' in i.lower() for i in ids), ids)
    leaked = A.evaluate("""async (ids) => { const hits = []; for (const id of ids) { const t = await T.cloudText(id); if (t.includes('sk-test-not-real') || t.includes('pw-not-real')) hits.push(id); } return hits; }""", ids)
    check('no fake key or proxy password inside any cloud object', leaked == [], leaked)
    pic = A.evaluate("async () => { const b = await T.cloudBytes('charpng/Lina.png'); const t = new TextDecoder('latin1').decode(b); return [b[0], b[1], b[2], b[3], t.includes('chara\\0'), t.includes('ccv3\\0'), b.length]; }")
    check('the cloud picture is a PNG without the card text inside', pic[:4] == [137, 80, 78, 71] and not pic[4] and not pic[5], pic)
    check('A: wand menu shows the state', A.evaluate("() => document.querySelector('#stweb_sync_item [data-label]')?.textContent") == '云同步：已同步', A.evaluate("() => document.querySelector('#stweb_sync_item')?.outerHTML"))

    A.evaluate("() => document.getElementById('stweb_sync_item').click()")
    try: A.wait_for_selector('#stweb_sync_panel', timeout=8000); panel = A.evaluate("() => document.getElementById('stweb_sync_panel').innerText")
    except Exception: panel = ''
    check('A: the sync panel opens and names the account', 'a@example.invalid' in panel and 'API Key 不会上传' in panel, panel)
    A.evaluate("() => document.querySelector('dialog[open] .popup-button-ok')?.click()"); time.sleep(1)

    # ---- device B: same account, empty browser ----
    ctxB, B = device(browser, 'a@example.invalid'); boot(B)
    got = B.evaluate("""async () => ({ names: await T.names(), chat: await T.chat('sync test'), world: (await T.json('api/worldinfo/get', { name: 'Sync Lore' })).entries?.[0]?.content,
        s: await T.settings(), proxy: await T.proxyState(), presets: (await T.json('api/settings/get')).openai_setting_names, avatars: await T.json('api/avatars/get'),
        secret: (await T.json('api/secrets/read')).api_key_openrouter, card: await T.json('api/characters/get', { avatar_url: 'Lina.png' }),
        pic: [...new Uint8Array(await (await fetch('characters/Lina.png')).arrayBuffer()).slice(0, 4)], persona: (await (await fetch('User%20Avatars/sync-persona.png')).blob()).size, status: await T.status() })""")
    check('B: the card arrived', 'Lina' in got['names'] and got['card'].get('name') == 'Lina' and len(got['card'].get('data', {}).get('extensions', {}).get('regex_scripts', [])) > 0, got['names'])
    check('B: its picture arrived', got['pic'] == [137, 80, 78, 71], got['pic'])
    check('B: the chat arrived', lines(got['chat']) == ['hello from A'], got['chat'])
    check('B: the lorebook arrived', got['world'] == 'lore from A', got['world'])
    check('B: the preset arrived', 'SyncPreset' in (got['presets'] or []), got['presets'])
    check('B: the persona picture arrived', 'sync-persona.png' in got['avatars'] and got['persona'] > 100, (got['avatars'], got['persona']))
    check('B: settings arrived', got['s']['power_user'].get('sync_marker') == 'A1', got['s']['power_user'].get('sync_marker'))
    check('B: the proxy preset came along, without its password, and no key', not got['secret'] and got['proxy']['url'] == 'https://proxy.example.invalid/v1' and got['proxy']['listed'] == '' and not got['proxy']['selected'] and not got['proxy']['field'], (got['secret'], got['proxy']))
    check('B: joined without anything left to upload', got['status']['joined'] and got['status']['state'] == 'ok', got['status'])
    # the exported card on B must carry the card text again, although the cloud picture did not
    exported = B.evaluate("""async () => { const png = await (await T.post('api/characters/export', { format: 'png', avatar_url: 'Lina.png' })).blob();
        const r = await (await T.form('api/characters/import', { avatar: new File([png], 'Lina-copy.png', { type: 'image/png' }), file_type: 'png' })).json();
        const c = await T.json('api/characters/get', { avatar_url: r.file_name + '.png' }); await T.post('api/characters/delete', { avatar_url: r.file_name + '.png', delete_chats: true }); return c.description; }""")
    check('B: exporting the card still gives a complete card file', exported == got['card'].get('description') and bool(exported), exported)

    # ---- B changes things; A learns about it and gets them after a reload ----
    B.evaluate("""async () => { await T.saveChat('sync test', ['hello from A', 'reply from B']);
        await T.proxy('TestProxy', 'https://proxy.example.invalid/v1', 'pw-not-real-B'); await T.mark('B1'); }""")
    settle(B)
    st = A.evaluate("() => T.tick(true)")
    check('A: is told that another device changed something', st['news'] >= 2, st)
    try: A.wait_for_function("() => [...document.querySelectorAll('#toast-container .toast-title')].some(e => e.textContent.includes('其他设备有更新'))", timeout=25000); seen = True
    except Exception: seen = False
    check('A: a notice offers to refresh', seen, A.evaluate("() => document.querySelector('#toast-container')?.innerText"))
    boot(A)
    time.sleep(4)                                                # let the app load and save on its own first
    got = A.evaluate("async () => ({ chat: await T.chat('sync test'), proxy: await T.proxyState(), secret: (await T.json('api/secrets/read')).api_key_openrouter })")
    check('A: got the new message after the reload', lines(got['chat']) == ['hello from A', 'reply from B'], got['chat'])
    want = {'marker': 'B1', 'url': 'https://proxy.example.invalid/v1', 'listed': 'pw-not-real-A', 'selected': 'pw-not-real-A', 'field': 'pw-not-real-A'}
    check('A: got the changed settings, and kept its own key and proxy password', got['proxy'] == want and bool(got['secret']), (got['proxy'], got['secret']))
    # B points the same preset at another address: A's password must not follow it there
    B.evaluate("() => T.proxy('TestProxy', 'https://elsewhere.example.invalid/v1', 'pw-not-real-B')"); settle(B); boot(A); time.sleep(4)
    got = A.evaluate("() => T.proxyState()")
    check("A: a proxy whose address was changed elsewhere does not get A's old password", got['url'] == 'https://elsewhere.example.invalid/v1' and not got['listed'] and not got['selected'] and not got['field'], got)

    # ---- both devices change the same chat without reloading ----
    boot(B)
    A.evaluate("() => T.saveChat('sync test', ['hello from A', 'reply from B', 'A again'])"); settle(A)
    B.evaluate("() => T.saveChat('sync test', ['hello from A', 'reply from B', 'B again'])"); st = settle(B)
    chatsB = B.evaluate("async () => (await T.json('api/characters/chats', { avatar_url: 'Lina.png' })).map(c => c.file_name)")
    copy = next((c[:-6] for c in chatsB if '另一台设备' in c), None)
    gotB = B.evaluate("async (copy) => ({ mine: await T.chat('sync test'), other: copy ? await T.chat(copy) : null })", copy)
    check('B: clash on one chat keeps both versions', lines(gotB['mine'])[-1] == 'B again' and gotB['other'] and lines(gotB['other'])[-1] == 'A again', (chatsB, gotB))
    check('B: the clash is reported', any('两台设备' in n['text'] for n in st['notes']), st['notes'])
    settle(B); boot(A)
    gotA = A.evaluate("async (copy) => ({ mine: await T.chat('sync test'), other: await T.chat(copy) })", copy)
    check('A: sees both versions too', lines(gotA['mine'])[-1] == 'B again' and lines(gotA['other'])[-1] == 'A again', gotA)
    hist = A.evaluate("async () => (await (await fetch('cloud/h/' + ['chats', 'Lina', 'sync test'].map(encodeURIComponent).join('/'))).json()).items.length")
    check('the cloud kept the replaced version as a snapshot', hist >= 1, hist)

    # ---- deletions travel, and a deleted default does not come back on a new device ----
    A.evaluate("""async () => { await T.post('api/worldinfo/delete', { name: 'Sync Lore' }); await T.post('api/chats/delete', { avatar_url: 'Lina.png', chatfile: 'sync test.jsonl' });
        const all = await T.json('api/characters/all'); const s = all.find(c => c.name === 'Seraphina'); if (s) await T.post('api/characters/delete', { avatar_url: s.avatar, delete_chats: true }); }""")
    settle(A); boot(B)
    gotB = B.evaluate("async () => ({ chats: (await T.json('api/characters/chats', { avatar_url: 'Lina.png' })).map(c => c.file_name), worlds: (await T.json('api/settings/get')).world_names, names: await T.names() })")
    check('B: the deleted chat and lorebook are gone', 'sync test.jsonl' not in gotB['chats'] and 'Sync Lore' not in gotB['worlds'], gotB)
    check('B: the deleted default character is gone', 'Seraphina' not in gotB['names'] and 'Lina' in gotB['names'], gotB['names'])
    ctxC, C = device(browser, 'a@example.invalid'); boot(C)
    namesC = C.evaluate("() => T.names()")
    check('C (new device): gets the card and does not bring the deleted default back', namesC == ['Lina'], namesC)

    # ---- another account ----
    ctxD, D = device(browser, 'b@example.invalid'); boot(D)
    gotD = D.evaluate("async () => ({ names: await T.names(), list: (await T.cloudList()).items.map(i => i.id), status: await T.status() })")
    check('D (another e-mail): sees none of it', gotD['names'] == ['Seraphina'] and not any('Lina' in i for i in gotD['list']) and gotD['status']['account'] == 'b@example.invalid', gotD)

    # ---- sign-in problems never get in the way of the site itself ----
    ctxE, E = device(browser); boot(E)
    gotE = E.evaluate("async () => ({ names: await T.names(), status: await T.status() })")
    check('E (not signed in): the site works on its own and says sync is off', gotE['names'] == ['Seraphina'] and gotE['status']['state'] == 'no-login', gotE)
    ctxC.clear_cookies(); ctxC.add_cookies([{'name': 'CF_Authorization', 'value': mint('a@example.invalid', ttl=-10), 'domain': HOST, 'path': '/'}])
    C.evaluate("() => T.saveChat('offline chat', ['written while signed out'])")
    st = C.evaluate("() => T.tick(true)")
    check('C: an expired sign-in is noticed, the change waits', st['state'] == 'signin' and st['pending'] >= 1, st)
    # The page opens from the files kept on the device, so an expired sign-in no longer stops it at the door: it has to say so itself.
    visited = []
    C.on('framenavigated', lambda frame: visited.append(frame.url) if frame == C.main_frame else None)
    boot(C)
    try:
        C.wait_for_function("() => [...document.querySelectorAll('#toast-container .toast')].some(t => t.innerText.includes('登录过期'))", timeout=30000)
    except Exception:
        pass
    shown = C.evaluate("() => ({ toasts: [...document.querySelectorAll('#toast-container .toast')].map(t => t.innerText.replace(/\\n/g, ' / ')), ready: !!document.getElementById('send_textarea') })")
    kept = C.evaluate("async () => { for (const name of await caches.keys()) if (name.startsWith('stweb-shell-')) return !!await (await caches.open(name)).match(new URL('stweb-data/st-index.html', document.baseURI).href); return null; }")
    check('C: with the sign-in expired the page still opens and offers to sign in again', shown['ready'] and any('登录过期' in t for t in shown['toasts']) and C.evaluate("async () => (await T.status()).state") == 'signin', shown)
    check("C: SillyTavern's page itself is among the files kept on the device", kept is True, kept)
    visited.clear()
    try:
        C.click('#toast-container .toast:has-text("登录过期")')
        C.wait_for_function("() => !!document.getElementById('send_textarea') && !!window.$ && !!window.T && !location.pathname.includes('signin')", timeout=60000)
    except Exception:
        pass
    time.sleep(3)
    check('C: the offer leads through the sign-in page of the site and back', any('stweb-data/signin' in url for url in visited) and not C.url.rstrip('/').endswith('signin') and 'signin' not in C.url, visited[:4])
    ctxC.clear_cookies(); ctxC.add_cookies([{'name': 'CF_Authorization', 'value': mint('a@example.invalid'), 'domain': HOST, 'path': '/'}])
    st = settle(C)
    listed = C.evaluate("async () => (await T.cloudList()).items.filter(i => !i.deleted).map(i => i.id)")
    check('C: after signing in again the waiting change goes up', st['state'] == 'ok' and st['pending'] == 0 and 'chats/Lina/offline chat' in listed, (st, listed))
    ctxC.clear_cookies(); ctxC.add_cookies([{'name': 'CF_Authorization', 'value': mint('b@example.invalid'), 'domain': HOST, 'path': '/'}])
    C.evaluate("() => T.saveChat('offline chat', ['written while signed out', 'and under the wrong account'])")
    st = settle(C, 5)
    listD = D.evaluate("async () => (await T.cloudList()).items.map(i => i.id)")
    check("C: signed in as someone else, nothing goes into that person's cloud", st['state'] == 'mismatch' and not any('Lina' in i for i in listD), (st['state'], listD))

    # ---- someone who played before signing in joins an account that already has data ----
    ctxG, G = device(browser, 'f@example.invalid'); boot(G)
    G.evaluate("async (CARD) => { await T.form('api/characters/import', { avatar: new File([CARD], 'Lina.json', { type: 'application/json' }), file_type: 'json' }); await T.saveChat('shared', ['from G']); }", CARD)
    settle(G)
    ctxF, F = device(browser); boot(F)
    F.evaluate("async (CARD) => { await T.form('api/characters/import', { avatar: new File([CARD], 'Lina.json', { type: 'application/json' }), file_type: 'json' }); await T.saveChat('shared', ['from F, before signing in']); await T.saveChat('only F', ['kept']); }", CARD)
    before = F.evaluate("() => T.tick(true)")
    ctxF.add_cookies([{'name': 'CF_Authorization', 'value': mint('f@example.invalid'), 'domain': HOST, 'path': '/'}])
    boot(F); st = settle(F)
    chatsF = F.evaluate("async () => (await T.json('api/characters/chats', { avatar_url: 'Lina.png' })).map(c => c.file_name.slice(0, -6))")
    mineF = next((c for c in chatsF if '本机副本' in c), None)
    gotF = F.evaluate("async (copy) => ({ shared: await T.chat('shared'), copy: copy ? await T.chat(copy) : null, only: await T.chat('only F'), names: await T.names() })", mineF)
    check('F: nothing was uploaded while signed out', before['state'] == 'no-login' and before['pending'] >= 1, before)
    check('F: after signing in, both versions of the clashing chat exist', lines(gotF['shared']) == ['from G'] and gotF['copy'] and lines(gotF['copy']) == ['from F, before signing in'] and lines(gotF['only']) == ['kept'], (chatsF, gotF))
    check('F: joined and uploaded what only it had', st['state'] == 'ok' and st['joined'] and st['pending'] == 0 and gotF['names'].count('Lina') == 1, (st['state'], st['pending'], gotF['names']))
    boot(G)
    gotG = G.evaluate("async (copy) => ({ only: await T.chat('only F'), copy: await T.chat(copy), shared: await T.chat('shared') })", mineF)
    check("G: receives F's chats and keeps its own", lines(gotG['only']) == ['kept'] and lines(gotG['copy']) == ['from F, before signing in'] and lines(gotG['shared']) == ['from G'], gotG)
    browser.close()
print('CHECK', 'PASS' if all(results) else 'FAIL', f'{sum(results)}/{len(results)}'); sys.exit(0 if all(results) else 1)
