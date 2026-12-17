const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { main: view } = require('../src/backend/viewer');
const { clean, cleanFriends, cleanGroups, cleanChats, scrapeChannel, saveNotes, listDirectory, listChannels } = require('../src/backend/clean');
const { api, setPaused, cleanLine } = require('../src/backend/api');
const { fakeDiscord, fakeSleep, reply, sf, world, mineIn, deletesSoFar, ME, OTHER, DM, GROUP, GUILD, GENERAL, ALICE, STRANGER, BOB, CAROL } = require('./support/fake-discord');

const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'clean-')), 'state.json');
const run = options => clean({ token: 'x', delay: 0, log: () => {}, sleep: fakeSleep, ...options });
const leaveGroups = options => cleanGroups({ token: 'x', groups: [{ id: GROUP, name: 'bob, carol' }], delay: 0, log: () => {}, sleep: fakeSleep, ...options });
const steps = (events, who) => events.filter(event => event.type === 'step' && event.who === who).map(event => `${event.step} ${event.state}`);

// search "lags": it hides the 5 newest server messages until the first sweep has deleted the other 25
const lagSearch = discord => {
    const realFetch = global.fetch;
    const hidden = mineIn(discord.messages, GUILD).slice(-5);

    global.fetch = async (url, options) => {
        const res = await realFetch(url, options);
        if (!url.includes('/search') || deletesSoFar(discord.calls) >= 25) return res;
        const body = await res.json();
        const messages = body.messages.filter(([m]) => !hidden.includes(m.id));
        return reply(200, { total_results: body.total_results - (body.messages.length - messages.length), messages });
    };
};

test('cleans every DM, group DM and server, paging past one search page', async () => {
    const discord = fakeDiscord();
    let asked;

    const result = await run({ confirm: async summary => (asked = summary, true) });

    // search's count includes the group's undeletable system message
    assert.deepStrictEqual(asked, { found: 36, places: 3, names: ['DM alice', 'group bob, carol', 'Server'], counts: [3, 3, 30], unknown: false });
    assert.deepStrictEqual(result, { found: 36, deleted: 35, skipped: [], failed: 0 });
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM, GROUP, GUILD));
    assert.ok(discord.calls.some(call => call.includes('max_id=')), 'second search page uses max_id');
    assert.ok(!discord.calls.some(call => call.includes('/messages?limit')), 'search mode never reads full history');
});

test('--skip leaves those places alone', async () => {
    const discord = fakeDiscord();

    await run({ skip: [GUILD, GROUP] });

    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
});

test('one target: a server, a server channel, or a group DM', async () => {
    for (const [id, expected] of [[GUILD, [GUILD]], [GENERAL, [GENERAL]], [GROUP, [GROUP]]]) {
        const discord = fakeDiscord();

        await run({ targetId: id });

        assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, ...expected), id);
    }
});

test('--full reads one channel\'s whole history instead of searching', async () => {
    const discord = fakeDiscord();
    let asked;

    const result = await run({ targetId: GENERAL, full: true, confirm: async summary => (asked = summary, true) });

    assert.deepStrictEqual(asked, { found: 0, places: 1, names: ['#general'], counts: [null], unknown: true });
    assert.strictEqual(result.deleted, 15);
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, GENERAL));
    assert.ok(!discord.calls.some(call => call.includes('/search')));
});

test('a message that can\'t be deleted is skipped; a bad token stops the run', async () => {
    // one message can never be deleted: skipped, and the run still ends (no endless re-sweeping)
    const stuck = sf(9, 3);
    let discord = fakeDiscord({ fail: (method, route) => method === 'DELETE' && route.endsWith(stuck) ? reply(403, {}) : null });
    assert.strictEqual((await run({ targetId: DM })).deleted, 2);
    assert.strictEqual(discord.calls.filter(call => call.startsWith('DELETE') && call.endsWith(stuck)).length, 2, 'tried once per sweep: sweep 2 deletes nothing, so it stops');

    // a one-off failure is picked up by the next sweep
    fakeDiscord({ fail: (method, route, calls) => method === 'DELETE' && deletesSoFar(calls) === 1 ? reply(403, {}) : null });
    assert.strictEqual((await run({ targetId: DM })).deleted, 3);

    fakeDiscord({ fail: method => method === 'DELETE' ? reply(401, {}) : null });
    await assert.rejects(run({ targetId: DM }), /401/);
});

test('a place you lost access to is skipped, the rest still cleaned', async () => {
    const discord = fakeDiscord({ fail: (method, route) => route === `/guilds/${GUILD}/messages/search` ? reply(403, {}) : null });

    const result = await run({});

    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM, GROUP));
    assert.strictEqual(result.found, 6);
});

test('waits while search is still indexing (202)', async () => {
    let indexing = true;
    const discord = fakeDiscord({ fail: (method, route) => route.endsWith('/search') && indexing ? (indexing = false, reply(202, { retry_after: 0 })) : null });

    await run({ targetId: DM });

    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
});

test('slows down on 429 and backs off on server errors and network failures', async () => {
    const failures = [() => Promise.reject(new Error('ECONNRESET')), () => reply(502, {}), () => reply(429, { retry_after: 0 })];
    const discord = fakeDiscord({ fail: method => method === 'DELETE' && failures.length ? failures.shift()() : null });
    const logs = [];

    await run({ targetId: DM, log: line => logs.push(line) });

    assert.ok(logs.includes('rate limited, slowing to 1000ms between deletes'));
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
});

test('a crash resumes where it stopped and doesn\'t revisit finished places', async () => {
    const stateFile = tmpState();

    // the token dies on the 10th delete: DM (3) and group (2) are done, the server is 4 deep
    const first = fakeDiscord({ fail: (method, route, calls) => method === 'DELETE' && deletesSoFar(calls) === 10 ? reply(401, {}) : null });
    await assert.rejects(run({ stateFile }), /401/);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(stateFile)).targets.map(t => t.name), ['Server']);

    const second = fakeDiscord({ messages: first.messages.filter(m => !first.deleted.includes(m.id)) });
    const result = await run({ stateFile });

    assert.ok(!second.calls.some(call => call.includes(DM) || call.includes(GROUP)), 'finished places not searched again');
    assert.strictEqual(result.deleted, 26);
    assert.deepStrictEqual([...first.deleted, ...second.deleted].sort(), mineIn(first.messages, DM, GROUP, GUILD));
    assert.ok(!fs.existsSync(stateFile), 'progress file removed when done');
});

test('refuses to resume progress saved by another account', async () => {
    const stateFile = tmpState();

    fakeDiscord({ fail: method => method === 'DELETE' ? reply(401, {}) : null });
    await assert.rejects(run({ stateFile }), /401/);

    const discord = fakeDiscord({ user: OTHER });
    await assert.rejects(run({ stateFile }), /another account/);
    assert.deepStrictEqual(discord.deleted, []);
});

test('rejects a malformed progress file before deleting anything', async () => {
    const stateFile = tmpState();
    const discord = fakeDiscord();
    const evil = JSON.stringify({ user: ME, cursor: '', targets: [{ name: 'x', channelId: '../../guilds/1' }] });

    for (const bad of ['{}', evil, 'not json']) {
        fs.writeFileSync(stateFile, bad);
        await assert.rejects(run({ stateFile }), /delete it to start over/);
    }

    assert.deepStrictEqual(discord.deleted, []);
});

test('nothing found, declined, or a dry run: nothing deleted and no progress file left', async () => {
    for (const options of [{ skip: [DM, GROUP, GUILD] }, { confirm: async () => false }, { dryRun: true }]) {
        const stateFile = tmpState();
        const discord = fakeDiscord();

        const result = await run({ stateFile, ...options });

        assert.deepStrictEqual(discord.deleted, []);
        assert.ok(!fs.existsSync(stateFile));
        if (options.dryRun) assert.strictEqual(result.found, 35);
        if (options.confirm) assert.strictEqual(result.cancelled, true);
    }
});

test('friend cleanup: deletes your DM messages, unfriends, closes the DM, in that order', async () => {
    const discord = fakeDiscord();

    const events = [];

    await cleanFriends({ token: 'x', friends: [{ id: ALICE, name: 'Alice' }], steps: { messages: true, unfriend: true, close: true }, delay: 0, log: () => {}, sleep: fakeSleep, progress: event => events.push(event) });

    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
    const order = discord.calls.filter(call => /^(POST|DELETE) \/(users|channels\/\d+$)/.test(call));
    assert.deepStrictEqual(order, ['POST /users/@me/channels', `DELETE /users/@me/relationships/${ALICE}`, `DELETE /channels/${DM}`]);
    assert.deepStrictEqual(steps(events, 'Alice'), ['messages start', 'messages done', 'unfriend start', 'unfriend done', 'close start', 'close done']);
    assert.ok(events.some(event => event.type === 'deleted' && event.name === 'DM Alice'), 'the DM clean reports its deletes too');
});

test('friend cleanup can log your note on each friend first', async () => {
    const discord = fakeDiscord();
    const lines = [];
    const events = [];
    const friends = [{ id: ALICE, name: 'Alice' }, { id: BOB, name: 'Bob' }];

    await cleanFriends({ token: 'x', friends, steps: { notes: true, unfriend: true }, delay: 0, log: line => lines.push(line), sleep: fakeSleep, progress: event => events.push(event) });

    assert.ok(lines.includes('your note on Alice:\n    met at\n    the con'), lines.join('|'));
    assert.ok(lines.includes('no note on Bob'));
    assert.deepStrictEqual(steps(events, 'Alice'), ['notes start', 'notes done', 'unfriend start', 'unfriend done']);
    assert.strictEqual(discord.calls.filter(call => call === 'GET /users/@me/notes').length, 1, 'one request for all notes');
});

test('friend cleanup runs only the ticked steps', async () => {
    const discord = fakeDiscord();

    await cleanFriends({ token: 'x', friends: [{ id: ALICE, name: 'Alice' }], steps: { messages: false, unfriend: true, close: false }, delay: 0, log: () => {}, sleep: fakeSleep });

    assert.deepStrictEqual(discord.deleted, []);
    assert.deepStrictEqual(discord.calls.filter(call => !call.startsWith('GET')), [`DELETE /users/@me/relationships/${ALICE}`]);
});

test('stopping a run aborts before the next delete', async () => {
    const discord = fakeDiscord();
    const controller = new AbortController();
    let seen = 0;

    await assert.rejects(run({ targetId: GUILD, signal: controller.signal, log: line => /^\d+\//.test(line) && ++seen === 3 && controller.abort() }), { name: 'AbortError' });
    assert.strictEqual(discord.deleted.length, 3);
});

test('saves notes with names, skipping empty ones', async () => {
    fakeDiscord();
    const file = tmpState();

    const count = await saveNotes({ token: 'x', file, log: () => {} });

    assert.strictEqual(count, 2);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), [
        `Alice (@alice, ${ALICE})\n    met at\n    the con\n`,
        `stranger (@stranger, ${STRANGER})\n    owes me 5\n`,
    ].join('\n'));
});

test('friend cleanup keeps the friend and the DM when the DM couldn\'t be read', async () => {
    const discord = fakeDiscord({ fail: (method, route) => method === 'GET' && route === `/channels/${DM}/messages` ? reply(403, {}) : null });

    await cleanFriends({ token: 'x', friends: [{ id: ALICE, name: 'Alice' }], steps: { messages: true, unfriend: true, close: true }, delay: 0, log: () => {}, sleep: fakeSleep });

    assert.ok(!discord.calls.some(call => call.startsWith('DELETE')), 'nothing unfriended or closed');
});

test('declining a resumed run keeps its progress file', async () => {
    const stateFile = tmpState();

    fakeDiscord({ fail: method => method === 'DELETE' ? reply(401, {}) : null });
    await assert.rejects(run({ stateFile }), /401/);

    fakeDiscord();
    assert.strictEqual((await run({ stateFile, confirm: async () => false })).cancelled, true);
    assert.ok(fs.existsSync(stateFile));
});

test('lists channels in Discord\'s order: no category first, categories by position, text before voice', async () => {
    fakeDiscord();

    const channels = await listChannels('x', GUILD);

    assert.deepStrictEqual(channels.map(c => `${c.category}/${c.name}`), ['/rules', 'Text/general', 'Text/memes', 'Text/talk', 'Voice/lounge']);
    assert.deepStrictEqual(channels.filter(c => c.voice).map(c => c.name), ['talk', 'lounge']);
});

test('the directory has DMs and groups with display names, servers and friends', async () => {
    fakeDiscord();

    const { dms, guilds, friends } = await listDirectory('x');

    // newest conversation first, like Discord's DM list
    assert.deepStrictEqual(dms.map(dm => [dm.name, dm.group, dm.target]), [['bob, carol', true, 'group bob, carol'], ['alice', false, 'DM alice']]);
    assert.deepStrictEqual(guilds.map(g => g.name), ['Server']);
    assert.deepStrictEqual(friends.map(f => [f.name, f.username]), [['Alice', 'alice']]);
});

test('an archived thread is tried once, then its other messages are skipped; other channels go on', async () => {
    // server messages alternate between #memes and #general; pretend #general is an archived thread
    const discord = fakeDiscord({
        fail: (method, route) => method === 'DELETE' && route.startsWith(`/channels/${GENERAL}/`) ? reply(400, { code: 50083, message: 'Thread is archived' }) : null,
    });
    const logs = [];

    const result = await run({ targetId: GUILD, log: line => logs.push(line) });

    const triedInThread = discord.calls.filter(call => call.startsWith(`DELETE /channels/${GENERAL}/`));
    assert.strictEqual(triedInThread.length, 1, 'only one request to the archived thread');
    assert.strictEqual(result.deleted, 15, 'every message in #memes still deleted');
    assert.ok(logs.includes(`thread is archived: skipping your other messages in channel ${GENERAL}`));
});

test('sweeps again when search missed messages the first time, without asking again', async () => {
    lagSearch(fakeDiscord());

    let asked = 0;
    const logs = [];
    const result = await run({ targetId: GUILD, confirm: async () => (++asked, true), log: line => logs.push(line) });

    assert.strictEqual(asked, 1, 'asked once, not again for the next sweep');
    assert.strictEqual(result.deleted, 30);
    assert.ok(logs.some(line => line.startsWith('Sweep 2:')));
});

test('messages already gone (search lagging behind a delete) do not count, so sweeping ends', async () => {
    let gone = 0;
    const discord = fakeDiscord({ fail: method => method === 'DELETE' && gone++ < 100 ? reply(404, {}) : null });

    const result = await run({ targetId: DM });

    assert.strictEqual(result.deleted, 0);
    assert.strictEqual(discord.calls.filter(call => call.startsWith('DELETE')).length, 3, 'one sweep, then stop');
});

test('stopping during a long rate-limit wait aborts right away', async () => {
    const controller = new AbortController();
    const discord = fakeDiscord({ fail: method => method === 'DELETE' ? (setTimeout(() => controller.abort(), 20), reply(429, { retry_after: 30 })) : null });
    const started = Date.now();

    // the real clock: this would hang for 30s if the wait ignored Stop
    await assert.rejects(run({ targetId: DM, signal: controller.signal, sleep: undefined }), { name: 'AbortError' });
    assert.ok(discord.calls.some(call => call.startsWith('DELETE')), 'stopped mid rate-limit wait');
    assert.ok(Date.now() - started < 1000, 'aborted without waiting out the rate limit');
});

test('a bucket with no requests left waits for its reset; other buckets don\'t', async () => {
    const empty = { 'X-RateLimit-Bucket': 'deletes', 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset-After': '2.5' };
    const discord = fakeDiscord({ fail: method => method === 'DELETE' ? reply(204, null, empty) : null });
    const slept = [];
    const sleep = async ms => (slept.push(ms), discord.calls.push('sleep'));

    await api('x', `/channels/${DM}/messages/${sf(9, 1)}`, { method: 'DELETE', sleep });
    await api('x', '/users/@me', { sleep });
    await api('x', `/channels/${DM}/messages/${sf(9, 2)}`, { method: 'DELETE', sleep });

    assert.deepStrictEqual(discord.calls, [
        `DELETE /channels/${DM}/messages/${sf(9, 1)}`,
        'GET /users/@me',
        'sleep',
        `DELETE /channels/${DM}/messages/${sf(9, 2)}`,
    ]);
    assert.ok(slept[0] > 2400 && slept[0] <= 2625, `waited ${slept[0]}ms for a 2.5s reset`);
});

test('a global rate limit pauses every request, not just the limited one', async () => {
    let limited = true;
    const discord = fakeDiscord({ fail: (method, route) => route === '/users/@me' && limited ? (limited = false, reply(429, { retry_after: 3, global: true })) : null });
    const slept = [];
    const gates = [];
    const sleep = ms => (slept.push(ms), discord.calls.push('sleep'), new Promise(resolve => gates.push(resolve)));
    const settle = () => new Promise(setImmediate);

    const first = api('x', '/users/@me', { sleep });
    while (!gates.length) await settle();

    const second = api('x', '/users/@me/guilds', { sleep });
    await settle();

    assert.deepStrictEqual(discord.calls, ['GET /users/@me', 'sleep', 'sleep'], 'the other route waits too');
    assert.ok(slept.every(ms => ms > 2000), `paused ${slept}ms for a 3s global limit`);

    gates.forEach(open => open());
    await Promise.all([first, second]);
    assert.deepStrictEqual(discord.calls.slice(3).sort(), ['GET /users/@me', 'GET /users/@me/guilds']);
});

test('pause holds every request until resumed; Stop still gets out', async () => {
    const discord = fakeDiscord();
    const settle = () => new Promise(setImmediate);

    setPaused(true);
    const held = api('x', '/users/@me', { sleep: fakeSleep });
    await settle();
    assert.deepStrictEqual(discord.calls, [], 'nothing sent while paused');

    setPaused(false);
    await held;
    assert.deepStrictEqual(discord.calls, ['GET /users/@me']);

    const controller = new AbortController();
    setPaused(true);
    const stopped = api('x', '/users/@me', { signal: controller.signal, sleep: fakeSleep });
    controller.abort();
    await assert.rejects(stopped, { name: 'AbortError' });
    setPaused(false);
    assert.strictEqual(discord.calls.length, 1);
});

test('group cleanup: deletes your messages in the group, then leaves it quietly', async () => {
    const discord = fakeDiscord();
    const events = [];

    await leaveGroups({ steps: { messages: true, leave: true }, progress: event => events.push(event) });

    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, GROUP));
    const leave = discord.calls.indexOf(`DELETE /channels/${GROUP}?silent=true`);
    assert.strictEqual(leave, discord.calls.length - 1, 'leaves last, after every delete');
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['messages start', 'messages done', 'leave start', 'leave done']);
});

test('group cleanup runs only the ticked steps', async () => {
    let discord = fakeDiscord();
    await leaveGroups({ steps: { messages: false, leave: true } });
    assert.deepStrictEqual(discord.calls.filter(call => !call.startsWith('GET')), [`DELETE /channels/${GROUP}?silent=true`]);

    discord = fakeDiscord();
    await leaveGroups({ steps: { messages: true, leave: false } });
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, GROUP));
    assert.ok(!discord.calls.some(call => call.endsWith('?silent=true')), 'not left');
});

test('group cleanup stays in a group it couldn\'t read', async () => {
    const discord = fakeDiscord({ fail: (method, route) => method === 'GET' && route === `/channels/${GROUP}/messages` ? reply(403, {}) : null });
    const events = [];
    const logs = [];

    await leaveGroups({ steps: { messages: true, leave: true }, progress: event => events.push(event), log: line => logs.push(line) });

    assert.ok(!discord.calls.some(call => call.startsWith('DELETE')), 'nothing deleted, group not left');
    assert.ok(logs.includes('couldn\'t delete everything in the group bob, carol, so you stay in it'));
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['messages start', 'messages skipped', 'leave skipped']);
});

test('progress: plan matching the confirm, each place with its deletes counting up, then finished', async () => {
    fakeDiscord();
    const events = [];
    let asked;

    await run({ progress: event => events.push(event), confirm: async summary => (asked = summary, true) });

    assert.deepStrictEqual(events, JSON.parse(JSON.stringify(events)), 'plain JSON');
    assert.deepStrictEqual(events[0], { type: 'plan', places: asked.names.map((name, i) => ({ name, count: asked.counts[i] })) });
    assert.deepStrictEqual(events.at(-1), { type: 'finished', found: 36, deleted: 35 });

    // the group's undeletable system message keeps search finding something, so a second sweep looks there and stops
    const flow = events.map(event => (event.name ? `${event.type} ${event.name}` : event.type)).filter((line, i, all) => line !== all[i - 1]);
    assert.deepStrictEqual(flow, [
        'plan',
        'place DM alice', 'deleted DM alice',
        'place group bob, carol', 'deleted group bob, carol',
        'place Server', 'deleted Server',
        'sweep',
        'place group bob, carol',
        'finished',
    ]);
    assert.deepStrictEqual(events.find(event => event.type === 'sweep'), { type: 'sweep', pass: 2, total: 1 });

    const done = {};
    for (const event of events.filter(e => e.type === 'deleted')) {
        assert.strictEqual(event.done, (done[event.name] ?? 0) + 1, 'counts up by one');
        assert.strictEqual(event.count, asked.counts[asked.names.indexOf(event.name)]);
        done[event.name] = event.done;
    }
    assert.deepStrictEqual(done, { 'DM alice': 3, 'group bob, carol': 2, Server: 30 });
});

test('progress: a repeat sweep is announced and done keeps counting across sweeps', async () => {
    lagSearch(fakeDiscord());
    const events = [];

    await run({ targetId: GUILD, progress: event => events.push(event) });

    assert.deepStrictEqual(events[0], { type: 'plan', places: [{ name: 'Server', count: 25 }] });
    assert.deepStrictEqual(events.filter(event => event.type === 'sweep'), [{ type: 'sweep', pass: 2, total: 5 }]);
    assert.deepStrictEqual(events.filter(event => event.type === 'deleted').at(-1), { type: 'deleted', name: 'Server', done: 30, count: 25 });
});

test('progress: declining or stopping ends with cancelled, a dry run plans with unknown counts', async () => {
    let events = [];
    fakeDiscord();
    await run({ confirm: async () => false, progress: event => events.push(event) });
    assert.deepStrictEqual(events.map(event => event.type), ['plan', 'cancelled']);

    events = [];
    fakeDiscord();
    const controller = new AbortController();
    const progress = event => (events.push(event), event.type === 'deleted' && event.done === 3 && controller.abort());
    await assert.rejects(run({ targetId: GUILD, signal: controller.signal, progress }), { name: 'AbortError' });
    assert.strictEqual(events.at(-1).type, 'cancelled');
    assert.ok(!events.some(event => event.type === 'finished'));

    events = [];
    fakeDiscord();
    await run({ dryRun: true, progress: event => events.push(event) });
    assert.deepStrictEqual(events[0], { type: 'plan', places: [{ name: 'DM alice', count: null }, { name: 'group bob, carol', count: null }, { name: 'Server', count: null }] });
    assert.deepStrictEqual(events.at(-1), { type: 'finished', found: 35, deleted: 0 });
});

test('a group is not left when any of your messages in it couldn\'t be deleted', async () => {
    // lost access mid-way: the first delete fails with 50001, the rest of the group is skipped
    const discord = fakeDiscord({ fail: method => method === 'DELETE' ? reply(403, { code: 50001, message: 'Missing Access' }) : null });
    const events = [];

    await leaveGroups({ steps: { messages: true, leave: true }, progress: event => events.push(event) });

    assert.ok(!discord.calls.some(call => call.endsWith('?silent=true')), 'not left');
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['messages start', 'messages skipped', 'leave skipped']);
});

test('before an irreversible step the whole chat is read instead of trusting search', async () => {
    let discord = fakeDiscord();
    await leaveGroups({ steps: { messages: true, leave: true } });
    assert.ok(discord.calls.some(call => call.startsWith(`GET /channels/${GROUP}/messages?`)), 'full history read');
    assert.ok(!discord.calls.some(call => call.includes('/search')), 'no search when leaving');

    // only deleting, nothing irreversible after it: the faster search is fine
    discord = fakeDiscord();
    await leaveGroups({ steps: { messages: true, leave: false } });
    assert.ok(discord.calls.some(call => call.includes(`/channels/${GROUP}/messages/search`)));

    // same for friends: unfriending reads the whole DM
    discord = fakeDiscord();
    await cleanFriends({ token: 'x', friends: [{ id: ALICE, name: 'Alice' }], steps: { messages: true, unfriend: true, close: false }, delay: 0, log: () => {}, sleep: fakeSleep });
    assert.ok(!discord.calls.some(call => call.includes('/search')));
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
});

test('step events carry the friend or group id, so equal names never share a row', async () => {
    fakeDiscord();
    const events = [];

    await leaveGroups({ steps: { messages: false, leave: true }, progress: event => events.push(event) });

    assert.ok(events.filter(event => event.type === 'step').every(event => event.id === GROUP));
});

test('leaving a group you own skips your messages, removes every member, then leaves, so it is deleted', async () => {
    const discord = fakeDiscord({ owner: ME });
    const events = [];
    const logs = [];

    await leaveGroups({ steps: { messages: true, leave: true }, progress: event => events.push(event), log: line => logs.push(line) });

    assert.deepStrictEqual(discord.deleted, [], 'no point deleting: nobody can open the group afterwards');
    assert.ok(!discord.calls.some(call => call.includes('/messages')), 'the chat is not even read');
    assert.ok(logs.includes('you own bob, carol: not deleting your messages, the group gets deleted instead'));
    assert.deepStrictEqual(discord.calls.filter(call => !call.startsWith('GET')), [
        `DELETE /channels/${GROUP}/recipients/${BOB}`, `DELETE /channels/${GROUP}/recipients/${CAROL}`, `DELETE /channels/${GROUP}?silent=true`,
    ]);
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['disband start', 'disband done', 'leave start', 'leave done']);
});

test('with "also delete my messages in groups I own", they are deleted first, then everyone removed', async () => {
    const discord = fakeDiscord({ owner: ME });
    const events = [];

    await leaveGroups({ steps: { messages: true, leave: true, ownedMessages: true }, progress: event => events.push(event) });

    const writes = discord.calls.filter(call => !call.startsWith('GET'));
    const removals = [`DELETE /channels/${GROUP}/recipients/${BOB}`, `DELETE /channels/${GROUP}/recipients/${CAROL}`];
    assert.deepStrictEqual(writes.slice(-3), [...removals, `DELETE /channels/${GROUP}?silent=true`], 'members removed after the messages, leave last');
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, GROUP));
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['messages start', 'messages done', 'disband start', 'disband done', 'leave start', 'leave done']);
});

test('leaving a group you don\'t own removes nobody', async () => {
    const discord = fakeDiscord();
    const events = [];

    await leaveGroups({ steps: { messages: false, leave: true }, progress: event => events.push(event) });

    assert.ok(!discord.calls.some(call => call.includes('/recipients/')), 'nobody removed');
    assert.ok(discord.calls.includes(`DELETE /channels/${GROUP}?silent=true`), 'still left');
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['leave start', 'leave done']);
});

test('if any member can\'t be removed from your group, you stay in it', async () => {
    const discord = fakeDiscord({ owner: ME, fail: (method, route) => route.endsWith(`/recipients/${CAROL}`) ? reply(403, { code: 50013 }) : null });
    const events = [];

    await leaveGroups({ steps: { messages: false, leave: true }, progress: event => events.push(event) });

    assert.ok(discord.calls.includes(`DELETE /channels/${GROUP}/recipients/${BOB}`));
    assert.ok(!discord.calls.some(call => call.endsWith('?silent=true')), 'not left');
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['disband start', 'disband skipped', 'leave skipped']);
});

test('nobody is removed when only deleting messages, or when your messages couldn\'t all be deleted', async () => {
    let discord = fakeDiscord({ owner: ME });
    await leaveGroups({ steps: { messages: true, leave: false } });
    assert.ok(!discord.calls.some(call => call.includes('/recipients/') || call.endsWith('?silent=true')));

    discord = fakeDiscord({ owner: ME, fail: (method, route) => method === 'GET' && route === `/channels/${GROUP}/messages` ? reply(403, {}) : null });
    await leaveGroups({ steps: { messages: true, leave: true, ownedMessages: true } });
    assert.ok(!discord.calls.some(call => call.includes('/recipients/') || call.endsWith('?silent=true')));
});

test('the directory marks groups you own and how many members they have', async () => {
    fakeDiscord({ owner: ME });
    let { dms } = await listDirectory('x');
    const group = dms.find(dm => dm.group);

    assert.strictEqual(group.owned, true);
    assert.strictEqual(group.members, 2);
    assert.strictEqual(dms.find(dm => !dm.group).owned, undefined);

    fakeDiscord();
    ({ dms } = await listDirectory('x'));
    assert.strictEqual(dms.find(dm => dm.group).owned, false);
});

test('a group you can no longer open is skipped, and the run goes on', async () => {
    const discord = fakeDiscord({ fail: (method, route) => method === 'GET' && route === `/channels/${GROUP}` ? reply(403, {}) : null });
    const events = [];

    await leaveGroups({ steps: { messages: true, leave: true }, progress: event => events.push(event) });

    assert.ok(!discord.calls.some(call => call.startsWith('DELETE')));
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['leave skipped']);
});

test('a search rate limit waits it out but does not slow down deleting', async () => {
    let limited = false;
    fakeDiscord({ fail: (method, route) => route.endsWith('/search') && !limited ? (limited = true, reply(429, { retry_after: 0 })) : null });
    const logs = [];

    const result = await run({ targetId: DM, log: line => logs.push(line) });

    assert.ok(limited, 'search was rate limited once');
    assert.ok(!logs.some(line => line.startsWith('rate limited, slowing')), 'delete pace untouched');
    assert.strictEqual(result.deleted, 3);
});

test('an empty search page while Discord still reports matches is waited out, not taken as "done"', async () => {
    let held = 2;
    const discord = fakeDiscord({
        fail: (method, route) => route.endsWith('/search') && held > 0 ? (held--, reply(200, { total_results: 3, messages: [] })) : null,
    });
    const logs = [];

    const result = await run({ targetId: DM, log: line => logs.push(line) });

    assert.strictEqual(result.deleted, 3);
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
    assert.ok(logs.some(line => line.includes('Discord is holding back results')));
});

test('if search keeps holding back results, the run stops with a clear error instead of "deleted 0"', async () => {
    fakeDiscord({ fail: (method, route) => route.endsWith('/search') ? reply(200, { total_results: 3, messages: [] }) : null });

    await assert.rejects(run({ targetId: DM }), /won't return them right now/);
});

// ---- saving chats

const chatsDir = t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chats-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const scrape = options => scrapeChannel({ token: 'x', channelId: DM, name: 'DM alice', log: () => {}, sleep: fakeSleep, ...options });
const friendFlow = options => cleanFriends({ token: 'x', friends: [{ id: ALICE, name: 'Alice' }], delay: 0, log: () => {}, sleep: fakeSleep, ...options });
const readJsonl = folder => fs.readFileSync(path.join(folder, 'messages.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const chatLines = folder => fs.readFileSync(path.join(folder, 'chat.txt'), 'utf8').split('\n');
const onlyFolder = dir => {
    const entries = fs.readdirSync(dir);
    assert.strictEqual(entries.length, 1, entries.join(', '));
    return path.join(dir, entries[0]);
};
const CDN_FAIL = status => (method, route) => (route.startsWith('/attachments/') ? reply(status, {}) : null);

test('saving a chat keeps both sides, newest first in messages.jsonl and oldest first in chat.txt, with its files', async t => {
    const discord = fakeDiscord();
    const dir = chatsDir(t);

    const saved = await scrape({ dir, me: ME });

    assert.strictEqual(saved.folder, onlyFolder(dir));
    assert.match(path.basename(saved.folder), new RegExp(`^${DM}-\\d{4}-\\d\\d-\\d\\dT\\d\\d-\\d\\d-\\d\\d$`));
    assert.deepStrictEqual([saved.count, saved.missingFiles, saved.newest], [5, 0, sf(9, 5)]);
    assert.deepStrictEqual(readJsonl(saved.folder), JSON.parse(JSON.stringify(discord.messages.filter(m => m.channel_id === DM).reverse())), 'raw, as read');
    assert.deepStrictEqual(saved.mine.map(m => m.id).sort(), mineIn(discord.messages, DM));
    assert.deepStrictEqual(Object.keys(saved.mine[0]), ['id', 'channel_id', 'author', 'type', 'content', 'timestamp']);

    const lines = chatLines(saved.folder);
    assert.deepStrictEqual(lines.slice(0, 2), ['DM alice', `Channel: ${DM}`]);
    assert.deepStrictEqual(lines.slice(3), [
        'Messages: 5', '',
        `[t] ${ME}: m1`, `    [file: files/${sf(5, 1)}.png (cat.png)]`,
        `[t] ${ME}: m2`, `[t] ${ME}: m3`,
        `[t] ${OTHER}: m4`, `    [file: files/${sf(5, 2)}.txt (notes.txt)]`,
        `[t] ${OTHER}: m5`, '',
    ]);

    assert.deepStrictEqual(discord.downloads.map(d => d.auth), [false, false], 'files are fetched without your token');
    assert.strictEqual(fs.readFileSync(path.join(saved.folder, 'files', `${sf(5, 1)}.png`), 'utf8'), `bytes of /attachments/${DM}/${sf(5, 1)}/cat.png`);
    assert.ok(!discord.calls.some(call => call.includes('/search')));
});

test('a file whose size is not a multiple of 100 bytes still saves (download timeout must be a whole number of ms)', async t => {
    const messages = world();
    messages[0].attachments[0].size = 2_346_475;
    fakeDiscord({ messages });

    const saved = await scrape({ dir: chatsDir(t) });

    assert.strictEqual(saved.missingFiles, 0);
});

test('a file that is gone (404) or not on Discord\'s CDN is noted as missing; the save still succeeds', async t => {
    const messages = world();
    messages[0].attachments[0].url = 'https://evil.example/cat.png';
    const discord = fakeDiscord({ messages, fail: CDN_FAIL(404) });
    const dir = chatsDir(t);

    const saved = await scrape({ dir });

    assert.strictEqual(saved.missingFiles, 2);
    assert.deepStrictEqual(discord.downloads.map(d => new URL(d.url).host), ['cdn.discordapp.com'], 'the other host is never fetched');
    assert.deepStrictEqual(fs.readdirSync(path.join(saved.folder, 'files')), []);
    assert.ok(chatLines(saved.folder).includes('    [file missing: cat.png]'));
    assert.ok(chatLines(saved.folder).includes('    [file missing: notes.txt]'));
});

test('a file that keeps failing (5xx) fails the save after 3 retries and leaves no folder behind', async t => {
    const discord = fakeDiscord({ fail: CDN_FAIL(502) });
    const dir = chatsDir(t);

    await assert.rejects(scrape({ dir }), /couldn't download/);

    assert.strictEqual(discord.downloads.length, 4);
    assert.deepStrictEqual(fs.readdirSync(dir), [], 'no folder, no .tmp');
});

test('stopping during a save leaves no folder behind', async t => {
    fakeDiscord();
    const dir = chatsDir(t);
    const controller = new AbortController();

    await assert.rejects(scrape({ dir, signal: controller.signal, progress: () => controller.abort() }), { name: 'AbortError' });

    assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('friend cleanup with a save: save → delete from that same read → unfriend → close, no second read, no search', async t => {
    const discord = fakeDiscord();
    const dir = chatsDir(t);
    const events = [];

    await friendFlow({ steps: { save: true, messages: true, unfriend: true, close: true }, chatsDir: dir, progress: event => events.push(event) });

    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
    assert.deepStrictEqual(discord.calls.filter(call => call.startsWith(`GET /channels/${DM}/messages`)), [
        `GET /channels/${DM}/messages?limit=100`,
        `GET /channels/${DM}/messages?limit=100&after=${sf(9, 5)}`,
    ], 'one full read (a short page ends it), then one check for anything newer');
    assert.ok(!discord.calls.some(call => call.includes('/search')));
    assert.strictEqual(discord.calls.filter(call => call === 'GET /users/@me').length, 1);
    assert.deepStrictEqual(steps(events, 'Alice'), ['save start', 'save done', 'messages start', 'messages done', 'unfriend start', 'unfriend done', 'close start', 'close done']);
    assert.ok(events.some(event => event.type === 'scraped' && event.name === 'DM Alice' && event.saved));
    assert.strictEqual(readJsonl(onlyFolder(dir)).length, 5);
});

test('a message sent after the save is added to it, then deleted, before unfriending', async t => {
    const mine = { id: sf(9, 100), channel_id: DM, author: { id: ME }, type: 0, content: 'late mine', timestamp: 't2' };
    const theirs = { id: sf(9, 101), channel_id: DM, author: { id: OTHER, username: 'alice' }, type: 0, content: 'late theirs', timestamp: 't2' };
    let sent = false;
    const discord = fakeDiscord({ fail: method => (method === 'DELETE' && !sent && (sent = true, discord.messages.push(mine, theirs)), null) });
    const dir = chatsDir(t);

    await friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir });

    const folder = onlyFolder(dir);
    assert.deepStrictEqual(readJsonl(folder).slice(-2).map(m => m.id), [mine.id, theirs.id]);
    assert.deepStrictEqual(chatLines(folder).slice(-3), [`[t2] ${ME}: late mine`, '[t2] alice: late theirs', '']);
    assert.ok(discord.deleted.includes(mine.id) && !discord.deleted.includes(theirs.id));
    assert.ok(discord.calls.indexOf(`DELETE /channels/${DM}/messages/${mine.id}`) < discord.calls.indexOf(`DELETE /users/@me/relationships/${ALICE}`));
});

test('a failed save skips deleting, unfriending and closing', async t => {
    const discord = fakeDiscord({ fail: CDN_FAIL(500) });
    const dir = chatsDir(t);
    const events = [];

    await friendFlow({ steps: { save: true, messages: true, unfriend: true, close: true }, chatsDir: dir, progress: event => events.push(event) });

    assert.ok(!discord.calls.some(call => call.startsWith('DELETE')), 'nothing deleted, unfriended or closed');
    assert.deepStrictEqual(steps(events, 'Alice'), ['save start', 'save skipped', 'messages skipped', 'unfriend skipped', 'close skipped']);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('an already open DM needs no request to open it, and who you are is asked once for every friend', async t => {
    const discord = fakeDiscord();
    const dir = chatsDir(t);
    const friends = [{ id: ALICE, name: 'Alice', dm: DM }, { id: BOB, name: 'Bob', dm: GROUP }];

    await friendFlow({ friends, steps: { save: true, messages: true }, chatsDir: dir });

    assert.ok(!discord.calls.includes('POST /users/@me/channels'));
    assert.strictEqual(discord.calls.filter(call => call === 'GET /users/@me').length, 1);
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM, GROUP));
    assert.strictEqual(fs.readdirSync(dir).length, 2);
});

test('saving needs a chats folder', async () => {
    fakeDiscord();
    await assert.rejects(friendFlow({ steps: { save: true } }), /folder/);
    await assert.rejects(leaveGroups({ steps: { save: true } }), /folder/);
});

test('group cleanup with a save: saved first (system messages too), then your messages deleted from that read, then left', async t => {
    const discord = fakeDiscord();
    const dir = chatsDir(t);
    const events = [];

    await leaveGroups({ steps: { save: true, messages: true, leave: true }, chatsDir: dir, progress: event => events.push(event) });

    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, GROUP));
    assert.ok(!discord.calls.some(call => call.includes('/search')));
    assert.strictEqual(discord.calls.at(-1), `DELETE /channels/${GROUP}?silent=true`);
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['save start', 'save done', 'messages start', 'messages done', 'leave start', 'leave done']);
    assert.ok(chatLines(onlyFolder(dir)).includes('[t] * system message (type 6)'));
});

test('a group whose save failed is not cleaned or left; a group you own is still saved', async t => {
    let discord = fakeDiscord({ fail: CDN_FAIL(500), messages: [{ id: sf(9, 1), channel_id: GROUP, author: { id: ME }, type: 0, content: 'x', timestamp: 't', attachments: [{ id: sf(5, 9), filename: 'a.png', url: 'https://cdn.discordapp.com/attachments/1/2/a.png' }] }] });
    await leaveGroups({ steps: { save: true, messages: true, leave: true }, chatsDir: chatsDir(t) });
    assert.ok(!discord.calls.some(call => call.startsWith('DELETE')));

    discord = fakeDiscord({ owner: ME });
    const dir = chatsDir(t);
    await leaveGroups({ steps: { save: true, messages: true, leave: true }, chatsDir: dir });
    assert.strictEqual(readJsonl(onlyFolder(dir)).length, 3);
    assert.deepStrictEqual(discord.deleted, [], 'your messages in a group you own are still kept');
});

test('known messages only for one channel without a progress file, and only your own from that channel', async () => {
    const discord = fakeDiscord();
    const target = { channelId: DM, name: 'DM alice' };
    const mine = discord.messages.find(m => m.channel_id === DM && m.author.id === ME);
    const theirs = discord.messages.find(m => m.channel_id === DM && m.author.id === OTHER);

    await assert.rejects(run({ targets: [target], known: [], stateFile: tmpState() }), /exactly one channel/);
    await assert.rejects(run({ targets: [target, { channelId: GROUP, name: 'g' }], known: [] }), /exactly one channel/);
    await assert.rejects(run({ targets: [target], known: [{ ...mine, channel_id: GROUP }] }), /your own, from that channel/);
    await assert.rejects(run({ targets: [target], known: [theirs] }), /your own, from that channel/);
    assert.deepStrictEqual(discord.deleted, []);

    const result = await run({ targets: [target], known: [mine], after: sf(9, 5) });
    assert.deepStrictEqual([result.found, result.deleted, discord.deleted], [1, 1, [mine.id]], 'only the known ones, nothing newer');
});

// ---- saving chats: edge cases

const dmMsg = (n, { author = ME, type = 0, attachments } = {}) => ({ id: sf(9, n), channel_id: DM, author: { id: author }, type, content: `c${n}`, timestamp: 't', ...(attachments && { attachments }) });

test('an empty chat still gets a folder; deleting from it reads after=0 once and deletes nothing', async t => {
    const discord = fakeDiscord({ messages: [] });
    const dir = chatsDir(t);
    const events = [];

    await friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir, progress: event => events.push(event) });

    const folder = onlyFolder(dir);
    assert.ok(!folder.endsWith('.tmp'));
    assert.strictEqual(fs.readFileSync(path.join(folder, 'messages.jsonl'), 'utf8'), '');
    assert.deepStrictEqual(fs.readdirSync(path.join(folder, 'files')), []);
    assert.deepStrictEqual(chatLines(folder).slice(3), ['Messages: 0', '', '']);
    assert.deepStrictEqual(discord.calls.filter(call => call.startsWith(`GET /channels/${DM}/messages`)), [
        `GET /channels/${DM}/messages?limit=100`,
        `GET /channels/${DM}/messages?limit=100&after=0`,
    ]);
    assert.deepStrictEqual(discord.deleted, []);
    assert.deepStrictEqual(steps(events, 'Alice'), ['save start', 'save done', 'messages start', 'messages done', 'unfriend start', 'unfriend done']);
});

test('scrapeChannel on an empty chat returns newest "0" and nothing of yours', async t => {
    fakeDiscord({ messages: [] });
    const saved = await scrape({ dir: chatsDir(t), me: ME });
    assert.deepStrictEqual([saved.count, saved.newest, saved.mine, saved.missingFiles], [0, '0', [], 0]);
});

test('your system messages are saved but are not "mine" and are never deleted', async t => {
    const messages = [dmMsg(1), dmMsg(2, { type: 7 }), dmMsg(3, { type: 19 }), dmMsg(4, { type: 3 })];
    const discord = fakeDiscord({ messages });
    const dir = chatsDir(t);

    await friendFlow({ steps: { save: true, messages: true }, chatsDir: dir });

    assert.deepStrictEqual(discord.deleted.sort(), [sf(9, 1), sf(9, 3)], 'normal messages and replies only');
    const lines = chatLines(onlyFolder(dir));
    assert.ok(lines.includes('[t] * system message (type 7)') && lines.includes('[t] * system message (type 3)'));
    assert.ok(lines.includes(`[t] ${ME}: c3`), 'a reply is a normal line');
});

test('more than 100 messages after the save: every newer page is appended in order, only yours deleted, then it stops', async t => {
    const initial = [dmMsg(1), dmMsg(2, { author: OTHER })];
    // 250 late ones: mine, theirs and my system messages mixed, so it takes 3 `after` pages
    const late = Array.from({ length: 250 }, (_, i) => dmMsg(1000 + i, { author: i % 3 === 1 ? OTHER : ME, type: i % 3 === 2 ? 7 : 0 }));
    let sent = false;
    const discord = fakeDiscord({ messages: initial, fail: method => (method === 'DELETE' && !sent && (sent = true, discord.messages.push(...late)), null) });
    const dir = chatsDir(t);

    await friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir });

    const tail = discord.calls.filter(call => call.includes('&after='));
    assert.deepStrictEqual(tail, [
        `GET /channels/${DM}/messages?limit=100&after=${sf(9, 2)}`,
        `GET /channels/${DM}/messages?limit=100&after=${sf(9, 1099)}`,
        `GET /channels/${DM}/messages?limit=100&after=${sf(9, 1199)}`,
        `GET /channels/${DM}/messages?limit=100&after=${sf(9, 1249)}`,
    ]);

    const folder = onlyFolder(dir);
    const ids = readJsonl(folder).map(m => m.id);
    assert.deepStrictEqual(ids.slice(2), late.map(m => m.id), 'appended oldest first, once each');
    assert.strictEqual(chatLines(folder).filter(line => line.startsWith('[t]')).length, 252);
    assert.strictEqual(chatLines(folder).at(-2), `[t] ${ME}: c1249`);

    const lateMine = late.filter(m => m.author.id === ME && m.type === 0).map(m => m.id);
    assert.deepStrictEqual(discord.deleted.sort(), [sf(9, 1), ...lateMine].sort());
    assert.ok(discord.calls.at(-1).startsWith('DELETE /users/@me/relationships/'), 'unfriended after everything');
});

test('attachment names: odd extensions are dropped, a non-id attachment is missing, nothing is written outside files/', async t => {
    const at = (id, filename) => ({ id, filename, url: `https://cdn.discordapp.com/attachments/${DM}/${id}/x` });
    const names = { 1: 'evil.exe/../x', 2: '..', 3: 'a.', 4: `x.${'a'.repeat(11)}`, 5: '../../etc/passwd', 6: 'ok.JPEG', 7: undefined, 8: 'a.b/c.d\\e.sh', 9: '.bashrc' };
    const attachments = Object.entries(names).map(([n, filename]) => at(sf(5, n), filename));
    attachments.push(at('../../../escaped', 'bad.png'), at('123', 'short.png'));
    const discord = fakeDiscord({ messages: [dmMsg(1, { attachments })] });
    const dir = chatsDir(t);

    const saved = await scrape({ dir });

    assert.strictEqual(saved.missingFiles, 2, 'the two attachments without a real id');
    assert.strictEqual(discord.downloads.length, 9);
    assert.deepStrictEqual(fs.readdirSync(path.join(saved.folder, 'files')).sort(), [
        sf(5, 1), sf(5, 2), sf(5, 3), sf(5, 4), sf(5, 5), `${sf(5, 6)}.JPEG`, sf(5, 7), `${sf(5, 8)}.sh`, sf(5, 9),
    ].sort());
    assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(saved.folder)], 'nothing escaped the chat folder');
    assert.deepStrictEqual(fs.readdirSync(saved.folder).sort(), ['chat.html', 'chat.txt', 'files', 'messages.jsonl', 'meta.json']);
    assert.ok(chatLines(saved.folder).includes('    [file missing: bad.png]'));
});

test('a dry run with known messages deletes nothing and does not touch the saved chat', async t => {
    const discord = fakeDiscord({ messages: [dmMsg(1), dmMsg(2), dmMsg(3, { author: OTHER })] });
    const saved = await scrape({ dir: chatsDir(t), me: ME });
    discord.messages.push(dmMsg(4));
    let appended = 0;

    const result = await run({ targets: [{ channelId: DM, name: 'DM alice' }], known: saved.mine, after: saved.newest, onTail: async () => appended++, dryRun: true });

    assert.deepStrictEqual(discord.deleted, []);
    assert.ok(!discord.calls.some(call => call.startsWith('DELETE')));
    assert.strictEqual(appended, 0);
    assert.strictEqual(result.deleted, 0);
    assert.strictEqual(readJsonl(saved.folder).length, 3);
});

test('known messages from another author are refused before any delete, even mixed in with yours', async () => {
    const discord = fakeDiscord({ messages: [dmMsg(1), dmMsg(2, { author: OTHER })] });
    const [mine, theirs] = discord.messages;

    await assert.rejects(run({ targets: [{ channelId: DM, name: 'DM alice' }], known: [mine, theirs] }), /your own/);
    await assert.rejects(run({ targets: [{ channelId: DM, name: 'DM alice' }], known: [mine, { ...mine, id: '../../x' }] }), /your own/);
    await assert.rejects(run({ targets: [{ channelId: DM, name: 'DM alice' }], known: [{ ...mine, type: 7 }] }), /your own/);
    assert.ok(!discord.calls.some(call => call.startsWith('DELETE')));
});

test('a group you own, saved without "delete my messages in groups I own": saved, nothing deleted, still disbanded and left', async t => {
    const discord = fakeDiscord({ owner: ME });
    const dir = chatsDir(t);
    const events = [];

    await leaveGroups({ steps: { save: true, messages: true, leave: true }, chatsDir: dir, progress: event => events.push(event) });

    assert.strictEqual(readJsonl(onlyFolder(dir)).length, 3);
    assert.deepStrictEqual(discord.deleted, []);
    assert.deepStrictEqual(discord.calls.filter(call => call.startsWith('DELETE')), [
        `DELETE /channels/${GROUP}/recipients/${BOB}`, `DELETE /channels/${GROUP}/recipients/${CAROL}`, `DELETE /channels/${GROUP}?silent=true`,
    ]);
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['save start', 'save done', 'disband start', 'disband done', 'leave start', 'leave done']);
});

test('stopping while newer messages are being checked: the save stays, nothing more is deleted, no unfriend', async t => {
    const controller = new AbortController();
    const late = Array.from({ length: 150 }, (_, i) => dmMsg(1000 + i));
    let sent = false;
    // abort as the second `after` page is read
    const discord = fakeDiscord({
        messages: [dmMsg(1)],
        fail: (method, route, calls) => {
            if (method === 'DELETE' && !sent) (sent = true, discord.messages.push(...late));
            if (calls.filter(call => call.includes('&after=')).length === 2) controller.abort();
            return null;
        },
    });
    const dir = chatsDir(t);
    const events = [];

    await assert.rejects(friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir, signal: controller.signal, progress: event => events.push(event) }), { name: 'AbortError' });

    const folder = onlyFolder(dir);
    assert.ok(!folder.endsWith('.tmp'), 'the finished save is kept');
    assert.ok(readJsonl(folder).length >= 101, 'the first newer page was saved before stopping');
    assert.ok(discord.deleted.length <= 101, 'nothing past the first newer page');
    assert.ok(discord.deleted.every(id => readJsonl(folder).some(m => m.id === id)), 'everything deleted is in the save');
    assert.ok(!discord.calls.some(call => call.includes('/relationships/')), 'not unfriended');
    assert.ok(events.some(event => event.type === 'cancelled'));
});

test('saving the same chat twice in one second gives two saves, the first untouched', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-01-01T00:00:00Z') });
    fakeDiscord({ messages: [dmMsg(1)] });
    const dir = chatsDir(t);

    const first = await scrape({ dir, me: ME });
    const second = await scrape({ dir, me: ME });

    assert.notStrictEqual(second.folder, first.folder);
    assert.strictEqual(readJsonl(first.folder).length, 1, 'first save untouched');
    assert.ok(fs.readdirSync(dir).every(name => !name.endsWith('.tmp')), 'no .tmp left');
});

test('if saving a newer message fails, it is not deleted and the friend is not unfriended', async t => {
    const late = dmMsg(100, { attachments: [{ id: sf(5, 77), filename: 'late.png', url: `https://cdn.discordapp.com/attachments/${DM}/${sf(5, 77)}/late.png` }] });
    let sent = false;
    const discord = fakeDiscord({
        messages: [dmMsg(1)],
        fail: (method, route) => {
            if (method === 'DELETE' && !sent) (sent = true, discord.messages.push(late));
            return route.includes(sf(5, 77)) ? reply(500, {}) : null;
        },
    });
    const dir = chatsDir(t);

    await assert.rejects(friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir }), /couldn't download/);

    assert.deepStrictEqual(discord.deleted, [sf(9, 1)], 'only what the first read saved');
    assert.ok(!discord.calls.some(call => call.includes('/relationships/')));
    const folder = onlyFolder(dir);
    // messages.jsonl and chat.txt must agree on what was saved
    const txtIds = chatLines(folder).filter(line => line.startsWith('[t]')).map(line => sf(9, line.match(/c(\d+)$/)[1]));
    assert.deepStrictEqual(readJsonl(folder).map(m => m.id), txtIds, 'messages.jsonl and chat.txt disagree');
});

test('a newer message with an id that is not a real id never reaches a delete path', async t => {
    const discord = fakeDiscord({ messages: [dmMsg(1)] });
    const realFetch = global.fetch;
    let sent = false;
    // Discord answering the first check for newer messages with a malformed id of yours
    global.fetch = async (url, options) => {
        const res = await realFetch(url, options);
        if (!url.includes("&after=") || sent) return res;
        sent = true;
        return reply(200, [{ ...dmMsg(100), id: "../../users/@me/relationships/" + ALICE }]);
    };

    await friendFlow({ steps: { save: true, messages: true }, chatsDir: chatsDir(t) }).catch(() => {});

    assert.deepStrictEqual(discord.calls.filter(call => call.startsWith("DELETE")), [`DELETE /channels/${DM}/messages/${sf(9, 1)}`]);
});

test('files Windows acts on just by showing the folder (shortcuts, .scf, themes) are saved as .bin', async t => {
    const risky = ['a.url', 'b.SCF', 'c.lnk', 'd.website', 'e.theme', 'f.themepack'];
    const attachments = risky.map((filename, i) => ({ id: sf(5, 20 + i), filename, url: `https://cdn.discordapp.com/attachments/${DM}/${sf(5, 20 + i)}/x` }));
    fakeDiscord({ messages: [dmMsg(1, { attachments })] });
    const dir = chatsDir(t);

    const saved = await scrape({ dir, me: ME });

    assert.deepStrictEqual(fs.readdirSync(path.join(saved.folder, 'files')).sort(), risky.map((_, i) => `${sf(5, 20 + i)}.bin`).sort());
    assert.ok(chatLines(saved.folder).includes(`    [file: files/${sf(5, 20)}.bin (a.url)]`));
});

test('downloaded files carry the Mark of the Web on Windows', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
    fakeDiscord();
    const saved = await scrape({ dir: chatsDir(t), me: ME });

    assert.strictEqual(fs.readFileSync(path.join(saved.folder, 'files', `${sf(5, 1)}.png:Zone.Identifier`), 'utf8'), '[ZoneTransfer]\r\nZoneId=3\r\n');
});

test('a file link that redirects off Discord\'s CDN is noted as missing and nothing is kept', async t => {
    const redirected = () => Object.defineProperty(new Response('foreign bytes'), 'url', { value: 'https://evil.example/cat.png' });
    fakeDiscord({ fail: (method, route) => (route.startsWith('/attachments/') ? redirected() : null) });

    const saved = await scrape({ dir: chatsDir(t), me: ME });

    assert.strictEqual(saved.missingFiles, 2);
    assert.deepStrictEqual(fs.readdirSync(path.join(saved.folder, 'files')), []);
});

test('chat.txt is plain text: a lone \\r, a control or escape sequence in a message, name or file can\'t fake a line', async t => {
    const msg = {
        ...dmMsg(1, { attachments: [{ id: sf(5, 1), filename: 'a\r[t] x: fake.png', url: 'https://evil.example/x' }] }),
        author: { id: ME, global_name: 'Ev\x1b[2Kil\rName' },
        content: 'hi\r[t] Bob: forged\r\nsecond\x07',
    };
    const discord = fakeDiscord({ messages: [msg] });

    const saved = await scrape({ dir: chatsDir(t), me: ME, name: 'DM\r\nalice\x1b' });

    const lines = chatLines(saved.folder);
    assert.strictEqual(lines[0], 'DM alice');
    assert.deepStrictEqual(lines.slice(5), ['[t] Ev[2Kil Name: hi', '    [t] Bob: forged', '    second', '    [file missing: a [t] x: fake.png]', '']);
    assert.deepStrictEqual(readJsonl(saved.folder)[0].content, discord.messages[0].content, 'messages.jsonl stays raw');
});

test('a save on its own asks nothing about who you are: one request per 100 messages', async t => {
    const discord = fakeDiscord();

    await scrape({ dir: chatsDir(t) });

    assert.deepStrictEqual(discord.calls.filter(call => call.startsWith('GET /')), [`GET /channels/${DM}/messages?limit=100`]);
});

test('a token that stops working during a save ends the friend run instead of going on to the next friend', async t => {
    const discord = fakeDiscord({ fail: (method, route) => route.startsWith(`/channels/${DM}/messages`) ? reply(401, { message: '401: Unauthorized' }) : null });

    await assert.rejects(friendFlow({ friends: [{ id: ALICE, name: 'Alice' }, { id: ALICE, name: 'Alice again' }], steps: { save: true, messages: true, unfriend: true }, chatsDir: chatsDir(t) }), /401/);

    assert.strictEqual(discord.calls.filter(call => call.startsWith(`GET /channels/${DM}/messages`)).length, 1);
    assert.deepStrictEqual(discord.deleted, []);
    assert.ok(!discord.calls.some(call => call.startsWith('DELETE /users/@me/relationships')));
});

// ---- a finished save is never deleted because Windows held its folder

// renaming the save's .tmp folder fails with each of these codes once (or always), then really renames;
// the page files render() renames into place inside it go through untouched
const lockFolder = (t, codes, always = false) => {
    const real = fs.renameSync;
    const failures = [...codes];
    const tries = { count: 0 };
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (!String(from).endsWith('.tmp')) return real(from, to);
        tries.count++;
        if (failures.length || always) throw Object.assign(new Error(`${codes[0]}: locked`), { code: failures.shift() ?? codes[0] });
        return real(from, to);
    });
    return tries;
};
const countingSleep = () => {
    const slept = [];
    return { slept, sleep: async (ms, signal) => (slept.push(ms), signal?.throwIfAborted()) };
};

for (const code of ['EPERM', 'EBUSY']) {
    test(`a folder Windows holds (${code}) is renamed once it lets go`, async t => {
        fakeDiscord({ messages: [dmMsg(1)] });
        const dir = chatsDir(t);
        const rename = lockFolder(t, [code, code]);
        const { slept, sleep } = countingSleep();

        const saved = await scrape({ dir, me: ME, sleep });

        assert.strictEqual(rename.count, 3);
        assert.deepStrictEqual(slept, [50, 100]);
        assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(saved.folder)], 'no .tmp left');
    });
}

test('a folder that stays locked keeps the complete save in .tmp and says where it is', async t => {
    fakeDiscord({ messages: [dmMsg(1)] });
    const dir = chatsDir(t);
    const rename = lockFolder(t, ['EPERM'], true);
    const { slept, sleep } = countingSleep();

    await assert.rejects(scrape({ dir, me: ME, sleep }), /the chat was saved, but Windows kept the folder locked: it's in .*\.tmp; rename it without \.tmp/);

    assert.strictEqual(rename.count, 14);
    assert.ok(slept.every(ms => ms <= 1000) && slept.reduce((a, b) => a + b, 0) < 11_000, `waited ${slept}`);
    const [tmp] = fs.readdirSync(dir);
    assert.match(tmp, /\.tmp$/);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, tmp)).sort(), ['chat.html', 'chat.txt', 'files', 'messages.jsonl', 'meta.json']);
});

test('a rename error that is not a lock is not retried', async t => {
    fakeDiscord({ messages: [dmMsg(1)] });
    const rename = lockFolder(t, ['ENOENT'], true);

    await assert.rejects(scrape({ dir: chatsDir(t), me: ME }), /ENOENT/);
    assert.strictEqual(rename.count, 1);
});

test('Stop while waiting for a locked folder stops right away', async t => {
    fakeDiscord({ messages: [dmMsg(1)] });
    lockFolder(t, ['EBUSY'], true);
    const controller = new AbortController();
    const sleep = async (ms, signal) => (controller.abort(), signal?.throwIfAborted());

    const logs = [];

    await assert.rejects(scrape({ dir: chatsDir(t), me: ME, signal: controller.signal, sleep, log: line => logs.push(line) }), { name: 'AbortError' });
    assert.ok(logs.some(line => /the chat was saved, but .*: it's in .*\.tmp; rename it without \.tmp/.test(line)), 'Stop still says where the save is');
});

// ---- ids from Discord are checked before they reach a request path

// answers the reads of one route with a made-up page
const forge = (match, body) => {
    const realFetch = global.fetch;
    global.fetch = async (url, options) => (match(url) ? (await realFetch(url, options), reply(200, body)) : realFetch(url, options));
};

test('full history: a message with a bad id or from another channel stops the run before any delete or cursor', async () => {
    for (const bad of [{ ...dmMsg(1), id: '../x' }, { ...dmMsg(1), channel_id: GROUP }]) {
        const discord = fakeDiscord();
        forge(url => url.includes(`/channels/${DM}/messages?`), [bad]);

        await assert.rejects(run({ targetId: DM, full: true }), /without a valid id/);
        assert.ok(!discord.calls.some(call => call.startsWith('DELETE') || call.includes('before=')), discord.calls.join('\n'));
    }
});

test('search: a hit with a bad id or from another channel stops the run before any delete', async () => {
    for (const bad of [{ ...dmMsg(1), id: '1/../x' }, { ...dmMsg(1), channel_id: GROUP }, { ...dmMsg(1), channel_id: '../1' }]) {
        const discord = fakeDiscord();
        forge(url => url.includes('/search'), { total_results: 1, messages: [[{ ...bad, hit: true }]] });

        await assert.rejects(run({ targetId: DM }), /without a valid id/);
        assert.ok(!discord.calls.some(call => call.startsWith('DELETE')));
    }
});

test('a DM Discord opens with a bad id stops the friend cleanup before anything is deleted', async () => {
    const discord = fakeDiscord({ fail: (method, route) => (method === 'POST' && route === '/users/@me/channels' ? reply(200, { id: '../1' }) : null) });

    await assert.rejects(friendFlow({ steps: { messages: true, unfriend: true } }), /DM without a valid id/);
    assert.ok(!discord.calls.some(call => call.startsWith('DELETE')));
});

// ---- your messages whose files may still be downloadable are kept

const myFile = sf(5, 1); // cat.png, on your first DM message
const theirFile = sf(5, 2); // notes.txt, on alice's

test('your file already gone (404): your message is still deleted and the friend removed', async t => {
    const discord = fakeDiscord({ fail: (method, route) => (route.includes(myFile) ? reply(404, {}) : null) });

    await friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: chatsDir(t) });

    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
    assert.ok(discord.calls.includes(`DELETE /users/@me/relationships/${ALICE}`));
});

test('your file refused (403): your message is kept, the rest deleted, and the friend and DM stay', async t => {
    let discord = fakeDiscord({ fail: (method, route) => (route.includes(myFile) ? reply(403, {}) : null) });
    const logs = [];
    const saved = await scrape({ dir: chatsDir(t), me: ME, log: line => logs.push(line) });
    assert.strictEqual(saved.kept, 1);
    assert.ok(!saved.mine.some(m => m.id === sf(9, 1)));
    assert.ok(logs.includes(`kept your message ${sf(9, 1)} (cat.png couldn't be saved; it may still be downloadable later)`), logs.join('\n'));

    discord = fakeDiscord({ fail: (method, route) => (route.includes(myFile) ? reply(403, {}) : null) });
    const events = [];
    logs.length = 0;
    await friendFlow({ steps: { save: true, messages: true, unfriend: true, close: true }, chatsDir: chatsDir(t), progress: event => events.push(event), log: line => logs.push(line) });

    assert.deepStrictEqual(discord.deleted.sort(), [sf(9, 2), sf(9, 3)]);
    assert.ok(!discord.calls.some(call => call.includes('/relationships/') || call === `DELETE /channels/${DM}`));
    assert.deepStrictEqual(steps(events, 'Alice'), ['save start', 'save done', 'messages start', 'messages skipped', 'unfriend skipped', 'close skipped']);
    assert.ok(logs.includes('1 of your messages in DM Alice were kept because their files couldn\'t be saved; run again later, or untick "Save chat" to delete them anyway'));
});

test('your file with a link outside Discord\'s CDN: your message is kept', async t => {
    const messages = world();
    messages[0].attachments[0].url = 'https://evil.example/cat.png';
    fakeDiscord({ messages });

    const saved = await scrape({ dir: chatsDir(t), me: ME });

    assert.strictEqual(saved.kept, 1);
    assert.deepStrictEqual(saved.mine.map(m => m.id).sort(), [sf(9, 2), sf(9, 3)]);
});

test('a newer message of yours whose file is refused is added to the save, not deleted, and the friend stays', async t => {
    const late = dmMsg(100, { attachments: [{ id: sf(5, 77), filename: 'late.png', url: `https://cdn.discordapp.com/attachments/${DM}/${sf(5, 77)}/late.png` }] });
    let sent = false;
    const discord = fakeDiscord({
        messages: [dmMsg(1)],
        fail: (method, route) => {
            if (method === 'DELETE' && !sent) (sent = true, discord.messages.push(late));
            return route.includes(sf(5, 77)) ? reply(403, {}) : null;
        },
    });
    const dir = chatsDir(t);

    await friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir });

    assert.deepStrictEqual(readJsonl(onlyFolder(dir)).map(m => m.id), [sf(9, 1), late.id]);
    assert.deepStrictEqual(discord.deleted, [sf(9, 1)]);
    assert.ok(!discord.calls.some(call => call.includes('/relationships/')));
});

test('someone else\'s file refused (403) changes nothing: all yours deleted, friend removed', async t => {
    const discord = fakeDiscord({ fail: (method, route) => (route.includes(theirFile) ? reply(403, {}) : null) });

    await friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: chatsDir(t) });

    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
    assert.ok(discord.calls.includes(`DELETE /users/@me/relationships/${ALICE}`));
});

test('a kept message keeps you in a group, and in a group you own nobody is removed', async t => {
    const messages = () => [{ id: sf(9, 1), channel_id: GROUP, author: { id: ME }, type: 0, content: 'x', timestamp: 't', attachments: [{ id: sf(5, 9), filename: 'a.png', url: 'https://cdn.discordapp.com/attachments/1/2/a.png' }] }];
    const refuse = (method, route) => (route.startsWith('/attachments/') ? reply(403, {}) : null);

    let discord = fakeDiscord({ messages: messages(), fail: refuse });
    const events = [];
    await leaveGroups({ steps: { save: true, messages: true, leave: true }, chatsDir: chatsDir(t), progress: event => events.push(event) });
    assert.ok(!discord.calls.some(call => call.endsWith('?silent=true')));
    assert.deepStrictEqual(discord.deleted, []);
    assert.deepStrictEqual(steps(events, 'bob, carol'), ['save start', 'save done', 'messages start', 'messages skipped', 'leave skipped']);

    discord = fakeDiscord({ owner: ME, messages: messages(), fail: refuse });
    await leaveGroups({ steps: { save: true, messages: true, leave: true, ownedMessages: true }, chatsDir: chatsDir(t) });
    assert.ok(!discord.calls.some(call => call.includes('/recipients/') || call.endsWith('?silent=true')));
});

test('if the pages of a finished save can\'t be written, the save is kept in .tmp and nothing is deleted', async t => {
    const discord = fakeDiscord({ messages: [dmMsg(1)] });
    const dir = chatsDir(t);
    const real = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (String(from).endsWith('.part')) throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' });
        return real(from, to);
    });

    await friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir });

    const [tmp] = fs.readdirSync(dir);
    assert.match(tmp, /\.tmp$/);
    assert.ok(['messages.jsonl', 'meta.json', 'files'].every(name => fs.readdirSync(path.join(dir, tmp)).includes(name)));
    assert.ok(!discord.calls.some(call => call.startsWith('DELETE')), 'nothing deleted, not unfriended');
});

test('a message of yours with one file gone (404) and one refused (403), in either order, is kept', async t => {
    for (const [first, second] of [[404, 403], [403, 404], [200, 403]]) {
        const files = [sf(5, 61), sf(5, 62)];
        const attachments = files.map((id, i) => ({ id, filename: `f${i}.png`, url: `https://cdn.discordapp.com/attachments/${DM}/${id}/f${i}.png` }));
        const status = { [files[0]]: first, [files[1]]: second };
        fakeDiscord({ messages: [dmMsg(1, { attachments }), dmMsg(2)], fail: (method, route) => {
            const id = files.find(file => route.includes(file));
            return id && status[id] !== 200 ? reply(status[id], {}) : null;
        } });

        const saved = await scrape({ dir: chatsDir(t), me: ME });

        assert.strictEqual(saved.kept, 1, `${first} + ${second}`);
        assert.strictEqual(saved.missingFiles, first === 200 ? 1 : 2, `${first} + ${second}`);
        assert.deepStrictEqual(saved.mine.map(m => m.id), [sf(9, 2)], `${first} + ${second}`);
    }
});

// a newer message arrives once deleting starts; then writing the pages fails (chat.html held open by an antivirus, say)
const pagesFailOnAppend = t => {
    const late = dmMsg(100);
    let sent = false;
    const discord = fakeDiscord({
        messages: [dmMsg(1)],
        fail: method => {
            if (method === 'DELETE' && !sent) (sent = true, discord.messages.push(late));
            return null;
        },
    });
    const real = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => {
        if (sent && String(from).endsWith('.part')) throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' });
        return real(from, to);
    });
    return { discord, late };
};

// messages.jsonl is the source of truth: a newer message is in it before it's deleted, and it's never rolled back
test('if the pages can\'t be rebuilt after newer messages, the error says how to rebuild them and the friend stays', async t => {
    const { discord, late } = pagesFailOnAppend(t);
    const dir = chatsDir(t);

    await assert.rejects(friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir }), /EPERM.*npm run view -- /);

    assert.deepStrictEqual(readJsonl(onlyFolder(dir)).map(m => m.id), [sf(9, 1), late.id], 'saved before it was deleted');
    assert.deepStrictEqual(discord.deleted, [sf(9, 1), late.id]);
    assert.ok(!discord.calls.some(call => call.includes('/relationships/')));
});

test('after the pages couldn\'t be rebuilt, npm run view brings chat.txt and the pages up to date with messages.jsonl', async t => {
    pagesFailOnAppend(t);
    const root = chatsDir(t);
    const dir = path.join(root, 'chats');

    await friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir }).catch(() => {});
    const folder = onlyFolder(dir);
    const txtIds = () => chatLines(folder).filter(line => line.startsWith('[t]')).map(line => sf(9, line.match(/c(\d+)$/)[1]));
    assert.deepStrictEqual(txtIds(), [sf(9, 1)], 'chat.txt is behind until rebuilt');

    t.mock.restoreAll();
    assert.strictEqual(await view(['--build'], { root, log: () => {} }), 1, 'picked up without naming it');

    assert.deepStrictEqual(txtIds(), readJsonl(folder).map(m => m.id));
    assert.ok(chatLines(folder).includes('Messages: 2'));
});

test('the pages are rebuilt with newer messages even when deleting fails, and the first error is the one reported', async t => {
    const late = dmMsg(100);
    let sent = false;
    const discord = fakeDiscord({
        messages: [dmMsg(1)],
        fail: method => {
            if (method !== 'DELETE') return null;
            if (!sent) return (sent = true, discord.messages.push(late), null);
            return reply(401, {});
        },
    });
    const dir = chatsDir(t);

    await assert.rejects(friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir }), /401/);

    const folder = onlyFolder(dir);
    assert.ok(chatLines(folder).includes('Messages: 2'));
    assert.ok(chatLines(folder).some(line => line.endsWith(': c100')), 'the late message is in chat.txt');
});

test('newer messages rebuild the pages once, not once per page of them', async t => {
    const late = Array.from({ length: 150 }, (_, i) => dmMsg(200 + i));
    let sent = false;
    const discord = fakeDiscord({ messages: [dmMsg(1)], fail: method => (method === 'DELETE' && !sent && (sent = true, discord.messages.push(...late)), null) });
    const dir = chatsDir(t);
    const logs = [];

    await friendFlow({ steps: { save: true, messages: true }, chatsDir: dir, log: line => logs.push(line) });

    assert.strictEqual(logs.filter(line => line.startsWith('wrote chat.txt')).length, 2, 'once at the save, once at the end');
    assert.ok(chatLines(onlyFolder(dir)).includes('Messages: 151'));
});

const chats = options => cleanChats({ token: 'x', delay: 0, log: () => {}, sleep: fakeSleep, ...options });

test('cleanChats: each chat is saved, then your messages deleted from that save; save-only deletes nothing', async t => {
    let discord = fakeDiscord();
    const dir = chatsDir(t);

    const total = await chats({ chats: [{ channelId: DM, name: 'DM alice' }], steps: { save: true, messages: true }, chatsDir: dir });

    assert.deepStrictEqual(total, { saved: 1, deleted: 3, failed: 0 });
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
    assert.ok(discord.deleted.every(id => readJsonl(onlyFolder(dir)).some(m => m.id === id)), 'everything deleted is in the save');

    discord = fakeDiscord();
    assert.deepStrictEqual(await chats({ chats: [{ channelId: DM, name: 'DM alice' }], steps: { save: true, messages: false }, chatsDir: chatsDir(t) }), { saved: 1, deleted: 0, failed: 0 });
    assert.deepStrictEqual(discord.deleted, []);
});

test('cleanChats: a chat that can\'t be saved is not deleted, and the next chat still runs; a dead token stops all', async t => {
    const refuse = (method, route) => (method === 'GET' && route === `/channels/${DM}/messages` ? reply(403, {}) : null);
    let discord = fakeDiscord({ fail: refuse });

    const total = await chats({ chats: [{ channelId: DM, name: 'DM alice' }, { channelId: GENERAL, name: '#general' }], steps: { save: true, messages: true }, chatsDir: chatsDir(t) });

    assert.deepStrictEqual(total, { saved: 1, deleted: 15, failed: 1 });
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, GENERAL));

    discord = fakeDiscord({ fail: (method, route) => (method === 'GET' && route === `/channels/${DM}/messages` ? reply(401, {}) : null) });
    await assert.rejects(chats({ chats: [{ channelId: DM, name: 'DM alice' }, { channelId: GENERAL, name: '#general' }], steps: { save: true, messages: true }, chatsDir: chatsDir(t) }), { status: 401 });
    assert.deepStrictEqual(discord.deleted, []);
});

test('a group you own is only left (deleted for everyone) with disbandOwned; undefined keeps the old yes', async () => {
    for (const [disbandOwned, left] of [[false, false], [true, true], [undefined, true]]) {
        const discord = fakeDiscord({ owner: ME });
        const events = [];

        await leaveGroups({ steps: { leave: true, disbandOwned }, progress: event => events.push(event) });

        const deletes = discord.calls.filter(call => call.startsWith('DELETE'));
        assert.deepStrictEqual(deletes, left ? [`DELETE /channels/${GROUP}/recipients/${BOB}`, `DELETE /channels/${GROUP}/recipients/${CAROL}`, `DELETE /channels/${GROUP}?silent=true`] : [], String(disbandOwned));
        if (!left) assert.deepStrictEqual(steps(events, 'bob, carol'), ['leave skipped']);
    }
});

test('Stop while members are being removed finishes removing them all, then stops before leaving', async () => {
    const controller = new AbortController();
    const discord = fakeDiscord({ owner: ME, fail: (method, route) => (method === 'DELETE' && route.includes('/recipients/') ? controller.abort() ?? null : null) });

    await assert.rejects(leaveGroups({ steps: { leave: true, disbandOwned: true }, signal: controller.signal }), { name: 'AbortError' });

    assert.deepStrictEqual(discord.calls.filter(call => call.startsWith('DELETE')), [`DELETE /channels/${GROUP}/recipients/${BOB}`, `DELETE /channels/${GROUP}/recipients/${CAROL}`]);
});

test('disbanding: a member who already left (404) counts as removed; any other failure tries the rest and keeps you in', async () => {
    let discord = fakeDiscord({ owner: ME, fail: (method, route) => (method === 'DELETE' && route.endsWith(BOB) ? reply(404, {}) : null) });
    await leaveGroups({ steps: { leave: true, disbandOwned: true } });
    assert.ok(discord.calls.includes(`DELETE /channels/${GROUP}?silent=true`), '404 is not a failure');

    discord = fakeDiscord({ owner: ME, fail: (method, route) => (method === 'DELETE' && route.endsWith(BOB) ? reply(500, {}) : null) });
    await leaveGroups({ steps: { leave: true, disbandOwned: true } });
    assert.ok(discord.calls.includes(`DELETE /channels/${GROUP}/recipients/${CAROL}`), 'the next member is still tried');
    assert.ok(!discord.calls.some(call => call.endsWith('?silent=true')), 'not left');
});

test('a server channel passed off as a group (from a crafted package) is never left, so never deleted', async () => {
    const discord = fakeDiscord();

    await cleanGroups({ token: 'x', groups: [{ id: GENERAL, name: 'fake group' }], steps: { leave: true, disbandOwned: true }, delay: 0, log: () => {}, sleep: fakeSleep });

    assert.ok(!discord.calls.some(call => call.startsWith('DELETE')));
});

test('a group whose owner changed since you confirmed is skipped, not left or disbanded', async () => {
    for (const [owner, confirmedOwned] of [[ME, { [GROUP]: false }], [OTHER, { [GROUP]: true }], [OTHER, {}]]) {
        const discord = fakeDiscord({ owner });

        await leaveGroups({ steps: { messages: true, leave: true, disbandOwned: true }, confirmedOwned });

        assert.ok(!discord.calls.some(call => call.startsWith('DELETE')), JSON.stringify(confirmedOwned));
    }
});

test('a friend\'s DM this run already saved is not saved again, but still checked for your messages', async t => {
    const discord = fakeDiscord();
    const dir = chatsDir(t);

    await friendFlow({ steps: { save: true, messages: true, unfriend: true }, chatsDir: dir, savedAlready: [DM] });

    assert.deepStrictEqual(fs.readdirSync(dir), [], 'no second save');
    assert.deepStrictEqual(discord.deleted.sort(), mineIn(discord.messages, DM));
    assert.ok(discord.calls.some(call => call.includes('/relationships/')));
});

test('log lines: control and direction-override characters go, line breaks and joined emoji stay, accent stacks are capped', () => {
    assert.strictEqual(cleanLine('removed \u202Eevil\u2066 as a \x1b[31mfriend\x07'), 'removed evil as a [31mfriend');
    assert.strictEqual(cleanLine('a\r\nb\rc\u2028d'), 'a\nb\nc\nd');
    assert.strictEqual(cleanLine('👨‍👩‍👧 family'), '👨‍👩‍👧 family', 'U+200D joins the emoji');
    assert.strictEqual(cleanLine('z\u0301\u0302\u0303\u0304\u0305'), 'z\u0301\u0302');
    assert.strictEqual(cleanLine(undefined), '');
});

test('a dry run\'s preview never cuts an emoji in half, and shows custom emoji as :name:', async () => {
    const content = `${'x'.repeat(59)}👨‍👩‍👧<:pepe:123456789012345678> tail`;
    fakeDiscord({ messages: [{ ...dmMsg(1), content }] });
    const lines = [];

    await run({ targets: [{ channelId: DM, name: 'DM alice' }], full: true, dryRun: true, log: line => lines.push(line) });

    const preview = lines.find(line => line.includes('xxxx'));
    assert.ok(preview.endsWith(`${'x'.repeat(59)}👨‍👩‍👧\u2069`), preview);

    const short = [];
    fakeDiscord({ messages: [{ ...dmMsg(1), content: 'hi <:pepe:123456789012345678>' }] });
    await run({ targets: [{ channelId: DM, name: 'DM alice' }], full: true, dryRun: true, log: line => short.push(line) });
    assert.ok(short.some(line => line.endsWith('hi :pepe:\u2069')), short.join('\n'));

    // a right-to-left message keeps its own direction inside the line: it's wrapped in a first-strong isolate
    const hebrew = [];
    fakeDiscord({ messages: [{ ...dmMsg(1), content: 'כבר עברתי ל-Svelte \u2069?' }] });
    await run({ targets: [{ channelId: DM, name: 'DM alice' }], full: true, dryRun: true, log: line => hebrew.push(line) });
    assert.ok(hebrew.some(line => line.endsWith(' \u2068כבר עברתי ל-Svelte ?\u2069')), 'its own isolate marks are dropped first');
});

test('an error keeps Discord\'s short message, or a short one-line cut of a page that isn\'t JSON', async () => {
    fakeDiscord({ fail: () => reply(400, { message: 'Invalid Form Body', code: 50035 }) });
    await assert.rejects(api('x', '/users/@me', { sleep: fakeSleep }), { message: 'GET /users/@me -> 400 Invalid Form Body', code: 50035 });

    const realFetch = global.fetch;
    global.fetch = async () => new Response(`<html>\n<head>\n<title>Blocked</title>\n</head>${' filler'.repeat(100)}</html>`, { status: 403 });
    try {
        const err = await api('x', '/users/@me', { sleep: fakeSleep }).catch(e => e);
        assert.ok(!err.message.includes('\n') && err.message.length < 240, err.message);
        assert.match(err.message, /^GET \/users\/@me -> 403 <html> <head> <title>Blocked/);
    } finally {
        global.fetch = realFetch;
    }
});
