"""The site's own files kept on the device: fetched once, then answered locally; opens without a connection; only files
that match the build's list are kept; a new build takes over carrying the unchanged files along; "keep everything".
Usage: shellcheck.py DIST [SUBFOLDER]   (a folder made by build.py; the test serves a copy of it itself, so it can count
requests, cut the connection and publish a "new version"; with SUBFOLDER the copy is served as /SUBFOLDER/)"""
import json, os, shutil, sys, tempfile, threading, time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit
from playwright.sync_api import sync_playwright
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from build import stamp                                     # the same listing step the build uses

PORT = 8058
SUB = sys.argv[2].strip('/') + '/' if len(sys.argv) > 2 else ''
BASE = f'http://127.0.0.1:{PORT}/{SUB}'.rstrip('/')
results, asked = [], []
def check(name, ok, detail=''):
    results.append(bool(ok)); print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  -> ' + str(detail)[:500].replace('\n', ' | ')), flush=True)


class Site(SimpleHTTPRequestHandler):
    def do_GET(self):
        path = unquote(urlsplit(self.path).path).lstrip('/')
        asked.append(path[len(SUB):] if path.startswith(SUB) else '(outside) ' + path)
        super().do_GET()
    def end_headers(self):
        # What Cloudflare sends for site files: the browser's own cache must ask again every time, so only the
        # service worker's kept copies can spare the site a request.
        self.send_header('Cache-Control', 'public, max-age=0, must-revalidate'); super().end_headers()
    def log_message(self, *args): pass
class Server(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

top = Path(tempfile.mkdtemp(prefix='shellcheck-')) / 'top'
site = top / SUB if SUB else top
shutil.copytree(sys.argv[1], site, ignore=shutil.ignore_patterns('.wrangler', '.git'))
server = None
def online():
    global server
    server = Server(('127.0.0.1', PORT), partial(Site, directory=str(top)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
def offline():
    server.shutdown(); server.server_close()
listing = lambda: json.loads((site / 'stweb-data/files.json').read_text(encoding='utf-8'))
listed = lambda: [path for path in asked if path in listing()['files']]


def popups(page, rounds=4):
    for _ in range(rounds):
        ok = page.locator('dialog[open] .popup-button-ok')
        if ok.count() == 0:
            break
        ok.last.click()
        time.sleep(1)


def boot(page, timeout=120000):
    page.wait_for_function("() => !!document.getElementById('send_textarea') && !document.getElementById('preloader')", timeout=timeout)
    time.sleep(2); popups(page)
    page.wait_for_function("() => !!window.__stwebSimple", timeout=60000)
    time.sleep(3)


STATUS = "async () => (await fetch('stweb-data/shell')).json()"
KEPT = "async (rel) => { for (const name of await caches.keys()) if (name.startsWith('stweb-shell-') && await (await caches.open(name)).match(new URL(rel, document.baseURI).href)) return true; return false; }"
HAD = "async (root) => { const out = []; for (const name of await caches.keys()) if (name.startsWith('stweb-shell-')) for (const r of await (await caches.open(name)).keys()) out.push(decodeURIComponent(new URL(r.url).pathname.slice(root.length))); return out; }"
GET = "async (rel) => { try { const r = await fetch(rel + '?t=' + Date.now()); return { status: r.status, text: (await r.text()).slice(-40) }; } catch (e) { return { status: 0, text: String(e) }; } }"

online()
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CHROME', '/usr/bin/google-chrome'), headless=True, args=['--no-sandbox'])
    page = browser.new_context(viewport={'width': 1280, 'height': 900}).new_page()
    errors = []
    page.on('pageerror', lambda e: None if '$ is not defined' in str(e) else errors.append(str(e)[:240]))

    # ----- first visit: everything comes from the site and is kept -----
    page.goto(BASE + '/', wait_until='load'); boot(page)
    first, status = len(listed()), page.evaluate(STATUS)
    check('the first visit fetches the files from the site', first > 150, first)
    check('and keeps them on the device, under this build', status['build'] == listing()['build'] and status['total'] == len(listing()['files']) and status['kept'] > 150, status)

    # ----- second visit: nothing of the site is asked for again -----
    asked.clear(); t = time.time()
    page.reload(wait_until='load'); boot(page)
    again, others = listed(), sorted(set(asked) - set(listing()['files']))
    check('opening the page again asks the site for none of its files', again == [], again[:8])
    check('all that still goes to the site is the check for a new version', set(others) <= {'sw.js', 'cloud/me', 'stweb-data/files.json'} and 'sw.js' in others, others)

    # ----- no connection -----
    offline(); asked.clear()
    page.reload(wait_until='load'); boot(page)
    home = page.evaluate("() => document.getElementById('stweb-simple').innerText")
    check('without a connection the page still opens', 'Seraphina' in home and '连接模型' in home, home[:200])
    page.click('#stweb-simple [data-act="character"]:has-text("Seraphina")'); page.wait_for_selector('#stweb-simple [data-act="continue"]'); page.click('#stweb-simple [data-act="continue"]')
    try:
        page.wait_for_function("() => document.querySelectorAll('#chat .mes').length > 0 && __stwebSimple.view === 'chat'", timeout=30000)
    except Exception:
        pass
    time.sleep(1); popups(page)
    check('and a chat can be opened', page.evaluate("() => document.querySelectorAll('#chat .mes').length") > 0, page.evaluate("() => __stwebSimple.view"))
    part = page.evaluate("async () => { try { const r = await fetch('sounds/message.mp3', { headers: { Range: 'bytes=10-109' } }); return { status: r.status, range: r.headers.get('Content-Range'), bytes: (await r.arrayBuffer()).byteLength }; } catch (e) { return { status: 0, range: String(e) }; } }")
    check('a sound asked for in pieces is answered from the kept file', part['status'] == 206 and part['bytes'] == 100 and str(part['range']).startswith('bytes 10-109/'), part)
    online()

    # ----- only what matches the build's list is kept -----
    spare = next(rel for rel in sorted(listing()['files']) if rel.startswith('locales/') and not page.evaluate(KEPT, rel))
    original = (site / spare).read_bytes()
    (site / spare).write_bytes(original + b'\n \n')
    got = page.evaluate(GET, spare)
    check('a file that differs from the list is passed on but not kept', got['status'] == 200 and not page.evaluate(KEPT, spare), [spare, got])
    (site / spare).write_bytes(original)
    page.evaluate(GET, spare); time.sleep(1.5)
    check('the file as listed is kept', page.evaluate(KEPT, spare), spare)

    # ----- a new version -----
    before = page.evaluate(STATUS)
    had = set(page.evaluate(HAD, '/' + SUB))
    with open(site / 'stweb-data/simple-ui.js', 'a', encoding='utf-8') as file:
        file.write('\nwindow.__stwebMarker = 2;\n')
    build, _ = stamp(site)
    asked.clear()
    page.reload(wait_until='load'); boot(page)
    check('right after publishing, the open page is still the old version', page.evaluate("() => window.__stwebMarker") is None and build != before['build'], [build, before['build']])
    seen = None; t = time.time()
    while time.time() - t < 90 and not seen:
        time.sleep(2)
        seen = page.evaluate("() => [...document.querySelectorAll('#toast-container .toast')].map(t => t.innerText.replace(/\\n/g, ' / ')).filter(t => t.includes('更新'))")
    check('the page says when the new version is ready', bool(seen), seen)
    fetched = listed()
    if seen:
        with page.expect_navigation(timeout=30000):
            page.click('#toast-container .toast:has-text("更新")')
        boot(page)
    after = page.evaluate(STATUS)
    names = page.evaluate("async () => (await caches.keys()).filter(n => n.startsWith('stweb-shell-'))")
    check('after a refresh the new version runs', page.evaluate("() => window.__stwebMarker") == 2 and after['build'] == build, [page.evaluate("() => window.__stwebMarker"), after])
    again = [rel for rel in fetched if rel in had and rel != 'stweb-data/simple-ui.js']
    check('of the files already on the device, only the changed one was fetched again', 'stweb-data/simple-ui.js' in fetched and again == [] and after['kept'] >= before['kept'], [fetched[:8], again[:8], before['kept'], after['kept']])
    check('the old version\'s files are gone from the device', names == ['stweb-shell-' + build], names)

    # ----- keep everything -----
    page.click('#stweb-simple-bar [data-bar="home"]') if page.evaluate("() => __stwebSimple.view") == 'chat' else None
    page.wait_for_selector('#stweb-simple [data-act="keep-all"]', timeout=15000)
    page.click('#stweb-simple [data-act="keep-all"]')
    t = time.time(); full = None
    while time.time() - t < 240:
        time.sleep(3)
        full = page.evaluate(STATUS)
        if full['kept'] >= full['total'] and not full['filling']:
            break
    check('"keep the rest too" brings every file of the site onto the device', full and full['kept'] == full['total'], full)
    offline()
    unused = next(rel for rel in sorted(listing()['files'], reverse=True) if rel.startswith('locales/') and rel != spare)
    got = page.evaluate(GET, unused)
    page.reload(wait_until='load'); boot(page)
    home = page.evaluate("() => document.getElementById('stweb-simple').innerText")
    check('then a file never used before is there without a connection', got['status'] == 200, [unused, got])
    check('and the home says the site works without a connection', '没网也能打开' in home, home[-300:])
    online()

    # ----- signing in again goes through the site, not the kept files -----
    asked.clear()
    page.goto(BASE + '/stweb-data/signin.html?t=' + str(int(time.time() * 1000)), wait_until='load')
    try:
        page.wait_for_function("(root) => location.pathname === root && !!window.__stwebSimple", arg='/' + SUB, timeout=60000)
    except Exception:
        pass
    check('the sign-in page is fetched from the site and leads back to the tavern', 'stweb-data/signin.html' in asked and page.evaluate("() => location.pathname") == '/' + SUB and page.evaluate("() => !!window.__stwebSimple"), [asked[:5], page.url])
    check('no page errors', not errors, errors[:4])
    browser.close()
offline()
shutil.rmtree(top.parent, ignore_errors=True)
print(('CHECK PASS ' if all(results) else 'CHECK FAIL ') + f'{sum(results)}/{len(results)}')
sys.exit(0 if all(results) else 1)
