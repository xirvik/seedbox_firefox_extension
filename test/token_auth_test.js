// Runs the extension scripts in a node VM with stubbed browser APIs and checks
// the token handling: request headers, panel connect flow, server import.
// Usage: node test/token_auth_test.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const TOKEN = 'ab'.repeat(32);
const MESSAGES = JSON.parse(fs.readFileSync(path.join(ROOT, '_locales/en/messages.json'), 'utf8'));
const msg = (k) => (MESSAGES[k] ? MESSAGES[k].message : '');

function makeContext(opts) {
    opts = opts || {};
    const sent = [];
    const xhrs = [];
    const pageFetches = [];
    const extFetches = [];
    const cloned = [];
    const listeners = {};
    const dispatched = [];
    let stored = opts.options || { servers: [], enabled: true, timeout: 15, console: false };
    let reply = opts.reply || (() => ({ status: 200, body: '{}' }));

    const noop = { addListener() {}, removeListener() {}, hasListener: () => false };
    const chrome = {
        runtime: {
            lastError: null,
            onMessage: noop,
            sendMessage(m, cb) {
                sent.push(JSON.parse(JSON.stringify(m)));
                if(m.type === 'getoptions')
                    cb && cb(JSON.parse(JSON.stringify(stored)));
                else if(m.type === 'setoptions') {
                    stored = JSON.parse(JSON.stringify(m.options));
                    cb && cb(stored);
                }
            },
            getURL: (p) => 'moz-extension://test/' + p
        },
        i18n: { getMessage: msg },
        storage: { sync: { get: (k, cb) => cb({ options: stored }), set: (o, cb) => { stored = o.options; cb && cb(); } } },
        contextMenus: { removeAll() {}, create: () => 1 },
        browserAction: { enable() {}, disable() {} },
        notifications: { onClicked: noop, create() {}, clear() {} },
        webRequest: { onBeforeSendHeaders: noop, onHeadersReceived: noop },
        tabs: { query() {}, sendMessage() {}, get() {} }
    };

    class XMLHttpRequest {
        constructor() { this.headers = {}; this.readyState = 0; xhrs.push(this); }
        open(method, url, async, user, pass) { this.args = { method, url, async, user, pass, argc: arguments.length }; }
        setRequestHeader(k, v) { this.headers[k] = v; }
        overrideMimeType() {}
        send(data) {
            this.data = data;
            const r = reply(this.args.url);
            setTimeout(() => {
                this.readyState = 4;
                this.status = r.status;
                this.response = r.body;
                this.responseText = r.body;
                this.onreadystatechange && this.onreadystatechange();
            }, 0);
        }
        getResponseHeader() { return null; }
    }

    const response = (r) => ({ status: r.status, ok: r.status >= 200 && r.status < 300, text: () => Promise.resolve(r.body) });

    class PageCustomEvent { constructor(type) { this.type = type; this.page = true; } }

    const ctx = {
        console, URL, FormData, Blob, Promise, JSON, setTimeout, clearTimeout, btoa, atob, unescape, encodeURIComponent,
        chrome, browser: { runtime: { openOptionsPage() {}, getURL: chrome.runtime.getURL }, browserAction: { onClicked: noop } },
        XMLHttpRequest,
        localStorage: { getItem: () => null },
        navigator: opts.navigator || { userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0', platform: 'Linux x86_64' },
        location: opts.location || { protocol: 'https:', hostname: 'box1.xirvik.com', origin: 'https://box1.xirvik.com' },
        CustomEvent: class CustomEvent { constructor(type) { this.type = type; } },
        fetch(url, init) { extFetches.push({ url, init }); return Promise.resolve(response(reply(url))); },
        content: { fetch(url, init) { pageFetches.push({ url, init }); return Promise.resolve(response(reply(url))); } },
        cloneInto(obj, target) { cloned.push(target); return JSON.parse(JSON.stringify(obj)); }
    };
    ctx.window = {
        wrappedJSObject: { CustomEvent: PageCustomEvent },
        addEventListener(type, fn, capture) { (listeners[type] = listeners[type] || []).push({ fn, capture }); },
        dispatchEvent(ev) { dispatched.push(ev); return true; }
    };
    vm.createContext(ctx);

    return {
        ctx, sent, xhrs, pageFetches, extFetches, cloned, listeners, dispatched,
        get stored() { return stored; },
        load: (file) => vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), ctx, { filename: file }),
        my: () => ctx.net.xirvik.seedbox
    };
}

const tick = () => new Promise((r) => setTimeout(r, 20));
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

const clickEvent = (target) => ({
    button: 0, which: 1, target, prevented: false, stopped: false,
    preventDefault() { this.prevented = true; },
    stopImmediatePropagation() { this.stopped = true; }
});
const anchor = (href, attr) => ({ tagName: 'A', href, matches: (sel) => attr && sel === 'a[data-xirvik-extension-connect]' });

function contentScripts(opts) {
    const t = makeContext(opts);
    ['config.js', 'content.js', 'util.js'].forEach(t.load);
    t.my().extension.options = { servers: [], enabled: true, console: false, timeout: 15 };
    return t;
}

function background(server) {
    const t = makeContext({ options: { servers: [server], enabled: true, timeout: 15, console: false } });
    ['config.js', 'util.js', 'background.js'].forEach(t.load);
    return t;
}

const tokenServer = { url: 'https://box1.xirvik.com/rtorrent/', client: 'rutorrent', descr: 'x', user: '', pass: '', token: TOKEN };

// ---- my.ajax --------------------------------------------------------------

test('ajax with token: header, no credentials, no Basic, no cookies', () => {
    const t = contentScripts();
    const headers = { Authorization: 'x' };
    t.my().ajax({ url: 'https://box1.xirvik.com/rtorrent/php/addtorrent.php', method: 'POST', token: TOKEN, user: 'u', pass: 'p', headers });
    const x = t.xhrs[0];
    assert.strictEqual(x.headers['X-Xirvik-Extension-Auth'], TOKEN);
    assert.ok(!('Authorization' in x.headers));
    assert.strictEqual(x.args.user, undefined);
    assert.strictEqual(x.args.pass, undefined);
    assert.strictEqual(x.withCredentials, false);
    assert.deepStrictEqual(headers, { Authorization: 'x' }, 'caller headers not mutated');
});

test('ajax with user/pass keeps XHR Basic credentials and cookies', () => {
    const t = contentScripts();
    t.my().ajax({ url: 'https://box1.xirvik.com/rtorrent/', user: 'u', pass: 'p' });
    const x = t.xhrs[0];
    assert.strictEqual(x.args.user, 'u');
    assert.strictEqual(x.args.pass, 'p');
    assert.strictEqual(x.withCredentials, true);
    assert.ok(!('X-Xirvik-Extension-Auth' in x.headers));
});

// ---- background callers ---------------------------------------------------

test('ruTorrent upload passes the token to addtorrent.php', () => {
    const t = background(tokenServer);
    t.my().extension.ruTorrentUpload(tokenServer, { magnet: true, data: 'magnet:?xt=urn:btih:0', directory: '', label: '' });
    const x = t.xhrs.find((r) => r.args.url.endsWith('php/addtorrent.php'));
    assert.ok(x);
    assert.strictEqual(x.headers['X-Xirvik-Extension-Auth'], TOKEN);
    assert.strictEqual(x.withCredentials, false);
});

test('_getdir request passes the token', () => {
    const t = background(tokenServer);
    const s = Object.assign({}, tokenServer, { dir_type: 'Permanent', dir: 'x', label_type: '' });
    t.my().extension.retrieveOptions(s, { magnet: true, data: 'magnet:?xt=urn:btih:0' }, () => {});
    const x = t.xhrs.find((r) => r.args.url.includes('plugins/_getdir/info.php'));
    assert.ok(x);
    assert.strictEqual(x.headers['X-Xirvik-Extension-Auth'], TOKEN);
});

test('background ajax message (dir browser) keeps the token', () => {
    const t = background(tokenServer);
    t.my().extension.requestHandler({ type: 'ajax', options: { url: 'https://box1.xirvik.com/rtorrent/plugins/_getdir/info.php?mode=dirlist', token: TOKEN } }, { tab: { id: 1 } }, () => {});
    assert.strictEqual(t.xhrs[0].headers['X-Xirvik-Extension-Auth'], TOKEN);
});

test('ajax treats any 2xx as success and other statuses as errors', async () => {
    const statuses = { '/s200': 200, '/s202': 202, '/s204': 204, '/s301': 301, '/s401': 401 };
    const t = makeContext({ reply: (url) => ({ status: statuses[new URL(url).pathname], body: '' }) });
    ['config.js', 'util.js'].forEach(t.load);
    const ok = [];
    const failed = [];
    Object.keys(statuses).forEach((p) => t.my().ajax({
        url: 'https://box1.xirvik.com' + p, method: 'POST',
        success: () => ok.push(statuses[p]), error: (s) => failed.push(s)
    }));
    await tick();
    assert.deepStrictEqual(ok.sort(), [200, 202, 204]);
    assert.deepStrictEqual(failed.sort(), [301, 401]);
});

test('qBittorrent 5.2: 204 login, then 202 add reports success', async () => {
    const server = { url: 'https://box1.xirvik.com/qbittorrent/', client: 'qbittorrent', descr: 'x', user: 'u', pass: 'p' };
    const t = makeContext({
        options: { servers: [server], enabled: true, timeout: 15, console: false, messageuc: true, messageuf: true },
        reply: (url) => url.includes('auth/login') ? { status: 204, body: '' }
            : { status: 202, body: '{"success_count":0,"failure_count":0,"pending_count":1,"added_torrent_ids":[]}' }
    });
    ['config.js', 'util.js', 'background.js'].forEach(t.load);
    const notes = [];
    t.my().notify = (type, text) => notes.push([type, text]);
    t.my().standardErrorHandling = (status) => notes.push(['error', status]);
    t.my().extension.qBittorrentUpload(server, { magnet: true, data: 'magnet:?xt=urn:btih:0' });
    await tick();
    assert.ok(t.xhrs.some((x) => x.args.url.endsWith('api/v2/torrents/add')), 'add request sent after 204 login');
    assert.deepStrictEqual(notes, [['info', 'torrent_uploaded']]);
});

test('deluge upload never sends the token', () => {
    const t = background(tokenServer);
    const s = Object.assign({}, tokenServer, { client: 'deluge', url: 'https://box1.xirvik.com/deluge/', user: 'u', pass: 'p' });
    t.my().extension.delugeUpload(s, { magnet: true, data: 'magnet:?xt=urn:btih:0' });
    assert.ok(t.xhrs.length > 0);
    t.xhrs.forEach((x) => assert.ok(!('X-Xirvik-Extension-Auth' in x.headers)));
});

// ---- import ---------------------------------------------------------------

test('mergeServers replaces by url, keeps preferences, empties user/pass', () => {
    const c = contentScripts().my().connect;
    const existing = [
        { url: 'https://box1.xirvik.com/rtorrent', client: 'rutorrent', user: 'u', pass: 'p', descr: 'old', dir_type: 'Permanent', dir: 'movies' },
        { url: 'https://other.example.com/rutorrent/', client: 'rutorrent', user: 'a', pass: 'b', descr: 'keep' }
    ];
    const r = c.mergeServers(existing, {
        id: 'abc123', label: 'Firefox on Linux', token: TOKEN,
        servers: [
            { client: 'rutorrent', url: 'https://box1.xirvik.com/rtorrent/', descr: 'Xirvik box1' },
            { client: 'rutorrent', url: 'https://box2.xirvik.com/rtorrent/', descr: 'Xirvik box2' },
            { client: 'rutorrent', url: 'https://evil.example.com/rtorrent/', descr: 'nope' },
            { client: 'deluge', url: 'https://box1.xirvik.com/deluge/', descr: 'deluge' }
        ]
    });
    assert.strictEqual(r.count, 2);
    assert.strictEqual(r.servers.length, 3);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(r.servers[0])),
        { url: 'https://box1.xirvik.com/rtorrent/', client: 'rutorrent', user: '', pass: '', descr: 'Xirvik box1', dir_type: 'Permanent', dir: 'movies', token: TOKEN, token_id: 'abc123', token_label: 'Firefox on Linux' });
    assert.strictEqual(r.servers[1].descr, 'keep');
    assert.strictEqual(r.servers[2].url, 'https://box2.xirvik.com/rtorrent/');
    assert.strictEqual(c.mergeServers([], { token: 'short', servers: [{ client: 'rutorrent', url: 'https://box1.xirvik.com/rtorrent/' }] }), null);
});

test('browserLabel', () => {
    const c = contentScripts().my().connect;
    assert.strictEqual(c.browserLabel({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0' }), 'Firefox on Linux');
    assert.strictEqual(c.browserLabel({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0' }), 'Firefox on Windows');
    assert.strictEqual(c.browserLabel({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.1; rv:133.0) Gecko/20100101 Firefox/133.0' }), 'Firefox on macOS');
});

// ---- connect click flow -----------------------------------------------------

const mintReply = (status, body) => (url) => url.endsWith('/dashboard/api/extension/tokens') ? { status, body } : { status: 404, body: '' };

test('Connect click mints through content.fetch and imports the server', async () => {
    const t = contentScripts({ reply: mintReply(201, JSON.stringify({ id: 'abc123', label: 'Firefox on Linux', token: TOKEN, created: 'x', servers: [{ client: 'rutorrent', url: 'https://box1.xirvik.com/rtorrent/', descr: 'Xirvik box1' }] })) });
    const l = t.listeners.click;
    assert.ok(l && l.length === 1 && l[0].capture === true);
    const ev = clickEvent(anchor('https://box1.xirvik.com/dashboard/#/addons/connect', true));
    l[0].fn(ev);
    assert.ok(ev.prevented && ev.stopped);
    await tick();
    assert.strictEqual(t.extFetches.length, 0, 'extension-principal fetch not used');
    const f = t.pageFetches[0];
    assert.strictEqual(f.url, 'https://box1.xirvik.com/dashboard/api/extension/tokens');
    assert.strictEqual(f.init.method, 'POST');
    assert.strictEqual(f.init.credentials, 'same-origin');
    assert.deepStrictEqual(JSON.parse(f.init.body), { label: 'Firefox on Linux' });
    assert.strictEqual(t.cloned[0], t.ctx.content, 'init cloned into the page');
    assert.strictEqual(t.stored.servers[0].token, TOKEN);
    assert.strictEqual(t.stored.servers[0].user, '');
    assert.strictEqual(t.dispatched.length, 1);
    assert.strictEqual(t.dispatched[0].type, 'xirvik-extension-connected');
    assert.ok(t.dispatched[0].page, 'event built with the page constructor');
    assert.strictEqual(t.sent.find((m) => m.type === 'notification').text, msg('autoconfiguration_succeeded') + '1');
});

test('other links are not intercepted', () => {
    const t = contentScripts();
    const ev = clickEvent(anchor('https://box1.xirvik.com/dashboard/#/addons', false));
    t.listeners.click[0].fn(ev);
    assert.ok(!ev.prevented && !ev.stopped);
});

for(const [status, body, key] of [
    [401, '{}', msg('extension_connect_login')],
    [403, '{"error":"expired"}', msg('extension_connect_expired')],
    [409, '{}', msg('extension_connect_too_many')]
]) {
    test('mint ' + status + ' notifies and stores nothing', async () => {
        const t = contentScripts({ reply: mintReply(status, body) });
        t.listeners.click[0].fn(clickEvent(anchor('https://box1.xirvik.com/dashboard/#/addons/connect', true)));
        await tick();
        assert.ok(key.length > 20);
        assert.ok(!t.sent.some((m) => m.type === 'setoptions'));
        assert.strictEqual(t.dispatched.length, 0);
        assert.strictEqual(t.sent.find((m) => m.type === 'notification').text, key);
    });
}

test('no click listener outside https *.xirvik.com', () => {
    const t = contentScripts({ location: { protocol: 'http:', hostname: 'box1.xirvik.com', origin: 'http://box1.xirvik.com' } });
    assert.ok(!t.listeners.click);
});

(async () => {
    let failed = 0;
    for(const { name, fn } of tests) {
        try {
            await fn();
            console.log('ok   ' + name);
        } catch(e) {
            failed++;
            console.log('FAIL ' + name + '\n     ' + (e && e.stack || e));
        }
    }
    console.log(failed ? failed + ' failed' : 'all ' + tests.length + ' passed');
    process.exit(failed ? 1 : 0);
})();
