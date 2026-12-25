#!/usr/bin/env python3
"""Assemble a static, server-less SillyTavern.

  python3 build.py --st /path/to/SillyTavern --out dist [--extension /path/to/ext ...]

Needs: a SillyTavern checkout with `npm install` done, Python Playwright and a Chrome/Chromium binary.
What it does:
  1. starts the real server once on a throwaway data folder and records what a first run answers
     (default settings, presets, the bundled library file) -> stweb-data/fixtures.json, lib.js
  2. copies SillyTavern's public/ folder untouched, plus its default content (backgrounds, sample character)
  3. adds index.html (bootstrap), sw.js (the stand-in server) and any extensions to pre-install
"""
import argparse, base64, hashlib, json, os, re, shutil, signal, subprocess, sys, tempfile, time, urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent


def wait_http(url, seconds=90):
    end = time.time() + seconds
    while time.time() < end:
        try:
            with urllib.request.urlopen(url, timeout=3) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(1)
    raise SystemExit('SillyTavern server did not come up: ' + url)


def record(st, port, chrome):
    from playwright.sync_api import sync_playwright
    data = tempfile.mkdtemp(prefix='stweb-data-')
    base = f'http://127.0.0.1:{port}'
    server = subprocess.Popen(['node', 'server.js', '--port', str(port), '--browserLaunchEnabled', 'false', '--dataRoot', data],
                              cwd=st, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        wait_http(base + '/')
        lib = urllib.request.urlopen(base + '/lib.js', timeout=120).read()
        har = os.path.join(data, 'boot.har')
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=chrome, headless=True, args=['--no-sandbox'])
            ctx = browser.new_context(record_har_path=har, record_har_content='embed')
            page = ctx.new_page()
            page.goto(base + '/', wait_until='load')
            page.wait_for_function("() => { const p = document.getElementById('preloader'); return !!window.$ && (!p || getComputedStyle(p).display === 'none'); }", timeout=90000)
            time.sleep(3)
            ok = page.locator('dialog[open] .popup-button-ok')
            if ok.count():
                ok.last.click()
            time.sleep(5)
            page.evaluate("""async () => {
                const token = (await (await fetch('/csrf-token')).json()).token;
                await fetch('/api/sprites/get?name=Seraphina', { headers: { 'X-CSRF-Token': token } });
            }""")
            time.sleep(1)
            ctx.close(); browser.close()
    finally:
        os.killpg(server.pid, signal.SIGTERM)
    fixtures = {}
    for entry in json.load(open(har, encoding='utf-8'))['log']['entries']:
        rq, rs = entry['request'], entry['response']
        if not rq['url'].startswith(base):
            continue
        path = rq['url'][len(base):]
        bare, _, query = path.partition('?')
        if not (bare.startswith('/api/') or bare == '/version'):
            continue
        content = rs.get('content', {})
        body = content.get('text', '')
        if content.get('encoding') == 'base64':
            body = base64.b64decode(body).decode('utf-8', 'replace')
        item = {'s': rs['status'], 'ct': content.get('mimeType', ''), 'body': body}
        key = rq['method'] + ' ' + bare
        if key == 'POST /api/settings/get' and key in fixtures:
            continue                                   # keep the pristine first-run answer
        fixtures[key + '?' + query if query else key] = item
    shutil.rmtree(data, ignore_errors=True)
    return fixtures, lib


# Files that are not part of what a visitor's browser keeps: the worker itself (the browser handles its updates),
# the page that installs it, the list, and what only the hosting side reads.
NOT_LISTED = {'sw.js', 'index.html', '404.html', 'stweb-data/files.json', 'stweb-worker.mjs', 'wrangler.jsonc', '.assetsignore', '.nojekyll'}


def stamp(out):
    """List every file of the built site with a hash, and write the name of this exact set of files into sw.js.
    The service worker keeps the files it has fetched, checks each against this list before keeping it, and treats a
    different name as a new version. Run again after changing anything in the built folder."""
    out = Path(out)
    files, size = {}, 0
    for path in sorted(out.rglob('*')):
        rel = path.relative_to(out).as_posix()
        if path.is_file() and rel not in NOT_LISTED and not rel.startswith(('.git/', '.wrangler/')):
            files[rel] = hashlib.sha256(path.read_bytes()).hexdigest()[:16]
            size += path.stat().st_size
    worker = re.sub(r"const BUILD = '[^']*';", "const BUILD = '';", (out / 'sw.js').read_text(encoding='utf-8'), count=1)
    build = hashlib.sha256((worker + json.dumps(files, sort_keys=True)).encode('utf-8')).hexdigest()[:12]
    (out / 'sw.js').write_text(worker.replace("const BUILD = '';", f"const BUILD = '{build}';", 1), encoding='utf-8')
    (out / 'stweb-data/files.json').write_text(json.dumps({'build': build, 'size': size, 'files': files}, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    return build, len(files)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--st', required=True)
    ap.add_argument('--out', default='dist')
    ap.add_argument('--port', type=int, default=8011)
    ap.add_argument('--chrome', default=shutil.which('google-chrome') or shutil.which('chromium') or 'chromium')
    ap.add_argument('--extension', action='append', default=[], help='folder of a SillyTavern UI extension to pre-install (repeatable)')
    ap.add_argument('--lazy-cards', action='store_true', help='make "load a card\'s content when it is opened" the default for visitors who have not chosen')
    ap.add_argument('--cloudflare-name', default='sillytavernweblauncher', help='project name written to wrangler.jsonc')
    args = ap.parse_args()
    st, out = Path(args.st).resolve(), Path(args.out).resolve()
    fixtures, lib = record(str(st), args.port, args.chrome)
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(st / 'public', out)
    data = out / 'stweb-data'
    (data / 'worlds').mkdir(parents=True)
    (out / 'lib.js').write_bytes(lib)
    shutil.move(out / 'index.html', data / 'st-index.html')
    shutil.copy(HERE / 'src/index.html', out / 'index.html')
    shutil.copy(HERE / 'src/sw.js', out / 'sw.js')
    shutil.copy(HERE / 'src/sync-ui.js', data / 'sync-ui.js')
    shutil.copy(HERE / 'src/loading-ui.js', data / 'loading-ui.js')
    shutil.copy(HERE / 'src/simple-ui.js', data / 'simple-ui.js')
    shutil.copy(HERE / 'src/worker.mjs', out / 'stweb-worker.mjs')
    (data / 'fixtures.json').write_text(json.dumps(fixtures, ensure_ascii=False), encoding='utf-8')
    (data / 'defaults.json').write_text(json.dumps({'lazyCards': bool(args.lazy_cards)}), encoding='utf-8')
    content = st / 'default/content'
    shutil.copytree(content / 'backgrounds', out / 'backgrounds')
    (out / 'User Avatars').mkdir()
    shutil.copy(content / 'user-default.png', out / 'User Avatars/user-default.png')
    (out / 'characters').mkdir()
    shutil.copy(content / 'default_Seraphina.png', out / 'characters/default_Seraphina.png')
    shutil.copytree(content / 'Seraphina', out / 'characters/Seraphina')
    shutil.copy(content / 'user.css', out / 'css/user.css')
    shutil.copy(content / 'Eldoria.json', data / 'worlds/Eldoria.json')
    names = []
    for folder in args.extension:
        src = Path(folder).resolve()
        dest = out / 'scripts/extensions/third-party' / src.name
        shutil.copytree(src, dest, ignore=shutil.ignore_patterns('.git', 'node_modules', '.github', '*.map'))
        names.append(src.name)
    (data / 'extensions.json').write_text(json.dumps(names), encoding='utf-8')
    (out / '.nojekyll').write_text('')
    # Cloudflare Pages treats a site without a top-level 404.html as a single-page app and answers every
    # missing path with index.html. The worker relies on real 404s, so ship one.
    (out / '404.html').write_text('<!DOCTYPE html><meta charset="utf-8"><title>404</title><p>Not found. <a href="./">Back to the start page</a></p>', encoding='utf-8')
    shutil.copy(st / 'LICENSE', out / 'LICENSE')
    # Lets Cloudflare (Workers Builds) deploy the published branch: Git branch gh-pages, no build command,
    # default deploy command. The name must match the Cloudflare project name.
    # The site is static files; the small Worker script only answers /cloud/* (cross-device sync, src/worker.mjs).
    # The R2 binding names no bucket, so Cloudflare creates one for this Worker on the first deploy and keeps it.
    # keep_vars: TEAM_DOMAIN and POLICY_AUD are typed into the dashboard and must survive every deploy.
    (out / 'wrangler.jsonc').write_text(json.dumps({
        'name': args.cloudflare_name, 'main': 'stweb-worker.mjs', 'compatibility_date': '2026-12-01', 'keep_vars': True,
        'assets': {'directory': './', 'binding': 'ASSETS', 'not_found_handling': '404-page', 'html_handling': 'auto-trailing-slash',
                   'run_worker_first': ['/cloud/*']},
        'r2_buckets': [{'binding': 'BUCKET'}],
    }, indent=2) + '\n', encoding='utf-8')
    (out / '.assetsignore').write_text('.git\n.wrangler\nwrangler.jsonc\n.assetsignore\nstweb-worker.mjs\n', encoding='utf-8')
    shutil.copy(HERE / 'src/signin.html', data / 'signin.html')
    build, listed = stamp(out)
    files = [p for p in out.rglob('*') if p.is_file()]
    print(f'built {out}: {len(files)} files, {sum(p.stat().st_size for p in files) / 1048576:.1f} MB, '
          f'{len(fixtures)} recorded answers, extensions: {names or "none"}, build {build} ({listed} files listed)')


if __name__ == '__main__':
    main()
