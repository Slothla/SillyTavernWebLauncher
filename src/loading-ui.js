/* stweb: a "starting up" notice while a character card is being opened.
 * Big cards bring scripts, in-message frames and libraries that keep loading for a while after the chat itself
 * has appeared. SillyTavern shows nothing during that time, so it is hard to tell "still starting" from "broken".
 * This watches for the work a card kicks off (requests, frames, scripts and style sheets being added, the chat being
 * re-rendered, the page being too busy to respond) and shows a small notice until things have been quiet for a moment.
 * It never blocks anything; click it to dismiss. The service worker adds this script to SillyTavern's page. AGPL-3.0.
 */
(() => {
    'use strict';
    const SHOW_AFTER = 700;      // quick cards never show the notice
    const QUIET = 1500;          // "done" means nothing happened for this long
    const LIMIT = 120000;        // give up watching after two minutes
    const SLOW_ELEMENT = 25000;  // a frame or script that never reports back stops counting after this
    const OPENING = /\/api\/chats\/(group\/)?get(\?|$)/;
    const stats = window.__stwebLoading = { runs: 0, shown: 0, active: false };
    let run = null;              // { started, last, requests, elements: Map<Element, since>, shown, timer }

    const pill = document.createElement('div');
    pill.id = 'stweb-loading';
    pill.title = '点一下可以先关掉这条提示';
    pill.style.cssText = 'position:fixed;left:0;right:0;margin:0 auto;width:max-content;top:calc(var(--topBarBlockSize, 40px) + 10px);z-index:3500;max-width:92vw;box-sizing:border-box;padding:6px 14px;border-radius:18px;'
        + 'background:var(--SmartThemeBlurTintColor, rgba(20,20,24,.92));color:var(--SmartThemeBodyColor, #eee);border:1px solid var(--SmartThemeBorderColor, #555);'
        + 'font-size:calc(var(--mainFontSize, 15px) * .9);line-height:1.5;text-align:center;box-shadow:0 2px 12px rgba(0,0,0,.45);cursor:pointer;display:none';
    pill.innerHTML = '<i data-icon class="fa-solid fa-spinner fa-spin" style="margin-right:6px"></i><span data-text></span><div data-more style="font-size:.9em;opacity:.75;display:none">大卡第一次打开会久一些，等这条提示消失再操作更稳。</div>';
    pill.addEventListener('click', () => finish(true));

    // "why" is kept only so a look at window.__stwebLoading.log can explain what a card was waiting for.
    const touch = why => {
        if (!run) return;
        run.last = Date.now();
        if (why !== 'request' && run.last - run.started > 1000) run.lateWork++;      // a stray request a second later is not "still starting"
        if (run.log.length < 300) run.log.push([run.last - run.started, why]);
    };
    function begin() {
        if (run) { run.last = Date.now(); return; }
        run = { started: Date.now(), last: Date.now(), requests: 0, elements: new Map(), shown: false, waitingSince: 0, lateWork: 0, log: [], timer: setInterval(check, 250) };
        stats.runs++; stats.active = true; stats.log = run.log;
    }
    function finish(silent) {
        if (!run) return;
        clearInterval(run.timer);
        const shown = run.shown;
        run = null; stats.active = false;
        if (!shown || silent) { pill.style.display = 'none'; return; }
        pill.querySelector('[data-icon]').className = 'fa-solid fa-check';
        pill.querySelector('[data-text]').textContent = '已就绪';
        pill.querySelector('[data-more]').style.display = 'none';
        setTimeout(() => { if (!run) pill.style.display = 'none'; }, 1200);
    }
    function check() {
        const now = Date.now();
        for (const [element, since] of run.elements) {
            let done = !element.isConnected || now - since > SLOW_ELEMENT;
            // A frame is often inserted empty and pointed at its content a moment later, so give it a moment, then ask it.
            if (!done && element.tagName === 'IFRAME' && now - since > 400) { try { done = element.contentDocument.readyState === 'complete'; } catch { /* another origin: its load event decides */ } }
            if (done) run.elements.delete(element);
        }
        const waiting = run.requests + run.elements.size;
        if (now - run.started > LIMIT || (!waiting && now - run.last > QUIET)) return finish(false);
        run.waitingSince = waiting ? run.waitingSince || now : 0;
        // An ordinary card is drawn within a blink, give or take a few short requests: say nothing for those.
        // Speak up when something has been loading for a while, or when the page keeps rebuilding the chat after the first second.
        const stuck = run.waitingSince && now - run.waitingSince > SHOW_AFTER, churning = run.lateWork >= 3;
        if (!run.shown && !stuck && !churning) return;
        if (!run.shown) { run.shown = true; stats.shown++; if (!pill.isConnected) document.body.append(pill); pill.querySelector('[data-icon]').className = 'fa-solid fa-spinner fa-spin'; pill.style.display = 'block'; }
        const seconds = Math.round((now - run.started) / 1000);
        pill.querySelector('[data-text]').textContent = `角色卡启动中…${waiting ? ` 还有 ${waiting} 项在加载` : ' 正在渲染'} · ${seconds} 秒`;
        pill.querySelector('[data-more]').style.display = seconds >= 15 ? 'block' : 'none';
    }

    // Requests: opening a chat is what starts a run; anything sent while it lasts keeps it going.
    const realFetch = window.fetch;
    window.fetch = function (input, init) {
        const url = typeof input === 'string' ? input : (input && input.url) || '';
        if (OPENING.test(url)) begin();
        const pending = realFetch.apply(this, arguments);
        if (run && !url.includes('stweb-data/')) {
            const mine = run; mine.requests++;
            const settle = () => { mine.requests--; if (run === mine) touch('request'); };
            pending.then(settle, settle);
        }
        return pending;
    };
    const realSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function () {
        if (run) {
            const mine = run; mine.requests++;
            this.addEventListener('loadend', () => { mine.requests--; if (run === mine) touch('request'); }, { once: true });
        }
        return realSend.apply(this, arguments);
    };

    // Frames, scripts and style sheets a card adds, and re-rendering of the chat itself.
    const listening = new WeakSet();
    function watchElement(element) {
        if (!run) return;
        run.elements.set(element, Date.now());                  // also restarts the wait when a frame is pointed somewhere new
        if (listening.has(element)) return;
        listening.add(element);
        const done = () => { if (run && run.elements.delete(element)) touch('loaded ' + element.tagName.toLowerCase()); };
        element.addEventListener('load', done);
        element.addEventListener('error', done);
    }
    new MutationObserver(records => {
        if (!run) return;
        for (const record of records) {
            if (pill.contains(record.target)) continue;
            if (record.type === 'attributes') { if (record.target.tagName === 'IFRAME') { touch('frame changed'); watchElement(record.target); } continue; }
            const inChat = record.target instanceof Element && !!record.target.closest('#chat');
            for (const node of record.addedNodes) {
                if (!(node instanceof Element)) continue;
                if (inChat) touch('chat');
                const loaders = node.matches('iframe, script[src], link[rel="stylesheet"]') ? [node] : node.querySelectorAll('iframe, script[src], link[rel="stylesheet"]');
                for (const element of loaders) { touch('added ' + element.tagName.toLowerCase()); watchElement(element); }
            }
        }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcdoc'] });

    // The page being too busy to respond counts as work too (Chromium only; harmless elsewhere).
    try { new PerformanceObserver(() => touch('busy')).observe({ entryTypes: ['longtask'] }); } catch { /* not supported */ }

    // Once a reply is being generated the card is clearly in use: stop watching. (Opening a chat also runs a
    // "dry run" to count tokens, which announces itself the same way; that one does not count.)
    (async () => {
        for (let i = 0; i < 600; i++) {
            const context = window.SillyTavern && window.SillyTavern.getContext && window.SillyTavern.getContext();
            if (context && context.eventSource && context.eventTypes) { context.eventSource.on(context.eventTypes.GENERATION_STARTED, (type, options, dryRun) => { if (!dryRun) finish(true); }); return; }
            await new Promise(resolve => setTimeout(resolve, 500));
        }
    })();
})();
