"""Lists without reading everything: chat figures and recent chats come from summaries, and with "load a card's content
when it is opened" switched on the card list carries no card bodies while opening and generating still get the whole card.
Usage: lazycheck.py BASE   (needs tests/mockllm.py on port 8020)"""
import json, os, sys, time, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright
BASE = sys.argv[1].rstrip('/')
HERE = Path(__file__).resolve().parent
MOCK = 'http://127.0.0.1:8020'
S = '#stweb-simple '
results = []
def check(name, ok, detail=''):
    results.append(bool(ok)); print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  -> ' + str(detail)[:500]), flush=True)


def popups(page, rounds=4):
    for _ in range(rounds):
        ok = page.locator('dialog[open] .popup-button-ok')
        if ok.count() == 0:
            break
        ok.last.click()
        time.sleep(1)


def boot(page):
    page.wait_for_function("() => !!document.getElementById('send_textarea') && !document.getElementById('preloader')", timeout=120000)
    time.sleep(2); popups(page)
    page.wait_for_function("() => !!window.__stwebSimple", timeout=60000)
    time.sleep(2)


def soft(page, script, arg=None, timeout=20000):
    try:
        page.wait_for_function(script, arg=arg, timeout=timeout)
        return True
    except Exception:
        return False


def say(page, text):
    page.fill('#send_textarea', text)
    page.evaluate("() => $('#send_but').trigger('click')")
    soft(page, "(t) => SillyTavern.getContext().chat.some(m => m.is_user && m.mes === t)", arg=text)
    time.sleep(1)
    soft(page, "() => { const c = SillyTavern.getContext(); const m = c.chat[c.chat.length - 1]; return m && !m.is_user && getComputedStyle(document.getElementById('mes_stop')).display === 'none' && !c.isGenerating?.(); }", timeout=40000)
    time.sleep(2.5)


LIST = """async () => { const h = SillyTavern.getContext().getRequestHeaders(), text = await (await fetch('/api/characters/all', { method: 'POST', headers: h, body: '{}' })).text(), all = JSON.parse(text);
    const lina = all.find(c => c.name === 'Lina') || {}, bulky = all.find(c => c.name === 'Bulky') || {};
    return { bytes: text.length, count: all.length, shallow: all.map(c => !!c.shallow), linaKeys: Object.keys(lina).sort(), described: typeof lina.description === 'string' && lina.description.includes('灯塔看守人'),
        bulkyBody: (bulky.description || '').length, chat: lina.chat, chat_size: lina.chat_size, date_last_chat: lina.date_last_chat, tags: lina.tags, dataName: lina.data?.name, names: all.map(c => c.name) }; }"""
RECENT = """async () => { const h = SillyTavern.getContext().getRequestHeaders(); const list = await (await fetch('/api/chats/recent', { method: 'POST', headers: h, body: JSON.stringify({ max: 10 }) })).json();
    return list.map(c => ({ avatar: c.avatar, file: c.file_name, items: c.chat_items, mes: String(c.mes).slice(0, 60) })); }"""
OPEN_LINA = """() => { const c = SillyTavern.getContext(), i = c.characters.findIndex(x => x.name === 'Lina'); return { index: i, shallow: !!c.characters[i]?.shallow, hasBody: typeof c.characters[i]?.description === 'string' && c.characters[i].description.length > 0,
    open: String(c.characterId) === String(i), mes: document.querySelectorAll('#chat .mes').length }; }"""
STORES = """async (action) => { const db = await new Promise((done, fail) => { const r = indexedDB.open('stweb'); r.onsuccess = () => done(r.result); r.onerror = () => fail(r.error); });
    const run = (store, mode, fn) => new Promise((done, fail) => { const t = db.transaction(store, mode), q = fn(t.objectStore(store)); t.oncomplete = () => done(q?.result); t.onerror = () => fail(t.error); });
    let out = null;
    if (action === 'wipe') await run('meta', 'readwrite', s => s.clear());
    if (action === 'age') { const keys = await run('meta', 'readonly', s => s.getAllKeys()), key = keys.find(k => k.startsWith('chats/Lina/')), old = await run('meta', 'readonly', s => s.get(key)); await run('meta', 'readwrite', s => s.put({ ...old, items: 0, mes: 'stale', updated: 1 }, key)); }
    out = { meta: await run('meta', 'readonly', s => s.count()), chats: await run('chats', 'readonly', s => s.count()), cards: await run('characters', 'readonly', s => s.count()) };
    db.close(); return out; }"""

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), headless=True, args=['--no-sandbox'])
    page = browser.new_context(viewport={'width': 1280, 'height': 900}).new_page()
    errors = []
    page.on('pageerror', lambda e: None if '$ is not defined' in str(e) else errors.append(str(e)[:240]))
    page.goto(BASE + '/', wait_until='load')
    boot(page)
    start = bool(page.evaluate("async () => (await (await fetch('stweb-data/options')).json()).lazyCards"))

    page.select_option(S + '[data-form="source"]', 'custom')
    page.fill(S + '[data-form="url"]', MOCK + '/v1'); page.fill(S + '[data-form="model"]', 'mock-model'); page.fill(S + '[data-form="key"]', 'sk-test-not-real')
    page.click(S + '[data-act="connect"]')
    soft(page, "() => { const s = SillyTavern.getContext().onlineStatus; return s && s !== 'no_connection'; }", timeout=30000)
    bulky = {'spec': 'chara_card_v3', 'spec_version': '3.0', 'data': {'name': 'Bulky', 'description': '很长的设定。' * 50000, 'personality': '', 'scenario': '', 'first_mes': '你好。', 'mes_example': '', 'creator_notes': '', 'system_prompt': '',
             'post_history_instructions': '', 'alternate_greetings': [], 'tags': ['bulky'], 'creator': 'test', 'character_version': '1', 'extensions': {}}}
    Path('/tmp/lazycheck-bulky.json').write_text(json.dumps(bulky, ensure_ascii=False), encoding='utf-8')
    for path, name in ((str(HERE / 'testcard.json'), 'Lina'), ('/tmp/lazycheck-bulky.json', 'Bulky')):
        with page.expect_file_chooser() as chooser:
            page.click(S + '[data-act="import"]')
        chooser.value.set_files(path)
        soft(page, "(n) => [...document.querySelectorAll('#stweb-simple [data-act=character]')].some(e => e.innerText.trim() === n)", arg=name, timeout=30000)
        time.sleep(1); popups(page)
    page.click(S + '[data-act="character"]:has-text("Lina")'); page.wait_for_selector(S + '[data-act="continue"]'); page.click(S + '[data-act="continue"]')
    soft(page, "() => document.querySelectorAll('#chat .mes').length > 0 && __stwebSimple.view === 'chat'", timeout=30000)
    time.sleep(1.5); popups(page); time.sleep(1)
    say(page, '我回来了，灯塔还亮着吗？')

    # ----- figures and recent chats come from the summaries -----
    full = page.evaluate(LIST)
    recent = page.evaluate(RECENT)
    counts = page.evaluate(STORES, 'count')
    check('every card and chat has a summary', counts['meta'] == counts['chats'] + counts['cards'] and counts['chats'] >= 1, counts)
    check('the card list carries how much and when a character last chatted', full['chat_size'] > 100 and full['date_last_chat'] > 1e12, full)
    check('recent chats show the chat with its last message and message count', any(r['avatar'] == 'Lina.png' and r['items'] == 3 and '你回来了' in r['mes'] for r in recent), recent)
    if start:
        check('this build loads card contents on demand by default', all(full['shallow']), full['shallow'])
        full = dict(full, bytes=0)
        page.reload(wait_until='load'); boot(page)
        soft(page, "() => { const s = SillyTavern.getContext().onlineStatus; return s && s !== 'no_connection'; }", timeout=30000)
    else:
        check('by default every card comes whole', not any(full['shallow']) and full['described'] and full['bulkyBody'] > 100000, {k: full[k] for k in ('shallow', 'described', 'bulkyBody')})
        # ----- switch "load a card's content when it is opened" on, from the simple home -----
        page.click('#stweb-simple-bar [data-bar="home"]')
        page.wait_for_selector(S + '[data-set="lazy"]')
        page.click(S + '[data-set="lazy"]')
        soft(page, "async () => (await (await fetch('stweb-data/options')).json()).lazyCards === true")
        check('the switch on the simple home is saved for this device', page.evaluate("async () => (await (await fetch('stweb-data/options')).json()).lazyCards") is True and page.locator(S + '[data-set="lazy"][aria-checked="true"]').count() == 1, '')
        page.reload(wait_until='load'); boot(page)
        soft(page, "() => { const s = SillyTavern.getContext().onlineStatus; return s && s !== 'no_connection'; }", timeout=30000)

    lazy = page.evaluate(LIST)
    check('with it on, the list holds only what a list shows of each card', all(lazy['shallow']) and 'description' not in lazy['linaKeys'] and 'json_data' not in lazy['linaKeys'] and lazy['bulkyBody'] == 0, lazy)
    check('name, picture, tags, current chat and the chat figures are still there', lazy['dataName'] == 'Lina' and lazy['chat'] == full['chat'] and lazy['tags'] == full['tags'] and lazy['chat_size'] == full['chat_size'] and lazy['date_last_chat'] == full['date_last_chat'] and lazy['names'] == full['names'], [lazy, full])
    if not start:
        check('the list answer is a fraction of the size', lazy['bytes'] * 20 < full['bytes'], [lazy['bytes'], full['bytes']])
    before = page.evaluate(OPEN_LINA)
    check('a card that is not open has no body in the page', before['shallow'] and not before['hasBody'] and not before['open'], before)
    home = page.evaluate("() => document.getElementById('stweb-simple').innerText")
    check('the simple home still lists the cards and the recent chat', 'Lina' in home and 'Bulky' in home and '继续聊天' in home, home[:200])

    page.click(S + '.sts-item[data-file]')
    soft(page, "() => { const c = SillyTavern.getContext(); return c.characterId !== undefined && c.characters[c.characterId].name === 'Lina' && document.querySelectorAll('#chat .mes').length >= 3; }", timeout=30000)
    time.sleep(1.5); popups(page)
    after = page.evaluate(OPEN_LINA)
    check('opening it fetches the whole card and shows the chat', after['open'] and not after['shallow'] and after['hasBody'] and after['mes'] >= 3, after)
    say(page, '第二句：码头起雾了')
    log = json.loads(urllib.request.urlopen(MOCK + '/_log').read())
    last = [entry for entry in log if entry.get('path', '').endswith('/chat/completions')][-1]
    check("the model was sent the card's description", last.get('card') is True, last)
    others = page.evaluate("() => { const c = SillyTavern.getContext(); return c.characters.filter(x => x.name !== 'Lina').map(x => [x.name, !!x.shallow]); }")
    check('the other cards stay unloaded', all(flag for _, flag in others) and len(others) >= 2, others)

    # ----- summaries repair themselves -----
    page.evaluate(STORES, 'wipe')
    again, recent = page.evaluate(LIST), page.evaluate(RECENT)
    counts = page.evaluate(STORES, 'count')
    check('summaries that went missing are made again from the data', counts['meta'] == counts['chats'] + counts['cards'] and again['chat_size'] > lazy['chat_size'] and again['names'] == full['names']
          and any(r['avatar'] == 'Lina.png' and r['items'] == 5 and '你回来了' in r['mes'] for r in recent), [counts, again, recent])
    page.evaluate(STORES, 'age')
    stale = page.evaluate(RECENT)
    page.evaluate("async () => { const c = SillyTavern.getContext(), ch = c.characters[c.characterId]; await fetch('/api/chats/get', { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify({ ch_name: ch.name, file_name: ch.chat, avatar_url: ch.avatar }) }); }")
    fixed = page.evaluate(RECENT)
    check('a summary that fell behind is corrected when its chat is opened', any(r['mes'] == 'stale' for r in stale) and any(r['avatar'] == 'Lina.png' and r['items'] == 5 and '你回来了' in r['mes'] for r in fixed), [stale, fixed])

    if not start:
        page.click('#stweb-simple-bar [data-bar="home"]')
        page.wait_for_selector(S + '[data-set="lazy"]')
        page.click(S + '[data-set="lazy"]')
        soft(page, "async () => (await (await fetch('stweb-data/options')).json()).lazyCards === false")
        page.reload(wait_until='load'); boot(page)
        back = page.evaluate(LIST)
        check('switching it off again brings whole cards back', not any(back['shallow']) and back['described'] and back['bulkyBody'] > 100000, {k: back[k] for k in ('shallow', 'described', 'bulkyBody')})
    check('no page errors', not errors, errors[:4])
    browser.close()

print(('CHECK PASS ' if all(results) else 'CHECK FAIL ') + f'{sum(results)}/{len(results)}')
sys.exit(0 if all(results) else 1)
