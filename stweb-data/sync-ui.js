/* stweb: the visible side of cloud sync. The service worker adds this script to SillyTavern's page.
 * It shows progress while the page waits for the cloud at start-up, an entry in the wand menu with the
 * current state, and a notice when another device has changed something. AGPL-3.0.
 */
(() => {
    'use strict';
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const call = (name, data) => fetch('stweb-data/sync/' + name, data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), keepalive: true }).then(r => r.json());
    const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
    // The tavern opens from the files kept on this device and never meets the sign-in in front of the site. This small page is
    // always fetched from the site, so opening it is what brings the sign-in up; it comes straight back afterwards.
    const signIn = () => { location.href = new URL('stweb-data/signin.html?t=' + Date.now(), document.baseURI).href; };   // a fresh address each time, so no cache answers for the site
    const megabytes = bytes => (bytes / 1048576).toFixed(bytes < 104857600 ? 1 : 0) + ' MB';
    let status = null, appliedAtLoad = 0, refreshNotice = null, toldState = '', toldError = '', item = null, timer = null, idleRounds = 0;
    let seenNotes = Number(localStorage.getItem('stweb-sync-notes') || 0);

    // ----- while the page waits for the cloud -----
    const veil = document.createElement('div');
    veil.id = 'stweb-sync-veil';
    veil.style.cssText = 'position:fixed;left:50%;bottom:14vh;transform:translateX(-50%);z-index:100000;width:max-content;max-width:86vw;padding:12px 18px;border-radius:10px;background:rgba(20,20,24,.94);color:#eee;font:14px/1.6 system-ui,sans-serif;text-align:center;box-shadow:0 4px 24px rgba(0,0,0,.5);display:none';
    veil.innerHTML = '<div data-text>正在检查云端的数据…</div><button type="button" style="margin-top:8px;padding:4px 12px;border-radius:6px;border:1px solid #777;background:transparent;color:#ddd;font:inherit;cursor:pointer">先进去，后台接着取</button>';
    veil.querySelector('button').addEventListener('click', () => { call('skip', {}).catch(() => {}); veil.style.display = 'none'; });
    async function waitForBoot() {
        const started = Date.now();
        for (;;) {
            try { status = await call('status'); } catch { break; }
            if (!status.booting) break;
            if (Date.now() - started > 1500 && ['ok', 'unknown'].includes(status.state)) {
                if (!veil.isConnected) (document.body || document.documentElement).append(veil);
                veil.style.display = 'block';
                veil.querySelector('[data-text]').textContent = status.phase === 'pull' && status.total ? `正在从云端取回数据 ${status.done} / ${status.total}` : '正在检查云端的数据…';
            }
            await sleep(600);
        }
        veil.remove();
        appliedAtLoad = status?.applied ?? 0;
    }

    // ----- once SillyTavern is up -----
    const LABEL = { ok: '已同步', 'no-login': '未开启', 'need-config': '还差一步设置', 'no-storage': '没有存储桶', signin: '需要重新登录', mismatch: '账号不一致', offline: '离线', error: '出错了', unknown: '检查中' };
    function label() {
        if (!status) return '检查中';
        if (status.state !== 'ok') return LABEL[status.state] || status.state;
        if (!status.joined) return '正在取回云端数据';
        if (status.phase === 'push' || status.pending) return `${status.pending || status.total} 项待上传`;
        return '已同步';
    }
    function render() {
        if (!status || status.state === 'off') { item?.remove(); item = null; return; }
        const menu = document.getElementById('extensionsMenu');
        if (!item && menu) {
            item = document.createElement('div');
            item.id = 'stweb_sync_item';
            item.className = 'list-group-item flex-container flexGap5 interactable';
            item.tabIndex = 0;
            item.innerHTML = '<div class="fa-solid fa-cloud extensionsMenuExtensionButton"></div><span data-label></span>';
            item.addEventListener('click', openPanel);
            menu.append(item);
        }
        if (item) item.querySelector('[data-label]').textContent = '云同步：' + label();
        const toast = window.toastr;
        if (!toast) return;
        const sticky = { timeOut: 0, extendedTimeOut: 0, closeButton: true };
        if (status.state === 'ok' && !refreshNotice && (status.news > 0 || status.applied > appliedAtLoad)) {
            refreshNotice = toast.info('点这里刷新页面，载入最新的数据。', status.news > 0 ? '其他设备有更新' : '云端的数据取回来了', { ...sticky, onclick: () => location.reload() });
        }
        if (status.state !== toldState) {
            toldState = status.state;
            if (status.state === 'signin') toast.warning('点这里重新登录，之后会接着同步。', '云同步的登录过期了', { ...sticky, onclick: signIn });
            if (status.state === 'mismatch') toast.warning('点左下角魔棒菜单里的"云同步"看怎么处理。', '云同步：登录的邮箱和这台设备的数据对不上', sticky);
        }
        if (status.state === 'ok' && status.error && status.error !== toldError) { toldError = status.error; toast.warning(status.error, '云同步', { timeOut: 15000 }); }
        for (const line of status.notes || []) {
            if (line.at <= seenNotes) continue;
            seenNotes = line.at; localStorage.setItem('stweb-sync-notes', String(seenNotes));
            toast.info(line.text, '云同步', { timeOut: 15000, extendedTimeOut: 5000 });
        }
    }
    function panelHtml() {
        const s = status || {}, rows = [], row = (name, value) => rows.push(`<tr><td style="opacity:.7;padding:2px 12px 2px 0;white-space:nowrap;vertical-align:top">${name}</td><td style="text-align:left">${value}</td></tr>`);
        let body = '', buttons = '';
        const button = (act, text) => `<div class="menu_button menu_button_icon" data-stweb-sync="${act}" style="display:inline-flex;margin:4px">${text}</div>`;
        if (s.state === 'ok') {
            row('账号', esc(s.account));
            row('状态', esc(label()));
            if (s.last) row('上次同步', new Date(s.last).toLocaleString());
            if (s.quota) row('云端已用', `${megabytes(s.used || 0)} / ${megabytes(s.quota)}`);
            body = '<p style="opacity:.8">角色卡、聊天、世界书、预设和设置会自动同步到登录同一个邮箱的其他设备。API Key 不会上传，每台设备各填一次。</p>';
            buttons = button('reload', '立即同步并刷新');
        } else if (s.state === 'need-config') {
            body = '<p>邮箱验证已经开了，还差最后一步：到 Cloudflare 后台这个 Worker 的 Settings → Runtime variables and secrets，点 Add variable，把下面两个变量加进去（不用勾 Secret），点 Add 2 variables and deploy，等半分钟再刷新本页。</p>'
                + `<p style="text-align:left;word-break:break-all"><b>TEAM_DOMAIN</b><br><code>${esc(s.hint?.TEAM_DOMAIN || '（没有读到，请到 Zero Trust 后台查看团队域名）')}</code><br><br><b>POLICY_AUD</b><br><code>${esc(s.hint?.POLICY_AUD || '（没有读到，请到 Access 应用里查看 AUD）')}</code></p>`;
            buttons = button('reload', '我填好了，刷新');
        } else if (s.state === 'no-login') {
            body = '<p>这个站点还没有开启邮箱验证登录，所以数据只存在这台设备的浏览器里。</p><p style="opacity:.8">站点主人在 Cloudflare 后台这个 Worker 的 Security 标签页点 Enable access（范围选 All traffic）之后，这里就会开始同步。</p>';
        } else if (s.state === 'signin') {
            body = '<p>云同步的登录过期了。重新登录之后会接着同步，这台设备上没传完的改动不会丢。</p>';
            buttons = button('signin', '重新登录');
        } else if (s.state === 'mismatch') {
            body = `<p>${esc(s.error)}</p><p style="opacity:.8">如果只是登错了邮箱，先退出登录再用原来的邮箱进来。如果以后就用现在这个邮箱，可以把这台设备上的数据并进去。</p>`;
            buttons = button('logout', '退出登录') + button('switch', '并入现在登录的账号');
        } else {
            body = `<p>${esc(s.error || '暂时连不上云端。')}</p><p style="opacity:.8">这台设备上的数据不受影响，连上之后会接着同步。</p>`;
            buttons = button('retry', '再试一次');
        }
        const notes = (s.notes || []).slice(-5).reverse().map(n => `<li>${esc(new Date(n.at).toLocaleString())}　${esc(n.text)}</li>`).join('');
        return `<div id="stweb_sync_panel"><h3>云同步</h3>${rows.length ? `<table style="margin:0 auto 8px">${rows.join('')}</table>` : ''}${body}`
            + (notes ? `<div style="text-align:left;font-size:.9em;opacity:.85"><b>最近的提醒</b><ul style="padding-left:1.2em">${notes}</ul></div>` : '') + `<div>${buttons}</div></div>`;
    }
    async function openPanel() {
        try { status = await call('status'); } catch { /* show what we have */ }
        const context = window.SillyTavern?.getContext?.();
        if (context?.callGenericPopup) context.callGenericPopup(panelHtml(), context.POPUP_TYPE?.TEXT ?? 1, '', { okButton: '关闭' });
        else window.toastr?.info(label(), '云同步');
    }
    document.addEventListener('click', async event => {
        const act = event.target.closest?.('[data-stweb-sync]')?.dataset.stwebSync;
        if (!act) return;
        if (act === 'logout') { location.href = new URL('cdn-cgi/access/logout', document.baseURI).href; return; }
        if (act === 'signin') { signIn(); return; }
        if (act === 'switch') await call('switch-account', {}).catch(() => {});
        if (act === 'retry') { await tick(); document.getElementById('stweb_sync_panel')?.replaceWith(Object.assign(document.createElement('div'), { innerHTML: panelHtml() }).firstElementChild); return; }
        await call('tick', { list: false }).catch(() => {});      // send what is still waiting, then start over
        location.reload();
    });
    async function tick(list = true) {
        try { status = await call('tick', { list }); } catch { return; }
        render(); follow();
    }
    // While something is waiting to go up, look again every few seconds; this also keeps the worker awake to finish it.
    function follow() {
        clearTimeout(timer);
        if (!status || status.state !== 'ok' || !(status.pending || status.phase || !status.joined)) { idleRounds = 0; return; }
        timer = setTimeout(async () => {
            try { status = await call('status'); } catch { return; }
            idleRounds = status.phase ? 0 : idleRounds + 1;
            if (idleRounds >= 3) { idleRounds = 0; return tick(false); }   // nothing is running although work is waiting: start it
            render(); follow();
        }, 4000);
    }
    async function start() {
        await waitForBoot();
        if (status?.state === 'off') return;                    // no cloud at this address: nothing to show
        for (let i = 0; i < 600 && !(document.getElementById('extensionsMenu') && window.toastr); i++) await sleep(500);
        render(); follow();
        // SillyTavern saves in the background; show the count going up and down without waiting for the slow timer.
        setInterval(async () => { if (document.visibilityState !== 'visible') return; try { status = await call('status'); render(); follow(); } catch { /* worker restarting */ } }, 15000);
        setInterval(() => { if (document.visibilityState === 'visible') tick(); }, 120000);
        document.addEventListener('visibilitychange', () => tick(document.visibilityState === 'visible'));
        window.addEventListener('online', () => tick());
        window.addEventListener('pagehide', () => { call('tick', { list: false }).catch(() => {}); });
    }
    start();
})();
