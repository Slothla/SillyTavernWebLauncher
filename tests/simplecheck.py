"""Simple mode: the plain home screen in front of SillyTavern, the character page with several chats, the plain-words
hints, switching to the full interface and back, small avatar pictures, and that extensions still render underneath.
Usage: simplecheck.py BASE   (needs tests/mockllm.py on port 8020 and the pre-installed Tavern Helper)"""
import base64, json, os, struct, sys, time, urllib.request, zlib
from pathlib import Path
from playwright.sync_api import sync_playwright
BASE = sys.argv[1].rstrip('/')
HERE = Path(__file__).resolve().parent
MOCK = 'http://127.0.0.1:8020'
results = []
def check(name, ok, detail=''):
    results.append(bool(ok)); print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  -> ' + str(detail)[:500]), flush=True)


def card(name, first_mes):
    return {'spec': 'chara_card_v3', 'spec_version': '3.0', 'data': {'name': name, 'description': 'synthetic test card', 'personality': '', 'scenario': '', 'mes_example': '', 'first_mes': first_mes,
            'creator_notes': '', 'system_prompt': '', 'post_history_instructions': '', 'alternate_greetings': [], 'tags': [], 'creator': 'test', 'character_version': '1', 'extensions': {}}}


def big_png(path, data, width=1024, height=1536):
    """A full-size card picture with the card inside, written without any imaging library."""
    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body) & 0xffffffff)
    rows = b''.join(b'\x00' + bytes((x * 255 // width, y * 255 // height, (x + y) % 256)[c] for x in range(width) for c in range(3)) for y in range(0, height, 64))
    lines = [rows[i:i + 1 + width * 3] for i in range(0, len(rows), 1 + width * 3)]
    raw = b''.join(lines[y // 64] for y in range(height))
    text = b'chara\x00' + base64.b64encode(json.dumps(data).encode())
    Path(path).write_bytes(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'tEXt', text) + chunk(b'IEND', b''))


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


S = '#stweb-simple '
STATE = """() => { const root = document.getElementById('stweb-simple'), bar = document.getElementById('stweb-simple-bar'), r = root.getBoundingClientRect(), c = SillyTavern.getContext();
    return { view: __stwebSimple.view, simple: __stwebSimple.simple, home: getComputedStyle(root).display !== 'none', covers: r.width >= innerWidth - 1 && r.height >= innerHeight - 1,
        bar: getComputedStyle(bar).display !== 'none', icons: getComputedStyle(document.getElementById('top-settings-holder')).display !== 'none', text: root.innerText,
        online: c.onlineStatus, chat: String(c.chatId || ''), who: c.characterId === undefined ? '' : c.characters[c.characterId].name, mes: document.querySelectorAll('#chat .mes').length }; }"""
HINT = "() => { const h = document.getElementById('stweb-hint'); return { shown: !!h && !h.hidden && getComputedStyle(h).display !== 'none', text: h ? h.innerText : '' }; }"
LAST = "() => { const c = SillyTavern.getContext().chat; const m = c[c.length - 1] || {}; return { user: !!m.is_user, mes: String(m.mes || ''), thought: String(m.extra?.reasoning || '').length }; }"
SET = "() => { const s = SillyTavern.getContext().chatCompletionSettings; return { limit: Number(s.openai_max_tokens), effort: s.reasoning_effort, stream: !!s.stream_openai, source: s.chat_completion_source }; }"
ROWS = "() => [...document.querySelectorAll('#stweb-simple .sts-item[data-file]')].map(e => ({ file: e.dataset.file, text: e.innerText.replace(/\\s+/g, ' '), last: !!e.querySelector('.sts-pill:not(.sts-plain)') }))"


def soft(page, script, arg=None, timeout=15000):
    try:
        page.wait_for_function(script, arg=arg, timeout=timeout)
        return True
    except Exception:
        return False


def wait_reply(page, timeout=40000):
    page.wait_for_function("() => { const c = SillyTavern.getContext(); const m = c.chat[c.chat.length - 1]; return m && !m.is_user && getComputedStyle(document.getElementById('mes_stop')).display === 'none' && !c.isGenerating?.(); }", timeout=timeout)
    time.sleep(1.5)


def say(page, text):
    page.fill('#send_textarea', text)
    page.evaluate("() => $('#send_but').trigger('click')")
    page.wait_for_function("() => { const c = SillyTavern.getContext().chat; return c.length && c.some(m => m.is_user); }", timeout=15000)
    time.sleep(1)
    wait_reply(page)


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), headless=True, args=['--no-sandbox'])
    context = browser.new_context(viewport={'width': 390, 'height': 844}, has_touch=True, is_mobile=True)
    page = context.new_page()
    errors = []
    # A card front-end loads its own libraries from a CDN inside its frame; when the test machine cannot reach it, the frame
    # reports "$ is not defined". That is the frame's business, not the page's.
    page.on('pageerror', lambda e: None if '$ is not defined' in str(e) else errors.append(str(e)[:240]))
    notes = []
    page.on('console', lambda m: notes.append(m.text[:300]) if m.text.startswith('stweb') else None)
    page.goto(BASE + '/', wait_until='load')
    boot(page)

    # ----- first visit -----
    s = page.evaluate(STATE)
    check('first visit opens on the simple home', s['simple'] and s['view'] == 'home' and s['home'], s)
    check('the home screen covers the whole window', s['covers'], s)
    check("SillyTavern's row of icons is folded away", not s['icons'], s)
    check('a first visit is walked through in three steps', '三步开聊' in s['text'] and '连接模型' in s['text'] and '导入角色卡' in s['text'], s['text'][:200])
    check('no model is connected yet, and the home says so', s['online'] == 'no_connection' and '未连接' in s['text'], [s['online'], s['text'][:120]])

    # ----- not connected: say it in plain words where the person is about to type -----
    page.click(S + '[data-act="character"]:has-text("Seraphina")')
    page.wait_for_selector(S + '[data-act="continue"]')
    page.click(S + '[data-act="continue"]')
    soft(page, "() => document.querySelectorAll('#chat .mes').length > 0 && __stwebSimple.view === 'chat'", timeout=30000)
    time.sleep(1.5); popups(page)
    s, h = page.evaluate(STATE), page.evaluate(HINT)
    check('opening a character from the home shows its chat with a slim bar on top', s['view'] == 'chat' and not s['home'] and s['bar'] and not s['icons'] and s['who'] == 'Seraphina', s)
    check('with no model connected, a notice above the input says so', h['shown'] and '还没连上模型' in h['text'], h)
    page.click('#stweb-hint [data-hint="fix"]')
    soft(page, "() => __stwebSimple.view === 'home'", timeout=10000)
    time.sleep(1)
    check('its button leads to the connect form', page.locator(S + '[data-form="key"]').is_visible(), page.evaluate(STATE)['text'][:200])

    # ----- connect a model through the form (a mock, with a made-up key) -----
    page.select_option(S + '[data-form="source"]', 'custom')
    page.fill(S + '[data-form="url"]', MOCK + '/v1')
    page.fill(S + '[data-form="model"]', 'mock-model')
    page.fill(S + '[data-form="key"]', 'sk-test-not-real')
    page.click(S + '[data-act="connect"]')
    soft(page, "() => { const s = SillyTavern.getContext().onlineStatus; return s && s !== 'no_connection'; }", timeout=30000)
    time.sleep(2.5)
    s = page.evaluate(STATE)
    check('the form connects the model', s['online'] != 'no_connection' and '模型已连接' in s['text'] and 'mock-model' in s['text'], [s['online'], s['text'][:160]])
    check('once connected the form is put away and the key is not left in the page', page.locator(S + '[data-form="key"]').count() == 0 and 'sk-test-not-real' not in page.evaluate("() => document.getElementById('stweb-simple').innerHTML"), '')
    check('it chose the service in SillyTavern itself', page.evaluate(SET)['source'] == 'custom', page.evaluate(SET))

    # ----- import cards from the home -----
    big = '/tmp/simplecheck-big.png'
    big_png(big, card('Biggie', '大图卡的第一句话。'))
    framed = '/tmp/simplecheck-framed.json'
    Path(framed).write_text(json.dumps(card('Framed', '界面测试：\n```html\n<html><body><div id="o">frame</div></body></html>\n```'), ensure_ascii=False), encoding='utf-8')
    for path, name in ((str(HERE / 'testcard.json'), 'Lina'), (big, 'Biggie'), (framed, 'Framed')):
        with page.expect_file_chooser() as chooser:
            page.click(S + '[data-act="import"]')
        chooser.value.set_files(path)
        try:
            page.wait_for_selector(S + f'[data-act="character"]:has-text("{name}")', timeout=30000)
        except Exception:
            pass
        time.sleep(1); popups(page)
    names = page.evaluate("() => [...document.querySelectorAll('#stweb-simple [data-act=character]')].map(e => e.innerText.trim())")
    check('cards imported from the home appear there', all(n in names for n in ('Lina', 'Biggie', 'Framed')), names)
    sizes = page.evaluate("""async () => { const size = src => new Promise(done => { const i = new Image(); i.onload = () => done([i.naturalWidth, i.naturalHeight]); i.onerror = () => done([0, 0]); i.src = src; });
        return { small: await size('/thumbnail?type=avatar&file=Biggie.png&t=' + Date.now()), whole: await size('/characters/Biggie.png?t=' + Date.now()),
                 shown: [...document.querySelectorAll('#stweb-simple img.sts-face')].filter(i => i.src.includes('Biggie')).map(i => [i.naturalWidth, i.naturalHeight])[0] }; }""")
    check('lists get a small copy of a big card picture', sizes['small'] == [192, 288] and sizes['shown'] == [192, 288], sizes)
    check('the picture itself is kept whole', sizes['whole'] == [1024, 1536], sizes)

    # ----- chat, and an empty reply explained -----
    page.click(S + '[data-act="character"]:has-text("Lina")')
    page.wait_for_selector(S + '[data-act="continue"]')
    check('a character with no chats yet offers to start one', '还没聊过' in page.evaluate(STATE)['text'] and page.locator(S + '[data-act="new"]').count() == 0, page.evaluate(STATE)['text'][:120])
    page.click(S + '[data-act="continue"]')
    soft(page, "() => document.querySelectorAll('#chat .mes').length > 0 && SillyTavern.getContext().characters[SillyTavern.getContext().characterId]?.name === 'Lina'", timeout=30000)
    time.sleep(1.5); popups(page); time.sleep(1)
    first = page.evaluate(STATE)['chat']
    say(page, '我回来了，灯塔还亮着吗？')
    check('a message gets its reply in simple mode', '你回来了' in page.evaluate(LAST)['mes'] and not page.evaluate(HINT)['shown'], [page.evaluate(LAST), page.evaluate(HINT)])
    page.evaluate("() => $('#openai_max_tokens').val(300).trigger('input')")
    say(page, '这次你想很久再回答')
    time.sleep(1.5)
    last, h = page.evaluate(LAST), page.evaluate(HINT)
    check('the mock model answered with thinking only', last['mes'].strip() == '' and not last['user'], last)
    check('an empty reply is explained in plain words, with the cause', h['shown'] and '这条回复是空的' in h['text'] and '300' in h['text'], h)
    page.click('#stweb-hint [data-hint="fix"]')
    time.sleep(1)
    wait_reply(page)
    last, h = page.evaluate(LAST), page.evaluate(HINT)
    check('its button raises the limit and generates again, and the reply has text', page.evaluate(SET)['limit'] == 4096 and '你回来了' in last['mes'] and not h['shown'], [page.evaluate(SET), last, h])
    log = json.loads(urllib.request.urlopen(MOCK + '/_log').read())
    limits = [entry.get('limit') for entry in log if entry.get('path', '').endswith('/chat/completions')]
    check('the model was really asked with 300 and then with 4096', limits[-2:] == [300, 4096], limits)

    # ----- several chats with one character -----
    page.click('#stweb-simple-bar [data-bar="title"]')
    page.wait_for_selector(S + '[data-act="new"]')
    rows = page.evaluate(ROWS)
    check("the bar's title opens the character's page with its chat", len(rows) == 1 and rows[0]['file'] == first and rows[0]['last'] and '开始的对话' in rows[0]['text'], rows)
    page.click(S + '[data-act="new"]')
    soft(page, "(old) => { const id = String(SillyTavern.getContext().chatId || ''); return id && id !== old && __stwebSimple.view === 'chat'; }", arg=first, timeout=30000)
    time.sleep(1.5); popups(page)
    second = page.evaluate(STATE)['chat']
    say(page, '第二段对话的暗号是码头')
    page.click('#stweb-simple-bar [data-bar="home"]')
    soft(page, "() => __stwebSimple.view === 'home' && document.querySelectorAll('#stweb-simple .sts-item[data-file]').length >= 2", timeout=15000)
    rows = page.evaluate(ROWS)
    check('the home lists recent chats, both chats of the same character among them', {first, second} <= {r['file'] for r in rows} and rows[0]['file'] == second, rows)
    page.click(S + '[data-act="character"]:has-text("Lina")')
    page.wait_for_selector(S + '[data-form="chatQuery"]')
    rows = page.evaluate(ROWS)
    check('the character page lists both, the last used one marked', sorted(r['file'] for r in rows) == sorted([first, second]) and [r['file'] for r in rows if r['last']] == [second], rows)
    page.fill(S + '[data-form="chatQuery"]', '想很久')
    soft(page, "() => document.querySelectorAll('#stweb-simple .sts-item[data-file]').length === 1", timeout=10000)
    found = page.evaluate(ROWS)
    check('searching finds the chat where that was said', [r['file'] for r in found] == [first] and page.evaluate("() => document.activeElement?.dataset?.form") == 'chatQuery', found)
    page.fill(S + '[data-form="chatQuery"]', '')
    soft(page, "() => document.querySelectorAll('#stweb-simple .sts-item[data-file]').length === 2", timeout=10000)

    page.click(S + f'[data-act="menu"][data-file="{second}"]')
    page.click(S + '[data-act="rename"]')
    page.wait_for_selector('dialog[open] .popup-input', timeout=10000)
    page.fill('dialog[open] .popup-input', '码头那一晚')
    page.locator('dialog[open] .popup-button-ok').last.click()
    soft(page, "() => [...document.querySelectorAll('#stweb-simple .sts-item[data-file]')].some(e => e.dataset.file === '码头那一晚')", timeout=15000)
    rows = page.evaluate(ROWS)
    check('renaming keeps the chat, shows the chosen name and it stays the last used', sorted(r['file'] for r in rows) == sorted([first, '码头那一晚']) and [r['file'] for r in rows if r['last']] == ['码头那一晚'], rows)
    page.click(S + '.sts-item[data-file="码头那一晚"]')
    soft(page, "() => String(SillyTavern.getContext().chatId || '') === '码头那一晚' && document.querySelectorAll('#chat .mes').length >= 3", timeout=30000)
    time.sleep(1); popups(page)
    check('the renamed chat opens with its messages', '码头' in page.evaluate("() => [...document.querySelectorAll('#chat .mes .mes_text')].map(e => e.textContent).join(' ')"), page.evaluate(STATE))

    page.click('#stweb-simple-bar [data-bar="title"]')
    page.wait_for_selector(S + '[data-form="chatQuery"]')
    page.click(S + '[data-act="menu"][data-file="码头那一晚"]')
    with page.expect_download(timeout=15000) as got:
        page.click(S + '[data-act="export-txt"]')
    got.value.save_as('/tmp/simplecheck-export.txt')
    check('a chat can be exported as plain text', '码头' in open('/tmp/simplecheck-export.txt', encoding='utf-8').read(), open('/tmp/simplecheck-export.txt', encoding='utf-8').read()[:200])
    page.click(S + '[data-act="delete"]')
    page.wait_for_selector('dialog[open] .popup-button-ok', timeout=10000)
    page.locator('dialog[open] .popup-button-ok').last.click()
    soft(page, "() => document.querySelectorAll('#stweb-simple .sts-item[data-file]').length === 1", timeout=15000)
    rows = page.evaluate(ROWS)
    check('deleting the open chat removes only that one and the other becomes the last used', [r['file'] for r in rows] == [first] and rows[0]['last'], rows)
    page.click(S + '[data-act="continue"]')
    soft(page, "(name) => String(SillyTavern.getContext().chatId || '') === name && document.querySelectorAll('#chat .mes').length >= 3", arg=first, timeout=30000)
    time.sleep(1); popups(page)
    check('"continue" then opens the remaining chat', '想很久' in page.evaluate("() => [...document.querySelectorAll('#chat .mes .mes_text')].map(e => e.textContent).join(' ')"), page.evaluate(STATE))

    # ----- the three common settings -----
    page.click('#stweb-simple-bar [data-bar="home"]')
    page.wait_for_selector(S + '[data-set="limit"]')
    before = page.evaluate(SET)
    page.select_option(S + '[data-set="limit"]', '8192')
    page.select_option(S + '[data-set="effort"]', 'low')
    page.click(S + '[data-set="stream"]')
    time.sleep(1)
    after = page.evaluate(SET)
    check('the three common settings change SillyTavern\'s own settings', after['limit'] == 8192 and after['effort'] == 'low' and after['stream'] != before['stream'], [before, after])

    # ----- extensions still render underneath -----
    page.click(S + '[data-act="character"]:has-text("Framed")')
    page.wait_for_selector(S + '[data-act="continue"]')
    page.click(S + '[data-act="continue"]')
    soft(page, "() => SillyTavern.getContext().characters[SillyTavern.getContext().characterId]?.name === 'Framed' && document.querySelectorAll('#chat .mes').length > 0", timeout=30000)
    time.sleep(1); popups(page)
    try:
        page.wait_for_function("() => document.querySelectorAll('#chat iframe').length > 0", timeout=30000)
    except Exception:
        pass
    time.sleep(1)
    ext = page.evaluate("""() => { const f = document.querySelector('#chat iframe'), r = f?.getBoundingClientRect(), w = document.getElementById('extensionsMenuButton');
        return { helper: typeof window.TavernHelper, frames: document.querySelectorAll('#chat iframe').length, seen: !!r && r.width > 50 && r.height > 5 && document.elementFromPoint(r.x + r.width / 2, r.y + Math.min(r.height / 2, 20)) === f,
                 wand: !!w && getComputedStyle(w).display !== 'none' && w.getBoundingClientRect().width > 0, simple: __stwebSimple.simple, view: __stwebSimple.view }; }""")
    check("with simple mode on, Tavern Helper still renders a card's front-end in the chat", ext['simple'] and ext['view'] == 'chat' and ext['helper'] == 'object' and ext['frames'] >= 1 and ext['seen'], ext)
    check('the extensions (wand) menu next to the input is still there', ext['wand'], ext)

    # ----- the full interface and back -----
    page.click('#stweb-simple-bar [data-bar="full"]')
    time.sleep(1)
    s = page.evaluate(STATE)
    check('"完整界面" brings back the original interface', not s['simple'] and s['icons'] and not s['home'] and not s['bar'], s)
    page.evaluate("() => $('#openai_max_tokens').val(300).trigger('input')")
    say(page, '在完整界面里也想很久')
    time.sleep(1.5)
    h = page.evaluate(HINT)
    check('the empty-reply notice also works in the full interface', h['shown'] and '300' in h['text'] and not page.evaluate(STATE)['simple'], h)
    page.click('#stweb-hint [data-hint="fix"]')
    time.sleep(1); wait_reply(page)
    s = page.evaluate(STATE)
    check('and fixing it there stays in the full interface', '你回来了' in page.evaluate(LAST)['mes'] and not s['simple'] and s['icons'] and not s['home'], [page.evaluate(LAST), s])
    page.reload(wait_until='load'); boot(page)
    s = page.evaluate(STATE)
    check('that choice is remembered after a reload', not s['simple'] and s['icons'] and not s['home'], s)
    page.click('#stweb-simple-back')
    soft(page, "() => __stwebSimple.simple && __stwebSimple.view === 'home'", timeout=10000)
    time.sleep(1)
    s = page.evaluate(STATE)
    check('the house icon in the icon row leads back to simple mode', s['simple'] and s['home'] and not s['icons'] and '继续聊天' in s['text'] and '常用设置' in s['text'], s)
    page.reload(wait_until='load'); boot(page)
    soft(page, "() => { const s = SillyTavern.getContext().onlineStatus; return s && s !== 'no_connection' && document.getElementById('stweb-simple').innerText.includes('模型已连接'); }", timeout=30000)
    s = page.evaluate(STATE)
    check('and that is remembered too, with the model connected again by itself and the chats listed', s['simple'] and s['home'] and s['online'] != 'no_connection' and '模型已连接' in s['text'] and 'Lina' in s['text'], [s['online'], s['text'][:200]])
    check('no page errors', not errors, errors[:4])
    if notes: print('console notes:', notes[:6])
    browser.close()

print(('CHECK PASS ' if all(results) else 'CHECK FAIL ') + f'{sum(results)}/{len(results)}')
sys.exit(0 if all(results) else 1)
