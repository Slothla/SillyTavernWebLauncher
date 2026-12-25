/* stweb — a Service Worker that stands in for SillyTavern's Node server.
 * The SillyTavern frontend is served unmodified; this worker answers its /api/* calls from IndexedDB
 * and sends model requests straight from the browser. Proof of concept. AGPL-3.0, like SillyTavern.
 */
'use strict';
const STWEB_VERSION = '0.7.0';
const BUILD = '588c179c0de0';                                            // build.py writes the name of the built set of files here
const ROOT = new URL('./', self.location).pathname;          // deployment root, normally "/"
const unhandled = [];                                         // /api paths we answered with a stub
let fixturesPromise = null;

// A new version first gets its files ready (see "the site's own files" below), then takes over as soon as the old one is idle.
let phase = 'running';
self.addEventListener('install', event => { phase = 'installing'; event.waitUntil(prepareShell().catch(() => {}).then(() => self.skipWaiting())); });
self.addEventListener('activate', event => { phase = 'running'; event.waitUntil(dropOldShells().catch(() => {}).then(() => self.clients.claim())); });
self.addEventListener('message', event => { if (event.data === 'claim') event.waitUntil(self.clients.claim()); });

// ---------- small helpers ----------
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
const text = (data, status = 200, type = 'text/plain; charset=utf-8') => new Response(data, { status, headers: { 'Content-Type': type } });
const staticUrl = path => new URL(path.replace(/^\//, ''), self.location.origin + ROOT).href;
const encodePath = path => path.split('/').map(encodeURIComponent).join('/');
const pad = (n, w = 2) => String(n).padStart(w, '0');
function humanizedDateTime(d = new Date()) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}@${pad(d.getHours())}h${pad(d.getMinutes())}m${pad(d.getSeconds())}s${pad(d.getMilliseconds(), 3)}ms`;
}
const uuid = () => crypto.randomUUID();
async function body(request) { try { return await request.clone().json(); } catch { return {}; } }
function fixtures() {
    fixturesPromise ??= site('stweb-data/fixtures.json').then(r => r.json()).catch(() => { fixturesPromise = null; return {}; });
    return fixturesPromise;
}

// ---------- the site's own files, kept on the device ----------
// build.py lists every file of a build with a hash (stweb-data/files.json) and writes the build's name into BUILD above.
// A file the page asks for is fetched once, checked against that list and kept in a cache named after the build. From
// then on it is answered from there: opening the page no longer asks the server about a thousand files, and it opens
// without a connection too. A new build has a new name. Its worker, while installing, carries the unchanged files over
// from the old cache and fetches the changed ones that were in use; the old cache goes when the new worker has taken over.
// Only bytes that match the list are ever kept, so a sign-in page or a file of another build cannot end up in there.
// Without a build name (this file used as it is in src/) or without the list, files come from the network as before.
const SHELL = 'stweb-shell-', listingUrl = () => staticUrl('stweb-data/files.json'), siteUrl = rel => staticUrl(encodePath(rel));
const hex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
let shellPromise = null, shellFailed = 0, filling = null;
async function pool(items, width, work) {
    const queue = [...items];
    await Promise.all(Array.from({ length: Math.min(width, queue.length) }, async () => { while (queue.length) await work(queue.shift()); }));
}
async function keep(s, rel, res) {
    try {
        const bytes = await res.arrayBuffer();
        if (hex(await crypto.subtle.digest('SHA-256', bytes)).slice(0, 16) !== s.files[rel]) return false;
        await s.cache.put(siteUrl(rel), new Response(bytes, { headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/octet-stream' } }));
        return true;
    } catch { return false; }
}
const fetchKeep = async (s, rel) => { try { const res = await fetch(siteUrl(rel), { cache: 'no-cache' }); return res.status === 200 && res.type === 'basic' && await keep(s, rel, res); } catch { return false; } };
// Makes sure this build's cache has its list, carrying over from older builds what has not changed.
async function prepareShell() {
    if (!BUILD || !self.caches) return null;
    const cache = await caches.open(SHELL + BUILD), listed = await cache.match(listingUrl());
    if (listed) { const had = await listed.json(); return { cache, files: had.files, size: had.size || 0 }; }
    const res = await fetch(listingUrl(), { cache: 'no-store' });
    if (!res.ok) throw new Error('no file list');
    const data = await res.json();
    if (data?.build !== BUILD || !data.files) throw new Error('the file list belongs to another build');
    const s = { cache, files: data.files, size: data.size || 0 }, changed = [];
    for (const name of await caches.keys()) {
        if (!name.startsWith(SHELL) || name === SHELL + BUILD) continue;
        const old = await caches.open(name), before = (await (await old.match(listingUrl()))?.json().catch(() => null))?.files || {};
        for (const request of await old.keys()) {
            let rel = null; try { rel = decodeURIComponent(new URL(request.url).pathname.slice(ROOT.length)); } catch { /* not one of ours */ }
            if (rel === null || typeof s.files[rel] !== 'string') continue;
            if (before[rel] === s.files[rel]) { const kept = await old.match(request); if (kept) await cache.put(siteUrl(rel), kept); } else changed.push(rel);
        }
    }
    await pool(changed, 6, rel => fetchKeep(s, rel));
    await cache.put(listingUrl(), new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } }));   // last: the list being there says the cache is ready
    if (phase === 'running') await dropOldShells();
    return s;
}
async function dropOldShells() {
    if (!self.caches) return;
    if (BUILD && !await (await caches.open(SHELL + BUILD)).match(listingUrl())) return;       // nothing better yet: keep what there is, to carry it over later
    for (const name of await caches.keys()) if (name.startsWith(SHELL) && name !== SHELL + BUILD) await caches.delete(name);
}
function shell() {
    if (!shellPromise && Date.now() - shellFailed > 60000) shellPromise = prepareShell().catch(() => { shellFailed = Date.now(); shellPromise = null; return null; });
    return shellPromise || Promise.resolve(null);
}
// One of the site's files, by its path inside the site. "request" is the page's own request when there is one.
async function site(rel, request, event) {
    const s = await shell(), listed = !!s && typeof s.files[rel] === 'string';
    if (listed) { const kept = await s.cache.match(siteUrl(rel)); if (kept) return kept; }
    // Ask the server whether its copy is still the one it gave out before: a stale copy from the browser's own cache
    // would be a file of an older build.
    const res = await fetch(listed ? (request ? new Request(request, { cache: 'no-cache' }) : new Request(siteUrl(rel), { cache: 'no-cache' })) : request || siteUrl(rel));
    if (listed && res.status === 200 && res.type === 'basic') { const saving = keep(s, rel, res.clone()); if (event) event.waitUntil(saving); else await saving; }
    return res;
}
// Sounds and videos are asked for in pieces ("Range: bytes=..."). Answer such a request from the whole file, kept or fetched
// once, so that media does not go back to the site on every visit either.
async function sitePart(rel, request, event) {
    const s = await shell();
    if (!s || typeof s.files[rel] !== 'string') return fetch(request);
    const whole = await site(rel, null, event);
    const asked = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '');
    if (whole.status !== 200 || !asked || (!asked[1] && !asked[2])) return whole.status === 200 && !asked ? whole : fetch(request);
    const bytes = await whole.arrayBuffer(), size = bytes.byteLength;
    const start = asked[1] ? Number(asked[1]) : Math.max(0, size - Number(asked[2])), end = asked[1] && asked[2] ? Math.min(Number(asked[2]), size - 1) : size - 1;
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    return new Response(bytes.slice(start, end + 1), { status: 206, headers: { 'Content-Type': whole.headers.get('Content-Type') || 'application/octet-stream', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1), 'Accept-Ranges': 'bytes' } });
}
async function shellStatus() {
    const s = await shell();
    return { build: BUILD, total: s ? Object.keys(s.files).length : 0, kept: s ? Math.max(0, (await s.cache.keys()).length - 1) : 0, size: s ? s.size : 0, filling: !!filling };
}
// Fetch whatever has not been needed yet, so that everything is on the device.
async function fillShell() {
    const s = await shell();
    if (!s) return;
    const have = new Set((await s.cache.keys()).map(request => request.url));
    await pool(Object.keys(s.files).filter(rel => !have.has(siteUrl(rel))), 4, rel => fetchKeep(s, rel));
}
async function fixtureJson(key, fallback) {
    const f = (await fixtures())[key];
    if (!f || typeof f.body !== 'string') return fallback;
    try { return JSON.parse(f.body); } catch { return fallback; }
}
function merge(target, patch) {                                // lodash-style deep merge, arrays replaced
    for (const [k, v] of Object.entries(patch || {})) {
        if (v && typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) merge(target[k], v);
        else target[k] = v;
    }
    return target;
}

// ---------- IndexedDB ----------
let dbPromise = null;
function db() {
    dbPromise ??= new Promise((resolve, reject) => {
        const open = indexedDB.open('stweb', 3);                  // 2 added "sync" (what the cloud knows about each item), 3 added "meta" (summaries for lists)
        open.onupgradeneeded = () => { for (const name of ['kv', 'characters', 'chats', 'worlds', 'files', 'sync', 'meta']) if (!open.result.objectStoreNames.contains(name)) open.result.createObjectStore(name); };
        open.onsuccess = () => { open.result.onversionchange = () => { open.result.close(); dbPromise = null; }; resolve(open.result); };
        open.onerror = () => reject(open.error);
    });
    return dbPromise;
}
async function tx(store, mode, run) {
    const d = await db();
    return new Promise((resolve, reject) => {
        const t = d.transaction(store, mode), s = t.objectStore(store);
        let result; const req = run(s);
        if (req) req.onsuccess = () => { result = req.result; };
        t.oncomplete = () => resolve(result); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
    });
}
const get = (store, key) => tx(store, 'readonly', s => s.get(key));
// ---------- summaries for lists ----------
// The card list, the recent chats and a character's chat list need a line or two about every card and chat. Reading the
// cards and chats themselves for that costs more with everything a person has ever saved, so every write of a card or a
// chat also leaves a small summary in "meta" (in the same transaction), and the lists read only those.
const SUMMED = new Set(['chats', 'characters']);
function summary(store, value) {
    if (store === 'chats') {
        const lines = value?.lines || [], last = lines.at(-1) || {}, mes = last.mes === undefined ? undefined : String(last.mes);
        return { size: JSON.stringify(lines).length, items: Math.max(0, lines.length - 1), mes: mes !== undefined && mes.length > 4000 ? mes.slice(0, 3000) + '…' : mes,
            tail: mes === undefined ? '' : mes.length > 400 ? '...' + mes.slice(-400) : mes, date: last.send_date, updated: value?.updated || 0, empty: lines.length <= 1 && lines[0]?.mes === undefined };
    }
    // For a card: exactly what the server keeps of it when it is asked for a "shallow" list.
    const card = value?.card || {}, d = card.data || {};
    return { name: card.name, chat: card.chat, fav: card.fav, create_date: card.create_date, tags: card.tags, added: value?.added,
        data: { name: d.name ?? '', character_version: d.character_version ?? '', creator: d.creator ?? '', creator_notes: d.creator_notes ?? '', tags: d.tags ?? [], extensions: { fav: d.extensions?.fav ?? false, world: d.extensions?.world ?? '' } },
        data_size: [card.description, card.personality, card.scenario, card.first_mes, card.mes_example].join('').length };
}
async function write(store, key, value, gone) {
    const d = await db(), summed = SUMMED.has(store);
    return new Promise((resolve, reject) => {
        const t = d.transaction(summed ? [store, 'meta'] : store, 'readwrite');
        if (gone) t.objectStore(store).delete(key); else t.objectStore(store).put(value, key);
        if (summed && gone) t.objectStore('meta').delete(store + '/' + key);
        else if (summed) t.objectStore('meta').put(summary(store, value), store + '/' + key);
        t.oncomplete = () => resolve(key); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
    });
}
const rawPut = (store, key, value) => write(store, key, value, false);
const rawDel = (store, key) => write(store, key, undefined, true);
// Entries (or only keys) whose key starts with the given text.
const span = prefix => IDBKeyRange.bound(prefix, prefix + '\uffff');
const keysUnder = (store, prefix) => tx(store, 'readonly', s => s.getAllKeys(span(prefix)));
async function under(store, prefix) {
    const d = await db();
    return new Promise((resolve, reject) => {
        const out = [], t = d.transaction(store, 'readonly');
        t.objectStore(store).openCursor(span(prefix)).onsuccess = e => { const c = e.target.result; if (c) { out.push([c.key, c.value]); c.continue(); } };
        t.oncomplete = () => resolve(out); t.onerror = () => reject(t.error);
    });
}
// Data saved before summaries existed has none, and a store can be emptied by hand. When the numbers do not add up,
// make all summaries again, holding one card or chat in memory at a time.
let summing = null;
async function summaries() {
    const count = store => tx(store, 'readonly', s => s.count());
    const [chats, cards, have] = await Promise.all([count('chats'), count('characters'), count('meta')]);
    if (have === chats + cards) return;
    summing ??= (async () => {
        const d = await db();
        await new Promise((resolve, reject) => {
            const t = d.transaction(['chats', 'characters', 'meta'], 'readwrite'), meta = t.objectStore('meta');
            meta.clear();
            for (const store of SUMMED) t.objectStore(store).openCursor().onsuccess = e => { const c = e.target.result; if (c) { meta.put(summary(store, c.value), store + '/' + c.key); c.continue(); } };
            t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error);
        });
    })().finally(() => { summing = null; });
    return summing;
}
// Everything SillyTavern saves or deletes goes through these two, which also note the change for cloud sync.
const put = async (store, key, value) => { const result = await rawPut(store, key, value); await touched(store, key, false); return result; };
const del = async (store, key) => { const result = await rawDel(store, key); await touched(store, key, true); return result; };
const keys = store => tx(store, 'readonly', s => s.getAllKeys());
async function entries(store) {
    const d = await db();
    return new Promise((resolve, reject) => {
        const out = [], t = d.transaction(store, 'readonly');
        t.objectStore(store).openCursor().onsuccess = e => { const c = e.target.result; if (c) { out.push([c.key, c.value]); c.continue(); } };
        t.oncomplete = () => resolve(out); t.onerror = () => reject(t.error);
    });
}
const kv = { get: (k, fallback) => get('kv', k).then(v => v === undefined ? fallback : v), set: (k, v) => put('kv', k, v) };
// Choices made on this device (never synced). Where none was made, the site's own default from stweb-data/defaults.json counts.
const OPTIONS = ['lazyCards'];
let siteDefaults = null;
async function option(name) {
    const own = await get('kv', 'opt:' + name);
    if (own !== undefined) return own;
    siteDefaults ??= site('stweb-data/defaults.json').then(r => r.ok ? r.json() : {}).catch(() => ({}));
    return (await siteDefaults)?.[name] ?? false;
}

// ---------- cloud sync ----------
// On the Cloudflare deployment the site comes with a small storage service at ROOT/cloud/ (src/worker.mjs), behind
// an e-mail sign-in. Whatever SillyTavern saves here is also kept there, one object per card, chat, lorebook or
// file, so a second device signed in with the same address sees the same data. The rules:
//  - cloud -> device happens only while the page is starting, before SillyTavern has read anything;
//  - device -> cloud happens a few seconds after each save, and only once this device has taken a full copy;
//  - every upload names the version it was based on. If another device got there first, both chats are kept;
//    for anything else this device wins and the cloud keeps the replaced version as a snapshot;
//  - API keys (and anything that looks like one inside the settings) never leave the device.
// On plain static hosting (GitHub Pages) there is no /cloud/ and all of this stays switched off.
const SYNC_KV = new Set(['settings', 'presets', 'presetsRemoved']);
const SYNC_KINDS = ['kv', 'characters', 'charpng', 'worlds', 'files', 'chats'];   // also the order changes are applied in
const SECRETISH = /password|api[_-]?key|secret|^token$|[_-]token$/i;
const PUSH_DELAY = 4000, BOOT_WAIT = 10 * 60 * 1000, LIST_MARGIN = 5 * 60 * 1000;
const cloud = { state: 'unknown', account: '', signedIn: '', phase: '', done: 0, total: 0, news: 0, error: '', hint: null, last: 0, used: 0, quota: 0, maxObject: 0, probed: 0 };
let cycleChain = Promise.resolve(), pushWanted = 0, bootGate = null, releaseGate = null;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
class CloudError extends Error { constructor(state, message) { super(message); this.state = state; } }
const kindOf = id => id.slice(0, id.indexOf('/')), keyOf = id => id.slice(id.indexOf('/') + 1);
const exists = (store, key) => tx(store, 'readonly', s => s.count(key)).then(n => n > 0);

function syncIds(store, key) {
    if (store === 'kv') return SYNC_KV.has(key) ? ['kv/' + key] : [];
    if (store === 'characters') return ['characters/' + key, 'charpng/' + key];
    return ['chats', 'worlds', 'files'].includes(store) ? [store + '/' + key] : [];
}
// Remembers that something changed on this device. "pristine" marks a default this device made up by itself:
// it is uploaded only if the cloud turns out to have nothing under that name.
async function touched(store, key, gone, pristine = false) {
    const ids = syncIds(store, key);
    for (const id of ids) {
        const meta = await get('sync', id) || { base: null };
        if (pristine) { if (meta.base || meta.dirty) continue; meta.pristine = true; }
        else { meta.dirty = true; meta.mtime = Date.now(); delete meta.pristine; }
        meta.gone = gone;
        await rawPut('sync', id, meta);
    }
    if (ids.length && !pristine) pushWanted = Date.now();
}
async function note(textLine) {
    const notes = await kv.get('sync:notes', []);
    notes.push({ at: Date.now(), text: textLine });
    await kv.set('sync:notes', notes.slice(-20));
}

// ----- what an item looks like on the wire -----
function eachSecret(node, path, visit) {
    if (Array.isArray(node)) node.forEach((v, i) => eachSecret(v, `${path}[${v && typeof v === 'object' && typeof v.name === 'string' ? 'name=' + v.name : i}]`, visit));
    else if (node && typeof node === 'object') {
        // The place a secret belongs to includes the name and address next to it: a password typed for one
        // proxy is never put back beside another address that arrived from a different device.
        const where = `@${typeof node.name === 'string' ? node.name : ''}|${[node.url, node.reverse_proxy].find(v => typeof v === 'string') ?? ''}`;
        for (const [k, v] of Object.entries(node)) {
            if (typeof v === 'string' && SECRETISH.test(k)) visit(node, k, `${path}.${k}${where}`);
            else eachSecret(v, `${path}.${k}`, visit);
        }
    }
}
// The card's text is stored inside its picture as well; the cloud copy of the picture goes without it,
// because the text travels separately and changes far more often.
function stripCardChunks(bytes) {
    let chunks;
    try { chunks = pngChunks(bytes); } catch { return bytes; }
    const keep = chunks.filter(c => !(c.type === 'tEXt' && /^(chara|ccv3)\0/i.test(String.fromCharCode(...c.data.subarray(0, 6)))));
    if (keep.length === chunks.length || keep.at(-1)?.type !== 'IEND') return bytes;
    const out = new Uint8Array(8 + keep.reduce((n, c) => n + 12 + c.data.length, 0)), view = new DataView(out.buffer);
    out.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    let p = 8;
    for (const c of keep) {
        view.setUint32(p, c.data.length); const typeBytes = Uint8Array.from(c.type, ch => ch.charCodeAt(0));
        out.set(typeBytes, p + 4); out.set(c.data, p + 8);
        const crcInput = new Uint8Array(4 + c.data.length); crcInput.set(typeBytes); crcInput.set(c.data, 4);
        view.setUint32(p + 8 + c.data.length, crc32(crcInput)); p += 12 + c.data.length;
    }
    return out;
}
const utf8 = value => new TextEncoder().encode(JSON.stringify(value));
async function sha(bytes) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).slice(0, 20)].map(b => b.toString(16).padStart(2, '0')).join(''); }
async function squeeze(bytes, unzip) {
    const stream = new Blob([bytes]).stream().pipeThrough(unzip ? new DecompressionStream('gzip') : new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}
const mimeOf = name => ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', json: 'application/json', txt: 'text/plain' })[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
async function pack(id) {                                       // null: this device does not have it
    const kind = kindOf(id), key = keyOf(id);
    let bytes, gzip = true;
    if (kind === 'kv') {
        let value = await get('kv', key);
        if (value === undefined) return null;
        if (key === 'settings') { try { value = JSON.parse(value); eachSecret(value, '', (node, k) => { node[k] = ''; }); } catch { return null; } }
        bytes = utf8(value);
    } else if (kind === 'characters') {
        const record = await get('characters', key);
        if (!record) return null;
        bytes = utf8({ card: record.card, added: record.added });
    } else if (kind === 'charpng') {
        const record = await get('characters', key);
        if (!record?.png) return null;
        bytes = stripCardChunks(new Uint8Array(await record.png.arrayBuffer())); gzip = false;
    } else if (kind === 'files') {
        const blob = await get('files', key);
        if (!blob) return null;
        bytes = new Uint8Array(await blob.arrayBuffer()); gzip = false;
    } else {
        const value = await get(kind, key);
        if (value === undefined) return null;
        bytes = utf8(value);
    }
    return { bytes, gzip, hash: await sha(bytes) };
}
async function unpack(id, bytes, enc) {
    const kind = kindOf(id), key = keyOf(id);
    if (enc === 'gzip') bytes = await squeeze(bytes, true);
    const parsed = () => JSON.parse(new TextDecoder().decode(bytes));
    if (kind === 'kv') {
        let value = parsed();
        if (key === 'settings') {                               // keys typed on this device stay where they are
            const mine = new Map();
            try { eachSecret(JSON.parse(await get('kv', 'settings')), '', (node, k, path) => mine.set(path, node[k])); } catch { /* nothing saved here yet */ }
            eachSecret(value, '', (node, k, path) => { node[k] = mine.get(path) ?? ''; });
            // SillyTavern keeps proxy passwords in a list and copies the selected one around; do the same here.
            const chosen = value.selected_proxy, same = (value.proxies || []).find(p => p && p.name === chosen?.name && p.url === chosen?.url);
            if (chosen && same?.password && !chosen.password) chosen.password = same.password;
            value = JSON.stringify(value, null, 4);
        }
        await rawPut('kv', key, value);
    } else if (kind === 'characters') {
        const value = parsed(), old = await get('characters', key);
        await rawPut('characters', key, { card: value.card, png: old?.png ?? null, added: value.added ?? Date.now() });
    } else if (kind === 'charpng') {
        const old = await get('characters', key);
        if (old) await rawPut('characters', key, { ...old, png: new Blob([bytes], { type: 'image/png' }) });   // a picture without its card is of no use
    } else if (kind === 'files') await rawPut('files', key, new Blob([bytes], { type: mimeOf(key) }));
    else await rawPut(kind, key, parsed());
}
async function hasLocal(id) {
    const kind = kindOf(id), key = keyOf(id);
    if (kind === 'charpng') return !!(await get('characters', key))?.png;
    return exists(kind, key);
}
async function dropLocal(id) {
    const kind = kindOf(id), key = keyOf(id);
    if (kind === 'charpng') { const old = await get('characters', key); if (old?.png) await rawPut('characters', key, { ...old, png: null }); }
    else if (kind !== 'kv') await rawDel(kind, key);
}
async function keepChatCopy(key, row, label) {
    const d = new Date(), stamp = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`;
    let name = `${key} (${label} ${stamp})`;
    for (let n = 2; await exists('chats', name); n++) name = `${key} (${label} ${stamp} ${n})`;
    await rawPut('chats', name, row);
    await touched('chats', name, false);
    await note(`「${key.slice(key.indexOf('/') + 1)}」在两台设备上都改过，两份都留着，另一份叫「${name.slice(name.indexOf('/') + 1)}」。`);
}

// ----- talking to the cloud -----
async function cloudFetch(path, init = {}) {
    const headers = new Headers(init.headers || {});
    if (cloud.account && path !== 'me') headers.set('X-Stweb-Account', cloud.account);
    // Short questions get a short deadline so a dead connection cannot hold up the page; file transfers get longer.
    const signal = AbortSignal.timeout(path.startsWith('o/') ? 10 * 60 * 1000 : 20000);
    let res;
    try { res = await fetch(staticUrl('cloud/' + path), { ...init, headers, signal, redirect: 'manual', cache: 'no-store', credentials: 'same-origin' }); }
    catch { throw new CloudError('offline', '连不上云端，稍后会自动重试。'); }
    // The sign-in in front of the site answers an expired session with a redirect to its own page.
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) throw new CloudError('signin', '登录过期了，需要重新登录。');
    return res;
}
// Turns a refusal from the cloud into the state the user should see.
async function cloudProblem(res, fallback) {
    const data = await res.json().catch(() => ({}));
    cloud.probed = 0;                                           // look again before the next round
    if (res.status === 401) return new CloudError(['no-login', 'need-config', 'signin'].includes(data.reason) ? data.reason : 'signin', data.error || '需要重新登录。');
    if (res.status === 403 && data.reason === 'account-changed') return new CloudError('mismatch', `这台设备上的数据属于 ${cloud.account}，现在登录的是 ${data.email}。`);
    return new CloudError('error', data.error || fallback);
}
async function probe() {
    if (cloud.state === 'off') return false;                    // plain static hosting: decided once per worker start
    if (cloud.state === 'ok' && Date.now() - cloud.probed < 60000) return true;
    const res = await cloudFetch('me');
    if (!(res.headers.get('Content-Type') || '').includes('application/json')) { cloud.state = 'off'; return false; }
    const data = await res.json();
    if (!res.ok) {
        cloud.state = ['no-login', 'need-config', 'signin', 'no-storage'].includes(data.reason) ? data.reason : 'error';
        cloud.error = data.error || ''; cloud.hint = data.hint || null;
        return false;
    }
    const mine = await kv.get('sync:account', '');
    Object.assign(cloud, { signedIn: data.email, quota: data.quota, maxObject: data.maxObject, account: mine || data.email, hint: null });
    if (!mine) await kv.set('sync:account', data.email);
    else if (mine !== data.email) { cloud.state = 'mismatch'; cloud.error = `这台设备上的数据属于 ${mine}，现在登录的是 ${data.email}。`; return false; }
    cloud.state = 'ok'; cloud.probed = Date.now();
    return true;
}
// Things saved on this device before it started syncing. Their age is unknown or old, so on a clash the cloud wins.
async function adoptLocal() {
    const known = new Set(await keys('sync'));
    const add = async (id, mtime) => { if (!known.has(id)) await rawPut('sync', id, { base: null, dirty: true, mtime: mtime || 0 }); };
    for (const key of SYNC_KV) if (await exists('kv', key)) await add('kv/' + key, 0);
    for (const key of await keys('characters')) {
        if (known.has('characters/' + key)) continue;
        const record = await get('characters', key);
        await add('characters/' + key, record.added);
        if (record.png) await add('charpng/' + key, record.added);
    }
    for (const store of ['worlds', 'files']) for (const key of await keys(store)) await add(store + '/' + key, 0);
    for (const key of await keys('chats')) if (!known.has('chats/' + key)) await add('chats/' + key, (await get('chats', key))?.updated);
}
async function pullOne(item, meta) {
    const id = item.id, kind = kindOf(id), key = keyOf(id);
    if (!SYNC_KINDS.includes(kind) || (kind === 'kv' && !SYNC_KV.has(key))) return false;        // from a newer version of this site
    const here = await hasLocal(id), mine = meta.dirty && !meta.pristine && !meta.gone;
    const done = async (next, applied) => { await rawPut('sync', id, next); return applied; };
    if (item.deleted) {
        if (here && mine) return done({ ...meta, base: item.etag }, false);                       // edited here after it was deleted elsewhere: it goes back up
        if (here) await dropLocal(id);
        return done({ base: item.etag, hash: '', gone: true }, here);
    }
    const download = async () => {
        const res = await cloudFetch('o/' + encodePath(id));
        if (!res.ok) throw await cloudProblem(res, `从云端取「${key}」失败。`);
        return { bytes: new Uint8Array(await res.arrayBuffer()), enc: res.headers.get('X-Stweb-Enc'), etag: res.headers.get('X-Stweb-Etag') || item.etag, hash: res.headers.get('X-Stweb-Hash') || item.hash };
    };
    if (here && mine) {                                                                            // changed on both sides
        if ((await pack(id))?.hash === item.hash) return done({ base: item.etag, hash: item.hash }, false);
        if (kind === 'chats') await keepChatCopy(key, await get('chats', key), '本机副本');
        else if (id === 'kv/presets' || id === 'kv/presetsRemoved') {                              // lists of named things: keep the union
            const got = await download(), theirs = JSON.parse(new TextDecoder().decode(got.enc === 'gzip' ? await squeeze(got.bytes, true) : got.bytes));
            const merged = await get('kv', key) || {};
            for (const [group, value] of Object.entries(theirs || {})) merged[group] = Array.isArray(value) ? [...new Set([...(merged[group] || []), ...value])] : { ...(merged[group] || {}), ...value };
            await rawPut('kv', key, merged);
            return done({ base: got.etag, hash: got.hash, dirty: true, mtime: Date.now() }, true);
        } else if ((meta.mtime || 0) > item.uploaded) return done({ ...meta, base: item.etag, snapshot: true }, false);   // this device's copy is the newer one
    }
    const got = await download();
    await unpack(id, got.bytes, got.enc);
    return done({ base: got.etag, hash: got.hash }, true);
}
async function pullAll(items) {
    const work = [];
    for (const item of items) { const meta = await get('sync', item.id); if (meta?.base !== item.etag) work.push([item, meta || { base: null }]); }
    work.sort((a, b) => SYNC_KINDS.indexOf(kindOf(a[0].id)) - SYNC_KINDS.indexOf(kindOf(b[0].id)));
    Object.assign(cloud, { phase: 'pull', total: work.length, done: 0 });
    let applied = 0;
    for (const [item, meta] of work) { if (await pullOne(item, meta)) applied++; cloud.done++; }
    for (const [id, meta] of await entries('sync')) if (meta.pristine && !meta.base) await rawPut('sync', id, { base: null, dirty: true, mtime: 0, gone: meta.gone });
    if (applied) await kv.set('sync:applied', (await kv.get('sync:applied', 0)) + applied);
    await kv.set('sync:joined', true);
}
async function pushOne(id, meta, retry = true) {
    const path = 'o/' + encodePath(id), key = keyOf(id), base = meta.base || 'new';
    // If the item was saved again while this upload was under way, it stays marked for another round.
    const save = async next => { const latest = await get('sync', id); return rawPut('sync', id, latest && latest.mtime !== meta.mtime ? { ...next, dirty: true, mtime: latest.mtime, gone: latest.gone } : next); };
    const tooLarge = async size => { await note(`「${key}」有 ${(size / 1048576).toFixed(1)} MB，超过云端单个文件的上限，只留在这台设备上。`); return save({ ...meta, dirty: false }); };
    let res, packed = null;
    if (meta.gone) res = await cloudFetch(path, { method: 'DELETE', headers: { 'X-Stweb-Base': base } });
    else {
        packed = await pack(id);
        if (!packed) return save({ ...meta, dirty: false });
        if (packed.hash === meta.hash && meta.base && !meta.snapshot) return save({ base: meta.base, hash: meta.hash });   // saved again without a change
        const data = packed.gzip ? await squeeze(packed.bytes) : packed.bytes;
        if (cloud.maxObject && data.length > cloud.maxObject) return tooLarge(data.length);
        const headers = { 'X-Stweb-Base': base, 'X-Stweb-Hash': packed.hash, 'X-Stweb-Enc': packed.gzip ? 'gzip' : 'none', 'Content-Type': 'application/octet-stream' };
        if (meta.snapshot) headers['X-Stweb-Snapshot'] = '1';
        res = await cloudFetch(path, { method: 'PUT', body: data, headers });
        if (res.status === 413) {
            const why = await res.json().catch(() => ({}));
            if (why.reason === 'quota') throw new CloudError('ok', why.error || '云端空间已满，新的改动没有上传。');
            return tooLarge(data.length);
        }
    }
    if (res.ok) {
        const now = await res.json();
        if (typeof now.used === 'number') { cloud.used = now.used; await kv.set('sync:used', now.used); }
        return save(meta.gone ? { base: now.etag, hash: '', gone: true } : { base: now.etag, hash: packed.hash });
    }
    if (res.status !== 412 || !retry) throw await cloudProblem(res, `「${key}」上传失败。`);
    // Another device changed this item after the version this copy was based on.
    const current = (await res.json().catch(() => ({}))).current;
    if (!current) return pushOne(id, { ...meta, base: null }, false);
    if (meta.gone) return save(current.deleted ? { base: current.etag, hash: '', gone: true } : { base: meta.base, gone: true });   // changed elsewhere: it comes back at the next start
    if (!current.deleted && current.hash === packed.hash) return save({ base: current.etag, hash: packed.hash });
    if (!meta.mtime) { await kv.set('sync:cursor', 0); return save({ base: null }); }             // a default made up here: the cloud's copy wins at the next start
    if (kindOf(id) === 'chats' && !current.deleted) {
        const other = await cloudFetch(path);
        if (other.ok) {
            let bytes = new Uint8Array(await other.arrayBuffer());
            if (other.headers.get('X-Stweb-Enc') === 'gzip') bytes = await squeeze(bytes, true);
            await keepChatCopy(key, JSON.parse(new TextDecoder().decode(bytes)), '另一台设备');
        }
    }
    return pushOne(id, { ...meta, base: current.etag, snapshot: true }, false);
}
async function pushAll() {
    const work = (await entries('sync')).filter(([, meta]) => meta.dirty && !meta.pristine).map(([id]) => id);
    if (!work.length) return;
    Object.assign(cloud, { phase: 'push', total: work.length, done: 0 });
    for (const id of work) { const meta = await get('sync', id); if (meta?.dirty) await pushOne(id, meta); cloud.done++; }
}
async function runCycle({ pull = false, list = false, pulled = null }) {
    try {
        cloud.error = '';
        if (!await probe()) return;
        const joined = await kv.get('sync:joined', false);
        if (!joined) pull = true;                               // nothing is uploaded before this device has taken a full copy
        let listing = null;
        if (pull || list) {
            const res = await cloudFetch('list?since=' + (joined ? Math.max(0, await kv.get('sync:cursor', 0) - LIST_MARGIN) : 0));
            if (!res.ok) throw await cloudProblem(res, '读不到云端的清单。');
            listing = await res.json(); cloud.used = listing.used; await kv.set('sync:used', listing.used);
        }
        if (pull) { await adoptLocal(); await pullAll(listing.items); await kv.set('sync:cursor', listing.now); }
        pulled?.();
        if (listing) {
            let news = 0;
            for (const item of listing.items) { const meta = await get('sync', item.id); if (meta?.base !== item.etag && !(item.deleted && !await hasLocal(item.id))) news++; }
            cloud.news = pull ? 0 : news;
        }
        await pushAll();
        cloud.last = Date.now();
    } catch (error) {
        if (error instanceof CloudError) { if (error.state !== 'ok') cloud.state = error.state; cloud.error = error.message; }
        else { if (cloud.state === 'ok') cloud.state = 'error'; cloud.error = String(error?.message || error); }
    } finally { cloud.phase = ''; pulled?.(); }
}
function syncCycle(want = {}) {                                 // one at a time, in the order asked for
    const run = cycleChain.then(() => runCycle(want));
    cycleChain = run;
    return run;
}
// The page itself is being loaded: fetch what other devices changed before SillyTavern asks for anything.
function beginBoot() {
    let pulled, skipped;
    const pullDone = new Promise(resolve => { pulled = resolve; }), skip = new Promise(resolve => { skipped = resolve; });
    releaseGate = skipped;
    syncCycle({ pull: true, pulled });
    const gate = Promise.race([pullDone, skip, sleep(BOOT_WAIT)]).then(() => { if (bootGate === gate) bootGate = null; });
    bootGate = gate;
}
// Keeps the worker alive after a request long enough to upload what the request changed.
async function afterRequest(answer) {
    await answer.catch(() => {});
    if (pushWanted) {
        const mine = pushWanted;
        await sleep(PUSH_DELAY);
        if (pushWanted === mine) { pushWanted = 0; syncCycle(); }   // otherwise a later save restarted the wait
    }
    await cycleChain;
}
async function syncStatus() {
    const pending = (await entries('sync')).filter(([, meta]) => meta.dirty && !meta.pristine).length;
    return { ...cloud, used: cloud.used || await kv.get('sync:used', 0), account: cloud.account || await kv.get('sync:account', ''), joined: await kv.get('sync:joined', false), pending,
        applied: await kv.get('sync:applied', 0), notes: await kv.get('sync:notes', []), booting: !!bootGate, version: STWEB_VERSION };
}
// The signed-in address differs from the one this device's data belongs to, and the user chose to carry on with it:
// forget what was known about the old account's cloud copy and merge with the new one at the next start.
async function switchAccount() {
    cloud.state = 'unknown';
    const res = await cloudFetch('me'), data = await res.json().catch(() => ({}));
    if (!res.ok || !data.email) return false;
    for (const [id, meta] of await entries('sync')) { if (meta.gone) await rawDel('sync', id); else await rawPut('sync', id, { base: null, dirty: true, mtime: meta.mtime || 0 }); }
    await kv.set('sync:account', data.email); await kv.set('sync:joined', false); await kv.set('sync:cursor', 0);
    cloud.account = data.email;
    return true;
}

// ---------- PNG card helpers ----------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(bytes) { let c = 0xFFFFFFFF; for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function pngChunks(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), out = [];
    if (bytes.length < 8 || view.getUint32(0) !== 0x89504E47) throw new Error('不是 PNG 文件');
    for (let p = 8; p + 12 <= bytes.length;) {
        const length = view.getUint32(p), type = String.fromCharCode(...bytes.subarray(p + 4, p + 8));
        out.push({ type, data: bytes.subarray(p + 8, p + 8 + length) });
        p += 12 + length;
        if (type === 'IEND') break;
    }
    return out;
}
const b64ToText = b64 => new TextDecoder().decode(Uint8Array.from(atob(b64), c => c.charCodeAt(0)));
function textToB64(value) { const bytes = new TextEncoder().encode(value); let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); }
function readCardFromPng(bytes) {
    const found = {};
    for (const chunk of pngChunks(bytes)) {
        if (chunk.type !== 'tEXt') continue;
        const zero = chunk.data.indexOf(0), keyword = String.fromCharCode(...chunk.data.subarray(0, zero)).toLowerCase();
        if (keyword === 'chara' || keyword === 'ccv3') { let s = ''; const d = chunk.data.subarray(zero + 1); for (let i = 0; i < d.length; i += 0x8000) s += String.fromCharCode(...d.subarray(i, i + 0x8000)); found[keyword] = s; }
    }
    const raw = found.ccv3 || found.chara;
    if (!raw) throw new Error('这张 PNG 里没有角色卡数据');
    return JSON.parse(b64ToText(raw));
}
function writeCardToPng(bytes, card) {
    const chunks = pngChunks(bytes).filter(c => !(c.type === 'tEXt' && /^(chara|ccv3)\0/i.test(String.fromCharCode(...c.data.subarray(0, 6)))));
    const make = (keyword, value) => { const d = new TextEncoder().encode(keyword + '\0' + value); return { type: 'tEXt', data: d }; };
    const v3 = JSON.parse(JSON.stringify(card)); v3.spec = 'chara_card_v3'; v3.spec_version = '3.0';
    const extra = [make('chara', textToB64(JSON.stringify(card))), make('ccv3', textToB64(JSON.stringify(v3)))];
    const all = [...chunks.slice(0, -1), ...extra, chunks.at(-1)];
    const size = 8 + all.reduce((n, c) => n + 12 + c.data.length, 0), out = new Uint8Array(size), view = new DataView(out.buffer);
    out.set([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    let p = 8;
    for (const c of all) {
        view.setUint32(p, c.data.length); const typeBytes = Uint8Array.from(c.type, ch => ch.charCodeAt(0));
        out.set(typeBytes, p + 4); out.set(c.data, p + 8);
        const crcInput = new Uint8Array(4 + c.data.length); crcInput.set(typeBytes); crcInput.set(c.data, 4);
        view.setUint32(p + 8 + c.data.length, crc32(crcInput)); p += 12 + c.data.length;
    }
    return out;
}

// ---------- characters ----------
function toStoredCard(input) {
    let c = input;
    if (!c || typeof c !== 'object') throw new Error('角色卡不是有效的 JSON');
    if (!c.data) {                                              // V1 or loose JSON
        const name = c.name || c.char_name;
        if (!name) throw new Error('角色卡缺少名字');
        c = { spec: 'chara_card_v2', spec_version: '2.0', data: {
            name, description: c.description ?? c.char_persona ?? '', personality: c.personality ?? '', scenario: c.scenario ?? c.world_scenario ?? '',
            first_mes: c.first_mes ?? c.char_greeting ?? '', mes_example: c.mes_example ?? c.example_dialogue ?? '', creator_notes: c.creatorcomment ?? c.creator_notes ?? '',
            system_prompt: '', post_history_instructions: '', alternate_greetings: [], tags: Array.isArray(c.tags) ? c.tags : [], creator: '', character_version: '', extensions: {} } };
    }
    const d = c.data;
    d.extensions = d.extensions && typeof d.extensions === 'object' ? d.extensions : {};
    d.extensions.talkativeness ??= 0.5; d.extensions.fav ??= false; d.extensions.world ??= '';
    d.extensions.depth_prompt ??= { prompt: '', depth: 4, role: 'system' };
    d.alternate_greetings ??= []; d.tags ??= []; d.group_only_greetings ??= [];
    return { spec: c.spec || 'chara_card_v2', spec_version: c.spec_version || '2.0', data: d, fav: d.extensions.fav, name: d.name,
        description: d.description ?? '', personality: d.personality ?? '', scenario: d.scenario ?? '', first_mes: d.first_mes ?? '', mes_example: d.mes_example ?? '',
        creatorcomment: d.creator_notes ?? '', tags: d.tags, talkativeness: d.extensions.talkativeness,
        chat: `${d.name} - ${humanizedDateTime()}`, create_date: new Date().toISOString() };
}
const folderOf = avatar => String(avatar || '').replace(/\.png$/i, '');
const kilobytes = size => (size / 1024).toFixed(2) + 'kb';
// The summaries of one character's chats, or of all chats: [{ file, avatar, key (in "chats"), m (the summary) }].
async function chatList(avatar) {
    await summaries();
    const prefix = 'chats/' + (avatar === undefined ? '' : folderOf(avatar) + '/');
    return (await under('meta', prefix)).map(([key, m]) => { const rest = key.slice(6), slash = rest.indexOf('/'); return { file: rest.slice(slash + 1), avatar: rest.slice(0, slash) + '.png', key: rest, m }; });
}
const chatInfo = row => ({ file_name: row.file + '.jsonl', file_size: kilobytes(row.m.size), chat_items: row.m.items, mes: row.m.mes ?? '[The chat is empty]', last_mes: row.m.date ?? row.m.updated });
// How much each character has chatted and when last: one pass over the summaries for the whole card list.
async function chatTotals(avatar) {
    const totals = new Map();
    for (const row of await chatList(avatar)) { const t = totals.get(row.avatar) || { size: 0, last: 0 }; t.size += row.m.size; t.last = Math.max(t.last, row.m.updated || 0); totals.set(row.avatar, t); }
    return totals;
}
async function charObject(avatar, record, totals) {
    const card = record.card, t = (totals || await chatTotals(avatar)).get(avatar) || { size: 0, last: 0 };
    return { ...card, avatar, json_data: JSON.stringify(card), date_added: record.added, create_date: card.create_date, chat_size: t.size, date_last_chat: t.last,
        data_size: [card.description, card.personality, card.scenario, card.first_mes, card.mes_example].join('').length };
}
// The card list. Normally every card comes whole, as SillyTavern expects by default. With "lazyCards" on, each card comes as
// the server's "shallow" form (name, picture, tags, dates) and SillyTavern asks for the whole card when it is opened.
async function cardList() {
    await seed();
    const totals = await chatTotals(), out = [];
    if (!await option('lazyCards')) { for (const [avatar, record] of await entries('characters')) out.push(await charObject(avatar, record, totals)); return out; }
    for (const [key, m] of await under('meta', 'characters/')) {
        const avatar = key.slice(11), t = totals.get(avatar) || { size: 0, last: 0 };
        out.push({ shallow: true, name: m.name, avatar, chat: m.chat, fav: m.fav, date_added: m.added, create_date: m.create_date, date_last_chat: t.last, chat_size: t.size, data_size: m.data_size, tags: m.tags, data: m.data });
    }
    return out;
}
async function seed() {
    if (await kv.get('seeded')) return;
    for (const c of await fixtureJson('POST /api/characters/all', [])) {
        // Skip what is already here, and what the cloud already knows about (it may have been deleted on purpose).
        if (!c.avatar || await get('characters', c.avatar) || await get('sync', 'characters/' + c.avatar)) continue;
        let card; try { card = JSON.parse(c.json_data); } catch { continue; }
        await rawPut('characters', c.avatar, { card, png: null, added: Date.now() });
        await touched('characters', c.avatar, false, true);
    }
    await kv.set('seeded', true);
}
async function uniqueAvatar(name) {
    const base = String(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 80) || 'character', taken = new Set(await keys('characters'));
    for (let i = 0; ; i++) { const candidate = base + (i || '') + '.png'; if (!taken.has(candidate)) return candidate; }
}
async function avatarResponse(file, small = false) {
    const record = await get('characters', file);
    if (record?.png) return small ? thumbnail('avatar', file, record.png) : new Response(record.png, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } });
    // Some static hosts answer a missing file with their front page and status 200, so check the type too.
    const fallback = await site('characters/' + file);
    if (!fallback.ok || !(fallback.headers.get('Content-Type') || '').startsWith('image/')) return site('img/ai4.png');
    return small ? thumbnail('avatar', file, await fallback.blob()) : fallback;
}

// ---------- small pictures for lists ----------
// The server hands lists a small copy of each picture. Without one, the page decodes the whole card picture to draw a
// 48px avatar, which costs about 5 MB of memory per card. So make the small copy here, once per picture, and keep it in
// the browser's cache storage. It is not part of the synced data: it can always be made again from the original.
const THUMB_SIZE = { avatar: [192, 288], persona: [192, 288], bg: [320, 180] }, thumbJobs = new Map(), thumbSkip = new Set();
async function thumbnail(kind, name, blob) {
    const whole = () => new Response(blob, { headers: { 'Content-Type': blob.type || 'image/png', 'Cache-Control': 'no-store' } });
    if (!THUMB_SIZE[kind] || !blob?.size || typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function' || !self.caches) return whole();
    try {
        const start = await blob.slice(0, 65536).arrayBuffer();
        const mark = [...new Uint8Array(await crypto.subtle.digest('SHA-1', start))].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
        const prefix = `${self.location.origin}${ROOT}stweb-thumb/${kind}/${encodeURIComponent(name)}?`, address = `${prefix}v=${blob.size}-${mark}`;
        if (thumbSkip.has(address)) return whole();
        const cache = await caches.open('stweb-thumbs-1'), ready = await cache.match(address);
        if (ready) return ready;
        if (!thumbJobs.has(address)) thumbJobs.set(address, (async () => {
            // Animated pictures stay as they are: a small still copy would stop them moving.
            const head = new TextDecoder('latin1').decode(start.slice(0, 4096));
            if (blob.type === 'image/gif' || head.startsWith('GIF8') || head.includes('acTL') || head.includes('ANIM')) return false;
            const [w, h] = THUMB_SIZE[kind], picture = await createImageBitmap(blob);
            try {
                if (picture.width <= w * 1.5 && picture.height <= h * 1.5) return false;
                const scale = Math.max(w / picture.width, h / picture.height), cutW = w / scale, cutH = h / scale;
                const canvas = new OffscreenCanvas(w, h), pen = canvas.getContext('2d');
                pen.imageSmoothingQuality = 'high';
                pen.drawImage(picture, (picture.width - cutW) / 2, (picture.height - cutH) / 2, cutW, cutH, 0, 0, w, h);
                const made = await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 });
                for (const old of await cache.keys()) if (old.url.startsWith(prefix)) await cache.delete(old);
                await cache.put(address, new Response(made, { headers: { 'Content-Type': made.type, 'Cache-Control': 'no-store', 'X-Stweb-Thumb': `${w}x${h}` } }));
                return true;
            } finally { picture.close(); }
        })().finally(() => thumbJobs.delete(address)));
        if (await thumbJobs.get(address)) return (await cache.match(address)) || whole();
        thumbSkip.add(address);
        return whole();
    } catch { return whole(); }
}
function applyForm(card, form) {
    const d = card.data, value = k => form.get(k), has = k => form.has(k);
    const map = { ch_name: 'name', description: 'description', personality: 'personality', scenario: 'scenario', first_mes: 'first_mes', mes_example: 'mes_example',
        creator_notes: 'creator_notes', system_prompt: 'system_prompt', post_history_instructions: 'post_history_instructions', creator: 'creator', character_version: 'character_version' };
    for (const [field, key] of Object.entries(map)) if (has(field)) d[key] = String(value(field) ?? '');
    if (has('tags')) d.tags = String(value('tags')).split(',').map(s => s.trim()).filter(Boolean);
    if (has('alternate_greetings')) d.alternate_greetings = form.getAll('alternate_greetings').map(String);
    if (has('extensions')) { try { d.extensions = { ...d.extensions, ...JSON.parse(value('extensions')) }; } catch { /* keep */ } }
    if (has('talkativeness')) d.extensions.talkativeness = Number(value('talkativeness'));
    if (has('fav')) d.extensions.fav = String(value('fav')) === 'true';
    if (has('world')) d.extensions.world = String(value('world') ?? '');
    if (has('depth_prompt_prompt')) d.extensions.depth_prompt = { prompt: String(value('depth_prompt_prompt') ?? ''), depth: Number(value('depth_prompt_depth') ?? 4), role: String(value('depth_prompt_role') ?? 'system') };
    Object.assign(card, { name: d.name, description: d.description, personality: d.personality, scenario: d.scenario, first_mes: d.first_mes, mes_example: d.mes_example,
        creatorcomment: d.creator_notes, tags: d.tags, talkativeness: d.extensions.talkativeness, fav: d.extensions.fav });
    if (has('chat') && value('chat')) card.chat = String(value('chat'));
    return card;
}

// ---------- settings and presets ----------
const STRING_PRESETS = { kobold: ['koboldai_settings', 'koboldai_setting_names'], novel: ['novelai_settings', 'novelai_setting_names'], openai: ['openai_settings', 'openai_setting_names'], textgenerationwebui: ['textgenerationwebui_presets', 'textgenerationwebui_preset_names'] };
const OBJECT_PRESETS = { instruct: 'instruct', context: 'context', sysprompt: 'sysprompt', reasoning: 'reasoning', themes: 'themes', 'moving-ui': 'movingUIPresets', 'quick-replies': 'quickReplyPresets' };
async function settingsResponse() {
    const base = await fixtureJson('POST /api/settings/get', { settings: '{}' }), saved = await kv.get('settings'), presets = await kv.get('presets', {}), removed = await kv.get('presetsRemoved', {});
    if (typeof saved === 'string') base.settings = saved;
    else base.settings = firstRunSettings(base.settings);
    base.settings = supportedApiOnly(base.settings);
    roomierDefaultPreset(base);
    for (const [id, [listKey, namesKey]] of Object.entries(STRING_PRESETS)) {
        const map = new Map((base[namesKey] || []).map((name, i) => [name, base[listKey][i]]));
        for (const name of removed[id] || []) map.delete(name);
        for (const [name, preset] of Object.entries(presets[id] || {})) map.set(name, JSON.stringify(preset, null, 4));
        base[namesKey] = [...map.keys()]; base[listKey] = [...map.values()];
    }
    for (const [id, listKey] of Object.entries(OBJECT_PRESETS)) {
        const map = new Map((base[listKey] || []).map(item => [item.name, item]));
        for (const name of removed[id] || []) map.delete(name);
        for (const [name, preset] of Object.entries(presets[id] || {})) map.set(name, { ...preset, name });
        base[listKey] = [...map.values()];
    }
    base.world_names = [...new Set([...(base.world_names || []), ...await keys('worlds')])].filter(name => !(removed.worlds || []).includes(name)).sort();
    base.enable_accounts = false;
    return base;
}
// What a brand-new user starts with. This build only speaks Chat Completion, so start there, on OpenRouter:
// its address is built in and the user only has to supply a key (or press its Authorize button).
// SillyTavern's own defaults for reply length (300 tokens) and context (4095) date from much smaller models:
// a model that thinks first spends the 300 on thinking and returns an empty reply. Start with roomier values;
// SillyTavern itself lowers the context to what the selected model can take.
const FIRST_RUN_REPLY = 4096, FIRST_RUN_CONTEXT = 128000;
function firstRunSettings(raw) {
    try {
        const settings = JSON.parse(raw);
        settings.main_api = 'openai';
        settings.oai_settings = { ...(settings.oai_settings || {}), chat_completion_source: 'openrouter', openai_max_tokens: FIRST_RUN_REPLY, openai_max_context: FIRST_RUN_CONTEXT };
        return JSON.stringify(settings);
    } catch { return raw; }
}
// The built-in "Default" preset carries the same two old values and would bring them back when picked again.
function roomierDefaultPreset(base) {
    const at = (base.openai_setting_names || []).indexOf('Default');
    if (at < 0) return;
    try {
        const preset = JSON.parse(base.openai_settings[at]);
        if (preset.openai_max_tokens === 300) preset.openai_max_tokens = FIRST_RUN_REPLY;
        if (preset.openai_max_context === 4095) preset.openai_max_context = FIRST_RUN_CONTEXT;
        base.openai_settings[at] = JSON.stringify(preset, null, 4);
    } catch { /* leave it as recorded */ }
}
// Text Completion, Kobold, NovelAI and Horde all need the real server. If saved settings point at one of
// them, open on Chat Completion instead of leaving the user on an API that can never connect here.
function supportedApiOnly(raw) {
    try {
        const settings = JSON.parse(raw);
        if (settings.main_api === 'openai') return raw;
        settings.main_api = 'openai';
        return JSON.stringify(settings);
    } catch { return raw; }
}
async function savePreset(id, name, preset) {
    const presets = await kv.get('presets', {}), removed = await kv.get('presetsRemoved', {});
    (presets[id] ??= {})[name] = preset; removed[id] = (removed[id] || []).filter(n => n !== name);
    await kv.set('presets', presets); await kv.set('presetsRemoved', removed);
}
async function removePreset(id, name) {
    const presets = await kv.get('presets', {}), removed = await kv.get('presetsRemoved', {});
    if (presets[id]) delete presets[id][name];
    removed[id] = [...new Set([...(removed[id] || []), name])];
    await kv.set('presets', presets); await kv.set('presetsRemoved', removed);
}
async function worldData(name) {
    const stored = await get('worlds', name);
    if (stored) return stored;
    const res = await site('stweb-data/worlds/' + name + '.json');
    try { return res.ok ? await res.json() : { entries: {} }; } catch { return { entries: {} }; }
}

// ---------- secrets ----------
const mask = value => '*'.repeat(7) + String(value).slice(-3);
async function secretsState() {
    const state = await fixtureJson('POST /api/secrets/read', {}), stored = await kv.get('secrets', {});
    for (const key of Object.keys(state)) state[key] = null;
    for (const [key, list] of Object.entries(stored)) state[key] = list.length ? list.map(s => ({ id: s.id, value: mask(s.value), label: s.label, active: s.active })) : null;
    return state;
}
async function secret(key) { const list = (await kv.get('secrets', {}))[key] || []; return (list.find(s => s.active) || list.at(-1))?.value || ''; }

// ---------- model access, straight from the browser ----------
const SOURCES = {
    openai: { url: 'https://api.openai.com/v1', key: 'api_key_openai' },
    openrouter: { url: 'https://openrouter.ai/api/v1', key: 'api_key_openrouter' },
    deepseek: { url: 'https://api.deepseek.com', key: 'api_key_deepseek' },
    custom: { url: null, key: 'api_key_custom' },
};
const OPENROUTER = 'https://openrouter.ai/api/v1';
const LOCAL = ['127.0.0.1', 'localhost'].includes(self.location.hostname);
const PASS_PARAMS = ['model', 'messages', 'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'stream', 'presence_penalty', 'frequency_penalty', 'stop', 'logit_bias', 'seed', 'n', 'tools', 'tool_choice', 'response_format', 'reasoning_effort', 'logprobs', 'top_logprobs'];
async function upstream(request) {
    const source = SOURCES[request.chat_completion_source];
    if (!source) return { error: `这个试做版只接了 OpenAI 兼容格式（custom / openai / openrouter / deepseek），暂不支持 ${request.chat_completion_source}` };
    let url = request.reverse_proxy || (request.chat_completion_source === 'custom' ? request.custom_url : source.url);
    if (LOCAL) url = (await kv.get('devSourceUrls', {}))[request.chat_completion_source] || url;   // tests point a source at a mock
    if (!url) return { error: '没有填接口地址' };
    const key = request.reverse_proxy ? request.proxy_password : await secret(source.key);
    const extra = request.chat_completion_source === 'openrouter' ? { 'HTTP-Referer': self.location.origin + ROOT, 'X-Title': 'SillyTavern' } : {};
    return { url: url.replace(/\/+$/, ''), headers: { 'Content-Type': 'application/json', ...extra, ...(key ? { Authorization: 'Bearer ' + key } : {}) } };
}
const corsHint = error => `浏览器直连接口失败：${error?.message || error}。多半是这个接口不允许网页跨域访问，换一个允许跨域的接口或中转。`;
// Mirrors what SillyTavern's server adds for OpenRouter.
function openRouterParams(request) {
    const out = { plugins: request.enable_web_search ? [{ id: 'web' }] : [], reasoning: { exclude: !request.include_reasoning } };
    if (request.middleout === 'on') out.transforms = ['middle-out']; else if (request.middleout === 'off') out.transforms = [];
    if (request.logprobs > 0) { out.top_logprobs = request.logprobs; out.logprobs = true; }
    for (const key of ['min_p', 'top_a', 'top_k', 'repetition_penalty', 'verbosity']) if (request[key] !== undefined && request[key] !== null && request[key] !== '') out[key] = request[key];
    if (Array.isArray(request.provider) && request.provider.length) out.provider = { allow_fallbacks: request.allow_fallbacks ?? true, order: request.provider };
    if (Array.isArray(request.quantizations) && request.quantizations.length) (out.provider ??= {}).quantizations = request.quantizations;
    if (request.use_fallback) out.route = 'fallback';
    if (request.reasoning_effort) out.reasoning.effort = request.reasoning_effort;
    return out;
}
async function completionStatus(request) {
    const target = await upstream(request);
    if (target.error) return json({ error: true, message: target.error });
    try {
        const res = await fetch(target.url + '/models', { headers: target.headers });
        if (!res.ok) return json({ error: true, message: `HTTP ${res.status}` });
        return json(await res.json());
    } catch (error) { return json({ error: true, message: corsHint(error) }); }
}
async function completionGenerate(request, signal) {
    const target = await upstream(request);
    if (target.error) return json({ error: { message: target.error } }, 400);
    const payload = {};
    for (const key of PASS_PARAMS) if (request[key] !== undefined && request[key] !== null && !(Array.isArray(request[key]) && !request[key].length)) payload[key] = request[key];
    if (request.chat_completion_source === 'openrouter') { delete payload.reasoning_effort; delete payload.logprobs; Object.assign(payload, openRouterParams(request)); }
    try {
        const res = await fetch(target.url + '/chat/completions', { method: 'POST', headers: target.headers, body: JSON.stringify(payload), signal });
        return new Response(res.body, { status: res.status, headers: { 'Content-Type': res.headers.get('Content-Type') || 'application/json', 'Cache-Control': 'no-store' } });
    } catch (error) { return json({ error: { message: corsHint(error) } }, 502); }
}
// A rough estimate; the real server runs model tokenizers. Good enough for budgeting, not for billing.
function estimateTokens(value) {
    const s = typeof value === 'string' ? value : JSON.stringify(value ?? '');
    let wide = 0; for (const ch of s) if (ch.codePointAt(0) > 0x2E7F) wide++;
    return Math.ceil(wide * 1.1 + (s.length - wide) / 3.6);
}

// ---------- API routes ----------
const routes = {
    'GET /csrf-token': async () => json({ token: 'stweb' }),
    'GET /version': async () => json({ ...await fixtureJson('GET /version', {}), stweb: STWEB_VERSION }),
    'POST /api/ping': async () => new Response(null, { status: 204 }),
    'POST /api/settings/get': async () => json(await settingsResponse()),
    'POST /api/settings/save': async req => { await kv.set('settings', JSON.stringify(await body(req), null, 4)); return json({ result: 'ok' }); },
    'POST /api/presets/save': async req => { const b = await body(req); await savePreset(b.apiId, b.name, b.preset); return json({ name: b.name }); },
    'POST /api/presets/delete': async req => { const b = await body(req); await removePreset(b.apiId, b.name); return text('OK'); },
    'POST /api/themes/save': async req => { const b = await body(req); await savePreset('themes', b.name, b); return text('OK'); },
    'POST /api/themes/delete': async req => { await removePreset('themes', (await body(req)).name); return text('OK'); },
    'POST /api/moving-ui/save': async req => { const b = await body(req); await savePreset('moving-ui', b.name, b); return text('OK'); },
    'POST /api/quick-replies/save': async req => { const b = await body(req); await savePreset('quick-replies', b.name, b); return text('OK'); },
    'POST /api/quick-replies/delete': async req => { await removePreset('quick-replies', (await body(req)).name); return text('OK'); },

    'POST /api/secrets/read': async () => json(await secretsState()),
    'POST /api/secrets/write': async req => {
        const b = await body(req), all = await kv.get('secrets', {}), list = all[b.key] ??= [], id = uuid();
        if (b.activate !== false) for (const s of list) s.active = false;
        list.push({ id, value: String(b.value ?? ''), label: b.label || new Date().toLocaleString(), active: b.activate !== false });
        await kv.set('secrets', all); return json({ id });
    },
    'POST /api/secrets/find': async req => { const b = await body(req), list = (await kv.get('secrets', {}))[b.key] || []; const hit = b.id ? list.find(s => s.id === b.id) : list.find(s => s.active); return hit ? json({ value: hit.value }) : json({}, 404); },
    'POST /api/secrets/delete': async req => { const b = await body(req), all = await kv.get('secrets', {}); all[b.key] = (all[b.key] || []).filter(s => b.id ? s.id !== b.id : !s.active); if (all[b.key].length && !all[b.key].some(s => s.active)) all[b.key].at(-1).active = true; await kv.set('secrets', all); return new Response(null, { status: 204 }); },
    'POST /api/secrets/rotate': async req => { const b = await body(req), all = await kv.get('secrets', {}); for (const s of all[b.key] || []) s.active = s.id === b.id; await kv.set('secrets', all); return new Response(null, { status: 204 }); },
    'POST /api/secrets/rename': async req => { const b = await body(req), all = await kv.get('secrets', {}); const hit = (all[b.key] || []).find(s => s.id === b.id); if (hit) hit.label = b.label; await kv.set('secrets', all); return new Response(null, { status: 204 }); },
    'POST /api/secrets/view': async () => json({}, 403),

    'POST /api/characters/all': async () => json(await cardList()),
    'POST /api/characters/get': async req => { const b = await body(req), record = await get('characters', b.avatar_url); return record ? json(await charObject(b.avatar_url, record)) : json({}, 404); },
    'POST /api/characters/import': async req => {
        const form = await req.formData(), file = form.get('avatar'), type = String(form.get('file_type') || '').toLowerCase();
        if (!file) return json({ error: true }, 400);
        const bytes = new Uint8Array(await file.arrayBuffer());
        let card, png = null;
        try {
            if (type === 'png') { card = toStoredCard(readCardFromPng(bytes)); png = new Blob([bytes], { type: 'image/png' }); }
            else if (type === 'json') card = toStoredCard(JSON.parse(new TextDecoder().decode(bytes)));
            else return json({ error: true, message: `试做版还不能导入 ${type} 格式` }, 400);
        } catch (error) { return json({ error: true, message: String(error.message || error) }, 400); }
        const avatar = await uniqueAvatar(card.name);
        await put('characters', avatar, { card, png, added: Date.now() });
        return json({ file_name: folderOf(avatar) });
    },
    'POST /api/characters/create': async req => {
        const form = await req.formData(), name = String(form.get('ch_name') || '').trim();
        if (!name) return text('', 400);
        const card = applyForm(toStoredCard({ name }), form), file = form.get('avatar'), avatar = await uniqueAvatar(name);
        await put('characters', avatar, { card, png: file && file.size ? file : null, added: Date.now() });
        return text(avatar);
    },
    'POST /api/characters/edit': async req => {
        const form = await req.formData(), avatar = String(form.get('avatar_url') || ''), record = await get('characters', avatar);
        if (!record) return text('', 404);
        let base = record.card; try { const parsed = JSON.parse(form.get('json_data')); if (parsed?.data) base = { ...record.card, ...parsed }; } catch { /* keep stored card */ }
        record.card = applyForm(base, form);
        const file = form.get('avatar'); if (file && file.size) record.png = file;
        await put('characters', avatar, record); return text('OK');
    },
    'POST /api/characters/edit-attribute': async req => { const b = await body(req), record = await get('characters', b.avatar_url); if (!record) return text('', 404); record.card[b.field] = b.value; if (b.field in record.card.data) record.card.data[b.field] = b.value; await put('characters', b.avatar_url, record); return text('OK'); },
    'POST /api/characters/merge-attributes': async req => { const b = await body(req), avatar = b.avatar, record = await get('characters', avatar); if (!record) return text('', 404); const patch = { ...b }; delete patch.avatar; merge(record.card, patch); await put('characters', avatar, record); return text('OK'); },
    'POST /api/characters/delete': async req => { const b = await body(req); await del('characters', b.avatar_url); if (b.delete_chats) for (const key of await keysUnder('chats', folderOf(b.avatar_url) + '/')) await del('chats', key); return text('OK'); },
    'POST /api/characters/chats': async req => { const b = await body(req), rows = await chatList(b.avatar_url); return json(rows.length ? rows.map(chatInfo) : { error: true }); },
    'POST /api/characters/export': async req => {
        const b = await body(req), record = await get('characters', b.avatar_url);
        if (!record) return text('', 404);
        if (b.format === 'json') return new Response(JSON.stringify(record.card, null, 4), { headers: { 'Content-Type': 'application/json' } });
        const source = record.png || await (await site('img/ai4.png')).blob();
        return new Response(writeCardToPng(new Uint8Array(await source.arrayBuffer()), record.card), { headers: { 'Content-Type': 'image/png' } });
    },

    'POST /api/chats/get': async req => {
        const b = await body(req), key = folderOf(b.avatar_url) + '/' + b.file_name, row = await get('chats', key);
        // A chat is opened far less often than lists are drawn, so this is the place to notice a summary that fell behind.
        if (row && (await get('meta', 'chats/' + key))?.updated !== (row.updated || 0)) await rawPut('chats', key, row);
        return json(row ? row.lines : {});
    },
    'POST /api/chats/save': async req => { const b = await body(req); await put('chats', folderOf(b.avatar_url) + '/' + b.file_name, { lines: b.chat, updated: Date.now() }); return json({ ok: true }); },
    'POST /api/chats/delete': async req => { const b = await body(req); await del('chats', folderOf(b.avatar_url) + '/' + String(b.chatfile).replace(/\.jsonl$/, '')); return json({ ok: true }); },
    'POST /api/chats/rename': async req => {
        const b = await body(req), folder = folderOf(b.avatar_url) + '/', from = folder + String(b.original_file).replace(/\.jsonl$/, ''), to = folder + String(b.renamed_file).replace(/\.jsonl$/, '');
        const row = await get('chats', from); if (!row) return json({ error: true }, 400);
        await put('chats', to, row); await del('chats', from); return json({ ok: true, sanitizedFileName: String(b.renamed_file).replace(/\.jsonl$/, '') });
    },
    'POST /api/chats/recent': async req => {
        const b = await body(req), cards = new Set(await keys('characters'));
        const out = (await chatList()).filter(row => cards.has(row.avatar)).map(row => ({ ...chatInfo(row), avatar: row.avatar, _updated: row.m.updated || 0 }));
        return json(out.sort((x, y) => y._updated - x._updated).slice(0, Number(b.max) || 15));
    },
    // "Manage chat files" gets its list here, with or without search words. The words may be spread over several
    // messages of a chat, or stand in its name, exactly as the server matches them.
    'POST /api/chats/search': async req => {
        const b = await body(req), words = String(b.query || '').trim().toLowerCase().split(/\s+/).filter(Boolean), out = [];
        if (b.group_id) return json([]);
        const rows = await chatList(b.all ? undefined : b.avatar_url);
        if (b.all) rows.sort((x, y) => (y.m.updated || 0) - (x.m.updated || 0));
        const limit = Number(b.max) > 0 ? Number(b.max) : Infinity;
        for (const row of rows) {
            if (out.length >= limit) break;
            let excerpt;
            if (words.length) {
                let missing = words, hit;
                for (const m of ((await get('chats', row.key))?.lines || []).slice(1)) {
                    const mes = String(m?.mes || ''), low = mes.toLowerCase();
                    missing = missing.filter(w => !low.includes(w));
                    if (!missing.length) { hit = mes; break; }
                }
                if (hit === undefined && !words.every(w => row.file.toLowerCase().includes(w))) continue;
                if (hit !== undefined) {
                    const low = hit.toLowerCase(), at = words.map(w => low.indexOf(w)).filter(i => i >= 0), start = Math.max(0, Math.min(...at, hit.length) - 100);
                    excerpt = (start > 0 ? '...' : '') + hit.slice(start, start + 400) + (start + 400 < hit.length ? '...' : '');
                }
            }
            out.push({ file_name: row.file, file_size: kilobytes(row.m.size), message_count: row.m.items, is_empty: row.m.empty, last_mes: row.m.date ?? row.m.updated,
                preview_message: row.m.mes === undefined ? '[The chat is empty]' : row.m.tail, match_message: excerpt, avatar: b.all ? row.avatar : undefined });
        }
        return json(out);
    },
    // The export buttons next to each chat in that window: the raw chat file, or a plain "name: text" transcript.
    'POST /api/chats/export': async req => {
        const b = await body(req);
        if (!b.file || b.is_group) return json({ message: 'stweb: only chats with one character can be exported.' }, 400);
        const row = await get('chats', folderOf(b.avatar_url) + '/' + String(b.file).replace(/\.jsonl$/, ''));
        if (!row) return json({ message: `Could not find JSONL file to export. Source chat file: ${b.file}.` }, 404);
        const lines = row.lines || [];
        const result = b.format === 'jsonl' ? lines.map(line => JSON.stringify(line)).join('\n')
            : lines.filter(m => m && !m.is_system && m.mes).map(m => `${m.name}: ${String(m.extra?.display_text || m.mes).replace(/\r?\n/g, '\n')}\n\n`).join('');
        return json({ message: `Chat saved to ${b.exportfilename}`, result });
    },
    // "Import chat" in the same window. Only SillyTavern's own .jsonl files (what the export above writes); other apps' formats are not converted.
    'POST /api/chats/import': async req => {
        const form = await req.formData(), file = form.get('avatar'), folder = folderOf(String(form.get('avatar_url') || ''));
        if (!file || typeof file === 'string' || !folder) return json({ error: true }, 400);
        if (String(form.get('file_type') || '').toLowerCase() !== 'jsonl') return json({ error: true });
        let lines;
        try { lines = (await file.text()).split('\n').filter(line => line.trim()).map(line => JSON.parse(line)); } catch { return json({ error: true }); }
        const head = lines[0];
        if (!head || (head.user_name === undefined && head.name === undefined && head.chat_metadata === undefined)) return json({ error: true });
        const who = String(form.get('character_name') || '').replace(/[\\/:*?"<>|]/g, '').trim() || 'Character';
        let name = `${who} - ${humanizedDateTime()} imported`;
        for (let n = 1; await get('chats', folder + '/' + name); n++) name = `${who} - ${humanizedDateTime()} imported ${n}`;
        await put('chats', folder + '/' + name, { lines, updated: Date.now() });
        return json({ res: true, fileNames: [name + '.jsonl'] });
    },

    'POST /api/worldinfo/get': async req => json(await worldData((await body(req)).name)),
    'POST /api/worldinfo/edit': async req => { const b = await body(req); await put('worlds', b.name, b.data); const removed = await kv.get('presetsRemoved', {}); removed.worlds = (removed.worlds || []).filter(n => n !== b.name); await kv.set('presetsRemoved', removed); return json({ ok: true }); },
    'POST /api/worldinfo/delete': async req => { const b = await body(req); await del('worlds', b.name); const removed = await kv.get('presetsRemoved', {}); removed.worlds = [...new Set([...(removed.worlds || []), b.name])]; await kv.set('presetsRemoved', removed); return text('OK'); },
    'POST /api/worldinfo/import': async req => {
        const form = await req.formData(), file = form.get('avatar'), converted = form.get('convertedData');
        const data = JSON.parse(converted || new TextDecoder().decode(await file.arrayBuffer())), name = String(file?.name || 'world').replace(/\.json$/i, '');
        if (!data.entries) return text('', 400);
        await put('worlds', name, data); return json({ name });
    },

    'POST /api/avatars/get': async () => json([...new Set([...await fixtureJson('POST /api/avatars/get', []), ...(await keys('files')).filter(k => k.startsWith('User Avatars/')).map(k => k.slice(13))])]),
    'POST /api/avatars/upload': async req => { const form = await req.formData(), file = form.get('avatar'), name = String(form.get('overwrite_name') || `${Date.now()}.png`); await put('files', 'User Avatars/' + name, file); return json({ path: name }); },
    'POST /api/avatars/delete': async req => { await del('files', 'User Avatars/' + (await body(req)).avatar); return json({ result: 'ok' }); },
    'POST /api/groups/all': async () => json([]),
    'POST /api/horde/text-models': async () => json([]),
    'POST /api/horde/status': async () => json({ ok: false }),
    'POST /api/stats/get': async () => json(await kv.get('stats', await fixtureJson('POST /api/stats/get', {}))),
    'POST /api/stats/update': async req => { await kv.set('stats', await body(req)); return text('OK'); },

    'GET /api/extensions/discover': async () => {
        const system = await fixtureJson('GET /api/extensions/discover', []);
        const extra = await site('stweb-data/extensions.json').then(r => r.ok ? r.json() : []).catch(() => []);
        return json([...system.filter(e => e.type === 'system'), ...extra.map(name => ({ type: 'global', name: 'third-party/' + name }))]);
    },
    'POST /api/extensions/version': async () => json({ currentBranchName: '', currentCommitHash: 'stweb', isUpToDate: true, remoteUrl: '' }),
    'POST /api/extensions/install': async () => json({ error: '浏览器里不能 git clone。扩展要在构建时预置。' }, 501),
    'POST /api/extensions/update': async () => json({ isUpToDate: true, shortCommitHash: 'stweb' }),
    'POST /api/extensions/delete': async () => json({ error: '预置扩展不能在这里删除。' }, 501),

    'POST /api/openrouter/models/providers': async req => {
        const res = await fetch(`${OPENROUTER}/models/${(await body(req)).model}/endpoints`).catch(() => null);
        return json(res?.ok ? ((await res.json())?.data?.endpoints || []).map(e => e.provider_name) : []);
    },
    'POST /api/openrouter/models/multimodal': async () => {
        const res = await fetch(`${OPENROUTER}/models`).catch(() => null), list = res?.ok ? (await res.json())?.data || [] : [];
        return json(list.filter(m => m?.architecture?.input_modalities?.includes('image') && m?.architecture?.output_modalities?.includes('text')).map(m => m.id));
    },
    'POST /api/openrouter/models/embedding': async () => json([]),
    'POST /api/openrouter/models/image': async () => json([]),
    'POST /api/openrouter/credits': async () => {
        const key = await secret('api_key_openrouter'); if (!key) return text('', 400);
        const res = await fetch(`${OPENROUTER}/credits`, { headers: { Authorization: 'Bearer ' + key } }).catch(() => null);
        return res?.ok ? json(await res.json()) : text('', 500);
    },
    'POST /stweb-data/dev-source': async req => {
        if (!LOCAL) return text('', 404);
        const b = await body(req), map = await kv.get('devSourceUrls', {}); map[b.source] = b.url; await kv.set('devSourceUrls', map); return json({ ok: true });
    },
    'GET /stweb-data/options': async () => json(Object.fromEntries(await Promise.all(OPTIONS.map(async name => [name, !!await option(name)])))),
    'POST /stweb-data/options': async req => { const b = await body(req); for (const name of OPTIONS) if (typeof b[name] === 'boolean') await kv.set('opt:' + name, b[name]); return json({ ok: true }); },
    'GET /stweb-data/shell': async () => json(await shellStatus()),
    'POST /stweb-data/shell/fill': async () => { filling ??= fillShell().finally(() => { filling = null; }); return json({ ok: true }); },
    'POST /stweb-data/shell/reset': async () => { shellPromise = null; shellFailed = 0; for (const name of await caches.keys()) if (name.startsWith(SHELL)) await caches.delete(name); return json({ ok: true }); },
    'GET /stweb-data/sync/status': async () => json(await syncStatus()),
    'POST /stweb-data/sync/tick': async req => { await syncCycle({ list: (await body(req)).list !== false }); return json(await syncStatus()); },
    'POST /stweb-data/sync/skip': async () => { releaseGate?.(); return json({ ok: true }); },
    'POST /stweb-data/sync/switch-account': async () => json({ ok: await switchAccount() }),
    'POST /api/backends/chat-completions/status': async req => completionStatus(await body(req)),
    'POST /api/backends/chat-completions/generate': async req => completionGenerate(await body(req), req.signal),
};
const stubs = { '/api/sprites/get': [], '/api/chats/group/get': [], '/api/files/verify': {}, '/api/assets/get': {}, '/api/backgrounds/folders': { folders: [], imageFolderMap: {} } };

async function api(request, path, search) {
    if (bootGate && !path.startsWith('/stweb-data/sync/') && !path.startsWith('/stweb-data/shell')) await bootGate;   // the cloud's changes come in first
    const key = request.method + ' ' + path;
    if (routes[key]) return routes[key](request);
    if (path.startsWith('/api/tokenizers/')) {
        const data = await body(request), source = Array.isArray(data) ? data.map(m => m?.content ?? m) : data.text ?? data;
        const count = estimateTokens(source) + (Array.isArray(data) ? data.length * 3 : 0);
        if (path.endsWith('/count')) return json({ token_count: count });
        if (path.endsWith('/decode')) return json({ text: '', chunks: [] });
        return json({ ids: [], count, chunks: [] });
    }
    const all = await fixtures(), recorded = all[key + search] || all[key];
    if (recorded && recorded.s < 500 && typeof recorded.body === 'string') return new Response(recorded.s === 204 ? null : recorded.body, { status: recorded.s, headers: { 'Content-Type': recorded.ct || 'application/json' } });
    if (!unhandled.includes(key)) unhandled.push(key);
    return json(stubs[path] ?? {});
}

async function indexResponse() {
    // SillyTavern's page says <base href="/">; point it at wherever this build is actually deployed.
    const html = await (await site('stweb-data/st-index.html')).text();
    // SillyTavern mixes imports like '/script.js' with relative ones. In a subfolder those would name two
    // different modules, so an import map folds every root-absolute import back into ROOT.
    // Extensions are started with <script src="/scripts/extensions/...">, which an import map cannot reach,
    // so a small shim prefixes ROOT when a script element is given a root-absolute address.
    const shim = `<script>(()=>{const R=${JSON.stringify(ROOT)},d=Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype,'src');Object.defineProperty(HTMLScriptElement.prototype,'src',{configurable:true,enumerable:d.enumerable,get(){return d.get.call(this)},set(v){d.set.call(this,typeof v==='string'&&v[0]==='/'&&v[1]!=='/'&&!v.startsWith(R)?R+v.slice(1):v)}})})()</script>`;
    const map = ROOT === '/' ? '' : `<script type="importmap">${JSON.stringify({ imports: { '/': ROOT, [ROOT]: ROOT } })}</script>${shim}`;
    // Grey out what this build cannot do, so nobody picks an API or a source that will not connect.
    const guard = `<script>document.addEventListener('DOMContentLoaded',()=>{const ok=${JSON.stringify(Object.keys(SOURCES))};for(const o of document.querySelectorAll('#main_api option'))if(o.value!=='openai')o.disabled=true;for(const o of document.querySelectorAll('#chat_completion_source option'))if(!ok.includes(o.value))o.disabled=true})</script>`;
    // Small page scripts of our own: cloud sync's progress and notices, the "starting up" notice for big cards, and simple mode.
    const extras = `<script src="${ROOT}stweb-data/sync-ui.js" defer></script><script src="${ROOT}stweb-data/loading-ui.js" defer></script><script src="${ROOT}stweb-data/simple-ui.js" defer></script>`;
    return new Response(html.replace(/<base href="\/">/i, `<base href="${ROOT}">${map}${guard}${extras}`), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin) return;
    // SillyTavern asks for "/api/...", "/img/..." and so on from the origin root. When the build lives in a
    // subfolder (user.github.io/repo/), those are still meant for us, so treat them as paths inside ROOT.
    const inRoot = url.pathname.startsWith(ROOT), request = event.request;
    const path = inRoot ? '/' + url.pathname.slice(ROOT.length) : url.pathname;
    const respond = promise => event.respondWith(promise.catch(error => json({ error: true, message: 'stweb: ' + (error?.message || error) }, 500)));
    // Outside ROOT we redirect instead of answering in place: a module served under two addresses would be
    // loaded twice, and its relative imports must resolve inside ROOT.
    const passthrough = () => inRoot ? fetch(request) : Promise.resolve(Response.redirect(staticUrl(path) + url.search, 302));
    if (request.mode === 'navigate') {
        if (inRoot && (path === '/' || path === '/index.html')) {
            beginBoot();
            // If the page cannot be fetched because the sign-in in front of the site wants a fresh login,
            // let the browser follow that redirect itself.
            event.respondWith(indexResponse().catch(() => fetch(request)));
        }
        // The server normally turns /callback/<source>?code=... into /?source=<source>&query=...; do the same.
        const callback = inRoot && path.match(/^\/callback\/([a-z]+)$/);
        if (callback) respond(Promise.resolve(Response.redirect(`${self.location.origin}${ROOT}?source=${callback[1]}&query=${encodeURIComponent(url.searchParams.toString())}`, 302)));
        return;
    }
    if (path === '/stweb-data/unhandled') return respond(Promise.resolve(json(unhandled)));
    if (path === '/csrf-token' || path === '/version' || path.startsWith('/api/') || path === '/stweb-data/dev-source' || path === '/stweb-data/options' || path.startsWith('/stweb-data/shell') || path.startsWith('/stweb-data/sync/')) {
        const answer = api(request, path, url.search);
        event.waitUntil(afterRequest(answer));
        if (path === '/stweb-data/shell/fill') event.waitUntil(answer.then(() => filling, () => {}));
        return respond(answer);
    }
    if (path === '/thumbnail') {
        const type = url.searchParams.get('type'), file = url.searchParams.get('file') || '';
        if (type === 'avatar') return respond(avatarResponse(file, true));
        const dir = type === 'persona' ? 'User Avatars/' : 'backgrounds/';
        return respond(get('files', dir + file).then(async blob => {
            if (!blob) {
                const shipped = await site(dir + file);
                if (!shipped.ok || !(shipped.headers.get('Content-Type') || '').startsWith('image/')) return shipped;
                blob = await shipped.blob();
            }
            return thumbnail(type === 'persona' ? 'persona' : 'bg', file, blob);
        }));
    }
    if (path.startsWith('/characters/') && !path.slice(12).includes('/')) return respond(avatarResponse(decodeURIComponent(path.slice(12))));
    if (path.startsWith('/User%20Avatars/')) { const file = decodeURIComponent(path.slice(16)); return respond(get('files', 'User Avatars/' + file).then(blob => blob ? new Response(blob) : inRoot ? site('User Avatars/' + file, request, event) : passthrough())); }
    if (!inRoot) return respond(passthrough());
    // Whatever is left inside the site is one of its own files.
    if (request.method === 'GET') {
        let rel = ''; try { rel = decodeURIComponent(path.slice(1)); } catch { /* not a path of ours */ }
        if (rel) event.respondWith(request.headers.has('range') ? sitePart(rel, request, event) : site(rel, request, event));
    }
});
