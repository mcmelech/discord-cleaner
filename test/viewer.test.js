const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { render, main, markdown } = require('../src/backend/viewer');
const { scrapeChannel } = require('../src/backend/scrape');
const { fakeDiscord, fakeSleep } = require('./support/fake-discord');

const CH = '200000000000000001';
const sf = n => String(900000000000000000n + BigInt(n));
const userId = n => String(100000000000000000n + BigInt(n));
const user = (n, extra = {}) => ({ id: userId(n), username: `u${n}`, ...extra });
const at = minutes => new Date(Date.UTC(2026, 0, 1, 10, 0) + minutes * 60_000).toISOString();
const msg = (n, extra = {}) => ({ id: sf(n), channel_id: CH, author: user(1), type: 0, content: `c${n}`, timestamp: at(n * 10), ...extra });
const META = { name: 'DM test', channelId: CH, exported: '2026-01-02T00:00:00.000Z' };
const quiet = { log: () => {} };

const lines = messages => messages.map(m => `${JSON.stringify(m)}\n`).join('');
// a save folder with these messages.jsonl lines and saved files
const saveWith = (t, messages, { files = [], name = `${CH}-2026-01-02T00-00-00` } = {}) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const folder = path.join(root, name);
    fs.mkdirSync(path.join(folder, 'files'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'messages.jsonl'), lines(messages));
    for (const file of files) fs.writeFileSync(path.join(folder, 'files', file), 'bytes');
    return folder;
};
const read = (folder, name = 'chat.html') => fs.readFileSync(path.join(folder, name), 'utf8');
const pagesOf = folder => fs.readdirSync(folder).filter(name => /^chat(-\d+)?\.html$/.test(name))
    .sort((a, b) => Number(a.match(/\d+/)?.[0] ?? 1) - Number(b.match(/\d+/)?.[0] ?? 1));
const articleIds = html => [...html.matchAll(/<article class="msg[^"]*" id="m(\d+)"/g)].map(match => match[1]);
const transcriptIds = folder => read(folder, 'chat.txt').split('\n').filter(line => line.startsWith('[')).map(line => line.match(/: c(\d+)/)?.[1]);

// what a generated page may contain: checked tag by tag, with every (always quoted, escaped) attribute value set aside
const SAFE_URL = /^(files\/\d+\.(png|jpe?g|gif|webp|mp4|webm|mp3|ogg|wav|m4a)|#m\d+|chat(-\d+)?\.html(#m\d+)?|https?:\/\/[^"\s]+)$/;
const checkPage = html => {
    assert.ok(!/<script/i.test(html), 'no script');
    assert.strictEqual(html.split('</style>').length, 2, 'exactly one </style>');
    assert.ok(!/<link/i.test(html) && !html.includes('@import') && !html.includes('cdn.discordapp.com'), 'nothing remote');
    assert.ok(!html.includes('‮'), 'no bidi override');

    // escaped text may say " onerror=", so attributes are checked in the tags only
    for (const tag of html.match(/<[a-z][^>]*>/gi)) {
        const bare = tag.replace(/"[^"]*"/g, '""');
        assert.match(bare, /^<[a-z0-9]+(\s[a-z-]+(="")?)*>$/i, `only quoted attributes: ${tag}`);
        assert.ok(!/\son\w+=/i.test(bare) && !/\sstyle=/i.test(bare), tag);
        for (const [, value] of tag.matchAll(/\s(?:src|href)="([^"]*)"/g)) {
            assert.match(value, SAFE_URL, tag);
            assert.ok(!/^javascript:/i.test(value), tag);
        }
    }

    const charset = html.indexOf('<meta charset="utf-8">');
    const csp = html.indexOf('<meta http-equiv="Content-Security-Policy"');
    assert.ok(charset !== -1 && charset < csp && csp < html.indexOf('<title>'), 'CSP right after the charset, before any text');
    assert.strictEqual(html.slice(charset, csp).replace('<meta charset="utf-8">', '').trim(), '', 'nothing between charset and CSP');

    const style = html.match(/<style>([\s\S]*?)<\/style>/)[1];
    assert.ok(html.includes(`style-src 'sha256-${crypto.createHash('sha256').update(style).digest('base64')}'`), 'the CSP hash is the style\'s');
};

test('messages come out oldest first whatever order messages.jsonl has, and the same save always gives the same files', async t => {
    // newest first as read, then late messages appended oldest first, plus a repeated line
    const folder = saveWith(t, [msg(3), msg(2), msg(1), msg(4), msg(5), msg(2)]);

    await render(folder, META, quiet);
    const first = [read(folder), read(folder, 'chat.txt')];
    await render(folder, META, quiet);

    assert.deepStrictEqual(articleIds(first[0]), [1, 2, 3, 4, 5].map(sf));
    assert.deepStrictEqual(transcriptIds(folder), ['1', '2', '3', '4', '5']);
    assert.ok(first[1].includes('Messages: 5\n'));
    assert.deepStrictEqual([read(folder), read(folder, 'chat.txt')], first, 'byte for byte the same');
});

test('a message added after the save rebuilds chat.txt and the pages, with the right count', async t => {
    fakeDiscord({ messages: [msg(1)] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const saved = await scrapeChannel({ token: 'x', channelId: CH, name: 'DM test', dir, log: () => {}, sleep: fakeSleep });
    assert.ok(read(saved.folder, 'chat.txt').includes('Messages: 1\n'));

    await saved.append([msg(2)]);
    await saved.finish();

    assert.ok(read(saved.folder, 'chat.txt').includes('Messages: 2\n'));
    assert.deepStrictEqual(articleIds(read(saved.folder)), [sf(1), sf(2)]);
    assert.deepStrictEqual(JSON.parse(read(saved.folder, 'meta.json')).name, 'DM test');
});

test('hostile names, messages, files and replies stay text on every page', async t => {
    const evil = ['<img src=x onerror=alert(1)>', '"><svg/onload=alert(1)>', '</style><script>alert(1)</script>', '[x](javascript:alert(1))', 'javascript:alert(1)', '‮gnp.exe', '<@../x>', '<@12345678901234567>', `<@${userId(2)}>`, 'a'.repeat(100_000), `${'**'.repeat(5000)}x`];
    const nasty = user(2, { username: '</style><script>', global_name: '<img src=x onerror=alert(1)>‮' });
    const messages = evil.map((content, i) => msg(i + 1, {
        content,
        author: i % 2 ? nasty : user(1, { global_name: evil[i].slice(0, 50) }),
        attachments: [
            { id: sf(500 + i), filename: `"><svg/onload=alert(1)> x onerror=alert(1).png`, width: '1" onload="x', height: 5 },
            { id: '../../x', filename: '<script>.png' },
        ],
        ...(i % 3 === 0 && { type: 19, message_reference: { message_id: i ? sf(i) : '../x" onclick="x' }, referenced_message: { author: nasty, content: evil[i] } }),
    }));
    const folder = saveWith(t, messages, { files: evil.map((_, i) => `${sf(500 + i)}.png`) });

    const started = Date.now();
    await render(folder, { ...META, name: '<img src=x onerror=alert(1)>‮</title>', channelId: '"><script>' }, { ...quiet, pageSize: 4 });
    assert.ok(Date.now() - started < 3000, 'renders in well under a few seconds');

    const pages = pagesOf(folder);
    assert.strictEqual(pages.length, 3);
    for (const page of pages) checkPage(read(folder, page));
    assert.ok(!read(folder, 'chat.txt').includes('‮'), 'chat.txt drops bidi overrides too');
});

test('markdown stays fast on a 100k-character word and 5,000 nested **', async () => {
    for (const content of ['a'.repeat(100_000), '**'.repeat(5000), `${'**'.repeat(5000)}x`, `${'*_~|'.repeat(2400)}`, `${'_a'.repeat(4900)}`]) {
        const started = Date.now();
        markdown(content, new Map());
        assert.ok(Date.now() - started < 1000, `${content.slice(0, 10)}… took ${Date.now() - started}ms`);
    }
});

test('markdown: nesting, unclosed markers, code, spoilers, links and mentions', async () => {
    const names = new Map([[userId(2), 'Bob <b>']]);
    const md = content => markdown(content, names);

    assert.strictEqual(md('**bold _it_**'), '<strong>bold <em>it</em></strong>');
    assert.strictEqual(md('__u__ ~~s~~ *e*'), '<u>u</u> <s>s</s> <em>e</em>');
    assert.strictEqual(md('**open and snake_case_name'), '**open and snake_case_name');
    assert.strictEqual(md('`**x** <@1>`'), '<code>**x** &lt;@1&gt;</code>');
    assert.strictEqual(md('```js\n<b>\n```'), '<pre><code>&lt;b&gt;\n</code></pre>');
    assert.strictEqual(md('||secret||'), '<span class="spoiler" tabindex="0"><span class="sr-only">Spoiler: </span>secret</span>');
    assert.strictEqual(md('> quoted\nnot'), '<span class="quote">quoted</span><br>not');
    assert.strictEqual(md(`<@${userId(2)}> <@!${userId(2)}>`), '<span class="mention">@Bob &lt;b&gt;</span> <span class="mention">@Bob &lt;b&gt;</span>');
    assert.strictEqual(md(`<@${userId(9)}>`), '<span class="mention">@unknown-user</span>');
    assert.strictEqual(md('<@../x> <@123>'), '&lt;@../x&gt; &lt;@123&gt;');
    assert.strictEqual(md(`<#${CH}> <@&${CH}> <a:wave:${CH}>`), '<span class="mention">#channel</span> <span class="mention">@role</span> :wave:');
    assert.match(md('<t:1767261600:R>'), /^<time datetime="2026-01-01T10:00:00.000Z" title="2026-01-01T10:00:00.000Z">[^<]+<\/time>$/);
    assert.strictEqual(md('see https://a.example/x?y=1&z=2.'), 'see <a href="https://a.example/x?y=1&amp;z=2" rel="noopener noreferrer">https://a.example/x?y=1&amp;z=2</a>.');
    assert.strictEqual(md('[text](https://a.example)'), 'text (<a href="https://a.example/" rel="noopener noreferrer">https://a.example</a>)');
    assert.strictEqual(md('[x](javascript:alert(1)) javascript:alert(1)'), '[x](javascript:alert(1)) javascript:alert(1)');
    assert.strictEqual(md('<https://a.example>'), '&lt;<a href="https://a.example/" rel="noopener noreferrer">https://a.example</a>&gt;');
});

test('files: pictures, video and audio inline; anything else as text, never linked; missing ones say so', async t => {
    const files = ['a.png', 'b.mp4', 'c.mp3', 'd.svg', 'e.html', 'f.pdf', 'g.url'];
    const attachments = files.map((filename, i) => ({ id: sf(600 + i), filename, width: 40, height: 30 }));
    attachments.push({ id: sf(699), filename: 'gone.png' });
    const saved = ['png', 'mp4', 'mp3', 'svg', 'html', 'pdf', 'bin'].map((ext, i) => `${sf(600 + i)}.${ext}`);
    const folder = saveWith(t, [msg(1, { attachments })], { files: saved });

    await render(folder, META, quiet);
    const html = read(folder);

    assert.ok(html.includes(`<a href="files/${saved[0]}"><img src="files/${saved[0]}" loading="lazy" decoding="async" alt="a.png" width="40" height="30"></a>`));
    assert.ok(html.includes(`<video controls preload="none" src="files/${saved[1]}"></video>`));
    assert.ok(html.includes(`<audio controls preload="none" src="files/${saved[2]}"></audio>`));
    for (const [i, name] of [[3, 'd.svg'], [4, 'e.html'], [5, 'f.pdf'], [6, 'g.url']]) {
        assert.ok(html.includes(`<p class="file">${name} — files/${saved[i]}</p>`), name);
        assert.ok(!html.includes(`"files/${saved[i]}"`), `${name} not linked or embedded`);
    }
    assert.ok(html.includes('<p class="file muted">gone.png — not saved</p>'));
    assert.match(html, /1 file not saved/);
    checkPage(html);
});

test('grouping: same author within 7 minutes continues; another author, a gap, a reply or a system message starts again', async t => {
    const folder = saveWith(t, [
        msg(1, { timestamp: at(0) }),
        msg(2, { timestamp: at(3) }),
        msg(3, { timestamp: at(20) }),
        msg(4, { timestamp: at(21), author: user(2) }),
        msg(5, { timestamp: at(22), author: user(2), type: 19, message_reference: { message_id: sf(1) } }),
        msg(6, { timestamp: at(23), author: user(2), type: 6 }),
        msg(7, { timestamp: at(24), author: user(2) }),
    ]);

    await render(folder, META, quiet);
    const classes = [...read(folder).matchAll(/<article class="([^"]*)" id="m\d+"/g)].map(match => match[1]);

    assert.deepStrictEqual(classes, ['msg', 'msg cont', 'msg', 'msg', 'msg', 'msg system', 'msg']);
    assert.match(read(folder), /<article class="msg system" id="m\d+"><p>u2 pinned a message /);
});

test('replies link to the original on this page or another, or say it was not saved or deleted', async t => {
    const folder = saveWith(t, [
        msg(1, { content: 'the original' }),
        msg(2),
        msg(3, { type: 19, message_reference: { message_id: sf(2) } }),
        msg(4, { type: 19, message_reference: { message_id: sf(1) } }),
        msg(5, { type: 19, message_reference: { message_id: sf(99) }, referenced_message: { author: user(3), content: 'older' } }),
        msg(6, { type: 19, message_reference: { message_id: sf(98) } }),
    ]);

    await render(folder, META, { ...quiet, pageSize: 3 });
    const [first, second] = [read(folder), read(folder, 'chat-2.html')];

    assert.ok(first.includes(`<p class="reply">↪ <a href="#m${sf(2)}">u1: c2</a></p>`));
    assert.ok(second.includes(`<p class="reply">↪ <a href="chat.html#m${sf(1)}">u1: the original</a></p>`));
    assert.ok(second.includes('<p class="reply">↪ u3: older (not saved)</p>'));
    assert.ok(second.includes('<p class="reply">↪ original message was deleted</p>'));
});

test('pages: 0, 1, a full page and one more; every message exactly once; links between pages; old extra pages removed', async t => {
    for (const [count, expected] of [[0, 1], [1, 1], [3, 1], [4, 2]]) {
        const folder = saveWith(t, Array.from({ length: count }, (_, i) => msg(i + 1)));
        await render(folder, META, { ...quiet, pageSize: 3 });

        const pages = pagesOf(folder);
        assert.strictEqual(pages.length, expected, `${count} messages`);
        assert.deepStrictEqual(pages.flatMap(page => articleIds(read(folder, page))), Array.from({ length: count }, (_, i) => sf(i + 1)));
        if (!count) assert.ok(read(folder).includes('No messages were saved.'));
    }

    const folder = saveWith(t, Array.from({ length: 7 }, (_, i) => msg(i + 1)));
    await render(folder, META, { ...quiet, pageSize: 3 });
    assert.deepStrictEqual(pagesOf(folder), ['chat.html', 'chat-2.html', 'chat-3.html']);
    const middle = read(folder, 'chat-2.html');
    for (const link of ['href="chat.html">First', 'href="chat.html">Previous', 'Page 2 of 3', 'href="chat-3.html">Next', 'href="chat-3.html">Last']) assert.ok(middle.includes(link), link);
    assert.ok(read(folder).includes('<span class="off">Previous</span>'));

    fs.writeFileSync(path.join(folder, 'messages.jsonl'), lines([msg(1)]));
    await render(folder, META, { ...quiet, pageSize: 3 });
    assert.deepStrictEqual(pagesOf(folder), ['chat.html']);
    assert.ok(!read(folder).includes('<nav'), 'one page needs no links');
});

test('older saves: the name and time come from chat.txt, or from the folder name', async t => {
    const old = saveWith(t, [msg(1)]);
    fs.writeFileSync(path.join(old, 'chat.txt'), `Old DM\nChannel: ${CH}\nExported: 2025-05-06T07:08:09.000Z\nMessages: 1\n\n[t] x: c1\n`);
    await render(old, undefined, quiet);
    assert.ok(read(old).includes('<h1>Old DM</h1>'));
    assert.ok(read(old).includes('datetime="2025-05-06T07:08:09.000Z"'));
    assert.ok(read(old, 'chat.txt').startsWith(`Old DM\nChannel: ${CH}\nExported: 2025-05-06T07:08:09.000Z\nMessages: 1\n`));

    const bare = saveWith(t, [msg(1)], { name: `${CH}-2026-02-03T04-05-06-2` });
    await render(bare, undefined, quiet);
    assert.ok(read(bare).includes(`<h1>Chat ${CH}</h1>`));
    assert.ok(read(bare).includes('datetime="2026-02-03T04:05:06.000Z"'));
});

test('a cut-off messages.jsonl is refused and the old pages stay', async t => {
    for (const broken of [`${lines([msg(1)])}{"id":"9000`, `{"id":"9000\n${lines([msg(1)])}`, lines([{ ...msg(1), id: '../x' }])]) {
        const folder = saveWith(t, []);
        fs.writeFileSync(path.join(folder, 'messages.jsonl'), broken);
        fs.writeFileSync(path.join(folder, 'chat.html'), 'old');

        await assert.rejects(render(folder, META, quiet), /cut off|valid message id/);
        assert.strictEqual(read(folder), 'old');
        assert.deepStrictEqual(fs.readdirSync(folder).sort(), ['chat.html', 'files', 'messages.jsonl'], 'no half-written files left');
    }
});

test('12,000 messages render quickly, without reading messages.jsonl whole', async t => {
    const folder = saveWith(t, Array.from({ length: 12_000 }, (_, i) => msg(12_000 - i)));
    const readFile = t.mock.method(fs, 'readFileSync');

    const started = Date.now();
    await render(folder, META, quiet);

    assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started}ms`);
    assert.ok(!readFile.mock.calls.some(call => String(call.arguments[0]).endsWith('messages.jsonl')));
    assert.deepStrictEqual(pagesOf(folder), ['chat.html', 'chat-2.html', 'chat-3.html']);
    assert.strictEqual(articleIds(read(folder, 'chat-3.html')).at(-1), sf(12_000));
});

test('npm run view: builds missing pages, only for finished saves inside chats/, and never asks Discord', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-root-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const chats = path.join(root, 'chats');
    const make = (name, extra = {}) => {
        fs.mkdirSync(path.join(chats, name), { recursive: true });
        fs.writeFileSync(path.join(chats, name, 'messages.jsonl'), lines([msg(1)]));
        for (const [file, content] of Object.entries(extra)) fs.writeFileSync(path.join(chats, name, file), content);
        return path.join(chats, name);
    };
    const fresh = make(`${CH}-2026-01-01T00-00-00`);
    const done = make(`${CH}-2026-01-01T00-00-01`, { 'chat.html': 'already' });
    const unfinished = make(`${CH}-2026-01-01T00-00-02.tmp`);
    const outside = path.join(root, 'elsewhere');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'messages.jsonl'), lines([msg(1)]));

    const realFetch = global.fetch;
    global.fetch = () => assert.fail('no Discord requests');
    t.after(() => (global.fetch = realFetch));
    const log = () => {};

    assert.strictEqual(await main(['--build'], { root, log }), 1);
    assert.ok(fs.existsSync(path.join(fresh, 'chat.html')));
    assert.strictEqual(read(done), 'already');
    assert.ok(!fs.existsSync(path.join(unfinished, 'chat.html')));

    await assert.rejects(main([unfinished], { root, log }), /unfinished save/);
    await assert.rejects(main([outside], { root, log }), /isn't a saved chat/);
    await assert.rejects(main([chats], { root, log }), /isn't a saved chat/);
    assert.strictEqual(await main([done], { root, log }), 1);
    assert.notStrictEqual(read(done), 'already');
});

// ---- edge cases

test('BUG: a message saved twice counts its missing files once', async t => {
    const attachments = [{ id: sf(500), filename: 'gone.png' }];
    const folder = saveWith(t, [msg(1, { attachments }), msg(2), msg(1, { attachments })]);

    await render(folder, META, quiet);

    assert.deepStrictEqual(articleIds(read(folder)), [sf(1), sf(2)]);
    assert.ok(read(folder, 'chat.txt').includes('Messages: 2\n'));
    assert.match(read(folder), /· 1 file not saved ·/, 'one message, one missing file');
});

test('a late message that is already in the save shows once', async t => {
    fakeDiscord({ messages: [msg(1), msg(2)] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const saved = await scrapeChannel({ token: 'x', channelId: CH, name: 'DM test', dir, log: () => {}, sleep: fakeSleep });
    await saved.append([msg(2), msg(3)]);
    await saved.finish();

    assert.deepStrictEqual(articleIds(read(saved.folder)), [sf(1), sf(2), sf(3)]);
    assert.deepStrictEqual(transcriptIds(saved.folder), ['1', '2', '3']);
    assert.ok(read(saved.folder, 'chat.txt').includes('Messages: 3\n'));
    assert.strictEqual(saved.count, 3, 'the count comes from the rebuilt pages, one per message');
});

test('ids: the largest 64-bit id renders; one past it, or 20 nines, is refused and the old pages stay', async t => {
    const max = String(2n ** 64n - 1n);
    const ok = saveWith(t, [{ ...msg(1), id: max }, msg(2, { type: 19, message_reference: { message_id: String(2n ** 64n) } })]);
    await render(ok, META, quiet);
    assert.deepStrictEqual(articleIds(read(ok)), [sf(2), max]);
    assert.ok(read(ok).includes('original message was deleted'), 'a reply to an id past 64 bits finds nothing');

    for (const id of [String(2n ** 64n), '99999999999999999999']) {
        const folder = saveWith(t, [msg(1), { ...msg(2), id }]);
        fs.writeFileSync(path.join(folder, 'chat.html'), 'old');
        await assert.rejects(render(folder, META, quiet), /valid message id/);
        assert.strictEqual(read(folder), 'old');
    }
});

test('an empty messages.jsonl gives one valid empty page and chat.txt with its header', async t => {
    const folder = saveWith(t, []);

    assert.deepStrictEqual(await render(folder, META, quiet), { count: 0, pages: 1 });

    assert.strictEqual(read(folder, 'chat.txt'), `DM test\nChannel: ${CH}\nExported: 2026-01-02T00:00:00.000Z\nMessages: 0\n\n`);
    assert.deepStrictEqual(pagesOf(folder), ['chat.html']);
    checkPage(read(folder));
    assert.match(read(folder), /0 messages · 0 files not saved/);

    // blank lines and a trailing newline-less blank are not messages
    fs.writeFileSync(path.join(folder, 'messages.jsonl'), '\n\n  ');
    assert.deepStrictEqual(await render(folder, META, quiet), { count: 0, pages: 1 });
});

test('pages shrinking from 12 to 2 removes chat-3 … chat-12, numbers compared as numbers', async t => {
    const folder = saveWith(t, Array.from({ length: 12 }, (_, i) => msg(i + 1)));
    await render(folder, META, { ...quiet, pageSize: 1 });
    assert.strictEqual(pagesOf(folder).length, 12);
    fs.writeFileSync(path.join(folder, 'chat-notes.html'), 'mine');

    await render(folder, META, { ...quiet, pageSize: 6 });

    assert.deepStrictEqual(pagesOf(folder), ['chat.html', 'chat-2.html']);
    assert.ok(fs.existsSync(path.join(folder, 'chat-notes.html')), 'other files left alone');
    assert.ok(!fs.readdirSync(folder).some(name => name.endsWith('.part')));
});

test('a reply three pages after its original links to that page', async t => {
    const folder = saveWith(t, [msg(1, { content: 'first' }), msg(2), msg(3), msg(4, { type: 19, message_reference: { message_id: sf(1) } })]);

    await render(folder, META, { ...quiet, pageSize: 1 });

    assert.ok(read(folder, 'chat-4.html').includes(`<a href="chat.html#m${sf(1)}">u1: first</a>`));
    assert.ok(read(folder).includes(`id="m${sf(1)}"`));
});

test('markdown: code, timestamps, mentions and links at their edges', async () => {
    const md = content => markdown(content, new Map());

    assert.strictEqual(md('```\n**x** ||y||\n```'), '<pre><code>\n**x** ||y||\n</code></pre>');
    assert.strictEqual(md('**a `**` b**'), '<strong>a <code>**</code> b</strong>');
    for (const literal of ['<t:abc>', '<t:9999999999999>', '<t:12345678901234>', `<@${'1'.repeat(30)}>`, `<@${'1'.repeat(16)}>`, `<#${'1'.repeat(21)}>`]) {
        assert.strictEqual(md(literal), literal.replace(/</g, '&lt;').replace(/>/g, '&gt;'), literal);
    }
    assert.strictEqual(md('https://a.example/"onmouseover=x'), '<a href="https://a.example/" rel="noopener noreferrer">https://a.example/</a>&quot;onmouseover=x');
    assert.strictEqual(md("https://a.example/x'y"), '<a href="https://a.example/x" rel="noopener noreferrer">https://a.example/x</a>&#39;y');
    assert.strictEqual(md('(https://a.example/x)?!'), '(<a href="https://a.example/x" rel="noopener noreferrer">https://a.example/x</a>)?!');
    assert.strictEqual(md('[a](https://a.example/x")'), 'a (<a href="https://a.example/x" rel="noopener noreferrer">https://a.example/x</a>&quot;)');
    assert.strictEqual(md('https://a.example/a_b_c *x*'), '<a href="https://a.example/a_b_c" rel="noopener noreferrer">https://a.example/a_b_c</a> <em>x</em>');
    assert.strictEqual(md('||see https://a.example ||'), '<span class="spoiler" tabindex="0"><span class="sr-only">Spoiler: </span>see <a href="https://a.example/" rel="noopener noreferrer">https://a.example</a> </span>');
});

test('BUG: a link right inside ||spoiler||, **bold** or ~~strike~~ does not swallow the closing marker', async () => {
    for (const [mark, tag] of [['||', '<span class="spoiler" tabindex="0">'], ['**', '<strong>'], ['~~', '<s>']]) {
        const html = markdown(`${mark}https://a.example/x${mark}`, new Map());
        assert.ok(html.includes('href="https://a.example/x"'), `${mark}: ${html}`);
        assert.ok(html.startsWith(tag), `${mark} still applies: ${html}`);
    }
});

test('unicode and emoji names: whole characters in the avatar, the name intact everywhere', async t => {
    const names = ['😀bob', '👨‍👩‍👧 family', 'Ωmega', 'ßtraße', '日本語'];
    const folder = saveWith(t, names.map((global_name, i) => msg(i + 1, { author: user(i + 1, { global_name }), content: `<@${userId(1)}>` })));

    await render(folder, { ...META, name: '🎉 party' }, quiet);
    const html = read(folder);

    const initials = [...html.matchAll(/<span class="av c\d" aria-hidden="true">([^<]*)<\/span>/g)].map(match => match[1]);
    // the family emoji's initial isn't pinned: a whole-grapheme initial would be fine too
    assert.deepStrictEqual(initials.filter((_, i) => i !== 1), ['😀', 'Ω', 'SS', '日']);
    for (const name of names) assert.ok(html.includes(`<span class="who">${name}</span>`), name);
    assert.ok(html.includes('<span class="mention">@😀bob</span>'));
    assert.ok(html.includes('<h1>🎉 party</h1>'));
    assert.ok(read(folder, 'chat.txt').startsWith('🎉 party\n') && read(folder, 'chat.txt').includes('] 日本語: '));
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(html), 'no lone surrogate');
    checkPage(html);
});

test('meta.json: a hostile name stays text; a broken one falls back to chat.txt, then to the folder name', async t => {
    const folder = saveWith(t, [msg(1)]);
    fs.writeFileSync(path.join(folder, 'meta.json'), JSON.stringify({ name: '</title><script>alert(1)</script>\n‮x', channelId: '"><img src=x onerror=1>', exported: '<b>' }));
    await render(folder, undefined, quiet);
    checkPage(read(folder));
    assert.ok(read(folder).includes('<h1>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt; x</h1>'));
    assert.ok(read(folder, 'chat.txt').startsWith('</title><script>alert(1)</script> x\nChannel: "><img src=x onerror=1>\nExported: <b>\n'), 'one line each');

    // chat.txt now has the header, so a cut-off meta.json falls back to it
    fs.writeFileSync(path.join(folder, 'meta.json'), '{"name": "cut');
    await render(folder, undefined, quiet);
    assert.ok(read(folder).includes('<h1>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt; x</h1>'));

    const bare = saveWith(t, [msg(1)]);
    fs.writeFileSync(path.join(bare, 'meta.json'), 'null');
    await render(bare, undefined, quiet);
    assert.ok(read(bare).includes(`<h1>Chat ${CH}</h1>`));
});

test('BUG: a page that can\'t be renamed into place leaves no .part file behind', async t => {
    const folder = saveWith(t, [msg(1)]);
    fs.writeFileSync(path.join(folder, 'chat.html'), 'old');
    const real = fs.renameSync;
    // an antivirus or an open browser tab holding chat.html, on Windows
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (String(from).endsWith('chat.html.part')) throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' });
        return real(from, to);
    });

    await assert.rejects(render(folder, META, quiet), /EPERM/);

    assert.strictEqual(read(folder), 'old');
    assert.deepStrictEqual(fs.readdirSync(folder).filter(name => name.endsWith('.part')), [], 'no half-done files left');
});

test('npm run view: a file, a link out of chats/, and a mix of done, new, broken and unfinished saves', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-root-'));
    const chats = path.join(root, 'chats');
    const make = (name, jsonl = lines([msg(1)]), extra = {}) => {
        fs.mkdirSync(path.join(chats, name), { recursive: true });
        if (jsonl !== null) fs.writeFileSync(path.join(chats, name, 'messages.jsonl'), jsonl);
        for (const [file, content] of Object.entries(extra)) fs.writeFileSync(path.join(chats, name, file), content);
        return path.join(chats, name);
    };
    const fresh = make(`${CH}-a`);
    const done = make(`${CH}-b`, undefined, { 'chat.html': 'already' });
    const broken = make(`${CH}-c`, '{"id":"9000');
    const empty = make(`${CH}-d`, null);
    const unfinished = make(`${CH}-e.tmp`);
    const file = path.join(chats, 'notes.txt');
    fs.writeFileSync(file, 'x');
    const outside = path.join(root, 'elsewhere');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'messages.jsonl'), lines([msg(1)]));

    let link = path.join(chats, `${CH}-link`);
    try {
        fs.symlinkSync(outside, link, 'junction');
    } catch {
        link = null; // can't make links here
    }
    t.after(() => {
        if (link) fs.unlinkSync(link); // the link first, so removing chats/ never walks into what it points at
        fs.rmSync(root, { recursive: true, force: true });
    });

    const logs = [];
    const log = line => logs.push(line);

    await assert.rejects(main([file], { root, log }), /has no messages\.jsonl/);
    await assert.rejects(main([empty], { root, log }), /has no messages\.jsonl/);
    if (link) await assert.rejects(main([link], { root, log }), /isn't a saved chat/);

    await assert.rejects(main(['--build'], { root, log }), /^Error: 1 saved chat couldn't be rendered/);
    assert.ok(fs.existsSync(path.join(fresh, 'chat.html')));
    assert.strictEqual(read(done), 'already');
    assert.deepStrictEqual(fs.readdirSync(broken), ['messages.jsonl'], 'nothing half-written in the broken save');
    assert.deepStrictEqual(fs.readdirSync(empty), []);
    assert.ok(!fs.existsSync(path.join(unfinished, 'chat.html')));
    assert.deepStrictEqual(fs.readdirSync(outside), ['messages.jsonl'], 'nothing written through the link');
    assert.ok(logs.includes('Done: 1 saved chat, 1 failed.'), logs.join('\n'));

    // once fixed, the next run builds only the broken one
    fs.writeFileSync(path.join(broken, 'messages.jsonl'), lines([msg(1)]));
    logs.length = 0;
    assert.strictEqual(await main(['--build'], { root, log }), 1);
    assert.ok(logs.includes('Done: 1 saved chat.'), logs.join('\n'));
    assert.strictEqual(await main(['--build'], { root, log }), 0);
    assert.ok(logs.includes('Every saved chat already has its pages.'));
});

// ---- review fixes

test('markdown: a code block inside inline code leaves no placeholder marks', () => {
    const html = markdown('`a \`\`\`b\`\`\` c`', new Map());
    assert.ok(!html.includes('\u0000'), JSON.stringify(html));
});

test('reply lines are plain text: no formatting marks, spoilers hidden, mentions named, files said', async t => {
    const folder = saveWith(t, [
        msg(1, { content: `**big** ||secret|| \`code\` <@${userId(2)}> ~~gone~~` }),
        msg(2, { author: user(2), content: '' , attachments: [{ id: sf(700), filename: 'a.png' }] }),
        msg(3, { type: 19, message_reference: { message_id: sf(1) } }),
        msg(4, { type: 19, message_reference: { message_id: sf(2) } }),
    ]);

    await render(folder, META, quiet);
    const html = read(folder);

    assert.ok(html.includes(`<a href="#m${sf(1)}">u1: big (spoiler) code @u2 gone</a>`), html.match(/<p class="reply">.*?<\/p>/g).join('\n'));
    assert.ok(html.includes(`<a href="#m${sf(2)}">u2: (attachment)</a>`));
});

test('page links say which nav they are and mark the current page', async t => {
    const folder = saveWith(t, [msg(1), msg(2), msg(3)]);
    await render(folder, META, { ...quiet, pageSize: 2 });
    const html = read(folder, 'chat-2.html');

    assert.ok(html.includes('aria-label="Pages (top)"') && html.includes('aria-label="Pages (bottom)"'));
    assert.ok(html.includes('<span aria-current="page">Page 2 of 2</span>'));
});

test('the page style: times stay readable for screen readers and print, focus has contrast, system lines are compact', () => {
    const { CSS } = require('../src/backend/viewer');
    assert.match(CSS, /\.side \{[^}]*opacity: 0;/);
    assert.ok(!CSS.includes('visibility: hidden'));
    assert.match(CSS, /:focus-visible \{ outline: 2px solid var\(--link\)/);
    assert.match(CSS, /\.msg\.system \{ min-height: 0; margin-top: 4px; \}/);
    assert.match(CSS, /\.sr-only \{/);
});

test('meta.json without a real name falls back like a missing one', async t => {
    for (const meta of ['{}', '[]', '42', '{"name": 7}', '{"name": ""}']) {
        const folder = saveWith(t, [msg(1)]);
        fs.writeFileSync(path.join(folder, 'meta.json'), meta);
        await render(folder, undefined, quiet);
        assert.ok(read(folder).includes(`<h1>Chat ${CH}</h1>`), meta);
    }
});

test('Stop during a big render stops it and replaces nothing', async t => {
    const folder = saveWith(t, Array.from({ length: 2500 }, (_, i) => msg(i + 1)));
    fs.writeFileSync(path.join(folder, 'chat.html'), 'old');
    const controller = new AbortController();
    setImmediate(() => controller.abort());

    await assert.rejects(render(folder, META, { ...quiet, signal: controller.signal }), { name: 'AbortError' });

    assert.strictEqual(read(folder), 'old');
    assert.deepStrictEqual(fs.readdirSync(folder).filter(name => name.endsWith('.part')), []);
});

test('npm run view refuses an unfinished save whatever the case of .tmp', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-root-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const folder = path.join(root, 'chats', `${CH}-x.TMP`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'messages.jsonl'), lines([msg(1)]));

    await assert.rejects(main([folder], { root, log: () => {} }), /unfinished save/);
    assert.strictEqual(await main(['--build'], { root, log: () => {} }), 0);
    assert.ok(!fs.existsSync(path.join(folder, 'chat.html')));
});

// ---- npm run view: the reader app is the default

test('npm run view with nothing builds nothing (the reader app starts instead); other -flags print the usage', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewer-root-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const folder = path.join(root, 'chats', `${CH}-a`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'messages.jsonl'), lines([msg(1)]));
    const logs = [];
    const log = line => logs.push(line);

    assert.strictEqual(await main([], { root, log }), 0);
    assert.deepStrictEqual(fs.readdirSync(folder), ['messages.jsonl'], 'nothing built');
    assert.deepStrictEqual(logs, []);

    for (const args of [['-h'], ['--help'], ['--x', folder], ['--build', '--x'], [folder, '-v']]) {
        logs.length = 0;
        assert.strictEqual(await main(args, { root, log }), 0, args.join(' '));
        assert.match(logs.join('\n'), /^Usage: npm run view/, args.join(' '));
        assert.deepStrictEqual(fs.readdirSync(folder), ['messages.jsonl'], `${args.join(' ')} built nothing`);
    }

    assert.strictEqual(await main(['--build', folder], { root, log }), 1, '--build <folder> rebuilds that save');
    assert.ok(fs.existsSync(path.join(folder, 'chat.html')));
});

test('messageHtml: the files URL comes from the caller, or files/<name> for the offline pages', () => {
    const { messageHtml } = require('../src/backend/viewer');
    const m = msg(1, { attachments: [{ id: sf(50), filename: 'a.png' }] });
    const ctx = { names: new Map(), files: new Set([`${sf(50)}.png`]), previous: null, original: () => null };

    assert.ok(messageHtml(m, ctx).includes(`<img src="files/${sf(50)}.png"`));
    assert.ok(messageHtml(m, { ...ctx, fileUrl: name => `/files/x/${name}?key=k` }).includes(`<img src="/files/x/${sf(50)}.png?key=k"`));
    assert.ok(messageHtml(msg(2, { timestamp: at(11) }), { ...ctx, previous: msg(1) }).startsWith('<article class="msg cont"'), 'previous groups');
});

test('messageHtml: fileCard turns other files into a download card for the reader; without it they stay text, as on the offline pages', async t => {
    const { messageHtml } = require('../src/backend/viewer');
    const attachments = [{ id: sf(50), filename: '<b>PLAN</b>.md', size: 16_840 }, { id: sf(51), filename: 'b.png' }, { id: sf(52), filename: 'gone.md' }];
    const m = msg(1, { attachments });
    const ctx = { names: new Map(), files: new Set([`${sf(50)}.md`, `${sf(51)}.png`]), previous: null, original: () => null };
    const fileUrl = name => `/files/x/${name}?key=k`;

    const plain = messageHtml(m, ctx);
    assert.ok(plain.includes(`<p class="file">&lt;b&gt;PLAN&lt;/b&gt;.md — files/${sf(50)}.md</p>`));
    assert.strictEqual(messageHtml(m, { ...ctx, fileCard: false }), plain, 'off is the default');

    const card = messageHtml(m, { ...ctx, fileUrl, fileCard: true });
    assert.ok(card.includes(`<a href="/files/x/${sf(50)}.md?key=k" download>&lt;b&gt;PLAN&lt;/b&gt;.md</a><span class="file-size">16.45 KB</span>`), card);
    assert.ok(card.includes(`<img src="/files/x/${sf(51)}.png?key=k"`), 'pictures stay pictures');
    assert.ok(card.includes('<p class="file muted">gone.md — not saved</p>'), 'missing files stay as they were');
    assert.ok(!messageHtml(msg(2, { attachments: [{ id: sf(50), filename: 'a.md', size: '1" onload="x' }] }), { ...ctx, fileCard: true }).includes('file-size'), 'a size that is not a number is left out');

    // the offline pages never get a card
    const folder = saveWith(t, [m], { files: [`${sf(50)}.md`, `${sf(51)}.png`] });
    await render(folder, META, quiet);
    assert.ok(!read(folder).includes('file-card'));
});
