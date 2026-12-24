"""Checks the cloud storage API on its own, without a browser.
Usage: cloudapi.py BASE MOCK   (BASE: `wrangler dev` with TEAM_DOMAIN=MOCK, POLICY_AUD=test-aud, QUOTA_MB=5; MOCK: tests/accessmock.mjs)"""
import json, sys, time, urllib.error, urllib.parse, urllib.request
BASE, MOCK = sys.argv[1].rstrip('/'), sys.argv[2].rstrip('/')
results = []
def mint(email, **extra):
    return urllib.request.urlopen(MOCK + '/mint?' + urllib.parse.urlencode({'email': email, **extra})).read().decode()
def call(method, path, token=None, data=None, headers=None, site='same-origin'):
    h = {'Sec-Fetch-Site': site, **(headers or {})}
    if token: h['Cookie'] = 'CF_Authorization=' + token
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=30) as r: status, raw, hdr = r.status, r.read(), r.headers
    except urllib.error.HTTPError as e: status, raw, hdr = e.code, e.read(), e.headers
    try: parsed = json.loads(raw)
    except Exception: parsed = raw
    return status, parsed, hdr
def check(name, ok, detail=''):
    results.append(ok); print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else '  -> ' + str(detail)[:300]))
ITEM = '/cloud/o/' + urllib.parse.quote('chats/莉娜/第 1 次聊天 @2026', safe='/')
A, B = mint('a@example.invalid'), mint('b@example.invalid')

s, b, _ = call('GET', '/cloud/me'); check('no sign-in is refused', s == 401 and b.get('reason') == 'no-login', (s, b))
s, b, _ = call('GET', '/cloud/me', A, site='cross-site'); check('other sites are refused', s == 403, (s, b))
s, b, _ = call('GET', '/cloud/me', mint('a@example.invalid', aud='someone-else')); check('token for another application is refused', s == 401 and b.get('reason') == 'signin', (s, b))
s, b, _ = call('GET', '/cloud/me', mint('a@example.invalid', ttl=-10)); check('expired token is refused', s == 401, (s, b))
s, b, _ = call('GET', '/cloud/me', mint('a@example.invalid', iss='https://evil.example')); check('token naming another issuer is refused', s == 401, (s, b))
s, b, _ = call('GET', '/cloud/me', A[:-6] + 'AAAAAA'); check('tampered signature is refused', s == 401, (s, b))
s, b, _ = call('GET', '/cloud/me', A); check('signed-in account is recognised', s == 200 and b.get('email') == 'a@example.invalid', (s, b))
s, b, _ = call('GET', '/cloud/me', None, headers={'Cf-Access-Jwt-Assertion': A}); check('token in the Access header works too', s == 200 and b.get('email') == 'a@example.invalid', (s, b))
s, b, _ = call('GET', '/cloud/me', A, headers={'X-Stweb-Account': 'b@example.invalid'}); check('a changed account is reported', s == 403 and b.get('reason') == 'account-changed', (s, b))

s, b, _ = call('PUT', ITEM, A, b'first', {'X-Stweb-Base': 'new', 'X-Stweb-Hash': 'h1'}); check('create', s == 200 and b.get('etag') and b.get('hash') == 'h1', (s, b)); e1 = b.get('etag')
s, b, _ = call('PUT', ITEM, A, b'again', {'X-Stweb-Base': 'new'}); check('second create is a conflict', s == 412 and b.get('current', {}).get('etag') == e1, (s, b))
s, b, _ = call('PUT', ITEM, A, b'stale', {'X-Stweb-Base': 'bogus'}); check('write from a stale copy is a conflict', s == 412, (s, b))
s, b, _ = call('PUT', ITEM, A, b'second', {'X-Stweb-Base': e1, 'X-Stweb-Hash': 'h2', 'X-Stweb-Enc': 'gzip', 'X-Stweb-Snapshot': '1'}); check('update from the current version', s == 200 and b.get('etag') != e1, (s, b)); e2 = b.get('etag')
s, b, h = call('GET', ITEM, A); check('read back', s == 200 and b == b'second' and h.get('X-Stweb-Etag') == e2 and h.get('X-Stweb-Hash') == 'h2' and h.get('X-Stweb-Enc') == 'gzip', (s, b, dict(h)))
s, b, _ = call('GET', '/cloud/list', A); item = (b.get('items') or [{}])[0]
check('listing', s == 200 and len(b['items']) == 1 and item.get('id') == 'chats/莉娜/第 1 次聊天 @2026' and item.get('etag') == e2 and item.get('size') == 6 and not item.get('deleted') and b.get('used') == 6, (s, b))
HIST = ITEM.replace('/cloud/o/', '/cloud/h/')
s, b, _ = call('GET', HIST, A); snaps = b.get('items', []) if s == 200 else []
check('the overwritten version was kept', len(snaps) == 1 and snaps[0].get('hash') == 'h1', (s, b))
if snaps:
    s, b, _ = call('GET', HIST + '?at=' + urllib.parse.quote(snaps[0]['at']), A); check('older version can be read', s == 200 and b == b'first', (s, b))

s, b, _ = call('GET', '/cloud/list', B); check('another account sees nothing', s == 200 and b.get('items') == [], (s, b))
s, b, _ = call('GET', ITEM, B); check('another account cannot read it', s == 404, (s, b))
s, b, _ = call('PUT', ITEM, B, b'other', {'X-Stweb-Base': 'new'}); check('another account has its own copy', s == 200, (s, b))
s, b, _ = call('GET', ITEM, A); check('the first account is untouched', s == 200 and b == b'second', (s, b))

s, b, _ = call('DELETE', ITEM, A, None, {'X-Stweb-Base': e1}); check('delete from a stale copy is a conflict', s == 412, (s, b))
s, b, _ = call('DELETE', ITEM, A, None, {'X-Stweb-Base': e2}); check('delete', s == 200 and b.get('deleted') is True, (s, b)); e3 = b.get('etag')
s, b, _ = call('GET', ITEM, A); check('deleted item is gone', s == 404, (s, b))
s, b, _ = call('GET', '/cloud/list', A); check('the deletion is listed for other devices', s == 200 and b['items'][0].get('deleted') is True and b.get('used') == 0, (s, b))
s, b, _ = call('GET', HIST, A); check('the deleted version was kept', s == 200 and len(b.get('items', [])) == 2, (s, b))
s, b, _ = call('PUT', ITEM, A, b'back', {'X-Stweb-Base': 'new'}); check('creating over a deletion is a conflict', s == 412 and b.get('current', {}).get('deleted') is True, (s, b))
s, b, _ = call('PUT', ITEM, A, b'back', {'X-Stweb-Base': e3}); check('a deleted item can be brought back', s == 200 and not b.get('deleted'), (s, b))

big = b'x' * (3 * 1024 * 1024)
s, b, _ = call('PUT', '/cloud/o/big1', A, big, {'X-Stweb-Base': 'new'}); check('3 MB fits in a 5 MB quota', s == 200, (s, b))
s, b, _ = call('PUT', '/cloud/o/big2', A, big, {'X-Stweb-Base': 'new'}); check('6 MB does not', s == 413 and b.get('reason') == 'quota', (s, b))
s, b, _ = call('PUT', '/cloud/o/big1', A, big, {'X-Stweb-Base': call('GET', '/cloud/list', A)[1]['items'][0]['etag'] if False else [i for i in call('GET', '/cloud/list', A)[1]['items'] if i['id'] == 'big1'][0]['etag']}); check('replacing an item does not count twice', s == 200, (s, b))
for i in range(5):
    cur = [x for x in call('GET', '/cloud/list', A)[1]['items'] if x['id'] == 'kv/settings']
    s, b, _ = call('PUT', '/cloud/o/kv/settings', A, b'v%d' % i, {'X-Stweb-Base': cur[0]['etag'] if cur else 'new', 'X-Stweb-Snapshot': '1'})
s, b, _ = call('GET', '/cloud/h/kv/settings', A); check('only the newest three older versions are kept', s == 200 and len(b.get('items', [])) == 3, (s, b))
s, b, _ = call('POST', '/cloud/list', A, b'{}'); check('unknown operations are refused', s in (404, 405), (s, b))
s, b, _ = call('GET', '/', None, site='none'); check('the site itself is still served', s == 200 and isinstance(b, bytes) and b'<' in b, (s, b))
s, b, _ = call('GET', '/missing-page', None, site='none'); check('missing pages are real 404s', s == 404 and isinstance(b, bytes) and b'not found' in b.lower(), (s, b))
s, b, _ = call('GET', '/stweb-worker.mjs', None, site='none'); check('the worker script is not handed out as a page asset', s == 404, s)
print('CHECK', 'PASS' if all(results) else 'FAIL', f'{sum(results)}/{len(results)}'); sys.exit(0 if all(results) else 1)
