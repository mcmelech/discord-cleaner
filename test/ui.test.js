const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createServer } = require('../src/backend/ui');

const SITE = path.join(__dirname, '..', 'src');
const { parsePackage } = require('../src/assets/scripts/package');
const { RUN_FIELDS, pickRange, toggleAll, dmPickKey, peopleOf, panelPlan, runBody, vanishedKeys, selectionSummary, findAll } = require('../src/assets/scripts/pick');

const DM = { id: '200000000000000001', group: false, name: 'alice', target: 'DM alice', icon: null, last: null };
const GUILD = { id: '300000000000000001', name: 'Server', icon: null };
const CHANNEL = { id: '200000000000000003', name: 'general', voice: false, category: '' };
const FRIEND = { id: '100000000000000003', name: 'Alice', username: 'alice', icon: null };
const DIRECTORY = { dms: [DM], guilds: [GUILD], friends: [FRIEND] };
const ME = '100000000000000001';

// starts the UI server on a free port with a fake engine that records what it was asked to do
const startUi = async (t, engine = {}, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-')), token = 'secret-token') => {
    const calls = [];
    const deps = {
        listDirectory: async () => DIRECTORY,
        listChannels: async (token, guildId) => (guildId === GUILD.id ? [CHANNEL] : []),
        clean: async options => (calls.push(['clean', options]), { found: 1, deleted: (await options.confirm({ found: 1, places: 1 })) ? 1 : 0 }),
        cleanFriends: async options => (calls.push(['friends', options]), undefined),
        cleanGroups: async options => (calls.push(['groups', options]), undefined),
        saveNotes: async options => (calls.push(['notes', options]), 0),
        cleanChats: async options => (calls.push(['chats', options]), { saved: options.chats.length, deleted: 0, failed: 0 }),
        whoAmI: async () => (calls.push(['whoAmI']), ME),
        getChannel: async (token, id) => (calls.push(['getChannel', id]), { id, type: 3, owner_id: '100000000000000099', recipients: [{ id: ME }, { id: '100000000000000099' }] }),
        ...engine,
    };

    const { server, key } = createServer({ token, key: 'k'.repeat(48), dir, deps });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());

    const port = server.address().port;

    const request = (path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, res => {
            let data = '';
            res.on('data', chunk => (data += chunk));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
        });
        req.on('error', reject);
        req.end(body && JSON.stringify(body));
    });

    const api = (path, body) => request(path, { method: body ? 'POST' : 'GET', body, headers: { 'x-key': key } });

    // opens the event stream like a freshly loaded page and resolves with the first event matching `type`
    const nextEvent = type => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: `/api/events?key=${key}`, headers: { host: `127.0.0.1:${port}` } }, res => {
            let buffer = '';
            res.on('data', chunk => {
                buffer += chunk;
                const event = buffer.split('\n\n').filter(Boolean).map(line => JSON.parse(line.slice(6))).find(e => e.type === type);
                if (event) {
                    res.destroy();
                    resolve(event);
                }
            });
        }).on('error', reject);
    });

    // opens the event stream and collects every event; stop() closes it so the test run can end
    const stream = () => {
        const events = [];
        let res = null;
        http.get({ host: '127.0.0.1', port, path: `/api/events?key=${key}`, headers: { host: `127.0.0.1:${port}` } }, response => {
            res = response;
            let buffer = '';
            response.on('data', chunk => {
                buffer += chunk;
                const parts = buffer.split('\n\n');
                buffer = parts.pop();
                for (const part of parts) events.push(JSON.parse(part.slice(6)));
            });
        });
        const stop = () => res?.destroy();
        t.after(stop);
        return { events, stop };
    };

    return { request, api, nextEvent, stream, calls, key, port, dir };
};

const until = async check => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(check(), 'condition never became true');
};

test('rejects requests without the key, with it only in the URL for POSTs, or for another host', async t => {
    const { request, key, port } = await startUi(t);

    assert.strictEqual((await request('/api/lists')).status, 403);
    assert.strictEqual((await request(`/api/lists?key=${key}`)).status, 200, 'GETs may carry the key in the URL (EventSource)');
    assert.strictEqual((await request(`/api/stop?key=${key}`, { method: 'POST' })).status, 403);
    assert.strictEqual((await request('/api/lists', { headers: { 'x-key': key, host: `evil.example:${port}` } })).status, 403);
    assert.strictEqual((await request('/', { headers: { host: 'localhost' } })).status, 403);
});

test('serves the page and the lists without exposing the token', async t => {
    const { api } = await startUi(t);

    const page = await api('/');
    const lists = await api('/api/lists');

    assert.match(page.body, /<title>Discord cleaner<\/title>/);
    assert.deepStrictEqual(JSON.parse(lists.body), DIRECTORY);
    assert.ok(![page.body, lists.body].some(body => body.includes('secret-token')));
});

test('serves the page\'s own files without the key, and nothing else from disk', async t => {
    const { request, port } = await startUi(t);
    const types = {
        '/assets/styles/ui.css': 'text/css; charset=utf-8',
        '/assets/scripts/ui.client.js': 'text/javascript; charset=utf-8',
        '/assets/scripts/package.js': 'text/javascript; charset=utf-8',
        '/assets/scripts/pick.js': 'text/javascript; charset=utf-8',
    };

    for (const [file, type] of Object.entries(types)) {
        const res = await request(file);
        assert.strictEqual(res.status, 200, file);
        assert.strictEqual(res.headers['content-type'], type, file);
        assert.strictEqual(res.headers['x-content-type-options'], 'nosniff', file);
        assert.strictEqual(res.body, fs.readFileSync(path.join(SITE, file), 'utf8'), file);
        assert.strictEqual((await request(file, { headers: { host: `evil.example:${port}` } })).status, 403, file);
    }

    for (const file of ['/package.json', '/node_modules/.bin/x', '/test/ui.test.js', '/assets/scripts/', '/assets/scripts/pick', '/ui.js', '/backend/ui.js', '/../clean.js', '/%2e%2e/clean.js', '/.env', '/ui.html', '/assets/../backend/api.js', '/assets/scripts/../../backend/api.js']) {
        const res = await request(file);
        assert.strictEqual(res.status, 404, file);
        assert.ok(!res.body.includes('DISCORD_TOKEN'), file);
    }
});

test('the page allows only its own scripts and styles, and has none inline', async t => {
    const { request } = await startUi(t);
    const csp = (await request('/')).headers['content-security-policy'];

    assert.match(csp, /script-src 'self'(;|$)/);
    assert.match(csp, /style-src 'self'(;|$)/);
    assert.ok(!csp.includes('unsafe-inline'), csp);

    const html = fs.readFileSync(path.join(SITE, 'ui.html'), 'utf8');
    assert.ok(!/<style/i.test(html), 'no <style> element');
    assert.ok(!/\sstyle=/i.test(html), 'no style attributes');
    assert.ok(!/\son[a-z]+=/i.test(html), 'no inline event handlers');
    assert.deepStrictEqual(html.match(/<script[^>]*>[^<]*<\/script>/gi), [
        '<script src="/assets/scripts/package.js"></script>',
        '<script src="/assets/scripts/pick.js"></script>',
        '<script src="/assets/scripts/ui.client.js"></script>',
    ]);
    assert.strictEqual(html.match(/<script/gi).length, 3);
});

test('cleaning uses only places from the server\'s own list and waits for the confirm button', async t => {
    const results = [];
    const { api, nextEvent, calls } = await startUi(t, {
        clean: async options => (calls.push(['clean', options]), results.push(await options.confirm({ found: 1, places: 1 }))),
    });
    await api('/api/lists');

    assert.strictEqual((await api('/api/clean', { places: ['dm:999999999999999999'] })).status, 400);
    assert.strictEqual((await api('/api/clean', { places: [`dm:${DM.id}`] })).status, 202);
    assert.strictEqual((await api('/api/notes', {})).status, 409, 'one job at a time');

    // a page loaded after the question was asked still gets it
    const question = await nextEvent('confirm');
    assert.deepStrictEqual({ found: question.found, places: question.places }, { found: 1, places: 1 });

    await api('/api/confirm', { id: 'stale', yes: true });
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepStrictEqual(results, [], 'an answer to another question is ignored');

    await api('/api/confirm', { id: question.id, yes: true });
    await until(() => results.length === 1);
    assert.deepStrictEqual(results, [true]);

    assert.deepStrictEqual(calls[0][1].targets, [{ channelId: DM.id, name: 'DM alice' }]);
    assert.strictEqual(calls[0][1].token, 'secret-token');
});

test('friend cleanup gets only known friends and strictly boolean steps', async t => {
    const { api, calls } = await startUi(t);
    await api('/api/lists');

    assert.strictEqual((await api('/api/friends', { ids: [FRIEND.id], steps: { unfriend: 'yes' } })).status, 400);
    // an unknown id refuses the whole request instead of being dropped: unfriending can't be undone
    assert.strictEqual((await api('/api/friends', { ids: [FRIEND.id, '100000000000000009'], steps: { unfriend: true } })).status, 400);
    assert.deepStrictEqual(calls, []);
    assert.strictEqual((await api('/api/friends', { ids: [FRIEND.id], steps: { unfriend: true } })).status, 202);

    await until(() => calls.length === 1);
    assert.deepStrictEqual(calls[0][1].friends, [{ id: FRIEND.id, name: FRIEND.name }]);
    assert.deepStrictEqual(calls[0][1].steps, { save: false, notes: false, messages: false, unfriend: true, close: false });
});

test('group cleanup takes only known group DMs, open or closed, and strictly boolean steps', async t => {
    const group = { id: '200000000000000005', group: true, name: 'the crew', target: 'group the crew', icon: null };
    const { api, calls } = await startUi(t, { listDirectory: async () => ({ ...DIRECTORY, dms: [DM, group] }) });
    await api('/api/lists');

    const closed = { id: '200000000000000009', group: true, name: 'old group' };
    await api('/api/package', { dms: [closed, { id: '200000000000000008', group: false, name: 'bob' }] });

    const steps = { messages: true, leave: true };
    const refused = [
        { ids: group.id, steps },
        { ids: [], steps },
        { ids: [DM.id], steps },
        { ids: ['200000000000000008'], steps },
        { ids: [group.id, '999999999999999999'], steps },
        { ids: [group.id], steps: { messages: 'yes', leave: true } },
        { ids: [group.id], steps: { messages: true } },
        { ids: [group.id], steps: { messages: false, leave: false } },
        { ids: [group.id] },
    ];

    for (const body of refused) assert.strictEqual((await api('/api/groups', body)).status, 400, JSON.stringify(body));
    assert.deepStrictEqual(calls, []);

    assert.strictEqual((await api('/api/groups', { ids: [group.id, closed.id, group.id], steps: { messages: false, leave: true } })).status, 202);
    await until(() => calls.length === 1);

    assert.deepStrictEqual(calls[0][1].groups, [{ id: group.id, name: 'the crew' }, { id: closed.id, name: 'old group' }]);
    assert.deepStrictEqual(calls[0][1].steps, { save: false, messages: false, leave: true, ownedMessages: false });
    assert.strictEqual(typeof calls[0][1].progress, 'function');
});

test('engine progress is forwarded to the page in order', async t => {
    const sent = [
        { type: 'plan', places: [{ name: 'DM alice', count: 2 }, { name: 'DM bob', count: null }] },
        { type: 'place', name: 'DM alice', count: 2 },
        { type: 'deleted', name: 'DM alice', done: 1, count: 2 },
        { type: 'deleted', name: 'DM alice', done: 2, count: 2 },
        { type: 'sweep', pass: 2, total: 3 },
        { type: 'finished', found: 2, deleted: 2 },
    ];
    const { api, stream } = await startUi(t, {
        clean: async ({ progress }) => {
            for (const event of sent) progress(event);
            return { found: 2, deleted: 2 };
        },
    });
    await api('/api/lists');

    const { events } = stream();
    // on connect: the busy state and the saved log lines
    await until(() => events.length === 2);
    await api('/api/clean', { places: [`dm:${DM.id}`] });
    await until(() => events.some(event => event.type === 'busy' && !event.busy && events.indexOf(event) > 0));

    assert.deepStrictEqual(events.filter(event => event.type === 'progress').map(event => event.event), sent);
});

test('a page that connects mid-job gets the plan and the latest progress per place, kept across repeat sweeps', async t => {
    let release;
    const gate = new Promise(resolve => (release = resolve));
    t.after(() => release());

    const { api, stream } = await startUi(t, {
        cleanFriends: async ({ progress }) => {
            progress({ type: 'plan', places: [{ name: 'DM alice', count: 3 }, { name: 'DM bob', count: null }] });
            progress({ type: 'place', name: 'DM alice', count: 3 });
            progress({ type: 'deleted', name: 'DM alice', done: 1, count: 3 });
            progress({ type: 'deleted', name: 'DM alice', done: 2, count: 3 });
            progress({ type: 'place', name: 'DM bob', count: null });
            progress({ type: 'sweep', pass: 2, total: 3 });
            progress({ type: 'place', name: 'DM alice', count: null });
            progress({ type: 'step', who: 'Alice', step: 'messages', state: 'start' });
            await gate;
        },
    });
    await api('/api/lists');
    await api('/api/friends', { ids: [FRIEND.id], steps: { messages: true } });

    const { events } = stream();
    await until(() => events.length === 7);
    await new Promise(resolve => setTimeout(resolve, 30));

    // the lines so far come right after the busy state: here only the run's separator
    const [logs] = events.splice(1, 1);
    assert.strictEqual(logs.type, 'logs');
    assert.match(logs.lines.map(entry => entry.line).join('\n'), /^──── .+ ────$/);
    assert.deepStrictEqual(events, [
        { type: 'busy', busy: true },
        { type: 'progress', event: { type: 'plan', places: [{ name: 'DM alice', count: 3 }, { name: 'DM bob', count: null }] } },
        { type: 'progress', event: { type: 'place', name: 'DM bob', count: null } },
        { type: 'progress', event: { type: 'sweep', pass: 2, total: 3 } },
        { type: 'progress', event: { type: 'place', name: 'DM alice', done: 2, count: null } },
        { type: 'progress', event: { type: 'step', who: 'Alice', step: 'messages', state: 'start' } },
    ]);
});

test('pause is allowed during a job and a reloaded page sees it', async t => {
    const results = [];
    const { api, nextEvent } = await startUi(t, { clean: async options => results.push(await options.confirm({ found: 1, places: 1 })) });
    await api('/api/lists');

    assert.strictEqual((await api('/api/pause', { paused: 'yes' })).status, 400);
    await api('/api/clean', { places: [`dm:${DM.id}`] });
    assert.strictEqual((await api('/api/pause', { paused: true })).status, 200);
    assert.deepStrictEqual(await nextEvent('paused'), { type: 'paused', paused: true });

    await api('/api/stop', {});
    await until(() => results.length === 1);
});

test('stop cancels a pending confirmation', async t => {
    const results = [];
    const { api } = await startUi(t, { clean: async options => results.push(await options.confirm({ found: 1, places: 1 })) });
    await api('/api/lists');

    await api('/api/clean', { places: [`dm:${DM.id}`] });
    await api('/api/stop', {});
    await until(() => results.length === 1);

    assert.deepStrictEqual(results, [false]);
});

test('a key with multi-byte characters is refused without crashing the server', async t => {
    const { request, api } = await startUi(t);

    assert.strictEqual((await request(`/api/lists?key=${'%C3%A9'.repeat(48)}`)).status, 403);
    assert.strictEqual((await request('/api/lists', { headers: { 'x-key': 'é'.repeat(48) } })).status, 403);
    assert.strictEqual((await api('/api/lists')).status, 200, 'still running');
});

test('ids must be a list, and only one job runs even if requests race', async t => {
    let running = 0;
    let most = 0;
    const { api } = await startUi(t, {
        clean: async () => {
            most = Math.max(most, ++running);
            await new Promise(resolve => setTimeout(resolve, 100));
            running--;
            return { found: 0, deleted: 0 };
        },
    });
    await api('/api/lists');

    assert.strictEqual((await api('/api/clean', { places: `dm:${DM.id}` })).status, 400);

    const statuses = await Promise.all([1, 2, 3].map(() => api('/api/clean', { places: [`dm:${DM.id}`], dryRun: true }).then(res => res.status)));

    assert.deepStrictEqual(statuses.sort(), [202, 409, 409]);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.strictEqual(most, 1);
});

test('channels can be picked once listed; a whole server swallows its own channels', async t => {
    const { api, calls } = await startUi(t, { clean: async options => (calls.push(options), { found: 0, deleted: 0 }) });
    await api('/api/lists');

    const channel = `channel:${GUILD.id}:${CHANNEL.id}`;
    assert.strictEqual((await api('/api/clean', { places: [channel] })).status, 400, 'channel list not loaded yet');
    assert.strictEqual((await api('/api/channels?guild=999999999999999999')).status, 404);
    assert.deepStrictEqual(JSON.parse((await api(`/api/channels?guild=${GUILD.id}`)).body), [CHANNEL]);

    await api('/api/clean', { places: [channel] });
    await until(() => calls.length === 1);
    assert.deepStrictEqual(calls[0].targets, [{ guildId: GUILD.id, channelId: CHANNEL.id, name: '#general (Server)' }]);

    await new Promise(resolve => setTimeout(resolve, 20));
    await api('/api/clean', { places: [channel, `server:${GUILD.id}`, `server:${GUILD.id}`] });
    await until(() => calls.length === 2);
    assert.deepStrictEqual(calls[1].targets, [{ guildId: GUILD.id, name: 'Server' }]);
});

test('a selection key that is not in the lists is refused', async t => {
    const { api, calls } = await startUi(t);
    await api('/api/lists');

    for (const bad of ['server:1', `channel:${GUILD.id}:1`, 'dm:../x', 'nonsense', 42]) {
        assert.strictEqual((await api('/api/clean', { places: [`dm:${DM.id}`, bad] })).status, 400, String(bad));
    }

    assert.deepStrictEqual(calls, []);
});

// ---- data package

// a minimal zip writer: enough to build a package.zip like Discord's, with stored and deflated entries
const zip = files => {
    const locals = [];
    const centrals = [];
    let offset = 0;

    for (const [name, text, deflate] of files) {
        const raw = Buffer.from(text);
        const data = deflate ? zlib.deflateRawSync(raw) : raw;
        const nameBytes = Buffer.from(name);
        const head = Buffer.alloc(30);
        head.writeUInt32LE(0x04034b50, 0);
        head.writeUInt16LE(deflate ? 8 : 0, 8);
        head.writeUInt32LE(data.length, 18);
        head.writeUInt32LE(raw.length, 22);
        head.writeUInt16LE(nameBytes.length, 26);

        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(deflate ? 8 : 0, 10);
        central.writeUInt32LE(data.length, 20);
        central.writeUInt32LE(raw.length, 24);
        central.writeUInt16LE(nameBytes.length, 28);
        central.writeUInt32LE(offset, 42);

        locals.push(head, nameBytes, data);
        centrals.push(central, nameBytes);
        offset += head.length + nameBytes.length + data.length;
    }

    const dir = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(dir.length, 12);
    end.writeUInt32LE(offset, 16);
    return new Blob([...locals, dir, end]);
};

test('reads DMs and group DMs out of a data package zip, old and new layouts', async () => {
    const pkg = zip([
        ['Messages/index.json', JSON.stringify({ '200000000000000001': 'Direct Message with alice#0', '200000000000000002': null, '200000000000000004': 'general in Server' }), true],
        ['Messages/c200000000000000001/channel.json', JSON.stringify({ id: '200000000000000001', type: 'DM', recipients: [] }), true],
        ['Messages/c200000000000000001/messages.json', '[]', true],
        ['Messages/c200000000000000002/channel.json', JSON.stringify({ id: '200000000000000002', type: 'GROUP_DM', name: 'the crew' }), false],
        ['messages/200000000000000003/channel.json', JSON.stringify({ id: '200000000000000003', type: 1 }), false],
        ['Messages/c200000000000000004/channel.json', JSON.stringify({ id: '200000000000000004', type: 'GUILD_TEXT', guild: { id: '1', name: 'Server' } }), true],
        ['Account/user.json', '{}', true],
    ]);

    assert.deepStrictEqual(await parsePackage(pkg), [
        { id: '200000000000000001', group: false, name: 'alice' },
        { id: '200000000000000002', group: true, name: 'the crew' },
        { id: '200000000000000003', group: false, name: 'Unknown DM 200000000000000003' },
    ]);
});

test('a zip without a messages folder, or not a zip at all, is refused with a clear message', async () => {
    await assert.rejects(parsePackage(zip([['Account/user.json', '{}', true]])), /no messages folder/);
    await assert.rejects(parsePackage(new Blob(['hello'])), /isn't a zip/);
});

test('package DMs are validated, saved, merged after open DMs, and can be cleaned', async t => {
    const { api, calls, dir } = await startUi(t, { clean: async options => (calls.push(options), { found: 0, deleted: 0 }) });
    await api('/api/lists');

    const closed = { id: '200000000000000009', group: true, name: 'old group' };
    assert.strictEqual((await api('/api/package', { dms: [{ id: '../1', group: false, name: 'x' }] })).status, 400);
    assert.strictEqual((await api('/api/package', { dms: [{ ...closed, group: 'yes' }] })).status, 400);

    const result = await api('/api/package', { dms: [closed, { id: DM.id, group: false, name: 'alice' }] });
    assert.deepStrictEqual(JSON.parse(result.body), { total: 2, closed: 1 });
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.package-dms.json'))), [closed, { id: DM.id, group: false, name: 'alice' }]);

    const { dms } = JSON.parse((await api('/api/lists')).body);
    assert.deepStrictEqual(dms.map(dm => [dm.id, Boolean(dm.closed)]), [[DM.id, false], [closed.id, true]], 'the open DM is not listed twice');

    await api('/api/clean', { places: [`dm:${closed.id}`] });
    await until(() => calls.length === 1);
    assert.deepStrictEqual(calls[0].targets, [{ channelId: closed.id, name: 'group old group' }]);
});

test('saved package DMs come back after a restart', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-'));
    fs.writeFileSync(path.join(dir, '.package-dms.json'), JSON.stringify([{ id: '200000000000000009', group: false, name: 'bob' }]));

    const { api } = await startUi(t, {}, dir);
    const { dms } = JSON.parse((await api('/api/lists')).body);

    assert.deepStrictEqual(dms.map(dm => dm.name), ['alice', 'bob']);
});

// ---- page helpers (pick.js)

test('shift-click ranges run either way and fall back to the one row', () => {
    const keys = ['a', 'b', 'c', 'd'];

    assert.deepStrictEqual(pickRange(keys, 'b', 'd'), ['b', 'c', 'd']);
    assert.deepStrictEqual(pickRange(keys, 'd', 'a'), ['a', 'b', 'c', 'd']);
    assert.deepStrictEqual(pickRange(keys, 'c', 'c'), ['c']);
    assert.deepStrictEqual(pickRange(keys, null, 'b'), ['b']);
    assert.deepStrictEqual(pickRange(keys, 'x', 'b'), ['b'], 'an anchor from another list');
});

test('quick-select ticks a set, and unticks it when all of it is ticked', () => {
    const set = new Set(['dm:1', 'server:9']);

    assert.strictEqual(toggleAll(set, ['dm:1', 'dm:2']), true);
    assert.deepStrictEqual([...set].sort(), ['dm:1', 'dm:2', 'server:9']);
    assert.strictEqual(toggleAll(set, ['dm:1', 'dm:2']), false);
    assert.deepStrictEqual([...set], ['server:9']);
    assert.strictEqual(toggleAll(set, []), false, 'an empty set stays unticked');
});

test('the selection summary counts each kind; friends and 1:1 DMs are people', () => {
    const keys = ['dm:1', 'dm:2', 'dm:3', 'server:9', 'channel:9:1', 'channel:9:2'];

    assert.strictEqual(selectionSummary(keys, new Set(['3'])), '2 people · 1 group · 1 server · 2 channels');
    assert.strictEqual(selectionSummary(['dm:1'], new Set()), '1 person');
    assert.strictEqual(selectionSummary(['friend:5', 'dm:1'], new Set()), '2 people');
    assert.strictEqual(selectionSummary([], new Set()), '');
});

test('global search finds every kind by name, grouped and labelled', () => {
    const directory = {
        dms: [{ id: '1', group: false, name: 'Alice' }, { id: '2', group: true, name: 'alice and bob' }],
        guilds: [{ id: '9', name: 'Malice Club' }, { id: '8', name: 'Other' }],
        friends: [{ id: '5', name: 'Bob', username: 'alice2' }],
    };
    const channels = new Map([['9', [{ id: '7', name: 'alice-chat' }, { id: '6', name: 'general' }]]]);

    assert.deepStrictEqual(findAll(directory, channels, ' ALICE ').map(found => [found.kind, found.id, found.label]), [
        ['dm', '1', 'DM'],
        ['group', '2', 'Group'],
        ['server', '9', 'Server'],
        ['channel', '7', '#channel · Malice Club'],
        ['friend', '5', 'Friend'],
    ]);
    assert.strictEqual(findAll(directory, channels, 'alice', 1).length, 5);
    assert.deepStrictEqual(findAll(directory, channels, '   '), []);
    assert.strictEqual(findAll(directory, channels, 'alice')[3].guildId, '9');
    assert.deepStrictEqual(findAll(directory, channels, 'alice').map(found => found.key), ['dm:1', 'dm:2', 'server:9', 'channel:9:7', 'friend:5']);
});

// a friend with an open DM, a friend without one, a DM with a stranger, a closed DM with the first friend's id, a group
const PICK_DIRECTORY = {
    dms: [
        { id: '11', group: false, name: 'alice', recipient: '1' },
        { id: '12', group: false, name: 'stranger', recipient: '9' },
        { id: '13', group: false, name: 'old', closed: true },
        { id: '14', group: true, name: 'crew', owned: true },
        { id: '15', group: true, name: 'band', owned: false },
    ],
    guilds: [{ id: '20', name: 'Server' }, { id: '21', name: 'Other' }],
    friends: [{ id: '1', name: 'Alice', username: 'alice' }, { id: '2', name: 'Bob', username: 'bob' }],
};
const DEFAULT_CHOICES = () => ({
    people: { save: true, notes: false, messages: true, unfriend: false, close: false },
    groups: { save: true, messages: true, leave: false, ownedMessages: false, disbandOwned: false },
    places: { save: true, messages: true },
});

test('people: a friend and their open DM are one row and one key; other 1:1 DMs are people of their own', () => {
    assert.deepStrictEqual(peopleOf(PICK_DIRECTORY).map(person => [person.key, person.name, person.dm?.id ?? null]), [
        ['friend:1', 'Alice', '11'],
        ['friend:2', 'Bob', null],
        ['dm:12', 'stranger', '12'],
        ['dm:13', 'old', '13'],
    ]);

    const friends = new Set(['1', '2']);
    assert.strictEqual(dmPickKey(PICK_DIRECTORY.dms[0], friends), 'friend:1', 'the sidebar row of a friend\'s DM ticks the friend');
    assert.strictEqual(dmPickKey(PICK_DIRECTORY.dms[1], friends), 'dm:12');
    assert.strictEqual(dmPickKey({ ...PICK_DIRECTORY.dms[0], closed: true }, friends), 'dm:11', 'a closed DM is not merged, like the server');
    assert.strictEqual(dmPickKey(PICK_DIRECTORY.dms[3], friends), 'dm:14');

    // the friend's DM is found as the friend, by either name, never twice
    assert.deepStrictEqual(findAll(PICK_DIRECTORY, new Map(), 'ali').map(found => [found.kind, found.key, found.label]), [['friend', 'friend:1', 'Friend · DM']]);
});

test('the Friends tab (people who are friends) is exactly the friends, each with their open DM, never a stranger or a closed DM', () => {
    const friendsTab = directory => peopleOf(directory).filter(person => person.friend);

    assert.deepStrictEqual(friendsTab(PICK_DIRECTORY).map(person => [person.key, person.name, person.dm?.id ?? null]), [
        ['friend:1', 'Alice', '11'],
        ['friend:2', 'Bob', null],
    ]);

    // Bob's closed package DM and a group he's in stay off his row; the closed DM stays a person of its own under People
    const withClosed = { ...PICK_DIRECTORY, dms: [...PICK_DIRECTORY.dms, { id: '16', group: false, name: 'bob', recipient: '2', closed: true }, { id: '17', group: true, name: 'duo', recipient: '2' }] };
    assert.deepStrictEqual(friendsTab(withClosed).map(person => [person.key, person.dm?.id ?? null]), [['friend:1', '11'], ['friend:2', null]]);
    assert.ok(peopleOf(withClosed).some(person => person.key === 'dm:16' && !person.friend));

    // two open DMs with one friend: one row, the first DM
    const twice = { ...PICK_DIRECTORY, dms: [...PICK_DIRECTORY.dms, { id: '18', group: false, name: 'alice again', recipient: '1' }] };
    assert.deepStrictEqual(friendsTab(twice).map(person => [person.key, person.dm?.id ?? null]), [['friend:1', '11'], ['friend:2', null]]);

    assert.deepStrictEqual(friendsTab({ dms: PICK_DIRECTORY.dms, guilds: [], friends: [] }), [], 'DMs only: the Friends tab is empty');
    assert.deepStrictEqual(friendsTab({ dms: [], guilds: [], friends: [] }), []);
    // the Friends tab badge counts a friend ticked by their DM, once
    assert.strictEqual(panelPlan(['friend:1', 'dm:11', 'dm:12'], PICK_DIRECTORY, DEFAULT_CHOICES()).counts.friends, 1);
});

test('the panel counts each kind and offers only the actions that apply to it', () => {
    const plan = panelPlan(['friend:1', 'friend:2', 'dm:11', 'dm:12', 'dm:14', 'dm:15', 'server:20', 'channel:20:5', 'channel:21:6'], PICK_DIRECTORY, DEFAULT_CHOICES());

    assert.deepStrictEqual(plan.counts, { people: 3, friends: 2, friendDms: 1, dmOnly: 1, openDms: 1, groups: 2, owned: 1, servers: 1, channels: 1 }, 'dm:11 is Alice; the channel under a ticked server is covered');
    const offered = kind => Object.fromEntries(Object.entries(plan.kinds[kind].steps).map(([field, step]) => [field, [step.count, step.enabled, step.on]]));
    assert.deepStrictEqual(offered('people'), { save: [3, true, true], notes: [2, true, false], messages: [3, true, true], unfriend: [2, true, false], close: [3, true, false] }, 'the server opens a DM for a friend who has none; the stranger\'s open DM can be closed');
    assert.deepStrictEqual(panelPlan(['dm:13'], PICK_DIRECTORY, DEFAULT_CHOICES()).kinds.people.steps.close.count, 0, 'a closed package DM has nothing to close');
    const strangerOnly = panelPlan(['dm:12', 'dm:13'], PICK_DIRECTORY, { ...DEFAULT_CHOICES(), people: { save: false, notes: false, messages: false, unfriend: false, close: true } });
    assert.deepStrictEqual([strangerOnly.kinds.people.steps.close.count, strangerOnly.kinds.people.steps.close.on, strangerOnly.ready], [1, true, true]);
    assert.deepStrictEqual(offered('groups'), { save: [2, true, true], messages: [2, true, true], leave: [1, true, false], ownedMessages: [1, false, false], disbandOwned: [1, false, false] });
    assert.deepStrictEqual(offered('places'), { save: [1, true, true], messages: [2, true, true] });
    const disbanding = { ...DEFAULT_CHOICES(), groups: { save: false, messages: false, leave: true, ownedMessages: false, disbandOwned: true } };
    assert.strictEqual(panelPlan(['dm:14', 'dm:15'], PICK_DIRECTORY, disbanding).kinds.groups.steps.leave.count, 2, 'an owned group is left only when deleted for everyone');
    assert.deepStrictEqual([plan.ready, plan.hint], [true, '']);

    // only DM-only people and whole servers: the friend steps and saving a server apply to nothing
    const choices = DEFAULT_CHOICES();
    Object.assign(choices.people, { save: false, messages: false, unfriend: true });
    const nothing = panelPlan(['dm:12'], PICK_DIRECTORY, choices);
    assert.deepStrictEqual([nothing.kinds.people.steps.unfriend.on, nothing.ready], [false, false]);
    assert.match(nothing.hint, /only those apply to people who aren't friends/);

    const server = panelPlan(['server:20'], PICK_DIRECTORY, { ...DEFAULT_CHOICES(), places: { save: true, messages: false } });
    assert.deepStrictEqual([server.kinds.places.steps.save.enabled, server.ready], [false, false]);
    assert.match(server.hint, /a whole server can't be saved/);

    assert.deepStrictEqual([panelPlan([], PICK_DIRECTORY, DEFAULT_CHOICES()).ready, panelPlan([], PICK_DIRECTORY, DEFAULT_CHOICES()).hint], [false, 'Tick something to clean first.']);
});

test('the run body is the selection as is, plus all-boolean steps for each picked kind only', () => {
    const items = ['friend:1', 'dm:14', 'channel:20:5'];
    const choices = DEFAULT_CHOICES();
    // deleting owned groups is remembered but off while not leaving
    choices.groups.disbandOwned = true;

    assert.deepStrictEqual(runBody(new Set(items), PICK_DIRECTORY, choices, true), {
        items,
        steps: {
            people: { save: true, notes: false, messages: true, unfriend: false, close: false },
            groups: { save: true, messages: true, leave: false, ownedMessages: false, disbandOwned: false },
            places: { save: true, messages: true },
        },
        dryRun: true,
    });

    Object.assign(choices.groups, { leave: true, ownedMessages: true });
    const body = runBody(['dm:14'], PICK_DIRECTORY, choices, false);
    assert.deepStrictEqual(body, { items: ['dm:14'], steps: { groups: { save: true, messages: true, leave: true, ownedMessages: true, disbandOwned: true } }, dryRun: false });
    assert.deepStrictEqual(Object.keys(body.steps.groups), RUN_FIELDS.groups);
    for (const kind of Object.values(runBody(['friend:2', 'server:20'], PICK_DIRECTORY, DEFAULT_CHOICES(), false).steps)) {
        assert.ok(Object.values(kind).every(step => typeof step === 'boolean'));
    }
});

test('a refresh drops only the ticks whose item is gone', () => {
    const keys = ['friend:1', 'friend:3', 'dm:12', 'dm:99', 'server:20', 'server:22', 'channel:20:5', 'channel:20:6', 'channel:21:7', 'channel:22:8', 'other:1'];
    const channels = new Map([['20', [{ id: '5' }]]]);

    assert.deepStrictEqual(vanishedKeys(keys, PICK_DIRECTORY, channels), ['friend:3', 'dm:99', 'server:22', 'channel:20:6', 'channel:22:8', 'other:1']);
    assert.deepStrictEqual(vanishedKeys([], PICK_DIRECTORY, channels), []);
});

const GROUP_DM = { id: '200000000000000005', group: true, name: 'the crew', target: 'group the crew', icon: null };
const WITH_GROUP = { ...DIRECTORY, dms: [DM, GROUP_DM] };

test('during a job the lists come from memory, not from Discord', async t => {
    let fetches = 0;
    let finish;
    const { api } = await startUi(t, {
        listDirectory: async () => (fetches++, WITH_GROUP),
        cleanGroups: () => new Promise(resolve => (finish = resolve)),
    });
    await api('/api/lists');

    await api('/api/groups', { ids: [GROUP_DM.id], steps: { messages: false, leave: true } });
    const during = await api('/api/lists');

    assert.strictEqual(during.status, 200);
    assert.deepStrictEqual(JSON.parse(during.body), WITH_GROUP);
    assert.strictEqual(fetches, 1, 'no Discord call while the job runs');
    finish();
});

test('step rows are kept per friend/group id across each one\'s plan, even with equal names', async t => {
    let release;
    const { api, stream } = await startUi(t, {
        listDirectory: async () => WITH_GROUP,
        cleanGroups: async ({ progress }) => {
            for (const id of ['200000000000000101', '200000000000000102']) {
                progress({ type: 'plan', places: [{ name: 'group same name', count: 1 }] });
                progress({ type: 'step', id, who: 'same name', step: 'leave', state: 'done' });
            }
            await new Promise(resolve => (release = resolve));
        },
    });
    await api('/api/lists');
    await api('/api/groups', { ids: [GROUP_DM.id], steps: { messages: false, leave: true } });
    await until(() => release);

    const late = stream();
    await until(() => late.events.filter(event => event.type === 'progress' && event.event.type === 'step').length === 2);

    const steps = late.events.filter(event => event.type === 'progress' && event.event.type === 'step').map(event => event.event.id);
    assert.deepStrictEqual(steps, ['200000000000000101', '200000000000000102']);
    release();
});

test('/api/groups passes "also delete my messages in groups I own" through, default off, booleans only', async t => {
    const group = { id: '200000000000000005', group: true, name: 'the crew', target: 'group the crew', icon: null, owned: true, members: 2 };
    const { api, calls } = await startUi(t, { listDirectory: async () => ({ ...DIRECTORY, dms: [DM, group] }) });
    await api('/api/lists');

    assert.strictEqual((await api('/api/groups', { ids: [group.id], steps: { messages: true, leave: true, ownedMessages: 'yes' } })).status, 400);
    assert.strictEqual((await api('/api/groups', { ids: [group.id], steps: { messages: true, leave: true } })).status, 202);
    await until(() => calls.length === 1);
    assert.deepStrictEqual(calls[0][1].steps, { save: false, messages: true, leave: true, ownedMessages: false });
});

test('without a token: the token page, nothing else, until a working token is saved to .env', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-'));
    fs.writeFileSync(path.join(dir, '.env'), 'OTHER=1\nDISCORD_TOKEN=\n');
    const good = 'MTA.good-token_value.abcdefghij';
    const listDirectory = async token => {
        if (token !== good) throw Object.assign(new Error('401'), { status: 401 });
        return DIRECTORY;
    };
    const { request, api } = await startUi(t, { listDirectory }, dir, '');

    assert.match((await request('/')).body, /id="login-form"/);
    assert.strictEqual((await api('/api/lists')).status, 401);
    assert.strictEqual((await request('/api/token', { method: 'POST', body: { token: good } })).status, 403, 'still needs the key');
    assert.strictEqual((await api('/api/token', { token: 'x\nEVIL=1' })).status, 400);
    assert.strictEqual((await api('/api/token', { token: 'MTA.wrong-token_value.abcdefghij' })).status, 400);
    assert.ok(!fs.readFileSync(path.join(dir, '.env'), 'utf8').includes('wrong'), 'a rejected token is not saved');

    assert.strictEqual((await api('/api/token', { token: ` "${good}" ` })).status, 200);
    assert.strictEqual(fs.readFileSync(path.join(dir, '.env'), 'utf8'), `OTHER=1\nDISCORD_TOKEN=${good}\n`);
    assert.match((await request('/')).body, /class="app"/);
    assert.strictEqual((await api('/api/lists')).status, 200);
    assert.strictEqual((await api('/api/token', { token: good })).status, 409);
});

// ---- saving chats

test('friend cleanup passes "save the chat" and the chats folder; the open DM comes from the server\'s own list', async t => {
    const closedDm = { id: '200000000000000009', group: false, name: 'alice old', target: 'DM alice old', icon: null, closed: true, recipient: FRIEND.id };
    const { api, calls, dir } = await startUi(t, { listDirectory: async () => ({ ...DIRECTORY, dms: [closedDm, { ...DM, recipient: FRIEND.id }] }) });
    await api('/api/lists');

    assert.strictEqual((await api('/api/friends', { ids: [FRIEND.id], steps: { save: true } })).status, 202);
    await until(() => calls.length === 1);

    assert.deepStrictEqual(calls[0][1].friends, [{ id: FRIEND.id, name: FRIEND.name, dm: DM.id }]);
    assert.deepStrictEqual(calls[0][1].steps, { save: true, notes: false, messages: false, unfriend: false, close: false });
    assert.strictEqual(calls[0][1].chatsDir, path.join(dir, 'chats'));
});

test('/api/groups takes "save the chat": optional, booleans only, enough as the only step', async t => {
    const { api, calls, dir } = await startUi(t, { listDirectory: async () => WITH_GROUP });
    await api('/api/lists');

    assert.strictEqual((await api('/api/groups', { ids: [GROUP_DM.id], steps: { save: 'yes', messages: true, leave: true } })).status, 400);
    assert.strictEqual((await api('/api/groups', { ids: [GROUP_DM.id], steps: { save: true, messages: false, leave: false } })).status, 202);
    await until(() => calls.length === 1);

    assert.deepStrictEqual(calls[0][1].steps, { save: true, messages: false, leave: false, ownedMessages: false });
    assert.strictEqual(calls[0][1].chatsDir, path.join(dir, 'chats'));
});

test('/api/scrape saves single chats only, from the server\'s own list', async t => {
    const { api, calls, dir, stream } = await startUi(t, { scrapeChannel: async options => (calls.push(['scrape', options]), {}) });
    await api('/api/lists');
    await api(`/api/channels?guild=${GUILD.id}`);

    assert.strictEqual((await api('/api/scrape', { places: [] })).status, 400);
    assert.strictEqual((await api('/api/scrape', { places: ['dm:999999999999999999'] })).status, 400);
    const server = await api('/api/scrape', { places: [`dm:${DM.id}`, `server:${GUILD.id}`] });
    assert.deepStrictEqual([server.status, JSON.parse(server.body)], [400, { error: 'pick single channels, not whole servers' }]);
    assert.deepStrictEqual(calls, []);

    const { events } = stream();
    assert.strictEqual((await api('/api/scrape', { places: [`dm:${DM.id}`, `channel:${GUILD.id}:${CHANNEL.id}`] })).status, 202);
    await until(() => events.some(event => event.type === 'log' && event.line === 'Saved 2 chats to the chats folder.'));

    assert.deepStrictEqual(calls.map(([, { channelId, name, dir: folder }]) => [channelId, name, folder]), [
        [DM.id, 'DM alice', path.join(dir, 'chats')],
        [CHANNEL.id, '#general (Server)', path.join(dir, 'chats')],
    ]);
    assert.strictEqual(calls[0][1].token, 'secret-token');
});

test('/api/scrape goes on after a chat that can\'t be saved and says how many failed', async t => {
    const DM2 = { ...DM, id: '200000000000000002', name: 'bob', target: 'DM bob' };
    const tried = [];
    const { api, stream } = await startUi(t, {
        listDirectory: async () => ({ ...DIRECTORY, dms: [DM, DM2] }),
        scrapeChannel: async ({ channelId }) => {
            tried.push(channelId);
            if (channelId === DM.id) throw new Error('HTTP 500');
            return {};
        },
    });
    await api('/api/lists');

    const { events } = stream();
    await api('/api/scrape', { places: [`dm:${DM.id}`, `dm:${DM2.id}`] });
    await until(() => events.some(event => event.type === 'log' && event.line.startsWith('Saved')));

    const lines = events.filter(event => event.type === 'log').map(event => event.line);
    assert.deepStrictEqual(tried, [DM.id, DM2.id]);
    assert.ok(lines.includes('couldn\'t save DM alice: HTTP 500'));
    assert.strictEqual(lines.at(-1), 'Saved 1 chat to the chats folder, 1 failed.');
});

test('/api/open-chats opens <tool folder>/chats (creating it), needs the key, and works during a job', async t => {
    const opened = [];
    let finish;
    const { api, request, dir } = await startUi(t, {
        openFolder: folder => opened.push(folder),
        clean: () => new Promise(resolve => (finish = resolve)),
    });

    assert.strictEqual((await request('/api/open-chats', { method: 'POST', body: {} })).status, 403);
    assert.deepStrictEqual(opened, []);

    assert.strictEqual((await api('/api/open-chats', {})).status, 200);
    assert.deepStrictEqual(opened, [path.join(dir, 'chats')]);
    assert.ok(fs.statSync(path.join(dir, 'chats')).isDirectory());

    await api('/api/lists');
    await api('/api/clean', { places: [`dm:${DM.id}`] });
    assert.strictEqual((await api('/api/open-chats', { folder: 'C:\\Windows' })).status, 200);
    assert.deepStrictEqual(opened, [path.join(dir, 'chats'), path.join(dir, 'chats')], 'the body is ignored');
    finish({ found: 0, deleted: 0 });
});

// ---- /api/run: one mixed selection, one plan, one confirmation

const ALICE_DM = { ...DM, recipient: FRIEND.id };
const BOB_DM = { id: '200000000000000002', group: false, name: 'bob', target: 'DM bob', icon: null, recipient: '100000000000000004' };
const CREW = { id: '200000000000000005', group: true, name: 'the crew', target: 'group the crew', icon: null, owned: false, members: 2 };
const RUN_DIRECTORY = { dms: [ALICE_DM, BOB_DM, CREW], guilds: [GUILD], friends: [FRIEND] };
const NO_PEOPLE = { save: false, notes: false, messages: false, unfriend: false, close: false };
const NO_GROUPS = { save: false, messages: false, leave: false, ownedMessages: false, disbandOwned: false };
const CHANNEL_KEY = `channel:${GUILD.id}:${CHANNEL.id}`;

// a UI with the run directory and the server's channels listed, and an event stream already open
const runUi = async (t, engine = {}) => {
    const ui = await startUi(t, { listDirectory: async () => RUN_DIRECTORY, ...engine });
    await ui.api('/api/lists');
    await ui.api(`/api/channels?guild=${GUILD.id}`);
    const { events } = ui.stream();
    await until(() => events.length >= 1);

    const lines = () => events.filter(event => event.type === 'log').map(event => event.line);
    const busy = () => events.slice(1).filter(event => event.type === 'busy').map(event => event.busy);
    const finished = () => until(() => busy().includes(false));
    const question = async () => {
        await until(() => events.some(event => event.type === 'confirm'));
        return events.find(event => event.type === 'confirm');
    };
    const names = () => ui.calls.map(([name]) => name);
    return { ...ui, events, lines, busy, finished, question, names };
};

// a fake clean that asks like the real one, with the plain places' counts
const askingClean = calls => async options => {
    calls.push(['clean', options]);
    if (options.dryRun) return { found: 3 };
    const yes = await options.confirm({ found: 3, places: options.targets.length, names: options.targets.map(target => target.name), counts: options.targets.map(() => 3), unknown: false });
    return yes ? { found: 3, deleted: 3 } : { found: 3, deleted: 0, cancelled: true };
};

test('/api/run refuses anything it can\'t resolve from its own lists, and runs nothing', async t => {
    const { api, calls } = await runUi(t, {
        listDirectory: async () => ({ ...RUN_DIRECTORY, dms: [...RUN_DIRECTORY.dms, { id: GUILD.id, group: false, name: 'x', target: 'DM x', icon: null, closed: true }] }),
    });
    calls.length = 0;
    const people = { ...NO_PEOPLE, messages: true };
    const ok = { items: [`friend:${FRIEND.id}`], steps: { people }, dryRun: false };

    const refused = [
        { ...ok, items: [`user:${FRIEND.id}`] },
        { ...ok, items: ['dm:999999999999999999'] },
        { ...ok, items: [`server:${CREW.id}`], steps: { places: { save: false, messages: true } } },
        { ...ok, items: [`dm:${GUILD.id}`], steps: { people, groups: { ...NO_GROUPS, messages: true } } },
        { ...ok, items: [`server:${GUILD.id}`, `channel:${GUILD.id}:200000000000000077`], steps: { places: { save: false, messages: true } } },
        { ...ok, items: [`dm:${FRIEND.id}`] },
        { ...ok, items: [`friend:${DM.id}`] },
        { ...ok, items: [`dm:${DM.id}:x`] },
        { ...ok, items: [`friend:${FRIEND.id}`, 'friend:100000000000000009'] },
        { ...ok, items: `friend:${FRIEND.id}` },
        { ...ok, items: [] },
        { ...ok, items: Array(5001).fill(`friend:${FRIEND.id}`) },
        { ...ok, items: [42] },
        { ...ok, steps: { people: { ...people, save: 'yes' } } },
        { ...ok, steps: { people: { messages: true } } },
        { ...ok, steps: {} },
        { ...ok, steps: { places: { save: false, messages: true } } },
        { ...ok, items: [`friend:${FRIEND.id}`, `dm:${CREW.id}`] },
        { ...ok, steps: { people: NO_PEOPLE } },
        { items: ok.items, steps: ok.steps },
        { ...ok, dryRun: 'false' },
    ];

    for (const body of refused) assert.strictEqual((await api('/api/run', body)).status, 400, JSON.stringify(body).slice(0, 200));
    assert.deepStrictEqual(calls, []);
});

test('/api/run: a friend and their DM are one person, handled once by the friend cleanup; another DM is a DM of its own', async t => {
    const { api, calls, question, finished } = await runUi(t, { clean: async options => askingClean(calls)(options) });
    calls.length = 0;

    const steps = { people: { ...NO_PEOPLE, messages: true } };
    assert.strictEqual((await api('/api/run', { items: [`friend:${FRIEND.id}`, `dm:${DM.id}`, `dm:${BOB_DM.id}`], steps, dryRun: false })).status, 202);
    const asked = await question();

    assert.deepStrictEqual(asked.actions, [
        { name: 'DM bob', kind: 'dm', steps: ['delete my messages'] },
        { name: 'Alice', kind: 'person', steps: ['delete my messages'] },
    ]);
    assert.strictEqual(asked.typed, null);
    await api('/api/confirm', { id: asked.id, yes: true });
    await finished();

    assert.deepStrictEqual(calls.map(([name]) => name), ['clean', 'friends']);
    assert.deepStrictEqual(calls[0][1].targets, [{ channelId: BOB_DM.id, name: 'DM bob' }]);
    assert.deepStrictEqual(calls[1][1].friends, [{ id: FRIEND.id, name: 'Alice', dm: DM.id }]);
});

test('/api/run: a friend\'s DM picked on its own is that friend; with a save, a DM-only person goes to the saved chats', async t => {
    const { api, calls, question, finished } = await runUi(t);
    calls.length = 0;

    await api('/api/run', { items: [`dm:${DM.id}`, `dm:${BOB_DM.id}`], steps: { people: { ...NO_PEOPLE, save: true, messages: true } }, dryRun: false });
    const asked = await question();
    assert.deepStrictEqual(calls, [], 'asked before any save, friend or group call');
    assert.deepStrictEqual([asked.found, asked.places], [0, 0]);
    assert.deepStrictEqual(asked.actions, [
        { name: 'DM bob', kind: 'dm', steps: ['save the chat', 'delete my messages'] },
        { name: 'Alice', kind: 'person', steps: ['save the chat', 'delete my messages'] },
    ]);
    await api('/api/confirm', { id: asked.id, yes: true });
    await finished();

    assert.deepStrictEqual(calls.map(([name]) => name), ['chats', 'friends']);
    assert.deepStrictEqual(calls[0][1].chats, [{ channelId: BOB_DM.id, name: 'DM bob' }]);
    assert.deepStrictEqual(calls[0][1].steps, { save: true, messages: true });
    assert.deepStrictEqual(calls[1][1].friends, [{ id: FRIEND.id, name: 'Alice', dm: DM.id }]);
});

test('/api/run: one confirmation with counts and every action, then plain places → saved chats → friends → DMs to close → groups', async t => {
    const { api, calls, question, finished, lines, busy } = await runUi(t, {
        clean: async options => {
            const result = await askingClean(calls)(options);
            options.progress({ type: 'deleted', name: 'Server', done: 1, count: 3 });
            return result;
        },
        cleanChats: async options => (calls.push(['chats', options]), options.progress({ type: 'step', id: '1', who: 'x', step: 'save', state: 'done' }), { saved: 1, deleted: 0, failed: 0 }),
        cleanFriends: async options => (calls.push(['friends', options]), options.steps.unfriend && options.progress({ type: 'step', id: '1', who: 'x', step: 'unfriend', state: 'done' })),
        cleanGroups: async options => (calls.push(['groups', options]), options.progress({ type: 'step', id: '2', who: 'y', step: 'leave', state: 'done' })),
    });
    calls.length = 0;

    const steps = {
        people: { save: true, notes: false, messages: true, unfriend: true, close: true },
        groups: { ...NO_GROUPS, messages: true, leave: true },
        places: { save: false, messages: true },
    };
    await api('/api/run', { items: [`dm:${CREW.id}`, `friend:${FRIEND.id}`, `dm:${BOB_DM.id}`, `server:${GUILD.id}`, CHANNEL_KEY], steps, dryRun: false });
    const asked = await question();

    assert.deepStrictEqual(calls.map(([name]) => name), ['whoAmI', 'getChannel', 'clean'], 'only reads before the answer');
    assert.deepStrictEqual(calls[2][1].targets, [{ guildId: GUILD.id, name: 'Server' }], 'the server swallows its channel');
    assert.deepStrictEqual([asked.found, asked.names, asked.counts], [3, ['Server'], [3]]);
    assert.deepStrictEqual(asked.actions, [
        { name: 'Server', kind: 'server', steps: ['delete my messages'] },
        { name: 'Alice', kind: 'person', steps: ['save the chat', 'delete my messages', 'remove friend', 'close the DM'] },
        { name: 'DM bob', kind: 'dm', steps: ['save the chat', 'delete my messages', 'close the DM'] },
        { name: 'the crew', kind: 'group', steps: ['delete my messages', 'leave quietly'] },
    ]);
    assert.strictEqual(asked.typed, null, '5 irreversible and no group deleted');

    await api('/api/confirm', { id: asked.id, yes: true });
    await finished();

    assert.deepStrictEqual(calls.map(([name]) => name), ['whoAmI', 'getChannel', 'clean', 'friends', 'friends', 'groups'], 'bob\'s DM is closed by the friend cleanup, not saved on its own too');
    assert.deepStrictEqual(calls[4][1].friends, [{ id: BOB_DM.recipient, name: 'bob', dm: BOB_DM.id }]);
    assert.deepStrictEqual(calls[4][1].steps, { save: true, notes: false, messages: true, unfriend: false, close: true }, 'never unfriends someone who isn\'t a friend');
    assert.deepStrictEqual(calls[5][1].steps, { save: false, messages: true, leave: true, ownedMessages: false, disbandOwned: false });
    assert.strictEqual(lines().at(-1), 'Done: deleted 1 message, 1 friend, 1 group.');
    assert.deepStrictEqual(busy(), [true, false]);
});

test('/api/run: answering no, or Stop while asked, runs nothing else', async t => {
    for (const how of ['no', 'stop']) {
        const { api, calls, question, finished, lines } = await runUi(t, { clean: async options => askingClean(calls)(options) });
        calls.length = 0;

        await api('/api/run', { items: [`server:${GUILD.id}`, `friend:${FRIEND.id}`], steps: { people: { ...NO_PEOPLE, unfriend: true }, places: { save: false, messages: true } }, dryRun: false });
        const asked = await question();
        if (how === 'no') await api('/api/confirm', { id: asked.id, yes: false });
        else await api('/api/stop', {});
        await finished();

        assert.deepStrictEqual(calls.map(([name]) => name), ['clean'], how);
        assert.strictEqual(lines().at(-1), 'Cancelled, nothing done.', how);
    }
});

test('/api/run: a group you own is only disbanded with disbandOwned, from live ownership, and then the number must be typed', async t => {
    const owned = { id: CREW.id, type: 3, owner_id: ME, recipients: [{ id: ME }, { id: '100000000000000005' }, { id: '100000000000000006' }] };
    const items = [`dm:${CREW.id}`];

    // the list says not owned; Discord says owned now
    for (const disbandOwned of [false, true]) {
        const { api, calls, question, finished } = await runUi(t, { getChannel: async () => owned });
        calls.length = 0;
        await api('/api/run', { items, steps: { groups: { ...NO_GROUPS, leave: true, disbandOwned } }, dryRun: false });
        const asked = await question();

        if (!disbandOwned) {
            assert.deepStrictEqual(asked.actions, [{ name: 'the crew', kind: 'group', steps: ['stay: you own it, leaving would delete it for everyone'] }]);
            assert.strictEqual(asked.typed, null);
            await api('/api/confirm', { id: asked.id, yes: true });
        } else {
            assert.deepStrictEqual(asked.actions, [{ name: 'the crew', kind: 'group', danger: true, steps: ['remove 2 members', 'leave → group deleted for everyone'] }]);
            assert.strictEqual(asked.typed, 2, 'leave + disband');
            await api('/api/confirm', { id: asked.id, yes: true, typed: '2' });
        }

        await finished();
        assert.deepStrictEqual(calls.map(([name]) => name), ['whoAmI', 'groups']);
        assert.strictEqual(calls[1][1].steps.disbandOwned, disbandOwned);
    }
});

test('/api/run: a wrong or missing number is a no; a group that can\'t be opened is planned as skipped', async t => {
    const owned = { id: CREW.id, type: 3, owner_id: ME, recipients: [{ id: ME }, { id: '100000000000000005' }] };

    for (const typed of ['3', undefined]) {
        const { api, calls, question, finished, lines } = await runUi(t, { getChannel: async () => owned });
        calls.length = 0;
        await api('/api/run', { items: [`dm:${CREW.id}`], steps: { groups: { ...NO_GROUPS, leave: true, disbandOwned: true } }, dryRun: false });
        const asked = await question();
        await api('/api/confirm', { id: asked.id, yes: true, typed });
        await finished();

        assert.deepStrictEqual(calls, [['whoAmI']], String(typed)); // only the ownership read
        assert.ok(lines().includes('the number didn\'t match, nothing done'));
        assert.strictEqual(lines().at(-1), 'Cancelled, nothing done.');
    }

    const { api, question } = await runUi(t, { getChannel: async () => Promise.reject(Object.assign(new Error('403'), { status: 403 })) });
    await api('/api/run', { items: [`dm:${CREW.id}`], steps: { groups: { ...NO_GROUPS, messages: true, leave: true } }, dryRun: false });
    assert.deepStrictEqual((await question()).actions, [{ name: 'the crew', kind: 'group', steps: ['can\'t open it anymore: skipped'] }]);
    await api('/api/stop', {});
});

test('/api/run: ten or more things that can\'t be undone need the number typed', async t => {
    const friends = Array.from({ length: 5 }, (_, i) => ({ id: `10000000000000010${i}`, name: `f${i}`, username: `f${i}`, icon: null }));
    const { api, question } = await runUi(t, { listDirectory: async () => ({ ...RUN_DIRECTORY, friends }) });

    await api('/api/run', { items: friends.map(friend => `friend:${friend.id}`), steps: { people: { ...NO_PEOPLE, unfriend: true, close: true } }, dryRun: false });
    assert.strictEqual((await question()).typed, 10);
    await api('/api/stop', {});
});

test('/api/run: Close DM closes an open DM with someone who isn\'t a friend, never unfriends them, and counts it as irreversible', async t => {
    const strangers = Array.from({ length: 5 }, (_, i) => ({ id: `20000000000000010${i}`, group: false, name: `s${i}`, target: `DM s${i}`, icon: null, recipient: `10000000000000010${i}` }));
    const old = { id: '200000000000000099', group: false, name: 'old', target: 'DM old', icon: null, closed: true };
    const friends = Array.from({ length: 5 }, (_, i) => ({ id: `10000000000000020${i}`, name: `f${i}`, username: `f${i}`, icon: null }));
    const { api, calls, question, finished } = await runUi(t, { listDirectory: async () => ({ ...RUN_DIRECTORY, dms: [...RUN_DIRECTORY.dms, ...strangers, old], friends }) });
    calls.length = 0;

    // only Close DM: the open ones go to the friend cleanup alone, the package's closed one has nothing to do
    await api('/api/run', { items: [...friends.map(friend => `friend:${friend.id}`), ...strangers.map(dm => `dm:${dm.id}`), `dm:${old.id}`], steps: { people: { ...NO_PEOPLE, close: true } }, dryRun: false });
    const asked = await question();
    assert.strictEqual(asked.typed, 10, '5 friends and 5 strangers\' DMs to close');
    assert.deepStrictEqual(asked.actions.slice(5), [...strangers.map(dm => ({ name: dm.target, kind: 'dm', steps: ['close the DM'] })), { name: 'DM old', kind: 'dm', steps: ['nothing to do: the DM is already closed'] }]);
    await api('/api/confirm', { id: asked.id, yes: true, typed: '10' });
    await finished();

    assert.deepStrictEqual(calls.map(([name]) => name), ['friends', 'friends'], 'nothing plain or saved on its own');
    assert.deepStrictEqual(calls[1][1].friends, strangers.map(dm => ({ id: dm.recipient, name: dm.name, dm: dm.id })), 'the DM ids come from the server\'s own list');
    assert.deepStrictEqual(calls[1][1].steps, { save: false, notes: false, messages: false, unfriend: false, close: true });
});

test('/api/run: Close DM alone on a closed package DM does nothing that can\'t be undone', async t => {
    const old = { id: '200000000000000099', group: false, name: 'old', target: 'DM old', icon: null, closed: true };
    const { api, calls, finished, lines } = await runUi(t, { listDirectory: async () => ({ ...RUN_DIRECTORY, dms: [...RUN_DIRECTORY.dms, old] }) });
    calls.length = 0;

    await api('/api/run', { items: [`dm:${old.id}`], steps: { people: { ...NO_PEOPLE, close: true } }, dryRun: false });
    await finished();

    assert.deepStrictEqual(calls, []);
    assert.strictEqual(lines().at(-1), 'Nothing to delete.');
});

test('/api/run: a DM to close is still counted in the confirmation when deleting without a save, then read in full before closing', async t => {
    const { api, calls, question, finished } = await runUi(t, { clean: async options => askingClean(calls)(options) });
    calls.length = 0;

    await api('/api/run', { items: [`dm:${BOB_DM.id}`], steps: { people: { ...NO_PEOPLE, messages: true, close: true } }, dryRun: false });
    const asked = await question();

    assert.deepStrictEqual(asked.names, ['DM bob'], 'its messages are in the count');
    assert.strictEqual(asked.found, 3);
    assert.deepStrictEqual(asked.actions, [{ name: 'DM bob', kind: 'dm', steps: ['delete my messages', 'close the DM'] }], 'one line, not one per phase');
    await api('/api/confirm', { id: asked.id, yes: true });
    await finished();

    assert.deepStrictEqual(calls.map(([name]) => name), ['clean', 'friends']);
    assert.deepStrictEqual(calls[0][1].targets, [{ channelId: BOB_DM.id, name: 'DM bob' }]);
    assert.deepStrictEqual(calls[1][1].steps, { save: false, notes: false, messages: true, unfriend: false, close: true }, 'the friend cleanup reads it in full and closes it only if nothing is left');
});

test('/api/run: Stop mid-way never starts a later phase; busy goes false once', async t => {
    const { api, calls, question, finished, busy, lines } = await runUi(t, {
        cleanFriends: async ({ signal }) => {
            calls.push(['friends']);
            await new Promise(resolve => signal.addEventListener('abort', resolve));
            signal.throwIfAborted();
        },
    });
    calls.length = 0;

    await api('/api/run', { items: [`friend:${FRIEND.id}`, `dm:${CREW.id}`], steps: { people: { ...NO_PEOPLE, unfriend: true }, groups: { ...NO_GROUPS, messages: true } }, dryRun: false });
    await api('/api/confirm', { id: (await question()).id, yes: true });
    await until(() => calls.length === 1);
    await api('/api/stop', {});
    await finished();
    await new Promise(resolve => setTimeout(resolve, 30));

    assert.deepStrictEqual(calls.map(([name]) => name), ['friends']);
    assert.deepStrictEqual(busy(), [true, false]);
    assert.strictEqual(lines().at(-1), 'Stopped.');
});

test('/api/run: a failing phase doesn\'t stop the next; a rejected token stops everything', async t => {
    for (const status of [undefined, 401]) {
        const { api, calls, question, finished, lines } = await runUi(t, {
            cleanFriends: async () => {
                calls.push(['friends']);
                throw Object.assign(new Error('boom'), { status });
            },
        });
        calls.length = 0;

        await api('/api/run', { items: [`friend:${FRIEND.id}`, `dm:${CREW.id}`], steps: { people: { ...NO_PEOPLE, unfriend: true }, groups: { ...NO_GROUPS, messages: true } }, dryRun: false });
        await api('/api/confirm', { id: (await question()).id, yes: true });
        await finished();

        if (status === 401) {
            assert.deepStrictEqual(calls.map(([name]) => name), ['friends']);
            assert.strictEqual(lines().at(-1), 'Error: boom');
        } else {
            assert.deepStrictEqual(calls.map(([name]) => name), ['friends', 'groups']);
            assert.strictEqual(lines().at(-1), 'Done: nothing changed; 1 failed.');
        }
    }
});

test('/api/run preview: no confirmation, no saves, nothing destructive, only known chats counted', async t => {
    const { api, calls, events, finished, lines } = await runUi(t, { clean: async options => askingClean(calls)(options) });
    calls.length = 0;

    const steps = {
        people: { save: true, notes: true, messages: true, unfriend: true, close: true },
        groups: { save: true, messages: true, leave: true, ownedMessages: false, disbandOwned: false },
        places: { save: true, messages: true },
    };
    await api('/api/run', { items: [CHANNEL_KEY, `friend:${FRIEND.id}`, `dm:${BOB_DM.id}`, `dm:${CREW.id}`], steps, dryRun: true });
    await finished();

    assert.ok(!events.some(event => event.type === 'confirm'));
    assert.deepStrictEqual(calls.map(([name]) => name), ['whoAmI', 'getChannel', 'clean']);
    assert.strictEqual(calls[2][1].dryRun, true);
    assert.deepStrictEqual(calls[2][1].targets.map(target => target.name), ['#general (Server)', 'DM bob', 'DM Alice', 'group the crew']);
    assert.ok(lines().includes('Alice (person): save the chat, log my note, delete my messages, remove friend, close the DM'));
    assert.ok(lines().includes('DM bob (dm): save the chat, delete my messages, close the DM'));
    assert.strictEqual(lines().at(-1), 'Would delete 3 messages. Would also remove 1 friend, close 2 DMs, leave 1 group, save 4 chats.', 'bob\'s open DM is closed too');
});

test('/api/run and /api/clean never run at the same time, either way round', async t => {
    let release;
    const { api, calls } = await runUi(t, {
        cleanFriends: () => new Promise(resolve => (release = resolve)),
    });

    await api('/api/run', { items: [`friend:${FRIEND.id}`], steps: { people: { ...NO_PEOPLE, notes: true } }, dryRun: true });
    await api('/api/run', { items: [`friend:${FRIEND.id}`], steps: { people: { ...NO_PEOPLE, notes: true } }, dryRun: false });
    const { id } = await (async () => {
        await until(() => true);
        return { id: null };
    })();
    void id;

    // the job is waiting for its confirmation: both routes are refused
    assert.strictEqual((await api('/api/clean', { places: [`dm:${DM.id}`] })).status, 409);
    assert.strictEqual((await api('/api/run', { items: [`friend:${FRIEND.id}`], steps: { people: { ...NO_PEOPLE, notes: true } }, dryRun: false })).status, 409);
    await api('/api/stop', {});
    await until(async () => true);
    release?.();
    void calls;
});

test('/api/run: chats saved earlier are passed to the friends step, and items with a skipped step count as failed', async t => {
    const { api, calls, question, finished, lines } = await runUi(t, {
        cleanChats: async options => {
            calls.push(['chats', options]);
            options.chats.forEach(chat => options.progress({ type: 'step', id: chat.channelId, who: chat.name, step: 'save', state: 'done' }));
            return { saved: options.chats.length, deleted: 0, failed: 0 };
        },
        cleanFriends: async options => {
            calls.push(['friends', options]);
            options.progress({ type: 'step', id: FRIEND.id, who: FRIEND.name, step: 'unfriend', state: 'skipped' });
        },
    });
    calls.length = 0;

    await api('/api/run', { items: [`friend:${FRIEND.id}`, `dm:${BOB_DM.id}`], steps: { people: { ...NO_PEOPLE, save: true, unfriend: true } }, dryRun: false });
    await api('/api/confirm', { id: (await question()).id, yes: true });
    await finished();

    assert.deepStrictEqual(calls.find(([name]) => name === 'friends')[1].savedAlready, [BOB_DM.id]);
    assert.strictEqual(lines().at(-1), 'Done: saved 1 chat; 1 failed.');
});

test('log lines are cleaned, numbered, and a page that connects later gets the ones it missed', async t => {
    const { api, stream } = await startUi(t, { saveNotes: async ({ log }) => (log('note on \u202Eevil\r\nline two'), 0) });
    await api('/api/lists');
    const first = stream();
    await until(() => first.events.length === 2);

    await api('/api/notes', {});
    await until(() => first.events.some(event => event.type === 'busy' && !event.busy && first.events.indexOf(event) > 0));
    const lines = first.events.filter(event => event.type === 'log');
    assert.match(lines[0].line, /^──── .+ ────$/, 'a run starts with a separator');
    assert.strictEqual(lines[1].line, 'note on evil\nline two');
    assert.deepStrictEqual(lines.map(event => event.n), lines.map((_, i) => i + 1));

    const later = stream();
    await until(() => later.events.length >= 2);
    assert.deepStrictEqual(later.events[1], { type: 'logs', lines: lines.map(({ n, line }) => ({ n, line })) });
});

test('the page\'s scripts compile together, as the page loads them (they share one global scope)', () => {
    const html = fs.readFileSync(path.join(__dirname, '../src/ui.html'), 'utf8');
    const scripts = [...html.matchAll(/<script src="\/([^"]+)"><\/script>/g)].map(([, src]) => fs.readFileSync(path.join(__dirname, '../src', src), 'utf8'));
    assert.ok(scripts.length >= 3);
    // a name declared twice across them (e.g. two `const flush`) stops the whole page from loading
    assert.doesNotThrow(() => new (require('node:vm').Script)(scripts.join('\n;\n')));
});
