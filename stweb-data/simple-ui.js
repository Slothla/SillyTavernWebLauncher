/* stweb: simple mode. The service worker adds this script to SillyTavern's page.
 * It puts a plain home screen in front of SillyTavern (connect a model, import cards, pick up a chat, three common
 * settings), folds the row of top icons away, and says in plain words what went wrong when a reply comes back empty
 * or no model is connected. SillyTavern itself is left as it is underneath: the chat area, extensions and card
 * front-ends are not touched, and "完整界面" switches back to the original at any time. AGPL-3.0.
 */
(() => {
    'use strict';
    const KEY = 'stweb-simple', SOURCES = [['openrouter', 'OpenRouter'], ['openai', 'OpenAI'], ['deepseek', 'DeepSeek'], ['custom', '自定义地址（OpenAI 兼容）']];
    const LIMITS = [1024, 2048, 4096, 8192, 16384], EFFORT = { auto: '自动', min: '最低', low: '低', medium: '中', high: '高', max: '最高' };
    const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const $id = id => document.getElementById(id);
    const stored = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
    let simple = stored() !== '0', view = 'home', ready = false, root = null, bar = null, hintBox = null;
    // SillyTavern's context is a snapshot (the open character and chat are plain values in it), so ask for a new one on every use.
    const ctx = new Proxy({}, { get: (_, key) => window.SillyTavern.getContext()[key] });
    let recent = [], sync = null, options = {}, kept = null, keptTimer = 0, hint = null, page = null, menuFor = null, cardFilter = '', modelFilter = '', modelOpen = false, connecting = 0, connectNote = '';
    const form = { source: '', key: '', url: '', model: '' };
    const chosen = () => { const now = ctx.chatCompletionSettings?.chat_completion_source; return form.source || (SOURCES.some(s => s[0] === now) ? now : 'openrouter'); };

    // Hide SillyTavern's icon row before it is painted, so the page does not flash the full interface first.
    const style = document.createElement('style');
    style.textContent = `
html.stweb-simple #top-bar, html.stweb-simple #top-settings-holder, html.stweb-simple #stweb_simple_item { display: none !important; }
#stweb-simple, #stweb-simple-bar, #stweb-hint { font-family: "Noto Sans SC", system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
#stweb-simple { position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; height: 100dvh; z-index: 3400; overflow-y: auto; background: #17171a; color: #ecebe6; font-size: 14px; line-height: 1.5; display: none; }
html.stweb-simple.stweb-home #stweb-simple { display: block; }
#stweb-simple *, #stweb-simple-bar *, #stweb-hint * { box-sizing: border-box; }
#stweb-simple .sts-wrap { max-width: 1040px; margin: 0 auto; padding: 20px; display: flex; flex-direction: column; gap: 16px; }
#stweb-simple .sts-row { display: flex; align-items: center; gap: 10px; }
#stweb-simple .sts-grow { flex: 1 1 auto; min-width: 0; }
#stweb-simple h1, #stweb-simple h2, #stweb-simple p { margin: 0; }
#stweb-simple h1 { font-size: 26px; line-height: 1.25; font-weight: 700; }
#stweb-simple h2 { font-size: 15px; font-weight: 700; }
#stweb-simple .sts-muted, #stweb-hint .sts-muted { color: #a3a29b; }
#stweb-simple .sts-small { font-size: 12px; }
#stweb-simple .sts-pill { font-size: 12px; font-weight: 500; color: #f0962e; border: 1px solid #f0962e; border-radius: 999px; padding: 1px 10px; white-space: nowrap; }
#stweb-simple .sts-pill.sts-plain { color: #c9c8c1; border-color: #5a5a62; }
#stweb-simple button, #stweb-simple-bar button, #stweb-hint button, #stweb-simple select, #stweb-simple input { font: inherit; color: inherit; }
#stweb-simple .sts-btn, #stweb-simple-bar .sts-btn, #stweb-hint .sts-btn { min-height: 44px; padding: 0 14px; background: transparent; color: #ecebe6; border: 1px solid #45454c; border-radius: 10px; display: inline-flex; align-items: center; justify-content: center; gap: 6px; cursor: pointer; white-space: nowrap; }
#stweb-simple .sts-btn:hover, #stweb-simple-bar .sts-btn:hover, #stweb-hint .sts-btn:hover { border-color: #8a8983; }
#stweb-simple .sts-btn.sts-main, #stweb-hint .sts-btn.sts-main { background: #f0962e; color: #1d1204; border-color: #f0962e; font-weight: 700; }
#stweb-simple .sts-btn.sts-main:hover, #stweb-hint .sts-btn.sts-main:hover { background: #ffab4a; }
#stweb-simple .sts-btn[disabled] { opacity: .55; cursor: default; }
#stweb-simple .sts-card { background: #202024; border: 1px solid #34343a; border-radius: 14px; padding: 16px; display: flex; flex-direction: column; gap: 12px; }
#stweb-simple .sts-card.sts-accent { border-color: #f0962e; }
#stweb-simple .sts-num { width: 24px; height: 24px; flex: 0 0 auto; border-radius: 50%; background: #f0962e; color: #1d1204; font-size: 13px; font-weight: 700; display: inline-flex; align-items: center; justify-content: center; }
#stweb-simple label.sts-field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: #c9c8c1; }
#stweb-simple .sts-input { height: 44px; width: 100%; padding: 0 12px; background: #141417; color: #ecebe6; border: 1px solid #45454c; border-radius: 10px; font-size: 15px; }
#stweb-simple .sts-input:focus, #stweb-simple .sts-btn:focus-visible, #stweb-simple .sts-item:focus-visible, #stweb-simple .sts-who:focus-visible { outline: 2px solid #f0962e; outline-offset: 1px; }
#stweb-simple .sts-chips { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
#stweb-simple .sts-chip { min-height: 56px; padding: 8px 12px; background: #202024; border: 1px solid #34343a; border-radius: 12px; text-align: left; display: flex; flex-direction: column; gap: 2px; cursor: pointer; }
#stweb-simple .sts-chip b { font-size: 14px; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
#stweb-simple .sts-dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: #8a8983; margin-right: 6px; }
#stweb-simple .sts-dot.sts-ok { background: #5fc48d; }
#stweb-simple .sts-dot.sts-warn { background: #f0962e; }
#stweb-simple .sts-cols { display: flex; flex-direction: column; gap: 16px; }
#stweb-simple .sts-list { display: flex; flex-direction: column; gap: 8px; }
#stweb-simple .sts-item { display: flex; align-items: center; gap: 12px; min-height: 60px; padding: 8px 12px; background: #202024; border: 1px solid #34343a; border-radius: 12px; text-align: left; cursor: pointer; width: 100%; }
#stweb-simple .sts-item:hover, #stweb-simple .sts-chip:hover { border-color: #5a5a62; }
#stweb-simple .sts-row > .sts-item { flex: 1 1 auto; width: auto; min-width: 0; }
#stweb-simple .sts-item.sts-current { border-color: #f0962e; }
#stweb-simple .sts-one { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: block; }
#stweb-simple .sts-face { flex: 0 0 auto; border-radius: 50%; object-fit: cover; object-position: center top; background: #34343a; }
#stweb-simple .sts-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(76px, 1fr)); gap: 8px; }
#stweb-simple .sts-who { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 8px 2px; background: transparent; border: 0; border-radius: 10px; font-size: 12px; cursor: pointer; min-width: 0; }
#stweb-simple .sts-who span { max-width: 100%; }
#stweb-simple .sts-add { width: 56px; height: 56px; border-radius: 50%; border: 1px dashed #f0962e; color: #f0962e; display: inline-flex; align-items: center; justify-content: center; font-size: 24px; line-height: 1; }
#stweb-simple .sts-set { background: #202024; border: 1px solid #34343a; border-radius: 12px; padding: 0 12px; }
#stweb-simple .sts-set > div { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 48px; padding: 6px 0; border-bottom: 1px solid #34343a; }
#stweb-simple .sts-set .sts-switch { flex: 0 0 auto; }
#stweb-simple .sts-set > div:last-child { border-bottom: 0; }
#stweb-simple .sts-set select { height: 40px; max-width: 60%; border: 1px solid #45454c; border-radius: 8px; }
#stweb-simple select.sts-input, #stweb-simple .sts-set select { appearance: none; -webkit-appearance: none; padding: 0 34px 0 12px; background: #141417 url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1.5 6 6.5 11 1.5' fill='none' stroke='%23c9c8c1' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E") no-repeat right 12px center; cursor: pointer; }
#stweb-simple .sts-switch { width: 46px; height: 28px; padding: 3px; border: 0; border-radius: 999px; background: #45454c; display: flex; cursor: pointer; }
#stweb-simple .sts-switch i { width: 22px; height: 22px; border-radius: 50%; background: #ecebe6; display: block; }
#stweb-simple .sts-switch[aria-checked="true"] { background: #5fc48d; justify-content: flex-end; }
#stweb-simple .sts-switch[aria-checked="true"] i { background: #10241a; }
#stweb-simple .sts-menu { display: flex; gap: 8px; flex-wrap: wrap; padding: 0 0 4px 4px; }
#stweb-simple .sts-dots { width: 44px; height: 44px; flex: 0 0 auto; background: transparent; border: 0; border-radius: 10px; font-size: 20px; cursor: pointer; }
#stweb-simple .sts-warnbox, #stweb-hint { background: #2a2216; border: 1px solid #f0962e; border-radius: 14px; padding: 12px 14px; color: #ecebe6; display: flex; flex-direction: column; gap: 8px; font-size: 14px; line-height: 1.5; }
#stweb-hint { margin: 4px 6px; max-width: calc(100% - 12px); white-space: normal; overflow-wrap: anywhere; }
#stweb-hint > div { white-space: normal; min-width: 0; }
#stweb-hint .sts-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
#stweb-hint[hidden] { display: none; }
#stweb-simple-bar { position: fixed; top: 0; left: 0; width: 100vw; height: var(--topBarBlockSize, 40px); z-index: 3010; display: none; align-items: center; gap: 8px; padding: 0 8px; background: #17171a; color: #ecebe6; border-bottom: 1px solid #34343a; font-size: 14px; }
html.stweb-simple:not(.stweb-home) #stweb-simple-bar { display: flex; }
#stweb-simple-bar .sts-btn { min-height: 0; height: calc(var(--topBarBlockSize, 40px) - 8px); padding: 0 10px; font-size: 13px; }
#stweb-simple-bar .sts-title { flex: 1 1 auto; min-width: 0; text-align: center; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 500; background: transparent; border: 0; cursor: pointer; }
#stweb-simple-back { cursor: pointer; }
@media (min-width: 900px) {
  #stweb-simple .sts-cols.sts-two { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 24px; align-items: start; }
  #stweb-simple .sts-narrow { max-width: 640px; }
}
@media (pointer: coarse) { #stweb-simple-bar .sts-btn { min-width: 44px; } }
`;
    (document.head || document.documentElement).append(style);
    const paint = () => { document.documentElement.classList.toggle('stweb-simple', simple); document.documentElement.classList.toggle('stweb-home', simple && view !== 'chat'); };
    paint();

    // ----- small helpers over SillyTavern -----
    const post = (path, data) => fetch(path, { method: 'POST', headers: ctx.getRequestHeaders(), body: JSON.stringify(data) });
    const settings = () => ctx.chatCompletionSettings || {};
    const online = () => !!ctx.onlineStatus && ctx.onlineStatus !== 'no_connection';
    const charIndex = avatar => ctx.characters.findIndex(c => c.avatar === avatar);
    const sourceName = id => (SOURCES.find(s => s[0] === id) || [id, id])[1].replace(/（.*/, '');
    const thumb = avatar => ctx.getThumbnailUrl('avatar', avatar);
    const toast = (kind, text) => window.toastr?.[kind]?.(text);
    function when(value) {
        let time = 0;
        try { time = ctx.timestampToMoment(value).valueOf(); } catch { time = Number(value) || Date.parse(value) || 0; }
        if (!time || Number.isNaN(time)) return '';
        const then = new Date(time), now = new Date(), day = d => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(), gap = Math.round((day(now) - day(then)) / 86400000);
        const clock = `${String(then.getHours()).padStart(2, '0')}:${String(then.getMinutes()).padStart(2, '0')}`;
        if (gap <= 0) return clock;
        if (gap === 1) return '昨天';
        if (gap < 7) return '周' + '日一二三四五六'[then.getDay()];
        return `${then.getMonth() + 1}月${then.getDate()}日`;
    }
    // SillyTavern names a chat "Name - 2026-12-24@23h56m12s123ms". Show that as a date, and keep names people chose.
    function chatTitle(name) {
        const text = String(name || '').replace(/\.jsonl$/, '');
        const made = text.match(/ - (\d{4})-(\d{1,2})-(\d{1,2})\s*@\s*(\d{1,2})h\s*(\d{1,2})m\s*\d{0,2}s?\s*\d{0,3}(?:ms)?( imported(?: \d+)?)?$/);
        if (!made) return text;
        const branch = text.match(/Branch #(\d+)/);
        return `${Number(made[2])}月${Number(made[3])}日 ${made[4].padStart(2, '0')}:${made[5].padStart(2, '0')} ${made[6] ? '导入的对话' : '开始的对话'}${branch ? `（分支 ${branch[1]}）` : ''}`;
    }
    function preview(text, who) {
        const plain = String(text || '').replace(/\{\{user\}\}/gi, ctx.name1 || 'User').replace(/\{\{char\}\}/gi, who || '')
            .replace(/```[\s\S]*?(```|$)/g, ' ')
            .replace(/<(style|script|details|think|thinking|updatevariable|statusplaceholderimpl)\b[^>]*>[\s\S]*?(<\/\1>|$)/gi, ' ')
            .replace(/<[^>]{0,400}>/g, ' ').replace(/[*_#>`]+/g, '').replace(/\s+/g, ' ').trim();
        return plain.length > 80 ? plain.slice(0, 80) + '…' : plain;
    }
    function download(text, name, type) {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([text], { type }));
        link.download = name;
        document.body.append(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
    }
    const setControl = (id, value, event) => { const el = $id(id); if (!el) return; if (el.type === 'checkbox') el.checked = !!value; else el.value = value; window.$(el).trigger(event); };

    // ----- data -----
    async function loadRecent() {
        try { const res = await post('/api/chats/recent', { max: 6 }); recent = res.ok ? (await res.json()).filter(c => c.avatar && charIndex(c.avatar) >= 0) : []; } catch { recent = []; }
    }
    async function loadSync() {
        try { sync = await (await fetch('stweb-data/sync/status')).json(); } catch { sync = null; }
        try { const res = await fetch('stweb-data/options'); options = res.ok ? await res.json() : {}; } catch { options = {}; }
        await loadKept();
    }
    // How many of the site's own files are already kept on this device (the service worker keeps each one the first time it is used).
    async function loadKept() {
        try { const res = await fetch('stweb-data/shell'); kept = res.ok ? await res.json() : null; } catch { kept = null; }
        clearTimeout(keptTimer);
        if (kept?.filling) keptTimer = setTimeout(async () => { await loadKept(); if (view === 'home') render(); }, 2000);
    }
    async function keepAll() {
        try { await fetch('stweb-data/shell/fill', { method: 'POST' }); } catch { toast('error', '没能开始。'); }
        await loadKept(); render();
    }
    // Kept by the service worker for this device. It decides what the card list is given, so it takes effect at the next page load.
    async function setOption(name, value) {
        try {
            const res = await fetch('stweb-data/options', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [name]: value }) });
            if (!res.ok) throw new Error(String(res.status));
            options[name] = value;
            window.toastr?.info('点这里刷新页面后生效。', '已保存', { timeOut: 8000, onclick: () => location.reload() });
        } catch { toast('error', '没保存上。'); }
        render();
    }
    async function loadChats(avatar, query = '') {
        try { const res = await post('/api/chats/search', { query, avatar_url: avatar }); return res.ok ? await res.json() : []; } catch { return []; }
    }
    function cards() {
        const stamp = c => Number(c.date_last_chat) || Number(c.date_added) || 0;
        return [...ctx.characters].sort((a, b) => stamp(b) - stamp(a));
    }

    // ----- what the buttons do -----
    function setSimple(on) {
        simple = on;
        try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* private mode: just for this visit */ }
        if (on) go('home'); else paint();
    }
    async function go(next, data) {
        view = next; menuFor = null;
        if (next === 'character') page = { avatar: data, query: '', chats: await loadChats(data) };
        paint();
        if (next === 'home') { staleChats = false; await Promise.all([loadRecent(), loadSync()]); }
        if (next !== 'chat') render();
        updateBar(); updateHint();
        if (next !== 'chat') root.scrollTop = 0;
    }
    async function openChat(avatar, file) {
        const index = charIndex(avatar);
        if (index < 0) return;
        if (ctx.isGenerating?.() || window.$('#mes_stop').is(':visible')) { toast('info', '正在生成回复，等它停下来再切换。'); return; }
        view = 'chat'; paint(); updateBar();
        try {
            if (String(ctx.characterId) !== String(index) || ctx.groupId) await ctx.selectCharacterById(index);
            if (file && String(ctx.getCurrentChatId()) !== file) await ctx.openCharacterChat(file);
        } catch (error) { console.error('stweb simple: open chat', error); toast('error', '打开对话时出错了，可以切到完整界面再试。'); }
        updateBar(); updateHint();
    }
    async function newChat(avatar) {
        await openChat(avatar);
        if (charIndex(avatar) < 0 || String(ctx.characterId) !== String(charIndex(avatar))) return;
        try { await ctx.executeSlashCommandsWithOptions('/newchat'); } catch (error) { console.error('stweb simple: new chat', error); toast('error', '没能新开对话。'); }
        updateBar();
    }
    // A chat that is open underneath is closed first, so SillyTavern never holds a chat whose file changed behind it.
    async function release(avatar, file) {
        if (String(ctx.characterId) !== String(charIndex(avatar)) || String(ctx.getCurrentChatId()) !== file) return true;
        // The command only starts the closing; wait until SillyTavern has really let go of the chat.
        try { await ctx.executeSlashCommandsWithOptions('/closechat'); } catch { /* reported below */ }
        for (let waited = 0; waited < 8000 && ctx.characterId !== undefined; waited += 100) await sleep(100);
        if (ctx.characterId !== undefined) { toast('info', '这段对话正在生成回复，等它停下来再操作。'); return false; }
        return true;
    }
    async function pointTo(avatar, name) {
        const character = ctx.characters[charIndex(avatar)];
        if (!character) return;
        character.chat = name;
        await post('/api/characters/merge-attributes', { avatar, chat: name });
    }
    async function renameChat(avatar, file) {
        const answer = await ctx.callGenericPopup('给这段对话起个名字', ctx.POPUP_TYPE.INPUT, /@\d+h/.test(file) ? '' : file);
        const name = typeof answer === 'string' ? answer.replace(/[\\/:*?"<>|]/g, '').trim() : '';
        if (!name || name === file) return;
        if (page.chats.some(c => c.file_name === name)) { toast('warning', '已经有一段对话叫这个名字了。'); return; }
        if (!await release(avatar, file)) return;
        const res = await post('/api/chats/rename', { is_group: false, avatar_url: avatar, original_file: file + '.jsonl', renamed_file: name + '.jsonl' });
        if (!res.ok) { toast('error', '改名没成功。'); return; }
        if (ctx.characters[charIndex(avatar)]?.chat === file) await pointTo(avatar, name);
        await refreshPage();
    }
    async function deleteChat(avatar, file) {
        const sure = await ctx.callGenericPopup(`<h3>删除这段对话？</h3><p>${esc(chatTitle(file))}</p><p>删掉就找不回来了，其他对话不受影响。</p>`, ctx.POPUP_TYPE.CONFIRM);
        if (sure !== ctx.POPUP_RESULT.AFFIRMATIVE) return;
        if (!await release(avatar, file)) return;
        const res = await post('/api/chats/delete', { chatfile: file + '.jsonl', avatar_url: avatar });
        if (!res.ok) { toast('error', '删除没成功。'); return; }
        const left = (await loadChats(avatar)).sort((a, b) => stampOf(b) - stampOf(a)), character = ctx.characters[charIndex(avatar)];
        if (character?.chat === file) await pointTo(avatar, left[0]?.file_name || `${character.name} - ${ctx.humanizedDateTime()}`);
        await refreshPage();
    }
    async function exportChat(avatar, file, format) {
        const res = await post('/api/chats/export', { is_group: false, avatar_url: avatar, file: file + '.jsonl', exportfilename: `${file}.${format}`, format });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) { toast('error', '导出没成功：' + (data.message || res.status)); return; }
        download(data.result, `${file}.${format}`, format === 'txt' ? 'text/plain' : 'application/octet-stream');
    }
    const stampOf = chat => { try { return ctx.timestampToMoment(chat.last_mes).valueOf() || 0; } catch { return 0; } };
    async function refreshPage() {
        if (view !== 'character' || !page) return;
        page.chats = await loadChats(page.avatar, page.query); menuFor = null;
        render();
    }
    async function connect() {
        const source = chosen();
        if (source === 'custom' && !form.url.trim() && !settings().custom_url) { connectNote = '先填接口地址，一般以 /v1 结尾。'; render(); return; }
        if ($id('main_api')?.value !== 'openai') setControl('main_api', 'openai', 'change');
        if (settings().chat_completion_source !== source) setControl('chat_completion_source', source, 'change');
        if (source === 'custom') {
            if (form.url.trim()) setControl('custom_api_url_text', form.url.trim(), 'input');
            if (form.model.trim()) setControl('custom_model_id', form.model.trim(), 'input');
        }
        if (form.key.trim()) setControl('api_key_' + source, form.key.trim(), 'input');
        form.key = '';
        const turn = ++connecting; connectNote = '';
        render();
        window.$('#api_button_openai').trigger('click');
        for (let waited = 0; waited < 20000 && turn === connecting && !online(); waited += 300) await sleep(300);
        if (turn !== connecting) return;
        connecting = 0;
        connectNote = online() ? '' : '没连上。检查一下 Key 有没有贴全、账户里有没有余额，或者网络能不能访问这个服务。';
        if (online()) modelOpen = false;
        render();
    }
    function pickSource(source) { form.source = source; form.key = ''; connectNote = ''; render(); }
    const keySaved = source => { const input = $id('api_key_' + source); return !!input?.placeholder && input.placeholder.startsWith(window.$('#viewSecrets').attr('key_saved_text') || '\u0000'); };
    // SillyTavern does not reconnect by itself when the page is opened again. If the last service has what it needs, do it for the person.
    async function reconnect() {
        await sleep(1500);
        const source = settings().chat_completion_source;
        if (online() || connecting || !SOURCES.some(s => s[0] === source) || !(keySaved(source) || (source === 'custom' && settings().custom_url))) return;
        const turn = ++connecting;
        render();
        window.$('#api_button_openai').trigger('click');
        for (let waited = 0; waited < 20000 && turn === connecting && !online(); waited += 300) await sleep(300);
        if (turn !== connecting) return;
        connecting = 0;
        render(); updateHint();
    }

    // ----- plain-words hints -----
    function checkReply() {
        const last = ctx.chat?.[ctx.chat.length - 1];
        if (!last || last.is_user || last.is_system) return;
        if (String(last.mes || '').trim()) { if (hint?.kind === 'empty') { hint = null; updateHint(); render(); } return; }
        const thought = String(last.extra?.reasoning || '').trim(), limit = Number(settings().openai_max_tokens) || 0;
        if (limit && limit < 2000) hint = { kind: 'empty', title: '这条回复是空的', text: thought ? `回复长度上限只有 ${limit}，被模型的思考用完了，正文没地方写。` : `回复长度上限只有 ${limit}，很可能不够：会思考的模型光是思考就能把它用完。`, fix: 'limit', label: '改成 4096 再生成' };
        else if (thought) hint = { kind: 'empty', title: '这条回复是空的', text: '模型只写了思考，没写正文。再生成一次通常就好；总是这样的话，把思考强度调低一档。', fix: 'again', label: '再生成一次' };
        else hint = { kind: 'empty', title: '这条回复是空的', text: '模型什么都没返回。可能是服务那头临时出错，或者这个模型拒绝了这次请求。', fix: 'again', label: '再生成一次' };
        updateHint(); if (view !== 'chat') render();
    }
    function currentHint() {
        if (hint) return hint;
        if (ready && simple && !online() && ctx.characterId !== undefined && !connecting) return { kind: 'offline', title: '还没连上模型', text: '现在发消息不会有回复。', fix: 'connect', label: '去连接' };
        return null;
    }
    async function fixHint(kind) {
        const now = currentHint();
        if (!now) return;
        if (kind === 'dismiss') { if (hint) hint = null; else dismissedOffline = true; updateHint(); render(); return; }
        if (now.fix === 'connect') { modelOpen = true; go('home'); return; }
        if (now.fix === 'limit') setControl('openai_max_tokens', 4096, 'input');
        hint = null; updateHint(); render();
        if (simple && view !== 'chat') { view = 'chat'; paint(); updateBar(); }
        try { await ctx.executeSlashCommandsWithOptions('/regenerate'); } catch (error) { console.error('stweb simple: regenerate', error); }
    }
    let dismissedOffline = false;
    function hintHtml(now) {
        return `<div class="sts-row"><b>${esc(now.title)}</b></div><div>${esc(now.text)}</div>
            <div class="sts-row"><button type="button" class="sts-btn sts-main" data-hint="fix">${esc(now.label)}</button><button type="button" class="sts-btn" data-hint="dismiss">先不管</button></div>`;
    }
    function updateHint() {
        if (!hintBox) return;
        const now = currentHint(), show = !!now && (view === 'chat' || !simple) && !(now.kind === 'offline' && dismissedOffline);
        hintBox.hidden = !show;
        if (show) hintBox.innerHTML = hintHtml(now);
    }

    // ----- drawing -----
    function modelCard(first) {
        const current = settings().chat_completion_source, source = chosen();
        const live = online() && source === current, saved = keySaved(source);
        const list = $id(`model_${source}_select`), all = live && list ? [...list.options].filter(o => o.value) : [];
        const shown = all.filter(o => !modelFilter || (o.textContent + ' ' + o.value).toLowerCase().includes(modelFilter.toLowerCase())).slice(0, 300);
        const model = live ? String(ctx.getChatCompletionModel() || '') : '';
        return `<section class="sts-card ${live ? '' : 'sts-accent'}" data-part="model">
            <div class="sts-row">${first ? '<span class="sts-num">1</span>' : ''}<h2 class="sts-grow">连接模型</h2><span class="sts-pill ${live ? '' : 'sts-plain'}">${live ? '已连接' : connecting ? '连接中…' : '未连接'}</span></div>
            <label class="sts-field">模型服务<select class="sts-input" data-form="source">${SOURCES.map(([id, name]) => `<option value="${id}" ${id === source ? 'selected' : ''}>${name}</option>`).join('')}</select></label>
            ${source === 'custom' ? `<label class="sts-field">接口地址<input class="sts-input" data-form="url" inputmode="url" autocomplete="off" placeholder="${esc(settings().custom_url || 'https://…/v1')}"></label>
            <label class="sts-field">模型名<input class="sts-input" data-form="model" autocomplete="off" placeholder="${esc(settings().custom_model || '服务商给的模型名')}"></label>` : ''}
            <label class="sts-field">API Key<input class="sts-input" data-form="key" type="password" autocomplete="off" placeholder="${saved ? '已经保存过，不换就留空' : '粘贴你的 Key'}">
            <span class="sts-small sts-muted">Key 只保存在这台设备上，不会上传到云端。</span></label>
            <div class="sts-row"><button type="button" class="sts-btn sts-main sts-grow" data-act="connect" ${connecting ? 'disabled' : ''}>${connecting ? '连接中…' : live ? '重新连接' : '连接'}</button>
            ${source === 'openrouter' && location.pathname === '/' ? '<button type="button" class="sts-btn" data-act="authorize">用账号授权</button>' : ''}</div>
            ${connectNote ? `<p class="sts-small" style="color:#ffb866">${esc(connectNote)}</p>` : ''}
            ${live && all.length ? `<label class="sts-field">用哪个模型${all.length > 12 ? `<input class="sts-input" data-form="modelFilter" type="search" autocomplete="off" placeholder="在 ${all.length} 个模型里找">` : ''}
            <select class="sts-input" data-form="pickModel">${model && !shown.some(o => o.value === model) ? `<option value="${esc(model)}" selected>${esc(model)}</option>` : ''}${shown.map(o => `<option value="${esc(o.value)}" ${o.value === model ? 'selected' : ''}>${esc(o.textContent.trim() || o.value)}</option>`).join('')}</select></label>` : ''}
        </section>`;
    }
    function settingsCard() {
        const s = settings(), limit = Number(s.openai_max_tokens) || 0, limits = LIMITS.includes(limit) ? LIMITS : [...LIMITS, limit].sort((a, b) => a - b), effort = s.reasoning_effort || 'auto';
        return `<section class="sts-list"><h2>常用设置</h2><div class="sts-set">
            <div><span>回复长度上限</span><select data-set="limit" aria-label="回复长度上限">${limits.map(n => `<option value="${n}" ${n === limit ? 'selected' : ''}>${n}</option>`).join('')}</select></div>
            <div><span>思考强度</span><select data-set="effort" aria-label="思考强度">${Object.entries(EFFORT).map(([id, name]) => `<option value="${id}" ${id === effort ? 'selected' : ''}>${name}</option>`).join('')}</select></div>
            <div><span>边生成边显示</span><button type="button" class="sts-switch" role="switch" aria-checked="${s.stream_openai ? 'true' : 'false'}" aria-label="边生成边显示" data-set="stream"><i></i></button></div>
            ${'lazyCards' in options ? `<div><span>卡的内容用到再加载<br><span class="sts-small sts-muted">卡多、卡重时省内存，打开更快</span></span><button type="button" class="sts-switch" role="switch" aria-checked="${options.lazyCards ? 'true' : 'false'}" aria-label="卡的内容用到再加载" data-set="lazy"><i></i></button></div>` : ''}
        </div>${options.lazyCards ? '<p class="sts-small sts-muted">开着“用到再加载”时，没打开的角色只有名字和头像在内存里。个别扩展要读没打开的角色的内容会读不到，遇到就关掉它。</p>' : ''}${kept?.total ? `<p class="sts-small sts-muted" data-part="kept">站点文件已有 ${kept.kept} / ${kept.total} 个存在这台设备上，用到哪个存哪个，打开时不用再向服务器要。${kept.kept >= kept.total ? '现在没网也能打开。' : kept.filling ? '正在把剩下的存下来…' : ''}</p>
            ${kept.kept < kept.total && !kept.filling ? `<button type="button" class="sts-btn" data-act="keep-all">把剩下的也存下来${kept.size ? `（整站约 ${Math.round(kept.size / 1048576)} MB）` : ''}</button>` : ''}` : ''}<p class="sts-small sts-muted">预设、世界书、正则、扩展设置都还在，点右上角的“完整界面”就是原版酒馆，随时能切回来。</p></section>`;
    }
    function header(back) {
        return `<div class="sts-row">${back ? '<button type="button" class="sts-btn" data-act="home">‹ 首页</button><span class="sts-grow"></span>' : '<b style="font-size:17px">酒馆</b><span class="sts-pill">简单模式</span><span class="sts-grow"></span>'}
            <button type="button" class="sts-btn" data-act="full">完整界面</button></div>`;
    }
    function homeHtml() {
        const connected = online(), list = cards(), first = !connected && !recent.length, now = currentHint();
        const syncOn = sync && !['no-login', 'off', 'unknown'].includes(sync.state), pending = Number(sync?.pending) || 0;
        const syncText = !sync ? '' : sync.state === 'ok' ? (pending ? `${pending} 项待上传` : '已同步') : ({ 'need-config': '还差一步设置', 'no-storage': '没有存储桶', signin: '需要重新登录', mismatch: '账号不一致', offline: '离线', error: '出错了' })[sync.state] || sync.state;
        const shownCards = list.filter(c => !cardFilter || String(c.name).toLowerCase().includes(cardFilter.toLowerCase()));
        const chips = `<div class="sts-chips" ${syncOn ? '' : 'style="grid-template-columns:minmax(0,1fr)"'}>
            <button type="button" class="sts-chip" data-act="model"><span class="sts-small sts-muted"><i class="sts-dot ${connected ? 'sts-ok' : 'sts-warn'}"></i>${connected ? '模型已连接' : '模型未连接'}</span><b>${connected ? esc(sourceName(settings().chat_completion_source) + ' · ' + (ctx.getChatCompletionModel() || '')) : '点这里连接'}</b></button>
            ${syncOn ? `<button type="button" class="sts-chip" data-act="sync"><span class="sts-small sts-muted"><i class="sts-dot ${sync.state === 'ok' ? 'sts-ok' : 'sts-warn'}"></i>云同步</span><b>${esc(syncText)}</b></button>` : ''}</div>`;
        const hintBlock = now && !(now.kind === 'offline') ? `<div class="sts-warnbox">${hintHtml(now)}</div>` : '';
        const chats = recent.length ? `<section class="sts-list"><h2>继续聊天</h2>${recent.slice(0, 5).map(c => `<button type="button" class="sts-item" data-act="chat" data-avatar="${esc(c.avatar)}" data-file="${esc(String(c.file_name).replace(/\.jsonl$/, ''))}">
            <img class="sts-face" width="40" height="40" loading="lazy" alt="" src="${esc(thumb(c.avatar))}">
            <span class="sts-grow"><span class="sts-one"><b style="font-weight:500;font-size:15px">${esc(ctx.characters[charIndex(c.avatar)]?.name)}</b> <span class="sts-small sts-muted">${esc(chatTitle(c.file_name))}</span></span>
            <span class="sts-one sts-muted" style="font-size:13px">${esc(preview(c.mes, ctx.characters[charIndex(c.avatar)]?.name)) || '（还没有消息）'}</span></span>
            <span class="sts-small sts-muted">${esc(when(c.last_mes))}</span></button>`).join('')}</section>` : '';
        const people = `<section class="sts-list"><div class="sts-row">${first ? '<span class="sts-num">2</span>' : ''}<h2 class="sts-grow">${first ? '导入角色卡' : '我的角色'}</h2><span class="sts-small sts-muted">${list.length} 个</span></div>
            ${list.length > 12 ? '<input class="sts-input" data-form="cardFilter" type="search" autocomplete="off" aria-label="找角色" placeholder="按名字找角色">' : ''}
            <div class="sts-grid" data-part="cards">${shownCards.map(c => `<button type="button" class="sts-who" data-act="character" data-avatar="${esc(c.avatar)}"><img class="sts-face" width="56" height="56" loading="lazy" alt="" src="${esc(thumb(c.avatar))}"><span class="sts-one">${esc(c.name)}</span></button>`).join('')}
            <button type="button" class="sts-who" data-act="import" style="color:#f0962e"><span class="sts-add">+</span><span>导入</span></button></div>
            ${first ? '<p class="sts-small sts-muted">支持 PNG 和 JSON 角色卡。没有卡的话，可以先用上面自带的角色试试。</p><div class="sts-row"><span class="sts-num">3</span><h2>点一下角色，就开始聊天</h2></div>' : ''}</section>`;
        const lead = first ? '<div><h1>三步开聊</h1><p class="sts-muted">先连上模型，再放进角色卡，就可以开始了。</p></div>' : '';
        const showModel = !connected || modelOpen;
        return `<div class="sts-wrap">${header(false)}${lead}${first ? '' : chips}${hintBlock}
            <div class="sts-cols ${first ? '' : 'sts-two'}"><div class="sts-cols ${first ? 'sts-narrow' : ''}">${showModel ? modelCard(first) : ''}${chats}${people}</div>${first ? '' : settingsCard()}</div></div>`;
    }
    function characterHtml() {
        const character = ctx.characters[charIndex(page.avatar)];
        if (!character) return `<div class="sts-wrap">${header(true)}<p class="sts-muted">这个角色不在了。</p></div>`;
        const chats = [...page.chats].sort((a, b) => stampOf(b) - stampOf(a));
        return `<div class="sts-wrap sts-narrow" style="max-width:640px">${header(true)}
            <div class="sts-row"><img class="sts-face" width="64" height="64" alt="" src="${esc(thumb(character.avatar))}"><div><h1 style="font-size:24px">${esc(character.name)}</h1>
            <p class="sts-muted" style="font-size:13px">${page.query ? `找到 ${chats.length} 段对话` : chats.length ? `${chats.length} 段对话，互不影响` : '还没聊过'}</p></div></div>
            <div class="sts-row"><button type="button" class="sts-btn sts-main sts-grow" data-act="continue">${chats.length || page.query ? '继续上次的对话' : '开始聊天'}</button>${chats.length || page.query ? '<button type="button" class="sts-btn" data-act="new">＋ 新开一段</button>' : ''}</div>
            ${chats.length || page.query ? `<section class="sts-list"><h2>全部对话</h2><input class="sts-input" data-form="chatQuery" type="search" autocomplete="off" aria-label="搜对话" placeholder="搜对话里说过的话">
            ${chats.map(c => `<div><div class="sts-row" style="gap:4px"><button type="button" class="sts-item ${c.file_name === character.chat ? 'sts-current' : ''}" data-act="chat" data-avatar="${esc(character.avatar)}" data-file="${esc(c.file_name)}">
                <span class="sts-grow"><span class="sts-one"><b style="font-weight:500;font-size:15px">${esc(chatTitle(c.file_name))}</b>${c.file_name === character.chat ? ' <span class="sts-pill">上次</span>' : ''}${/本机副本|另一台设备/.test(c.file_name) ? ' <span class="sts-pill sts-plain">同步时留下的副本</span>' : ''}</span>
                <span class="sts-one sts-muted" style="font-size:13px">${esc(preview(page.query && c.match_message ? c.match_message : c.preview_message, character.name)) || '（还没有消息）'}</span>
                <span class="sts-small sts-muted">${Number(c.message_count) || 0} 条 · ${esc(when(c.last_mes))}</span></span></button>
                <button type="button" class="sts-dots" data-act="menu" data-file="${esc(c.file_name)}" aria-label="${esc(chatTitle(c.file_name))}，更多操作" aria-expanded="${menuFor === c.file_name}">⋯</button></div>
                ${menuFor === c.file_name ? `<div class="sts-menu"><button type="button" class="sts-btn" data-act="rename" data-file="${esc(c.file_name)}">改名</button><button type="button" class="sts-btn" data-act="export-txt" data-file="${esc(c.file_name)}">导出成文本</button>
                <button type="button" class="sts-btn" data-act="export-jsonl" data-file="${esc(c.file_name)}">导出原始文件</button><button type="button" class="sts-btn" data-act="delete" data-file="${esc(c.file_name)}" style="color:#ff9c8a">删除</button></div>` : ''}</div>`).join('')}
            ${page.query && !chats.length ? '<p class="sts-muted">没有哪段对话里说过这句话。</p>' : ''}</section>
            <p class="sts-small sts-muted">新开一段不会动旧对话。点右边的 ⋯ 可以改名、导出或删除。</p>` : ''}</div>`;
    }
    function render() {
        if (!root || !ready || view === 'chat') return;
        const focused = document.activeElement?.closest?.('#stweb-simple') ? document.activeElement.dataset.form : '', at = focused ? document.activeElement.selectionStart : null;
        root.innerHTML = view === 'character' && page ? characterHtml() : homeHtml();
        const values = { key: form.key, url: form.url, model: form.model, cardFilter, modelFilter, chatQuery: page?.query || '' };
        for (const el of root.querySelectorAll('[data-form]')) if (el.tagName === 'INPUT') el.value = values[el.dataset.form] ?? '';
        if (focused) { const el = root.querySelector(`[data-form="${focused}"]`); if (el) { el.focus(); try { el.setSelectionRange(at, at); } catch { /* selects have no caret */ } } }
    }
    function updateBar() {
        if (!bar || !ready) return;
        const character = ctx.characterId !== undefined ? ctx.characters[ctx.characterId] : null;
        bar.querySelector('.sts-title').textContent = character ? character.name : ctx.groupId ? '群聊' : '酒馆';
    }
    // Events arrive in bursts. Redraw once they settle, and only ask for the chat list again when chats may have changed
    // and the home is what the person is looking at.
    let renderTimer = 0, staleChats = false;
    const renderSoon = chatsChanged => {
        staleChats = staleChats || chatsChanged === true;
        clearTimeout(renderTimer);
        renderTimer = setTimeout(async () => {
            updateBar(); updateHint();
            if (!simple || view === 'chat') return;
            if (view === 'home' && staleChats) { staleChats = false; await loadRecent(); }
            render();
        }, 250);
    };

    // ----- wiring -----
    let queryTimer = 0;
    function onInput(event) {
        const el = event.target, name = el.dataset?.form;
        if (!name) return;
        if (name === 'source') return pickSource(el.value);
        if (name === 'pickModel') { const source = settings().chat_completion_source; setControl(`model_${source}_select`, el.value, 'change'); return; }
        if (name === 'key' || name === 'url' || name === 'model') { form[name] = el.value; return; }
        if (name === 'cardFilter') { cardFilter = el.value; render(); return; }
        if (name === 'modelFilter') { modelFilter = el.value; render(); return; }
        if (name === 'chatQuery') {
            page.query = el.value; clearTimeout(queryTimer);
            queryTimer = setTimeout(async () => { const asked = page.query; const found = await loadChats(page.avatar, asked); if (view === 'character' && page.query === asked) { page.chats = found; render(); } }, 350);
        }
    }
    function onChange(event) {
        const el = event.target, name = el.dataset?.set;
        if (name === 'limit') { setControl('openai_max_tokens', Number(el.value), 'input'); if (hint?.fix === 'limit') { hint = null; updateHint(); } render(); }
        if (name === 'effort') setControl('openai_reasoning_effort', el.value, 'input');
    }
    async function onClick(event) {
        const hintButton = event.target.closest?.('[data-hint]');
        if (hintButton) return fixHint(hintButton.dataset.hint === 'fix' ? 'fix' : 'dismiss');
        const el = event.target.closest?.('[data-act], [data-set="stream"], [data-set="lazy"]');
        if (!el) return;
        if (el.dataset.set === 'stream') { setControl('stream_toggle', !settings().stream_openai, 'change'); render(); return; }
        if (el.dataset.set === 'lazy') return setOption('lazyCards', !options.lazyCards);
        const act = el.dataset.act, avatar = el.dataset.avatar || page?.avatar, file = el.dataset.file;
        if (act === 'full') return setSimple(false);
        if (act === 'home') return go('home');
        if (act === 'model') { modelOpen = !modelOpen || !online(); render(); root.querySelector('[data-part="model"]')?.scrollIntoView({ block: 'nearest' }); return; }
        if (act === 'sync') return $id('stweb_sync_item')?.click();
        if (act === 'connect') return connect();
        if (act === 'authorize') return window.$('.openrouter_authorize').first().trigger('click');
        if (act === 'import') return $id('character_import_file')?.click();
        if (act === 'keep-all') return keepAll();
        if (act === 'character') return go('character', avatar);
        if (act === 'chat') return openChat(avatar, file);
        if (act === 'continue') return openChat(avatar);
        if (act === 'new') return newChat(avatar);
        if (act === 'menu') { menuFor = menuFor === file ? null : file; return render(); }
        if (act === 'rename') return renameChat(avatar, file);
        if (act === 'delete') return deleteChat(avatar, file);
        if (act === 'export-txt') return exportChat(avatar, file, 'txt');
        if (act === 'export-jsonl') return exportChat(avatar, file, 'jsonl');
    }

    // A new version of the site takes over in the background a few seconds after a refresh, once the page is quiet.
    // The page on screen is still the old one until it is refreshed again, so say when that moment has come.
    if (navigator.serviceWorker?.controller) navigator.serviceWorker.addEventListener('controllerchange', () => {
        window.toastr?.info('点这里刷新页面，就能用上新版。', '酒馆更新好了', { timeOut: 0, extendedTimeOut: 0, onclick: () => location.reload() });
    });

    async function start() {
        while (!window.SillyTavern?.getContext || !window.$) await sleep(150);
        await new Promise(resolve => ctx.eventSource.on(ctx.eventTypes.APP_READY, resolve));
        ready = true;

        root = document.createElement('div'); root.id = 'stweb-simple'; root.setAttribute('role', 'main'); root.setAttribute('aria-label', '简单模式');
        bar = document.createElement('div'); bar.id = 'stweb-simple-bar';
        bar.innerHTML = '<button type="button" class="sts-btn" data-bar="home">‹ 首页</button><button type="button" class="sts-title" data-bar="title" title="这个角色的全部对话"></button><button type="button" class="sts-btn" data-bar="full">完整界面</button>';
        hintBox = document.createElement('div'); hintBox.id = 'stweb-hint'; hintBox.hidden = true; hintBox.setAttribute('role', 'status');
        document.body.append(root, bar);
        ($id('form_sheld') || document.body).prepend(hintBox);
        root.addEventListener('click', onClick); root.addEventListener('input', onInput); root.addEventListener('change', onChange);
        root.addEventListener('keydown', event => { if (event.key === 'Enter' && ['key', 'url', 'model'].includes(event.target.dataset?.form)) connect(); event.stopPropagation(); });
        hintBox.addEventListener('click', onClick);
        bar.addEventListener('click', event => {
            const what = event.target.closest('[data-bar]')?.dataset.bar;
            if (what === 'full') setSimple(false);
            if (what === 'home') go('home');
            if (what === 'title') { const character = ctx.characterId !== undefined ? ctx.characters[ctx.characterId] : null; if (character) go('character', character.avatar); else go('home'); }
        });

        // In the full interface, a house icon at the start of the icon row and a wand-menu entry lead back here.
        const back = document.createElement('div');
        back.id = 'stweb-simple-back'; back.className = 'drawer';
        back.innerHTML = '<div class="drawer-icon fa-solid fa-house fa-fw closedIcon interactable" tabindex="0" role="button" title="回到简单模式" aria-label="回到简单模式"></div>';
        back.addEventListener('click', () => setSimple(true));
        back.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setSimple(true); } });
        $id('top-settings-holder')?.prepend(back);
        const wand = document.createElement('div');
        wand.id = 'stweb_simple_item'; wand.className = 'list-group-item flex-container flexGap5 interactable'; wand.tabIndex = 0;
        wand.innerHTML = '<div class="fa-fw fa-solid fa-house extensionsMenuExtensionButton"></div><span>回到简单模式</span>';
        wand.addEventListener('click', () => setSimple(true));
        $id('extensionsMenu')?.append(wand);

        const E = ctx.eventTypes, on = (name, fn) => { if (name) ctx.eventSource.on(name, fn); };
        for (const name of [E.ONLINE_STATUS_CHANGED, E.CHARACTER_PAGE_LOADED, E.CHARACTER_EDITED, E.SETTINGS_UPDATED, E.OAI_PRESET_CHANGED_AFTER, E.CHATCOMPLETION_SOURCE_CHANGED, E.CHATCOMPLETION_MODEL_CHANGED]) on(name, () => renderSoon(false));
        for (const name of [E.CHARACTER_DELETED, E.CHAT_DELETED]) on(name, () => renderSoon(true));
        on(E.ONLINE_STATUS_CHANGED, () => { if (online()) dismissedOffline = false; });
        on(E.CHAT_CHANGED, () => {
            if (hint?.kind === 'empty') hint = null;
            setTimeout(() => { if (simple && view === 'chat' && ctx.characterId === undefined && !ctx.groupId) go('home'); }, 600);
            renderSoon(true);
        });
        on(E.GENERATION_ENDED, () => setTimeout(checkReply, 400));
        on(E.MESSAGE_RECEIVED, () => setTimeout(() => { if (!ctx.isGenerating?.()) checkReply(); }, 400));
        window.__stwebSimple = { get view() { return view; }, get simple() { return simple; }, get hint() { return currentHint(); }, set: setSimple, go };
        if (simple) await go('home'); else paint();
        reconnect();
        // Ask now whether the site has a newer version, rather than leaving the moment to the browser.
        navigator.serviceWorker?.getRegistration?.().then(registration => registration?.update()).catch(() => {});
    }
    start().catch(error => { console.error('stweb simple mode failed to start', error); simple = false; paint(); });
})();
