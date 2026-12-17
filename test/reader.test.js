const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('../src/backend/reader');

const CH = '200000000000000001';
const sf = n => String(900000000000000000n + BigInt(n));
const userId = n => String(100000000000000000n + BigInt(n));
const user = (n, extra = {}) => ({ id: userId(n), username: `u${n}`, ...extra });
const at = minutes => new Date(Date.UTC(2026, 0, 1, 10, 0) + minutes * 60_000).toISOString();
const msg = (n, extra = {}) => ({ id: sf(n), channel_id: CH, author: user(1), type: 0, content: `c${n}`, timestamp: at(n * 10), ...extra });
const lines = messages => messages.map(m => `${JSON.stringify(m)}\n`).join('');
const KEY = 'k'.repeat(48);

// a root with chats/ built by `build(chats, root)`, and the reader listening on it
const startReader = async (t, build = () => {}) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-'));
    const chats = path.join(root, 'chats');
    fs.mkdirSync(chats);
    const links = [];
    const link = (target, at) => {
        try {
            fs.symlinkSync(target, at, 'junction');
            links.push(at);
            return true;
        } catch {
            return false; // can't make links here
        }
    };
    // links first, so removing the root never walks into what they point at
    t.after(() => {
        for (const at of links) fs.unlinkSync(at);
        fs.rmSync(root, { recursive: true, force: true });
    });
    const save = (name, messages, { files = {}, meta } = {}) => {
        const folder = path.join(chats, name);
        fs.mkdirSync(path.join(folder, 'files'), { recursive: true });
        fs.writeFileSync(path.join(folder, 'messages.jsonl'), typeof messages === 'string' ? messages : lines(messages));
        if (meta) fs.writeFileSync(path.join(folder, 'meta.json'), JSON.stringify(meta));
        for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(folder, 'files', file), content);
        return folder;
    };
    const made = await build({ chats, root, save, link });

    const logs = [];
    const { server, key } = createServer({ root, key: KEY, log: line => logs.push(line) });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const port = server.address().port;
    const realRoot = fs.realpathSync.native(root);

    const request = (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const body = Buffer.concat(chunks).toString('utf8');
                // no answer ever says where the saves are on disk
                for (const dir of [root, realRoot, root.replace(/\\/g, '\\\\'), realRoot.replace(/\\/g, '\\\\')]) assert.ok(!body.includes(dir), `${path} leaks a path: ${body.slice(0, 200)}`);
                resolve({ status: res.statusCode, headers: res.headers, body });
            });
        });
        req.on('error', reject);
        req.end();
    });
    const api = async (route, params = {}) => {
        const res = await request(`${route}?${new URLSearchParams(params)}`, { headers: { 'x-key': key } });
        return { ...res, json: res.headers['content-type'] === 'application/json' ? JSON.parse(res.body) : undefined };
    };

    return { root, chats, port, key, logs, request, api, made };
};

const ids = page => page.messages.map(m => m.id);

// what a message's html may contain: tags with quoted attributes only, no handlers or styles, links only to safe places
const SAFE_URL = /^(\/files\/[^"?/]+\/\d+\.[a-z0-9]+\?key=k{48}|#m\d+|https?:\/\/[^"\s]+)$/i;
const checkHtml = html => {
    assert.ok(!/<script/i.test(html) && !/<style/i.test(html) && !/<link/i.test(html), html.slice(0, 200));
    assert.ok(!html.includes('‮'), 'no bidi override');
    for (const tag of html.match(/<[a-z][^>]*>/gi) ?? []) {
        const bare = tag.replace(/"[^"]*"/g, '""');
        assert.match(bare, /^<[a-z0-9]+(\s[a-z-]+(="")?)*>$/i, `only quoted attributes: ${tag}`);
        assert.ok(!/\son\w+=/i.test(bare) && !/\sstyle=/i.test(bare), tag);
        for (const [, value] of tag.matchAll(/\s(?:src|href)="([^"]*)"/g)) assert.match(value, SAFE_URL, tag);
    }
};

// ---- security

test('reader: Host must be 127.0.0.1:<port>, only GET, and the key guards /api and /files but not the page and its assets', async t => {
    const { request, port } = await startReader(t, ({ save }) => save('a', [msg(1, { attachments: [{ id: sf(50), filename: 'p.png' }] })], { files: { [`${sf(50)}.png`]: 'png' } }));
    const guarded = ['/api/chats', '/api/messages?chat=a', '/api/search?q=c', `/files/a/${sf(50)}.png`];
    const open = ['/', '/assets/styles/reader.css', '/assets/styles/chat.css', '/assets/scripts/reader.client.js'];

    for (const host of ['localhost', `localhost:${port}`, `evil.example:${port}`, '127.0.0.1', `127.0.0.1:${port + 1}`]) {
        for (const route of [...open, ...guarded]) {
            assert.strictEqual((await request(route, { headers: { host, 'x-key': KEY } })).status, 403, `${host} ${route}`);
        }
        assert.strictEqual((await request('/api/chats', { method: 'POST', headers: { host, 'x-key': KEY } })).status, 403, 'host is checked before the method');
    }

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
        for (const route of ['/', '/api/chats', `/files/a/${sf(50)}.png`]) {
            const res = await request(route, { method, headers: { 'x-key': KEY } });
            assert.strictEqual(res.status, 405, `${method} ${route}`);
            assert.strictEqual(res.headers.allow, 'GET');
        }
    }

    for (const route of guarded) {
        const join = route.includes('?') ? '&' : '?';
        assert.strictEqual((await request(route)).status, 403, `${route} without a key`);
        assert.strictEqual((await request(`${route}${join}key=${'x'.repeat(48)}`)).status, 403, `${route} wrong key`);
        assert.strictEqual((await request(route, { headers: { 'x-key': KEY.slice(1) } })).status, 403, `${route} short key`);
        assert.strictEqual((await request(route, { headers: { 'x-key': 'é'.repeat(48) } })).status, 403, `${route} multibyte key`);
        assert.strictEqual((await request(route, { headers: { 'x-key': KEY } })).status, 200, `${route} key in a header`);
        assert.strictEqual((await request(`${route}${join}key=${KEY}`)).status, 200, `${route} key in the URL`);
    }

    for (const route of open) assert.strictEqual((await request(route)).status, 200, route);
    assert.strictEqual((await request(`/?key=${KEY}`)).status, 200);
    for (const route of ['/reader.html', '/assets/scripts/ui.client.js', '/src/backend/reader.js', '/package.json', '/assets/styles/../../backend/reader.js']) {
        const res = await request(route);
        assert.notStrictEqual(res.status, 200, route);
        assert.ok(!res.body.includes('createServer'), route);
    }
});

test('reader: an unknown /api path still needs the key', async t => {
    const { request } = await startReader(t);
    assert.strictEqual((await request('/api/nope')).status, 403);
});

test('reader: the page has a strict CSP, and nothing inline that it would block', async t => {
    const { request } = await startReader(t);
    const res = await request('/');
    const csp = res.headers['content-security-policy'];

    assert.match(res.headers['content-type'], /^text\/html/);
    assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
    for (const part of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) assert.ok(csp.includes(part), part);
    assert.ok(!/unsafe|\*|https?:/.test(csp), csp);

    assert.ok(!/<script(?![^>]*\ssrc=)/i.test(res.body), 'no inline script');
    assert.ok(!/<style|\sstyle=|\son\w+=/i.test(res.body), 'no inline style or handler');
    for (const [, src] of res.body.matchAll(/\s(?:src|href)="([^"]*)"/g)) {
        if (src.startsWith('/')) assert.strictEqual((await request(src)).status, 200, src);
    }
});

test('reader: only finished saves are listed or opened: no .tmp (any case), no folder without messages.jsonl, no junction out of chats/', async t => {
    let linked = false;
    const { api, request } = await startReader(t, ({ chats, root, save, link }) => {
        const files = { [`${sf(50)}.png`]: 'png' };
        save('good', [msg(1, { content: 'needle' })], { files, meta: { name: 'Good', channelId: CH, exported: '2026-01-02T00:00:00.000Z' } });
        save('x.tmp', [msg(2, { content: 'needle' })], { files });
        save('y.TMP', [msg(3, { content: 'needle' })], { files });
        fs.mkdirSync(path.join(chats, 'empty'));
        fs.writeFileSync(path.join(chats, 'notes.txt'), 'x');
        const outside = path.join(root, 'elsewhere');
        fs.mkdirSync(path.join(outside, 'files'), { recursive: true });
        fs.writeFileSync(path.join(outside, 'messages.jsonl'), lines([msg(4, { content: 'needle' })]));
        fs.writeFileSync(path.join(outside, 'files', `${sf(50)}.png`), 'secret');
        linked = link(outside, path.join(chats, 'link'));
        // a link to an unfinished save, named like a finished one
        link(path.join(chats, 'x.tmp'), path.join(chats, 'tmplink'));
    });

    const list = await api('/api/chats');
    assert.strictEqual(list.status, 200);
    assert.deepStrictEqual(list.json.map(chat => chat.id), ['good']);
    assert.deepStrictEqual(list.json[0], { id: 'good', name: 'Good', channelId: CH, exported: '2026-01-02T00:00:00.000Z', count: null }, 'no chat.txt: the list never indexes');

    for (const chat of ['x.tmp', 'y.TMP', 'empty', 'notes.txt', 'nope', '', '.', '..', '../chats/good', 'link', 'tmplink']) {
        assert.strictEqual((await api('/api/messages', { chat })).status, 404, `messages ${chat}`);
        assert.strictEqual((await api('/api/search', { q: 'needle', chat })).status, 404, `search ${chat}`);
        const file = await request(`/files/${encodeURIComponent(chat)}/${sf(50)}.png?key=${KEY}`);
        assert.ok(file.status === 404 || file.status === 400, `files ${chat}: ${file.status}`);
        assert.ok(!file.body.includes('secret') && file.body !== 'png');
    }
    assert.strictEqual((await api('/api/messages')).status, 404, 'no chat at all');

    const all = await api('/api/search', { q: 'needle' });
    assert.deepStrictEqual(all.json.results.map(r => r.chat), ['good'], 'search never reaches unfinished or linked saves');
    if (!linked) t.diagnostic('could not create a junction; link cases ran without one');
});

test('reader: /files serves only saved files of a save, with the right type; everything else is a sandboxed download', async t => {
    let linked = false;
    const files = {
        [`${sf(1)}.png`]: 'png', [`${sf(2)}.PNG`]: 'PNG', [`${sf(3)}.mp4`]: 'mp4', [`${sf(4)}.mp3`]: 'mp3', [`${sf(5)}.jpeg`]: 'jpeg',
        [`${sf(6)}.svg`]: '<svg onload=alert(1)>', [`${sf(7)}.html`]: '<script>alert(1)</script>', [`${sf(8)}.bin`]: 'bin', [sf(9)]: 'noext',
        'notes.txt': 'not a saved name',
    };
    const { request, chats } = await startReader(t, ({ save, root, link }) => {
        const folder = save('a', [msg(1)], { files });
        fs.mkdirSync(path.join(folder, 'files', `${sf(10)}.png`)); // a folder with a file's name
        // a save whose files/ is a junction out of it
        const outside = path.join(root, 'outside-files');
        fs.mkdirSync(outside);
        fs.writeFileSync(path.join(outside, `${sf(1)}.png`), 'secret');
        const other = save('b', [msg(1)]);
        fs.rmSync(path.join(other, 'files'), { recursive: true });
        linked = link(outside, path.join(other, 'files'));
    });
    const get = route => request(`${route}?key=${KEY}`);

    for (const [name, type] of [[`${sf(1)}.png`, 'image/png'], [`${sf(2)}.PNG`, 'image/png'], [`${sf(3)}.mp4`, 'video/mp4'], [`${sf(4)}.mp3`, 'audio/mpeg'], [`${sf(5)}.jpeg`, 'image/jpeg']]) {
        const res = await get(`/files/a/${name}`);
        assert.strictEqual(res.status, 200, name);
        assert.strictEqual(res.headers['content-type'], type, name);
        assert.strictEqual(res.headers['content-disposition'], undefined, name);
        assert.strictEqual(res.body, files[name]);
        assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
        assert.match(res.headers['content-security-policy'], /sandbox/);
    }
    for (const name of [`${sf(6)}.svg`, `${sf(7)}.html`, `${sf(8)}.bin`, sf(9)]) {
        const res = await get(`/files/a/${name}`);
        assert.strictEqual(res.status, 200, name);
        assert.strictEqual(res.headers['content-type'], 'application/octet-stream', name);
        assert.match(res.headers['content-disposition'], /^attachment/, name);
        assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
        assert.match(res.headers['content-security-policy'], /sandbox/);
    }

    // names that aren't saved files, and every way out of files/
    for (const route of [
        '/files/a/notes.txt', `/files/a/${sf(10)}.png`, `/files/a/${sf(11)}.png`, '/files/a/abc.png', '/files/a/messages.jsonl', '/files/a/',
        '/files/a/..%2fmessages.jsonl', '/files/a/..%2F..%2Fchats%2Fa%2Fmessages.jsonl', `/files/a/${sf(1)}.png%00.txt`, `/files/a/files/${sf(1)}.png`,
        `/files/..%2F..%2Fx/${sf(1)}.png`, `/files/..%2Fchats%2Fa/${sf(1)}.png`, `/files/./${sf(1)}.png`, '/files/a/../../package.json', '/files/a/..\\..\\package.json',
        `/files/%2e%2e/${sf(1)}.png`, `/files/a%5C..%5Ca/${sf(1)}.png`, `/files/${encodeURIComponent(chats)}/${sf(1)}.png`, `/files/b/${sf(1)}.png`,
    ]) {
        const res = await get(route);
        assert.ok(res.status >= 400, `${route}: ${res.status}`);
        assert.ok(!res.body.includes('secret') && !res.body.includes('"id"') && !res.body.includes('"name"'), route);
    }
    assert.strictEqual((await get(`/files/%E0%A4%A/${sf(1)}.png`)).status, 400, 'a broken escape');
    if (!linked) t.diagnostic('could not create a junction; the files/ link case ran without one');
});

test('reader: hostile messages stay escaped in html, chat names never reach it, and file links work from any folder name', async t => {
    const evil = ['<img src=x onerror=alert(1)>', '"><svg/onload=alert(1)>', '</style><script>alert(1)</script>', '[x](javascript:alert(1))', 'javascript:alert(1)', '‮gnp.exe', '<@../x>', `<@${userId(2)}>`, `${'**'.repeat(500)}x`];
    const nasty = user(2, { username: '</style><script>', global_name: '<img src=x onerror=alert(1)>‮' });
    const messages = evil.map((content, i) => msg(i + 1, {
        content,
        author: i % 2 ? nasty : user(1, { global_name: evil[i].slice(0, 50) }),
        attachments: [
            { id: sf(500 + i), filename: '"><svg/onload=alert(1)> x onerror=alert(1).png', width: '1" onload="x', height: 5 },
            { id: '../../x', filename: '<script>.png' },
        ],
        ...(i % 3 === 0 && { type: 19, message_reference: { message_id: i ? sf(i) : '../x" onclick="x' }, referenced_message: { author: nasty, content: evil[i] } }),
    }));
    const folderName = "a & b's #%+ é";
    const chatName = 'SECRET-CHAT-NAME <b>';
    const { api, request } = await startReader(t, ({ save }) => save(folderName, messages, {
        files: Object.fromEntries(evil.map((_, i) => [`${sf(500 + i)}.png`, `img${i}`])),
        meta: { name: chatName, channelId: '"><script>', exported: '<b>' },
    }));

    const page = await api('/api/messages', { chat: folderName, limit: '500' });
    assert.strictEqual(page.status, 200);
    assert.strictEqual(page.json.total, evil.length);
    for (const m of page.json.messages) {
        checkHtml(m.html);
        assert.ok(!m.html.includes('SECRET-CHAT-NAME') && !m.html.includes(folderName), 'no chat name or folder name in html');
    }
    assert.ok(page.json.messages[0].html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'shown as text');

    // the picture's URL, as the page would load it
    const src = page.json.messages[0].html.match(/<img src="([^"]+)"/)[1].replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    const file = await request(src);
    assert.strictEqual(file.status, 200, src);
    assert.strictEqual(file.headers['content-type'], 'image/png');
    assert.strictEqual(file.body, 'img0');

    const list = await api('/api/chats');
    assert.strictEqual(list.json[0].name, chatName, 'plain JSON text; the page sets it as text');
});

// ---- paging

test('reader: pages are oldest first, newest page by default, and before/around join without gaps or repeats', async t => {
    // out of order, one message saved twice
    const order = [5, 3, 1, 7, 2, 6, 4, 3];
    const { api } = await startReader(t, ({ save }) => save('a', order.map(n => msg(n, { timestamp: at(n) }))));
    const all = [1, 2, 3, 4, 5, 6, 7].map(sf);

    const whole = await api('/api/messages', { chat: 'a', limit: '500' });
    assert.deepStrictEqual(ids(whole.json), all, 'the repeat shows once');
    assert.strictEqual(whole.json.total, 7);
    assert.deepStrictEqual(whole.json.messages.map(m => m.position), [0, 1, 2, 3, 4, 5, 6]);
    assert.ok(whole.json.messages.every(m => m.time === at(Number(BigInt(m.id) - 900000000000000000n))));

    const newest = await api('/api/messages', { chat: 'a', limit: '3' });
    assert.deepStrictEqual({ total: newest.json.total, start: newest.json.start, ids: ids(newest.json) }, { total: 7, start: 4, ids: all.slice(4) });
    assert.deepStrictEqual(ids((await api('/api/messages', { chat: 'a' })).json), all, 'default limit covers a short chat');

    // scrolling up: each page ends where the next starts; html is the same as in one big page (grouping across the edge)
    const walked = [];
    for (let page = newest.json; ; page = (await api('/api/messages', { chat: 'a', limit: '3', before: String(page.start) })).json) {
        walked.unshift(...page.messages);
        if (page.start === 0) break;
    }
    assert.deepStrictEqual(walked.map(m => m.id), all);
    assert.deepStrictEqual(walked, whole.json.messages);
    assert.ok(whole.json.messages[1].html.startsWith('<article class="msg cont"'), 'grouping test is meaningful');

    const around = async (id, limit) => (await api('/api/messages', { chat: 'a', around: id, limit: String(limit) })).json;
    assert.deepStrictEqual(ids(await around(sf(1), 3)), all.slice(0, 3), 'near the start');
    assert.deepStrictEqual(ids(await around(sf(7), 3)), all.slice(4), 'near the end');
    assert.deepStrictEqual({ ...(await around(sf(4), 3)), messages: undefined }, { total: 7, start: 2, messages: undefined }, 'centered');
    assert.deepStrictEqual(ids(await around(sf(4), 3)), all.slice(2, 5));
    assert.deepStrictEqual(ids(await around(sf(4), 50)), all, 'a limit over the total');
    assert.deepStrictEqual(ids(await around(sf(3), 1)), [sf(3)]);

    assert.deepStrictEqual((await api('/api/messages', { chat: 'a', before: '0' })).json.messages, []);
    assert.deepStrictEqual(ids((await api('/api/messages', { chat: 'a', before: '99', limit: '2' })).json), all.slice(5), 'before past the end');
    assert.strictEqual((await api('/api/messages', { chat: 'a', limit: '500' })).status, 200);

    for (const params of [{ limit: '501' }, { limit: '-1' }, { limit: 'x' }, { limit: '1.5' }, { limit: '' }, { before: 'x' }, { before: '-1' }, { before: '1e3' },
        { around: 'abc' }, { around: '123' }, { around: '' }, { around: sf(1), before: '2' }]) {
        const res = await api('/api/messages', { chat: 'a', ...params });
        assert.strictEqual(res.status, 400, JSON.stringify(params));
        assert.ok(res.json.error, JSON.stringify(params));
    }
    for (const id of [sf(99), '99999999999999999999']) assert.strictEqual((await api('/api/messages', { chat: 'a', around: id })).status, 404, id);
});

test('reader: an empty save pages and searches to nothing', async t => {
    // the list's count comes from chat.txt's header, written after messages.jsonl
    const { api } = await startReader(t, ({ save }) => fs.writeFileSync(path.join(save('a', ''), 'chat.txt'), 'a\nChannel: x\nExported: y\nMessages: 0\n\n'));
    assert.deepStrictEqual((await api('/api/messages', { chat: 'a' })).json, { total: 0, start: 0, messages: [] });
    assert.deepStrictEqual((await api('/api/search', { q: 'x', chat: 'a' })).json, { results: [] });
    assert.strictEqual((await api('/api/chats')).json[0].count, 0);
});

test('reader: a cut-off save gives a generic 500 (details to the log only), is listed without a count, and works once fixed', async t => {
    const { api, logs, made: folder } = await startReader(t, ({ save }) => {
        save('good', [msg(1, { content: 'needle' })]);
        return save('cut', `${lines([msg(2, { content: 'needle' })])}{"id":"9000`);
    });

    const res = await api('/api/messages', { chat: 'cut' });
    assert.strictEqual(res.status, 500);
    assert.match(res.json.error, /see the console/);
    assert.ok(!res.json.error.includes('line'), 'no details in the answer');
    assert.ok(logs.length >= 1, 'the details go to the console');

    const cut = (await api('/api/chats')).json.find(chat => chat.id === 'cut');
    assert.strictEqual(cut.count, null);
    assert.deepStrictEqual((await api('/api/search', { q: 'needle' })).json.results.map(r => r.chat), ['good'], 'search skips it');

    fs.writeFileSync(path.join(folder, 'messages.jsonl'), lines([msg(2), msg(3)]));
    const fixed = await api('/api/messages', { chat: 'cut' });
    assert.strictEqual(fixed.status, 200);
    assert.deepStrictEqual(ids(fixed.json), [sf(2), sf(3)]);
});

test('reader: the index follows messages.jsonl: appended and rewritten messages show on the next request', async t => {
    const { api, made: folder } = await startReader(t, ({ save }) => save('a', [msg(1), msg(2), msg(3)]));
    const file = path.join(folder, 'messages.jsonl');

    assert.strictEqual((await api('/api/messages', { chat: 'a' })).json.total, 3);
    fs.appendFileSync(file, lines([msg(4, { content: 'fresh' })]));
    const after = await api('/api/messages', { chat: 'a' });
    assert.strictEqual(after.json.total, 4);
    assert.strictEqual(after.json.messages.at(-1).id, sf(4));
    assert.deepStrictEqual((await api('/api/search', { q: 'fresh' })).json.results.map(r => r.id), [sf(4)]);
    assert.strictEqual((await api('/api/chats')).json[0].count, null, 'no chat.txt: the list never indexes');

    // rewritten to the same size: the stamp's time still changes
    fs.writeFileSync(file, lines([msg(1), msg(2), msg(3), msg(4, { content: 'fresk' })]));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 60_000));
    assert.deepStrictEqual((await api('/api/search', { q: 'fresk' })).json.results.map(r => r.id), [sf(4)]);
    assert.ok((await api('/api/messages', { chat: 'a' })).json.messages.at(-1).html.includes('fresk'));
});

test('reader: requests at once on a cold index index the file once and agree', async t => {
    const { api, made: folder } = await startReader(t, ({ save }) => save('a', Array.from({ length: 300 }, (_, i) => msg(i + 1))));
    const opened = t.mock.method(fs, 'openSync');

    const pages = await Promise.all([api('/api/messages', { chat: 'a', limit: '10' }), api('/api/messages', { chat: 'a', limit: '10' }), api('/api/messages', { chat: 'a', around: sf(5), limit: '3' })]);

    assert.deepStrictEqual(pages.map(p => p.status), [200, 200, 200]);
    assert.deepStrictEqual(pages[0].json, pages[1].json);
    assert.deepStrictEqual(ids(pages[2].json), [4, 5, 6].map(sf));
    const jsonl = opened.mock.calls.filter(call => String(call.arguments[0]) === path.join(fs.realpathSync.native(folder), 'messages.jsonl'));
    assert.strictEqual(jsonl.length, 1 + pages.length, 'one index pass plus one read per page');
});

// ---- search

test('reader: search is case-insensitive, newest first across chats, scoped by chat and author, and matches file names', async t => {
    const bob = user(2, { username: 'bobby', global_name: 'Robert' });
    const { api } = await startReader(t, ({ save }) => {
        save('one', [
            msg(1, { content: 'Hello world' }),
            msg(3, { content: 'say HELLO', author: bob }),
            msg(5, { content: 'nothing here', attachments: [{ id: sf(90), filename: 'Hello-Report.PDF' }] }),
            msg(3, { content: 'say HELLO', author: bob }), // saved twice
        ], { meta: { name: 'Chat One' } });
        save('two', [msg(2, { content: 'hello there', author: bob }), msg(4, { content: '<b>hello</b> & "x"' }), msg(6, { content: 'bye' })], { meta: { name: 'Chat Two' } });
    });
    const search = async params => {
        const res = await api('/api/search', params);
        assert.strictEqual(res.status, 200, JSON.stringify(res.json));
        return res.json.results;
    };

    const all = await search({ q: 'hello' });
    assert.deepStrictEqual(all.map(r => r.id), [5, 4, 3, 2, 1].map(sf), 'newest first, each message once');
    assert.deepStrictEqual(all.map(r => r.chat), ['one', 'two', 'one', 'two', 'one']);
    assert.deepStrictEqual(all.map(r => r.chatName), ['Chat One', 'Chat Two', 'Chat One', 'Chat Two', 'Chat One']);
    assert.deepStrictEqual(all[0], { chat: 'one', chatName: 'Chat One', id: sf(5), position: 2, time: at(50), author: 'u1', authorId: userId(1), snippet: '(file) Hello-Report.PDF' });
    assert.strictEqual(all[1].snippet, '<b>hello</b> & "x"', 'plain text; the page sets it as text');
    assert.strictEqual(all[2].author, 'Robert');

    assert.deepStrictEqual((await search({ q: 'HeLLo', chat: 'two' })).map(r => r.id), [4, 2].map(sf), 'one chat only');
    assert.deepStrictEqual((await search({ q: 'hello', author: 'ROBERT' })).map(r => r.id), [3, 2].map(sf), 'by display name');
    assert.deepStrictEqual((await search({ q: 'hello', author: 'bobb' })).map(r => r.id), [3, 2].map(sf), 'by username, part of it');
    assert.deepStrictEqual((await search({ q: 'hello', author: 'bob', chat: 'one' })).map(r => r.id), [sf(3)]);
    assert.deepStrictEqual(await search({ q: 'hello', author: 'nobody' }), []);
    assert.deepStrictEqual(await search({ q: 'report.pdf' }).then(r => r.map(x => x.snippet)), ['(file) Hello-Report.PDF']);
    assert.deepStrictEqual(await search({ q: '  bye  ' }).then(r => r.map(x => x.id)), [sf(6)], 'q is trimmed');
    assert.deepStrictEqual(await search({ q: 'zzz' }), []);
    assert.deepStrictEqual((await search({ q: 'hello', limit: '2' })).map(r => r.id), [5, 4].map(sf), 'the newest of all, not of the first chat');

    // each result opens at its message
    for (const result of all) {
        const page = (await api('/api/messages', { chat: result.chat, around: result.id, limit: '3' })).json;
        assert.strictEqual(page.messages[result.position - page.start].id, result.id);
    }
});

test('reader: search limits: q 1 to 200 characters, author up to 100, at most 200 results, long snippets cut', async t => {
    const long = `${'a'.repeat(300)}needle${'b'.repeat(300)}`;
    const { api } = await startReader(t, ({ save }) => save('a', [
        ...Array.from({ length: 1500 }, (_, i) => msg(i + 1, { content: i % 6 === 0 ? `match ${i}` : `other ${i}` })),
        msg(2000, { content: long }),
    ]));

    for (const q of [undefined, '', '   ', 'x'.repeat(201)]) {
        const res = await api('/api/search', q === undefined ? {} : { q });
        assert.strictEqual(res.status, 400, JSON.stringify(q));
    }
    assert.strictEqual((await api('/api/search', { q: 'x'.repeat(200) })).status, 200);
    assert.strictEqual((await api('/api/search', { q: 'x', author: 'a'.repeat(101) })).status, 400);
    assert.strictEqual((await api('/api/search', { q: 'x', author: 'a'.repeat(100) })).status, 200);
    for (const limit of ['201', '-1', 'x', '']) assert.strictEqual((await api('/api/search', { q: 'match', limit })).status, 400, limit);

    const most = await api('/api/search', { q: 'match' });
    assert.strictEqual(most.json.results.length, 200, '250 matches, 200 results');
    assert.strictEqual(most.json.results[0].snippet, 'match 1494');
    assert.strictEqual((await api('/api/search', { q: 'match', limit: '5' })).json.results.length, 5);

    const [cut] = (await api('/api/search', { q: 'NEEDLE' })).json.results;
    assert.ok(cut.snippet.startsWith('…') && cut.snippet.endsWith('…'), cut.snippet);
    assert.ok(cut.snippet.includes('needle') && cut.snippet.length < 140, cut.snippet.length);
});

// ---- members and from: searches

test('reader: /api/people lists who wrote in a chat, each message counted once, most first; it needs the key and a real save', async t => {
    const bob = user(2, { username: 'bobby', global_name: 'Robert' });
    const { api, request } = await startReader(t, ({ save }) => {
        save('a', [
            msg(1), msg(2, { author: bob }), msg(3, { author: bob }), msg(3, { author: bob }), // saved twice
            msg(4, { author: { id: '../x', username: 'nobody' } }),
            msg(5, { author: user(3, { global_name: '<img src=x onerror=1>‮' }) }),
        ]);
        save('x.tmp', [msg(1)]);
    });

    const { status, json } = await api('/api/people', { chat: 'a' });
    assert.strictEqual(status, 200);
    assert.deepStrictEqual(json, { total: 3, people: [
        { id: userId(2), name: 'Robert', count: 2 },
        { id: userId(1), name: 'u1', count: 1 },
        { id: userId(3), name: '<img src=x onerror=1>', count: 1 },
    ] }, 'plain text names (the page sets them as text), no bidi override, no author without a real id');

    assert.strictEqual((await request('/api/people?chat=a')).status, 403, 'needs the key');
    for (const chat of ['x.tmp', 'nope', '', '..']) assert.strictEqual((await api('/api/people', { chat })).status, 404, chat);
    assert.strictEqual((await api('/api/people')).status, 404);
});

test('reader: search gives each result its author id, and from: alone (an author, no text) lists what they wrote', async t => {
    const bob = user(2, { username: 'bobby', global_name: 'Robert' });
    const { api } = await startReader(t, ({ save }) => save('a', [
        msg(1, { content: 'hi' }),
        msg(2, { author: bob, content: 'x'.repeat(300) }),
        msg(3, { author: bob, content: '', attachments: [{ id: sf(90), filename: 'a.md' }] }),
        msg(4, { author: { username: 'ghost' }, content: 'boo' }),
    ]));

    const only = (await api('/api/search', { author: 'robert' })).json.results;
    assert.deepStrictEqual(only.map(r => [r.id, r.authorId]), [[sf(3), userId(2)], [sf(2), userId(2)]]);
    assert.strictEqual(only[0].snippet, '(file)');
    assert.strictEqual(only[1].snippet, `${'x'.repeat(120)}…`);
    assert.strictEqual((await api('/api/search', { q: 'boo' })).json.results[0].authorId, null, 'no valid id: none');
    for (const params of [{}, { q: '', author: '' }, { q: ' ', author: '  ' }]) assert.strictEqual((await api('/api/search', params)).status, 400, JSON.stringify(params));
});

test('reader: authorId (a member click) matches that exact person, under any name they had, alone or with text', async t => {
    const al = user(2, { username: 'al' });
    const { api } = await startReader(t, ({ save }) => save('a', [
        msg(1, { author: al, content: 'first' }),
        msg(2, { author: user(2, { username: 'al', global_name: 'Renamed' }), content: 'second' }), // the same person, renamed
        msg(3, { author: user(3, { username: 'alex' }), content: 'first too' }), // "al" in their name, someone else
        msg(4, { author: { username: 'al' }, content: 'no id' }),
    ]));
    const search = async params => {
        const res = await api('/api/search', params);
        assert.strictEqual(res.status, 200, JSON.stringify(res.json));
        return res.json.results.map(r => r.id);
    };

    assert.deepStrictEqual(await search({ authorId: userId(2) }), [2, 1].map(sf), 'alone, under both names');
    assert.deepStrictEqual(await search({ authorId: userId(2), q: 'first' }), [sf(1)]);
    assert.deepStrictEqual(await search({ authorId: userId(2), chat: 'a' }), [2, 1].map(sf));
    assert.deepStrictEqual(await search({ author: 'al' }), [4, 3, 2, 1].map(sf), 'typed from: stays a part of the name');
    assert.deepStrictEqual(await search({ authorId: userId(9) }), []);
    for (const authorId of ['', 'al', '123', '../x', `${userId(2)} `]) assert.strictEqual((await api('/api/search', { authorId })).status, 400, authorId);
});
