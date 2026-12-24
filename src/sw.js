/* stweb — a Service Worker that stands in for SillyTavern's Node server.
 * The SillyTavern frontend is served unmodified; this worker answers its /api/* calls from IndexedDB
 * and sends model requests straight from the browser. Proof of concept. AGPL-3.0, like SillyTavern.
 */
'use strict';
const STWEB_VERSION = '0.3.2';
const ROOT = new URL('./', self.location).pathname;          // deployment root, normally "/"
const unhandled = [];                                         // /api paths we answered with a stub
let fixturesPromise = null;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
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
    fixturesPromise ??= fetch(staticUrl('stweb-data/fixtures.json')).then(r => r.json()).catch(() => ({}));
    return fixturesPromise;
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
        const open = indexedDB.open('stweb', 1);
        open.onupgradeneeded = () => { for (const name of ['kv', 'characters', 'chats', 'worlds', 'files']) open.result.createObjectStore(name); };
        open.onsuccess = () => resolve(open.result);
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
const put = (store, key, value) => tx(store, 'readwrite', s => s.put(value, key));
const del = (store, key) => tx(store, 'readwrite', s => s.delete(key));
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
async function chatRows(avatar) {
    const prefix = folderOf(avatar) + '/';
    return (await entries('chats')).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ file: key.slice(prefix.length), ...value }));
}
function chatInfo(row) {
    const lines = row.lines || [], last = lines.at(-1) || {}, size = JSON.stringify(lines).length;
    return { file_name: row.file + '.jsonl', file_size: (size / 1024).toFixed(2) + 'kb', chat_items: Math.max(0, lines.length - 1), mes: last.mes ?? '[The chat is empty]', last_mes: last.send_date ?? row.updated };
}
async function charObject(avatar, record) {
    const rows = await chatRows(avatar), card = record.card;
    return { ...card, avatar, json_data: JSON.stringify(card), date_added: record.added, create_date: card.create_date,
        chat_size: rows.reduce((n, r) => n + JSON.stringify(r.lines || []).length, 0), date_last_chat: rows.reduce((n, r) => Math.max(n, r.updated || 0), 0),
        data_size: [card.description, card.personality, card.scenario, card.first_mes, card.mes_example].join('').length };
}
async function seed() {
    if (await kv.get('seeded')) return;
    for (const c of await fixtureJson('POST /api/characters/all', [])) {
        if (!c.avatar || await get('characters', c.avatar)) continue;
        let card; try { card = JSON.parse(c.json_data); } catch { continue; }
        await put('characters', c.avatar, { card, png: null, added: Date.now() });
    }
    await kv.set('seeded', true);
}
async function uniqueAvatar(name) {
    const base = String(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').trim().slice(0, 80) || 'character', taken = new Set(await keys('characters'));
    for (let i = 0; ; i++) { const candidate = base + (i || '') + '.png'; if (!taken.has(candidate)) return candidate; }
}
async function avatarResponse(file) {
    const record = await get('characters', file);
    if (record?.png) return new Response(record.png, { headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' } });
    // Some static hosts answer a missing file with their front page and status 200, so check the type too.
    const fallback = await fetch(staticUrl('characters/' + encodePath(file)));
    return fallback.ok && (fallback.headers.get('Content-Type') || '').startsWith('image/') ? fallback : fetch(staticUrl('img/ai4.png'));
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
function firstRunSettings(raw) {
    try {
        const settings = JSON.parse(raw);
        settings.main_api = 'openai';
        settings.oai_settings = { ...(settings.oai_settings || {}), chat_completion_source: 'openrouter' };
        return JSON.stringify(settings);
    } catch { return raw; }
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
    const res = await fetch(staticUrl('stweb-data/worlds/' + encodeURIComponent(name) + '.json'));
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

    'POST /api/characters/all': async () => { await seed(); const out = []; for (const [avatar, record] of await entries('characters')) out.push(await charObject(avatar, record)); return json(out); },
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
    'POST /api/characters/delete': async req => { const b = await body(req); await del('characters', b.avatar_url); if (b.delete_chats) for (const row of await chatRows(b.avatar_url)) await del('chats', folderOf(b.avatar_url) + '/' + row.file); return text('OK'); },
    'POST /api/characters/chats': async req => { const b = await body(req), rows = await chatRows(b.avatar_url); return json(rows.length ? rows.map(chatInfo) : { error: true }); },
    'POST /api/characters/export': async req => {
        const b = await body(req), record = await get('characters', b.avatar_url);
        if (!record) return text('', 404);
        if (b.format === 'json') return new Response(JSON.stringify(record.card, null, 4), { headers: { 'Content-Type': 'application/json' } });
        const source = record.png || await (await fetch(staticUrl('img/ai4.png'))).blob();
        return new Response(writeCardToPng(new Uint8Array(await source.arrayBuffer()), record.card), { headers: { 'Content-Type': 'image/png' } });
    },

    'POST /api/chats/get': async req => { const b = await body(req), row = await get('chats', folderOf(b.avatar_url) + '/' + b.file_name); return json(row ? row.lines : {}); },
    'POST /api/chats/save': async req => { const b = await body(req); await put('chats', folderOf(b.avatar_url) + '/' + b.file_name, { lines: b.chat, updated: Date.now() }); return json({ ok: true }); },
    'POST /api/chats/delete': async req => { const b = await body(req); await del('chats', folderOf(b.avatar_url) + '/' + String(b.chatfile).replace(/\.jsonl$/, '')); return json({ ok: true }); },
    'POST /api/chats/rename': async req => {
        const b = await body(req), folder = folderOf(b.avatar_url) + '/', from = folder + String(b.original_file).replace(/\.jsonl$/, ''), to = folder + String(b.renamed_file).replace(/\.jsonl$/, '');
        const row = await get('chats', from); if (!row) return json({ error: true }, 400);
        await put('chats', to, row); await del('chats', from); return json({ ok: true, sanitizedFileName: String(b.renamed_file).replace(/\.jsonl$/, '') });
    },
    'POST /api/chats/recent': async req => {
        const b = await body(req), out = [];
        for (const [key, value] of await entries('chats')) { const slash = key.indexOf('/'), avatar = key.slice(0, slash) + '.png'; if (await get('characters', avatar)) out.push({ ...chatInfo({ file: key.slice(slash + 1), ...value }), avatar, _updated: value.updated || 0 }); }
        return json(out.sort((x, y) => y._updated - x._updated).slice(0, Number(b.max) || 15));
    },
    'POST /api/chats/search': async () => json([]),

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
        const extra = await fetch(staticUrl('stweb-data/extensions.json')).then(r => r.ok ? r.json() : []).catch(() => []);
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
    'POST /api/backends/chat-completions/status': async req => completionStatus(await body(req)),
    'POST /api/backends/chat-completions/generate': async req => completionGenerate(await body(req), req.signal),
};
const stubs = { '/api/sprites/get': [], '/api/chats/group/get': [], '/api/files/verify': {}, '/api/assets/get': {}, '/api/backgrounds/folders': { folders: [], imageFolderMap: {} } };

async function api(request, path, search) {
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
    const html = await (await fetch(staticUrl('stweb-data/st-index.html'), { cache: 'no-cache' })).text();
    // SillyTavern mixes imports like '/script.js' with relative ones. In a subfolder those would name two
    // different modules, so an import map folds every root-absolute import back into ROOT.
    // Extensions are started with <script src="/scripts/extensions/...">, which an import map cannot reach,
    // so a small shim prefixes ROOT when a script element is given a root-absolute address.
    const shim = `<script>(()=>{const R=${JSON.stringify(ROOT)},d=Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype,'src');Object.defineProperty(HTMLScriptElement.prototype,'src',{configurable:true,enumerable:d.enumerable,get(){return d.get.call(this)},set(v){d.set.call(this,typeof v==='string'&&v[0]==='/'&&v[1]!=='/'&&!v.startsWith(R)?R+v.slice(1):v)}})})()</script>`;
    const map = ROOT === '/' ? '' : `<script type="importmap">${JSON.stringify({ imports: { '/': ROOT, [ROOT]: ROOT } })}</script>${shim}`;
    // Grey out what this build cannot do, so nobody picks an API or a source that will not connect.
    const guard = `<script>document.addEventListener('DOMContentLoaded',()=>{const ok=${JSON.stringify(Object.keys(SOURCES))};for(const o of document.querySelectorAll('#main_api option'))if(o.value!=='openai')o.disabled=true;for(const o of document.querySelectorAll('#chat_completion_source option'))if(!ok.includes(o.value))o.disabled=true})</script>`;
    return new Response(html.replace(/<base href="\/">/i, `<base href="${ROOT}">${map}${guard}`), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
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
        if (inRoot && (path === '/' || path === '/index.html')) respond(indexResponse());
        // The server normally turns /callback/<source>?code=... into /?source=<source>&query=...; do the same.
        const callback = inRoot && path.match(/^\/callback\/([a-z]+)$/);
        if (callback) respond(Promise.resolve(Response.redirect(`${self.location.origin}${ROOT}?source=${callback[1]}&query=${encodeURIComponent(url.searchParams.toString())}`, 302)));
        return;
    }
    if (path === '/stweb-data/unhandled') return respond(Promise.resolve(json(unhandled)));
    if (path === '/csrf-token' || path === '/version' || path.startsWith('/api/') || path === '/stweb-data/dev-source') return respond(api(request, path, url.search));
    if (path === '/thumbnail') {
        const type = url.searchParams.get('type'), file = url.searchParams.get('file') || '';
        if (type === 'avatar') return respond(avatarResponse(file));
        const dir = type === 'persona' ? 'User Avatars/' : 'backgrounds/';
        return respond(get('files', dir + file).then(blob => blob ? new Response(blob) : fetch(staticUrl(dir + encodePath(file)))));
    }
    if (path.startsWith('/characters/') && !path.slice(12).includes('/')) return respond(avatarResponse(decodeURIComponent(path.slice(12))));
    if (path.startsWith('/User%20Avatars/')) { const file = decodeURIComponent(path.slice(16)); return respond(get('files', 'User Avatars/' + file).then(blob => blob ? new Response(blob) : passthrough())); }
    if (!inRoot) return respond(passthrough());
});
