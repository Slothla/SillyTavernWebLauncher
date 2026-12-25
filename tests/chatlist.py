"""Several chats with one character: start a second chat, see both in "Manage chat files", search, switch back, reload,
then rename, export, import and delete from that window. Needs a profile that has no Lina chats yet.
Usage: chatlist.py BASE
Works against the real Node server and against the static + Service Worker build alike."""
import os, sys, time
from pathlib import Path
from playwright.sync_api import sync_playwright
BASE = sys.argv[1].rstrip('/')
CARD = str(Path(__file__).resolve().parent / 'testcard.json')
results = []
def check(name, ok, detail=''):
    results.append(bool(ok)); print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  -> ' + str(detail)[:400]), flush=True)

READY = "() => { const p = document.getElementById('preloader'); return !!window.$ && !!document.getElementById('send_textarea') && (!p || getComputedStyle(p).display === 'none'); }"
OPEN = "() => $('.character_select').filter((i, e) => $(e).find('.ch_name').text().includes('Lina')).first().trigger('click')"
CHAT_ID = "() => String(SillyTavern.getContext().chatId || '')"
SAY = "async (text) => { const c = SillyTavern.getContext(); await c.executeSlashCommandsWithOptions('/send ' + text); await c.saveChat(); }"
LIST = """() => [...document.querySelectorAll('#select_chat_div .select_chat_block')].map(e => ({ name: e.getAttribute('file_name'), current: e.getAttribute('highlight') === 'true',
    text: e.querySelector('.select_chat_block_mes')?.textContent || '', count: e.querySelector('.chat_messages_num')?.textContent || '' }))"""
TEXTS = "() => [...document.querySelectorAll('#chat .mes .mes_text')].map(e => e.textContent).join(' | ')"


def popups(page, rounds=4):
    for _ in range(rounds):
        ok = page.locator('dialog[open] .popup-button-ok')
        if ok.count() == 0:
            break
        ok.last.click()
        time.sleep(1)


def open_window(page):
    page.evaluate("() => $('#option_select_chat').trigger('click')")
    page.wait_for_function("() => getComputedStyle(document.getElementById('shadow_select_chat_popup')).display !== 'none'", timeout=15000)
    time.sleep(1.5)


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), headless=True, args=['--no-sandbox'])
    page = browser.new_context(viewport={'width': 1280, 'height': 900}).new_page()
    errors = []
    # the real server answers 500 for AI Horde when it has no internet; that is not what this test is about
    page.on('pageerror', lambda e: None if 'Internal S' in str(e) else errors.append(str(e)[:200]))
    page.goto(BASE + '/', wait_until='load')
    page.wait_for_function("() => !!document.getElementById('send_textarea')", timeout=90000)
    page.wait_for_function(READY, timeout=90000)
    time.sleep(2); popups(page); time.sleep(1)
    page.set_input_files('#character_import_file', CARD)
    page.wait_for_function("() => [...document.querySelectorAll('.character_select .ch_name')].some(e => e.textContent.includes('Lina'))", timeout=30000)
    popups(page)
    page.evaluate(OPEN)
    page.wait_for_function("() => document.querySelectorAll('#chat .mes').length > 0 && !!SillyTavern.getContext().chatId", timeout=30000)
    time.sleep(1); popups(page)
    first = page.evaluate(CHAT_ID)
    page.evaluate(SAY, '暗号甲 灯塔还亮着')
    time.sleep(1)

    page.evaluate("() => $('#option_start_new_chat').trigger('click')")
    time.sleep(1); popups(page)
    try:
        page.wait_for_function("(old) => { const id = String(SillyTavern.getContext().chatId || ''); return id && id !== old; }", arg=first, timeout=20000)
    except Exception as error:
        check('a second chat with the same character starts', False, error)
    second = page.evaluate(CHAT_ID)
    check('a second chat with the same character starts', second and second != first, [first, second])
    time.sleep(1); popups(page)
    page.evaluate(SAY, '暗号乙 码头起雾了')
    time.sleep(1)

    open_window(page)
    rows = page.evaluate(LIST)
    names = [r['name'] for r in rows]
    check('"Manage chat files" lists both chats', sorted(names) == sorted([first, second]), rows)
    check('the list marks the chat that is open', [r['name'] for r in rows if r['current']] == [second], rows)
    check('each entry shows its own last message', any('暗号甲' in r['text'] for r in rows if r['name'] == first) and any('暗号乙' in r['text'] for r in rows if r['name'] == second), rows)
    check('each entry shows how many messages it has', all(r['count'].strip().startswith('2') for r in rows), rows)

    page.fill('#select_chat_search', '暗号甲')
    time.sleep(2.5)
    found = [r['name'] for r in page.evaluate(LIST)]
    check('searching the list finds the chat that has the words', found == [first], found)
    page.fill('#select_chat_search', '没有这句话的对话')
    time.sleep(2.5)
    check('searching for words no chat has finds nothing', page.evaluate(LIST) == [], page.evaluate(LIST))
    page.fill('#select_chat_search', '')
    time.sleep(2.5)
    check('clearing the search brings both back', len(page.evaluate(LIST)) == 2, page.evaluate(LIST))

    page.evaluate("(name) => $('#select_chat_div .select_chat_block').filter((i, e) => e.getAttribute('file_name') === name).first().trigger('click')", first)
    try:
        page.wait_for_function("(name) => String(SillyTavern.getContext().chatId || '') === name", arg=first, timeout=20000)
    except Exception:
        pass
    time.sleep(1.5)
    texts = page.evaluate(TEXTS)
    check('picking the older chat switches back to it', page.evaluate(CHAT_ID) == first and '暗号甲' in texts and '暗号乙' not in texts, [page.evaluate(CHAT_ID), texts[-200:]])

    page.reload(wait_until='load')
    page.wait_for_function("() => !!document.getElementById('send_textarea')", timeout=90000)
    page.wait_for_function(READY, timeout=90000)
    time.sleep(2); popups(page)
    page.evaluate(OPEN)
    page.wait_for_function("() => document.querySelectorAll('#chat .mes').length > 0 && !!SillyTavern.getContext().chatId", timeout=30000)
    time.sleep(1.5); popups(page)
    check('after a reload the character opens the chat last used', page.evaluate(CHAT_ID) == first and '暗号甲' in page.evaluate(TEXTS), [page.evaluate(CHAT_ID), first])
    open_window(page)
    check('after a reload both chats are still listed', sorted(r['name'] for r in page.evaluate(LIST)) == sorted([first, second]), page.evaluate(LIST))

    # the buttons each entry carries: rename, export (raw file and plain text), import, delete
    ROW = "(name) => $('#select_chat_div .select_chat_block').filter((i, e) => e.getAttribute('file_name') === name).first()"
    page.evaluate("(name) => (%s)(name).find('.renameChatButton').trigger('click')" % ROW, second)
    page.wait_for_selector('dialog[open] .popup-input', timeout=10000)
    page.fill('dialog[open] .popup-input', '码头那一晚')
    page.locator('dialog[open] .popup-button-ok').last.click()
    try:
        page.wait_for_function("() => [...document.querySelectorAll('#select_chat_div .select_chat_block')].some(e => e.getAttribute('file_name') === '码头那一晚')", timeout=15000)
    except Exception:
        pass
    time.sleep(1.5)
    names = sorted(r['name'] for r in page.evaluate(LIST))
    check('renaming a chat in the window keeps it, under the new name', names == sorted([first, '码头那一晚']), names)

    saved = {}
    for kind, button in (('jsonl', '.exportRawChatButton'), ('txt', '.exportChatButton')):
        try:
            with page.expect_download(timeout=15000) as got:
                page.evaluate("(a) => (%s)(a[0]).find(a[1]).trigger('click')" % ROW, ['码头那一晚', button])
            path = f'/tmp/chatlist-export.{kind}'
            got.value.save_as(path)
            saved[kind] = open(path, encoding='utf-8').read()
        except Exception as error:
            saved[kind] = 'FAILED ' + str(error)[:200]
        time.sleep(1)
    raw = [line for line in saved['jsonl'].split('\n') if line.strip()]
    check('exporting the raw chat file gives the header and its messages', len(raw) == 3 and 'chat_metadata' in raw[0] and '暗号乙' in raw[-1], saved['jsonl'][:300])
    check('exporting as plain text gives "name: text" lines', '暗号乙 码头起雾了' in saved['txt'] and ': ' in saved['txt'] and 'chat_metadata' not in saved['txt'], saved['txt'][:300])

    before = len(page.evaluate(LIST))
    page.set_input_files('#chat_import_file', '/tmp/chatlist-export.jsonl')
    try:
        page.wait_for_function("(n) => document.querySelectorAll('#select_chat_div .select_chat_block').length > n", arg=before, timeout=15000)
    except Exception:
        pass
    time.sleep(1.5)
    rows = page.evaluate(LIST)
    imported = [r for r in rows if 'imported' in r['name']]
    check('importing that file back adds it as one more chat', len(rows) == before + 1 and len(imported) == 1 and '暗号乙' in imported[0]['text'], rows)

    if imported:
        page.evaluate("(name) => (%s)(name).find('.PastChat_cross').trigger('click')" % ROW, imported[0]['name'])
        page.wait_for_selector('dialog[open] .popup-button-ok', timeout=10000)
        page.locator('dialog[open] .popup-button-ok').last.click()
        try:
            page.wait_for_function("(n) => document.querySelectorAll('#select_chat_div .select_chat_block').length === n", arg=before, timeout=15000)
        except Exception:
            pass
        time.sleep(1.5)
    names = sorted(r['name'] for r in page.evaluate(LIST))
    check('deleting a chat removes only that one', names == sorted([first, '码头那一晚']), names)
    check('no page errors', not errors, errors[:3])
    browser.close()

print(f'{sum(results)}/{len(results)} checks passed')
sys.exit(0 if all(results) else 1)
