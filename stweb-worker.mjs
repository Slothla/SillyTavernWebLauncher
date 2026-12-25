/* stweb cloud: per-account storage for syncing one person's data between their devices.
 * Runs as the Worker script next to the static site on Cloudflare. Who is asking comes from Cloudflare Access
 * (e-mail verification in front of the site); every e-mail gets its own folder in one R2 bucket.
 * The browser decides what to store; API keys are never sent here. AGPL-3.0, like the rest.
 */
const MiB = 1024 * 1024;
const MAX_OBJECT = 64 * MiB;                 // one card, chat or file
const DEFAULT_QUOTA_MB = 2048;               // per account; override with the QUOTA_MB variable
const KEEP_SNAPSHOTS = 3;                    // older versions kept per item
const SNAPSHOT_EVERY = 24 * 3600 * 1000;     // at most one automatic snapshot per item per day
const MAX_ID_BYTES = 800;                    // R2 keys may be 1024 bytes; the rest is the account prefix
const jwksCache = new Map();                 // issuer -> { at, keys }
const usageCache = new Map();                // account folder -> { at, bytes }

class HttpError extends Error {
    constructor(status, message, extra = {}) { super(message); this.status = status; this.extra = extra; }
}
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });

// ---------- who is asking ----------
function b64url(text) {
    const s = text.replace(/-/g, '+').replace(/_/g, '/');
    return Uint8Array.from(atob(s + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
}
const claims = part => JSON.parse(new TextDecoder().decode(b64url(part)));
function cookie(request, name) {
    for (const piece of (request.headers.get('Cookie') || '').split(';')) {
        const at = piece.indexOf('=');
        if (at > 0 && piece.slice(0, at).trim() === name) return piece.slice(at + 1).trim();
    }
    return '';
}
function issuerOf(env) {
    let url;
    try { url = new URL(env.TEAM_DOMAIN); } catch { return ''; }
    // Plain http is for the local test stand-in only; nothing on Cloudflare's network can reach a loopback address.
    const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
    return url.protocol === 'https:' || loopback ? url.origin : '';
}
async function accessKeys(issuer, refresh = false) {
    const hit = jwksCache.get(issuer);
    if (hit && !refresh && Date.now() - hit.at < 3600 * 1000) return hit.keys;
    const res = await fetch(issuer + '/cdn-cgi/access/certs');
    if (!res.ok) throw new Error('certs ' + res.status);
    const keys = (await res.json()).keys || [];
    jwksCache.set(issuer, { at: Date.now(), keys });
    return keys;
}
async function identify(request, env, ctx) {
    // Newer Workers get the verified identity from the platform when the Worker is protected by Access.
    try {
        const identity = await ctx?.access?.getIdentity?.();
        if (typeof identity?.email === 'string' && identity.email.includes('@')) return identity.email.trim().toLowerCase();
    } catch { /* fall back to the signed token below */ }
    const token = request.headers.get('Cf-Access-Jwt-Assertion') || cookie(request, 'CF_Authorization');
    if (!token) throw new HttpError(401, '这个站点还没有开启邮箱验证登录，云同步用不了。', { reason: 'no-login' });
    const stale = new HttpError(401, '登录已过期或无法验证，请重新登录。', { reason: 'signin' });
    const parts = token.split('.');
    if (parts.length !== 3) throw stale;
    const issuer = issuerOf(env), audience = env.POLICY_AUD || env.AUD;
    if (!issuer || !audience) {
        // Unverified values, shown only so the site owner can copy them into the two variables.
        let hint = {};
        try { const p = claims(parts[1]); hint = { TEAM_DOMAIN: String(p.iss || ''), POLICY_AUD: String([].concat(p.aud)[0] || '') }; } catch { /* no hint */ }
        throw new HttpError(401, '邮箱验证已开启，但站点还没填 TEAM_DOMAIN 和 POLICY_AUD 两个变量。', { reason: 'need-config', hint });
    }
    try {
        const header = claims(parts[0]), payload = claims(parts[1]);
        if (header.alg !== 'RS256') throw Error();
        let jwk = (await accessKeys(issuer)).find(k => k.kid === header.kid);
        jwk ??= (await accessKeys(issuer, true)).find(k => k.kid === header.kid);   // keys rotate
        const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
        const signed = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64url(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
        const now = Date.now() / 1000;
        if (!signed || payload.iss !== issuer || ![].concat(payload.aud).includes(audience)) throw Error();
        if (!(payload.exp > now) || payload.nbf > now + 60) throw Error();
        if (typeof payload.email !== 'string' || !payload.email.includes('@')) throw Error();
        return payload.email.trim().toLowerCase();
    } catch { throw stale; }
}
function sameOrigin(request, url) {
    const origin = request.headers.get('Origin'), site = request.headers.get('Sec-Fetch-Site');
    if ((origin && origin !== url.origin) || (site && site !== 'same-origin') || (!origin && !site)) throw new HttpError(403, '只接受本站页面发出的请求。');
}

// ---------- storage ----------
async function listAll(env, prefix) {
    const out = [];
    let cursor;
    for (let page = 0; page < 50; page++) {
        const res = await env.BUCKET.list({ prefix, cursor, include: ['customMetadata'] });
        out.push(...res.objects);
        if (!res.truncated) break;
        cursor = res.cursor;
    }
    return out;
}
const describe = (object, id) => ({
    id, etag: object.etag, size: object.size, uploaded: object.uploaded.getTime(),
    hash: object.customMetadata?.h || '', enc: object.customMetadata?.enc || '', deleted: object.customMetadata?.del === '1',
});
async function used(env, root, items) {
    const hit = usageCache.get(root);
    if (!items && hit && Date.now() - hit.at < 600 * 1000) return hit.bytes;
    items ??= await listAll(env, root + 'o/');
    const bytes = items.reduce((sum, o) => sum + o.size, 0);
    usageCache.set(root, { at: Date.now(), bytes });
    return bytes;
}
// Older versions live under a folder named after a digest of the item's id, so one id can never be a prefix of another.
async function historyFolder(root, id) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id)));
    return `${root}h/${[...digest.slice(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('')}/`;
}
async function snapshot(env, root, id, key) {
    const current = await env.BUCKET.get(key);
    if (!current) return;
    const folder = await historyFolder(root, id);
    await env.BUCKET.put(folder + new Date().toISOString(), current.body, { httpMetadata: current.httpMetadata, customMetadata: { ...current.customMetadata, id: id.slice(0, 500) } });
    const kept = (await env.BUCKET.list({ prefix: folder })).objects.map(o => o.key).sort();
    if (kept.length > KEEP_SNAPSHOTS) await env.BUCKET.delete(kept.slice(0, kept.length - KEEP_SNAPSHOTS));
}

async function write(request, env, root, id, key) {
    const removing = request.method === 'DELETE';
    const length = removing ? 0 : Number(request.headers.get('Content-Length'));
    if (!removing && (!request.body || !Number.isSafeInteger(length) || length < 0)) throw new HttpError(411, '缺少内容长度。');
    if (length > MAX_OBJECT) throw new HttpError(413, `单个文件上限为 ${MAX_OBJECT / MiB} MiB。`, { reason: 'too-large' });
    // The browser says which version its copy descends from: an etag, or "new" for something the cloud should not have yet.
    const base = request.headers.get('X-Stweb-Base') || '';
    const head = await env.BUCKET.head(key);
    const moved = () => new HttpError(412, '云端的版本已经变了。', { reason: 'conflict', current: head ? describe(head, id) : null });
    if (base === 'new' ? head : head?.etag !== base) throw moved();
    const quota = (Number(env.QUOTA_MB) || DEFAULT_QUOTA_MB) * MiB, before = await used(env, root);
    if (before - (head?.size || 0) + length > quota) throw new HttpError(413, `云端空间已满（每个账号 ${quota / MiB} MiB）。`, { reason: 'quota' });
    const meta = head?.customMetadata || {}, live = head && meta.del !== '1';
    let snapAt = Number(meta.snap) || 0;
    const due = removing || request.headers.get('X-Stweb-Snapshot') === '1' || Date.now() - snapAt > SNAPSHOT_EVERY;
    if (live && due) { await snapshot(env, root, id, key); snapAt = Date.now(); }
    if (!head) snapAt = Date.now();
    const custom = removing ? { del: '1', snap: String(snapAt) } : {
        h: (request.headers.get('X-Stweb-Hash') || '').slice(0, 80), enc: request.headers.get('X-Stweb-Enc') === 'gzip' ? 'gzip' : '', snap: String(snapAt),
    };
    const onlyIf = head ? { etagMatches: head.etag } : new Headers({ 'If-None-Match': '*' });
    const stored = await env.BUCKET.put(key, removing ? '' : request.body, { onlyIf, httpMetadata: { contentType: 'application/octet-stream' }, customMetadata: custom });
    if (!stored) throw moved();
    const total = before - (head?.size || 0) + length;
    usageCache.set(root, { at: Date.now(), bytes: total });
    return json({ ...describe(stored, id), used: total });
}

async function api(request, env, ctx, url) {
    sameOrigin(request, url);
    const email = await identify(request, env, ctx);
    if (!env.BUCKET) throw new HttpError(503, '站点没有绑定存储桶。', { reason: 'no-storage' });
    const claimed = request.headers.get('X-Stweb-Account');
    if (claimed && claimed.trim().toLowerCase() !== email) throw new HttpError(403, '登录的邮箱变了，请刷新页面。', { reason: 'account-changed', email });
    const root = `u/${encodeURIComponent(email)}/`, rest = url.pathname.slice('/cloud/'.length), method = request.method;
    if (rest === 'me' && method === 'GET') return json({ email, maxObject: MAX_OBJECT, quota: (Number(env.QUOTA_MB) || DEFAULT_QUOTA_MB) * MiB });
    if (rest === 'list' && method === 'GET') {
        // ?since=<ms> returns only what changed after that moment (deletions included), so a device that is
        // already up to date gets a short answer. "now" is the moment to pass next time.
        const since = Number(url.searchParams.get('since')) || 0, now = Date.now();
        const objects = await listAll(env, root + 'o/');
        const items = objects.filter(o => o.uploaded.getTime() > since).map(o => describe(o, o.key.slice(root.length + 2)));
        return json({ email, now, used: await used(env, root, objects), count: objects.length, items });
    }
    const area = rest.slice(0, 2);
    if (area !== 'o/' && area !== 'h/') throw new HttpError(404, '没有这个接口。');
    let id;
    try { id = decodeURIComponent(rest.slice(2)); } catch { throw new HttpError(400, '名称无效。'); }
    // eslint-disable-next-line no-control-regex
    if (!id || /[\u0000-\u001f]/.test(id) || new TextEncoder().encode(id).length > MAX_ID_BYTES) throw new HttpError(400, '名称无效或太长。');
    if (area === 'h/') {                                       // older versions of one item: list them, or read one
        if (method !== 'GET') throw new HttpError(405, '不支持该操作。');
        const folder = await historyFolder(root, id), at = url.searchParams.get('at');
        if (!at) return json({ id, items: (await env.BUCKET.list({ prefix: folder, include: ['customMetadata'] })).objects.map(o => ({ at: o.key.slice(folder.length), size: o.size, hash: o.customMetadata?.h || '', enc: o.customMetadata?.enc || '' })) });
        const old = /^[0-9TZ:.-]{20,30}$/.test(at) ? await env.BUCKET.get(folder + at) : null;
        if (!old) throw new HttpError(404, '没有这个旧版本。', { reason: 'missing' });
        return new Response(old.body, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(old.size), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Stweb-Hash': old.customMetadata?.h || '', 'X-Stweb-Enc': old.customMetadata?.enc || '' } });
    }
    const key = root + 'o/' + id;
    if (method === 'PUT' || method === 'DELETE') return write(request, env, root, id, key);
    if (method !== 'GET') throw new HttpError(405, '不支持该操作。');
    const object = await env.BUCKET.get(key);
    if (!object || object.customMetadata?.del === '1') throw new HttpError(404, '云端没有这一项。', { reason: 'missing' });
    const info = describe(object, id);
    return new Response(object.body, { headers: {
        'Content-Type': 'application/octet-stream', 'Content-Length': String(object.size), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'X-Stweb-Etag': info.etag, 'X-Stweb-Hash': info.hash, 'X-Stweb-Enc': info.enc,
    } });
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        if (!url.pathname.startsWith('/cloud/')) return env.ASSETS.fetch(request);
        try { return await api(request, env, ctx, url); }
        catch (error) {
            if (error instanceof HttpError) return json({ error: error.message, ...error.extra }, error.status);
            console.error(error);
            return json({ error: '云端出错了，请稍后再试。', reason: 'server' }, 500);
        }
    },
};
