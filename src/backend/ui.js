// @ts-check
// A local web UI for the cleaner: node ui.js (or start.bat) opens it in your browser.
// Listens on 127.0.0.1 only; every API call needs the random key from the URL it opens.

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const engine = require('./clean');
const { setPaused, noAccess, cleanLine } = require('./api');

// the tool's top folder (user data) and the website folder
const ROOT = path.join(__dirname, '..', '..');
const SITE = path.join(__dirname, '..');

const PAGE = fs.readFileSync(path.join(SITE, 'ui.html'));
const LOGIN_PAGE = fs.readFileSync(path.join(SITE, 'login.html'));
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src https://cdn.discordapp.com; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// the page's own files, by exact path only: nothing else on disk is reachable
const STATIC = new Map([
    ['/assets/styles/ui.css', 'text/css; charset=utf-8'],
    ['/assets/scripts/ui.client.js', 'text/javascript; charset=utf-8'],
    ['/assets/scripts/package.js', 'text/javascript; charset=utf-8'],
    ['/assets/scripts/pick.js', 'text/javascript; charset=utf-8'],
    ['/assets/scripts/login.client.js', 'text/javascript; charset=utf-8'],
].map(([file, type]) => [file, { type, body: fs.readFileSync(path.join(SITE, file)) }]));

const MAX_BODY = 64 * 1024;
const MAX_PACKAGE_BODY = 4 * 1024 * 1024;
const SNOWFLAKE = /^\d{17,20}$/;
const TOKEN = /^[\w.-]{20,200}$/;
const MAX_ITEMS = 5000;
// room for MAX_ITEMS of the longest keys (channel:<id>:<id>)
const MAX_RUN_BODY = 512 * 1024;
// at this many things that can't be undone (or any group deleted for everyone), the confirm needs the number typed
const TYPE_AT = 10;

const FRIEND_STEPS = ['save', 'notes', 'messages', 'unfriend', 'close'];
// /api/run: each picked kind's steps, all required, in the order they run
const RUN_STEPS = { people: FRIEND_STEPS, groups: ['save', 'messages', 'leave', 'ownedMessages', 'disbandOwned'], places: ['save', 'messages'] };
const STEP_LABELS = { save: 'save the chat', notes: 'log my note', messages: 'delete my messages', unfriend: 'remove friend', close: 'close the DM' };

// DMs found in a data package: checked like any input from the page, since they become delete targets
const validPackageDms = dms => Array.isArray(dms) && dms.length <= 20000 && dms.every(dm =>
    SNOWFLAKE.test(dm?.id) && typeof dm.group === 'boolean' && typeof dm.name === 'string' && dm.name.length <= 200);

/**
 * What /api/lists sends the page.
 * @typedef {{ id: string, group: boolean, name: string, target: string, icon: string | null, closed?: boolean, recipient?: string }} Dm
 * @typedef {{ dms: Dm[], guilds: { id: string, name: string, icon: string | null }[], friends: { id: string, name: string, username: string, icon: string | null }[] }} Directory
 * What /api/events streams: log lines, job start/end, engine progress, and delete questions waiting for an answer.
 * @typedef {{ type: 'log', n: number, line: string } | { type: 'logs', lines: { n: number, line: string }[] } | { type: 'busy', busy: boolean } | { type: 'progress', event: { type: string, [detail: string]: unknown } }
 *     | { type: 'confirm', id: string, [detail: string]: unknown }} ServerEvent
 */

/** @param {number} n @param {string} word */
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** @param {{ id: string, group: boolean, name: string }} dm @returns {Dm} */
const toPackageDm = ({ id, group, name }) => ({ id, group, name, target: `${group ? 'group' : 'DM'} ${name}`, icon: null, closed: true });

const send = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(body));
};

const readJson = (req, limit = MAX_BODY) => new Promise((resolve, reject) => {
    let body = '';

    req.on('data', chunk => {
        body += chunk;
        if (body.length > limit) reject(Object.assign(new Error('body too large'), { status: 413 }));
    });

    req.on('end', () => {
        try {
            resolve(JSON.parse(body || '{}'));
        } catch {
            reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
        }
    });
});

// compare bytes, not characters: timingSafeEqual throws (and would crash the server) on unequal byte lengths
const sameKey = (given, key) => {
    const a = Buffer.from(typeof given === 'string' ? given : '');
    const b = Buffer.from(key);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// shows the chats folder in the system's file manager; no shell, so the path is never parsed as a command
/** @param {string} folder @param {(line: string) => void} log */
const openFolder = (folder, log) => {
    // the full path: a bare name could be looked up in the current folder first on Windows
    const command = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe') : process.platform === 'darwin' ? 'open' : 'xdg-open';
    spawn(command, [folder], { stdio: 'ignore', detached: true }).on('error', err => log(`Couldn't open ${folder}: ${err.message}`)).unref();
};

const createServer = ({ token: startToken, key = crypto.randomBytes(24).toString('hex'), dir = ROOT, deps = engine }) => {
    // set later by the token page when .env has none
    let token = startToken;
    const clients = new Set();
    let job = null;
    /** @type {Directory} */
    let directory = { dms: [], guilds: [], friends: [] };
    let listed = directory;

    // closed DMs from a data package are kept in a file, so the package only has to be loaded once
    const packageFile = path.join(dir, '.package-dms.json');
    let packageDms = [];

    try {
        const saved = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
        if (validPackageDms(saved)) packageDms = saved.map(toPackageDm);
    } catch (err) {
        if (err.code !== 'ENOENT') console.error(`Ignoring ${packageFile}: ${err.message}`);
    }

    // open DMs come from Discord; package DMs that aren't open anymore are added after them
    const merge = () => {
        const open = new Set(listed.dms.map(dm => dm.id));
        directory = { ...listed, dms: [...listed.dms, ...packageDms.filter(dm => !open.has(dm.id))] };
    };
    const channels = new Map(); // guild id -> its channels, as last sent to the page

    const isDmId = id => directory.dms.some(dm => dm.id === id);
    const isPlaceId = id => directory.guilds.some(guild => guild.id === id) || [...channels.values()].some(list => list.some(channel => channel.id === id));

    // the page sends selection keys; they become targets only if they match what we listed to it.
    // An id listed as both a DM and a server or channel (a package can list any id) is refused either way.
    const toTarget = key => {
        const parts = String(key).split(':');
        const [kind, id, channelId] = parts;
        const guild = directory.guilds.find(g => g.id === id);

        if (kind === 'dm' && parts.length === 2 && !isPlaceId(id)) {
            const dm = directory.dms.find(d => d.id === id);
            return dm && { channelId: dm.id, name: dm.target };
        }

        if (isDmId(id) || isDmId(channelId)) return null;
        if (kind === 'server' && parts.length === 2) return guild && { guildId: guild.id, name: guild.name };

        const channel = kind === 'channel' && parts.length === 3 && channels.get(id)?.find(c => c.id === channelId);
        return guild && channel ? { guildId: guild.id, channelId: channel.id, name: `#${channel.name} (${guild.name})` } : null;
    };

    // ---- validation shared by the old routes and /api/run: every id must be one we listed, or the request is refused

    // places to delete in; a whole server already covers its channels
    const placeTargets = keys => {
        const resolved = keys.map(toTarget);
        if (resolved.some(target => !target)) return null;
        const wholeServers = new Set(resolved.filter(target => !target.channelId).map(target => target.guildId));
        return resolved.filter(target => !(target.channelId && wholeServers.has(target.guildId)));
    };

    // the DM id comes from our own list, never from the request: it's where messages get deleted
    const openDmWith = userId => directory.dms.find(dm => !dm.group && !dm.closed && dm.recipient === userId)?.id;
    const asFriend = ({ id, name }) => ({ id, name, ...(openDmWith(id) && { dm: openDmWith(id) }) });

    const findFriends = ids => {
        const found = ids.map(id => directory.friends.find(friend => friend.id === id));
        return found.every(Boolean) ? found.map(asFriend) : null;
    };

    // group DMs we listed, open or closed from the package: leaving is not undoable
    const findGroups = ids => {
        const found = ids.map(id => directory.dms.find(dm => dm.id === id && dm.group));
        return found.every(Boolean) ? found.map(({ id, name }) => ({ id, name })) : null;
    };

    // steps as real booleans; optional ones default to false. null if any is something else
    const readSteps = (steps, required, optional = []) => {
        const chosen = Object.fromEntries([...required.map(name => [name, steps?.[name]]), ...optional.map(name => [name, steps?.[name] ?? false])]);
        return Object.values(chosen).every(step => typeof step === 'boolean') ? chosen : null;
    };

    // /api/run's selection, sorted by what our own lists say each item is (never by the key's word alone).
    // A friend and your open DM with them are one person; a DM with anyone else is a DM-only person. null if any is unknown.
    const sortItems = keys => {
        const friends = new Map();
        const dms = [];
        const groups = [];
        const placeKeys = [];

        for (const key of keys) {
            const parts = key.split(':');
            const [kind, id] = parts;
            const dm = kind === 'dm' && parts.length === 2 && !isPlaceId(id) && directory.dms.find(d => d.id === id);
            const friend = dm && !dm.group && !dm.closed && directory.friends.find(f => f.id === dm.recipient);

            if (kind === 'friend') {
                const [found] = (parts.length === 2 && findFriends([id])) || [];
                if (!found) return null;
                friends.set(found.id, found);
            } else if (kind === 'dm') {
                if (!dm) return null;
                if (dm.group) groups.push({ id: dm.id, name: dm.name });
                else if (friend) friends.set(friend.id, asFriend(friend));
                else dms.push({ channelId: dm.id, name: dm.target, person: dm.name, recipient: dm.recipient, closed: Boolean(dm.closed) });
            } else {
                placeKeys.push(key);
            }
        }

        const places = placeTargets(placeKeys);
        return places && { friends: [...friends.values()], dms, groups, places };
    };

    // One job for a mixed selection: plain deletes (servers, channels and DMs without a save), then saved chats,
    // then friends, then open DMs with anyone else to close, then groups. One confirmation, built here, before anything that can't be undone.
    const runJob = ({ friends, dms: allDms, groups, places }, { people, groups: groupSteps, places: placeSteps }, dryRun) => async ({ signal, confirm, progress }) => {
        const chatsDir = path.join(dir, 'chats');
        // open DMs with people who aren't friends get closed by the friend cleanup, so they skip the saved-chat phase
        const closable = people?.close ? allDms.filter(dm => !dm.closed) : [];
        const dms = allDms.filter(dm => !closable.includes(dm)).map(({ channelId, name }) => ({ channelId, name }));
        const servers = places.filter(target => !target.channelId);
        const placeChannels = places.filter(target => target.channelId).map(({ channelId, name }) => ({ channelId, name }));
        const plainListed = [...(placeSteps?.messages ? places.filter(target => !target.channelId || !placeSteps.save) : []), ...(people?.messages && !people.save ? dms : [])];
        // without a save, DMs to close are also deleted here so their messages are counted in the confirmation;
        // the friend cleanup's full read afterwards closes each one only if nothing of yours is left
        const plain = [...plainListed, ...(people?.messages && !people.save ? closable.map(({ channelId, name }) => ({ channelId, name })) : [])];
        const dmChats = people?.save ? dms : [];
        const channelChats = placeSteps?.save ? placeChannels : [];

        // what leaving means depends on who owns the group now, so ask Discord rather than trust the list
        const live = new Map();
        if (groupSteps?.leave) {
            const me = await deps.whoAmI(token, signal);
            for (const group of groups) {
                const channel = await deps.getChannel(token, group.id, signal).catch(err => (noAccess(err) ? null : Promise.reject(err)));
                live.set(group.id, channel?.type === 3 ? { owned: channel.owner_id === me, members: (channel.recipients ?? []).filter(user => user.id !== me).length } : null);
            }
        }
        const disbands = group => Boolean(live.get(group.id)?.owned && groupSteps.disbandOwned);
        const leaves = group => Boolean(live.get(group.id) && (!live.get(group.id).owned || groupSteps.disbandOwned));

        const groupLine = group => {
            const state = live.get(group.id);
            if (groupSteps.leave && !state) return { name: group.name, kind: 'group', steps: ["can't open it anymore: skipped"] };
            const disbanding = disbands(group);
            return {
                name: group.name, kind: 'group', ...(disbanding && { danger: true }), steps: [
                    ...(groupSteps.save ? ['save the chat'] : []),
                    ...(groupSteps.messages ? [disbanding && !groupSteps.ownedMessages ? 'keep my messages (the group is deleted)' : 'delete my messages'] : []),
                    ...(!groupSteps.leave ? [] : disbanding ? [`remove ${plural(state.members, 'member')}`, 'leave → group deleted for everyone']
                        : state.owned ? ['stay: you own it, leaving would delete it for everyone'] : ['leave quietly']),
                ],
            };
        };

        // one line per item, in run order
        const actions = [
            ...plainListed.map(target => ({ name: target.name, kind: target.guildId ? (target.channelId ? 'channel' : 'server') : 'dm', steps: ['delete my messages'] })),
            ...dmChats.map(chat => ({ name: chat.name, kind: 'dm', steps: ['save the chat', ...(people.messages ? ['delete my messages'] : [])] })),
            ...channelChats.map(chat => ({ name: chat.name, kind: 'channel', steps: ['save the chat', ...(placeSteps.messages ? ['delete my messages'] : [])] })),
            ...friends.map(friend => ({ name: friend.name, kind: 'person', steps: FRIEND_STEPS.filter(step => people[step]).map(step => STEP_LABELS[step]) })),
            ...closable.map(chat => ({ name: chat.name, kind: 'dm', steps: ['save', 'messages', 'close'].filter(step => people[step]).map(step => STEP_LABELS[step]) })),
            ...groups.map(groupLine),
            // picked, but none of the ticked steps applies to them
            ...(people && !people.save && !people.messages ? dms.map(chat => ({ name: chat.name, kind: 'dm', steps: [people.close ? 'nothing to do: the DM is already closed' : 'nothing to do: only saving, deleting and closing apply to a DM'] })) : []),
            ...(placeSteps && !placeSteps.messages ? servers.map(target => ({ name: target.name, kind: 'server', steps: ["nothing to do: a whole server can't be saved"] })) : []),
        ];

        const unfriends = people?.unfriend ? friends.length : 0;
        const closes = people?.close ? friends.length + closable.length : 0;
        const left = groups.filter(leaves).length;
        const disbanded = groups.filter(disbands).length;
        const serverDeletes = placeSteps?.messages ? servers.length : 0;
        const irreversible = unfriends + closes + left + disbanded + serverDeletes;
        const typed = irreversible >= TYPE_AT || disbanded ? irreversible : null;

        if (dryRun) {
            // no confirmation, no saves, no DM opened: only the chats we already know get counted
            const known = [
                ...(placeSteps?.messages ? places : []),
                ...(people?.messages ? [...allDms.map(({ channelId, name }) => ({ channelId, name })), ...friends.filter(friend => friend.dm).map(friend => ({ channelId: friend.dm, name: `DM ${friend.name}` }))] : []),
                ...(groupSteps?.messages ? groups.filter(group => !(groupSteps.leave && (!live.get(group.id) || (disbands(group) && !groupSteps.ownedMessages))))
                    .map(group => ({ channelId: group.id, name: `group ${group.name}` })) : []),
            ];
            for (const action of actions) log(`${action.name} (${action.kind}): ${action.steps.join(', ')}`);

            const { found } = known.length ? await deps.clean({ token, targets: known, dryRun: true, log, signal, progress }) : { found: 0 };
            const saves = dmChats.length + channelChats.length + (people?.save ? friends.length + closable.length : 0) + (groupSteps?.save ? groups.length : 0);
            const also = [
                unfriends && `remove ${plural(unfriends, 'friend')}`, closes && `close ${plural(closes, 'DM')}`,
                left - disbanded && `leave ${plural(left - disbanded, 'group')}`, disbanded && `delete ${plural(disbanded, 'group')} for everyone`,
                saves && `save ${plural(saves, 'chat')}`,
            ].filter(Boolean);
            return `Would delete ${found} messages.${also.length ? ` Would also ${also.join(', ')}.` : ''}`;
        }

        // the totals for the last line come from the engine's own progress
        const done = { messages: 0, friends: 0, groups: 0, chats: 0, failed: 0 };
        // items with a step that didn't happen, except groups the plan already said would stay or be skipped
        const expected = new Set(groupSteps?.leave ? groups.filter(group => !leaves(group)).map(group => group.id) : []);
        const skippedIds = new Set();
        const savedIds = [];
        const count = event => {
            if (event.type === 'deleted') done.messages++;
            if (event.type === 'step' && event.state === 'done') {
                if (event.step === 'unfriend') done.friends++;
                if (event.step === 'leave') done.groups++;
                if (event.step === 'save') (done.chats++, savedIds.push(event.id));
            }
            if (event.type === 'step' && event.state === 'skipped' && !expected.has(event.id)) skippedIds.add(event.id);
            progress(event);
        };

        // one failing phase doesn't stop the next; Stop or a dead token stops everything
        const phase = async work => {
            signal.throwIfAborted();
            try {
                await work();
            } catch (err) {
                if (signal.aborted || err.status === 401) throw err;
                done.failed++;
                log(`Error: ${err.message}`);
            }
        };

        // the plain places go first so their message counts are in the one confirmation
        let answer = null;
        const ask = async summary => (answer = await confirm({ ...summary, actions, typed }));

        if (plain.length) {
            try {
                const result = await deps.clean({ token, targets: plain, log, signal, confirm: ask, progress: count });
                done.failed += (result?.failed ?? 0) + (result?.skipped?.length ?? 0);
            } catch (err) {
                // nothing may go on without a yes
                if (answer === null || signal.aborted || err.status === 401) throw err;
                done.failed++;
                log(`Error: ${err.message}`);
            }
        }

        const rest = dmChats.length + channelChats.length + friends.length + closable.length + groups.length;
        if (answer === null && !rest) return 'Nothing to delete.';
        if (answer === null) await ask({ found: 0, places: 0, names: [], counts: [], unknown: false });
        if (!answer) return 'Cancelled, nothing done.';

        // failures here show up as skipped steps
        const chats = (list, messages) => deps.cleanChats({ token, chats: list, steps: { save: true, messages }, chatsDir, log, signal, progress: count });
        if (dmChats.length) await phase(() => chats(dmChats, people.messages));
        if (channelChats.length) await phase(() => chats(channelChats, placeSteps.messages));
        if (friends.length) await phase(() => deps.cleanFriends({ token, friends, steps: people, chatsDir, savedAlready: savedIds, log, signal, progress: count }));
        // never unfriend or read notes here: removing a relationship that isn't a friendship would drop a block or a request
        if (closable.length) await phase(() => deps.cleanFriends({
            token, friends: closable.map(chat => ({ id: chat.recipient ?? chat.channelId, name: chat.person, dm: chat.channelId })),
            steps: { save: people.save, notes: false, messages: people.messages, unfriend: false, close: true }, chatsDir, savedAlready: savedIds, log, signal, progress: count,
        }));
        if (groups.length) await phase(() => deps.cleanGroups({ token, groups, steps: groupSteps, chatsDir, confirmedOwned: groupSteps.leave ? Object.fromEntries([...live].filter(([, state]) => state).map(([id, state]) => [id, state.owned])) : undefined, log, signal, progress: count }));

        const removed = [done.messages && plural(done.messages, 'message'), done.friends && plural(done.friends, 'friend'), done.groups && plural(done.groups, 'group')].filter(Boolean);
        const parts = [removed.length && `deleted ${removed.join(', ')}`, done.chats && `saved ${plural(done.chats, 'chat')}`].filter(Boolean);
        const failed = done.failed + skippedIds.size;
        return `Done: ${parts.join(', ') || 'nothing changed'}${failed ? `; ${failed} failed` : ''}.`;
    };

    /** @param {ServerEvent} event */
    const broadcast = event => {
        const data = `data: ${JSON.stringify(event)}\n\n`;
        for (const client of clients) client.write(data);
    };

    // the last lines, numbered, so a page that reconnects gets the ones it missed
    const LOG_KEEP = 2000;
    /** @type {{ n: number, line: string }[]} */
    const lines = [];
    let logged = 0;
    const log = raw => {
        const entry = { n: ++logged, line: cleanLine(raw) };
        lines.push(entry);
        if (lines.length > LOG_KEEP) lines.shift();
        broadcast({ type: 'log', ...entry });
    };

    // one job at a time; its confirm() waits for the Delete/Cancel buttons
    const start = work => {
        // bodies are read before start(), so a second request can get here while a job runs
        if (job) throw Object.assign(new Error('a job is already running'), { status: 409 });

        const controller = new AbortController();
        // snapshot: the latest event per plan / place / sweep / step, so a reloaded page can catch up without every delete
        const current = { controller, answer: null, question: null, paused: false, snapshot: new Map() };
        job = current;
        broadcast({ type: 'busy', busy: true });
        // one run's lines apart from the last one's
        log(`──── ${new Date().toLocaleTimeString()} ────`);

        // the id ties an answer to this question, so a stale dialog can't answer a later one
        const confirm = summary => new Promise(resolve => {
            current.question = { type: 'confirm', id: crypto.randomUUID(), ...summary };
            current.answer = yes => {
                current.question = null;
                current.answer = null;
                resolve(yes);
            };
            broadcast(current.question);
        });

        const progress = event => {
            if (event.type === 'plan') for (const key of [...current.snapshot.keys()]) if (key.startsWith('place:') || key === 'sweep') current.snapshot.delete(key);
            const slot = event.type === 'place' || event.type === 'deleted' ? `place:${event.name}` : event.type === 'scraped' ? `scrape:${event.name}` : event.type === 'step' ? `step:${event.id ?? event.who}:${event.step}` : event.type;
            // a place starts again on each repeat sweep: keep how many were already deleted there,
            // and move it to the end so a replay ends with the place being worked on now
            const latest = event.type === 'place' ? { ...current.snapshot.get(slot), ...event } : event;
            current.snapshot.delete(slot);
            current.snapshot.set(slot, latest);
            broadcast({ type: 'progress', event });
        };

        work({ signal: controller.signal, confirm, progress })
            .then(message => log(message), err => log(err.name === 'AbortError' ? 'Stopped.' : `Error: ${err.message}`))
            .finally(() => {
                setPaused(false);
                if (job === current) job = null;
                broadcast({ type: 'busy', busy: false });
            });
    };

    const routes = {
        'GET /api/events': (req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
            res.write(`data: ${JSON.stringify({ type: 'busy', busy: Boolean(job) })}\n\n`);
            res.write(`data: ${JSON.stringify({ type: 'logs', lines })}\n\n`);
            // a reloaded page must see a question that is still waiting, or the job hangs
            for (const event of job?.snapshot.values() ?? []) res.write(`data: ${JSON.stringify({ type: 'progress', event })}\n\n`);
            if (job?.question) res.write(`data: ${JSON.stringify(job.question)}\n\n`);
            if (job?.paused) res.write(`data: ${JSON.stringify({ type: 'paused', paused: true })}\n\n`);
            clients.add(res);
            req.on('close', () => clients.delete(res));
        },

        'GET /api/lists': async (req, res) => {
            if (job) return send(res, 200, directory);

            // channel lists are kept, so channels the page has ticked stay valid across a reload
            listed = await deps.listDirectory(token);
            merge();
            send(res, 200, directory);
        },

        'GET /api/channels': async (req, res) => {
            const id = new URL(req.url, 'http://localhost').searchParams.get('guild');
            if (!directory.guilds.some(guild => guild.id === id)) return send(res, 404, { error: 'unknown server' });

            channels.set(id, await deps.listChannels(token, id));
            send(res, 200, channels.get(id));
        },

        'POST /api/clean': async (req, res) => {
            const { places = [], dryRun = false } = await readJson(req);
            if (!Array.isArray(places) || !places.length) return send(res, 400, { error: 'pick at least one place' });

            const targets = placeTargets([...new Set(places)]);
            if (!targets) return send(res, 400, { error: 'unknown place, reload the lists' });

            start(async ({ signal, confirm, progress }) => {
                const result = await deps.clean({ token, targets, dryRun: Boolean(dryRun), log, signal, confirm, progress });
                return dryRun ? `Would delete ${result.found} messages.` : result.cancelled ? 'Cancelled, nothing deleted.' : `Deleted ${result.deleted} messages.`;
            });

            send(res, 202, {});
        },

        // saves chats without deleting anything: single chats only, a whole server would be every channel's history
        'POST /api/scrape': async (req, res) => {
            const { places = [] } = await readJson(req);
            if (!Array.isArray(places) || !places.length) return send(res, 400, { error: 'pick at least one place' });

            const targets = [...new Set(places)].map(toTarget);
            if (targets.some(target => !target)) return send(res, 400, { error: 'unknown place, reload the lists' });
            if (targets.some(target => !target.channelId)) return send(res, 400, { error: 'pick single channels, not whole servers' });

            start(async ({ signal, progress }) => {
                let failed = 0;

                // one chat that can't be saved doesn't stop the others; Stop does
                for (const target of targets) {
                    try {
                        await deps.scrapeChannel({ token, channelId: target.channelId, name: target.name, dir: path.join(dir, 'chats'), log, signal, progress });
                    } catch (err) {
                        if (signal.aborted || err.status === 401) throw err;
                        failed++;
                        log(`couldn't save ${target.name}: ${err.message}`);
                    }
                }

                const saved = targets.length - failed;
                return `Saved ${saved} chat${saved === 1 ? '' : 's'} to the chats folder${failed ? `, ${failed} failed` : ''}.`;
            });

            send(res, 202, {});
        },

        'POST /api/friends': async (req, res) => {
            const { ids = [], steps = {} } = await readJson(req);
            if (!Array.isArray(ids)) return send(res, 400, { error: 'ids must be a list' });
            const picked = findFriends([...new Set(ids)]);
            if (!picked) return send(res, 400, { error: 'unknown friend, reload the lists' });
            const chosen = readSteps(steps, [], FRIEND_STEPS);

            if (!picked.length || !chosen || !Object.values(chosen).some(Boolean)) return send(res, 400, { error: 'pick at least one friend and one step' });

            start(async ({ signal, progress }) => {
                await deps.cleanFriends({ token, friends: picked, steps: chosen, chatsDir: path.join(dir, 'chats'), log, signal, progress });
                return `Done with ${picked.length} friend${picked.length === 1 ? '' : 's'}.`;
            });

            send(res, 202, {});
        },

        'POST /api/groups': async (req, res) => {
            const { ids, steps } = await readJson(req);
            if (!Array.isArray(ids) || !ids.length) return send(res, 400, { error: 'pick at least one group' });

            const picked = findGroups([...new Set(ids)]);
            if (!picked) return send(res, 400, { error: 'unknown group, reload the lists' });

            // save and ownedMessages are optional (older pages don't send them); ownedMessages: also delete your messages in groups you own.
            // No disbandOwned: cleanGroups takes that as yes, as this route always did
            const chosen = readSteps(steps, ['messages', 'leave'], ['save', 'ownedMessages']);
            if (!chosen) return send(res, 400, { error: 'steps must be true or false' });
            if (!chosen.save && !chosen.messages && !chosen.leave) return send(res, 400, { error: 'pick at least one step' });

            start(async ({ signal, progress }) => {
                await deps.cleanGroups({ token, groups: picked, steps: chosen, chatsDir: path.join(dir, 'chats'), log, signal, progress });
                return `Done with ${picked.length} group${picked.length === 1 ? '' : 's'}.`;
            });

            send(res, 202, {});
        },

        // one mixed selection (people, groups, servers, channels) as one job; dryRun must be said, never assumed
        'POST /api/run': async (req, res) => {
            const { items, steps, dryRun } = await readJson(req, MAX_RUN_BODY);
            if (!Array.isArray(items) || !items.length || items.length > MAX_ITEMS || !items.every(item => typeof item === 'string')) {
                return send(res, 400, { error: `pick 1 to ${MAX_ITEMS} items` });
            }
            if (typeof dryRun !== 'boolean') return send(res, 400, { error: 'dryRun must be true or false' });

            const picked = sortItems([...new Set(items)]);
            if (!picked) return send(res, 400, { error: 'unknown item, reload the lists' });

            const kinds = { people: picked.friends.length + picked.dms.length, groups: picked.groups.length, places: picked.places.length };
            const chosen = {};

            for (const [kind, names] of Object.entries(RUN_STEPS)) {
                if (!kinds[kind]) continue;
                chosen[kind] = readSteps(steps?.[kind], names);
                if (!chosen[kind]) return send(res, 400, { error: `${kind} steps must each be true or false` });
                if (!Object.values(chosen[kind]).some(Boolean)) return send(res, 400, { error: `pick at least one step for ${kind}` });
            }

            start(runJob(picked, chosen, dryRun));
            send(res, 202, {});
        },

        'POST /api/package': async (req, res) => {
            const { dms } = await readJson(req, MAX_PACKAGE_BODY);
            if (!validPackageDms(dms)) return send(res, 400, { error: "that doesn't look like DMs from a data package" });

            packageDms = [...new Map(dms.map(dm => [dm.id, toPackageDm(dm)])).values()];
            fs.writeFileSync(packageFile, JSON.stringify(packageDms.map(({ id, group, name }) => ({ id, group, name }))));
            merge();

            const open = new Set(listed.dms.map(dm => dm.id));
            send(res, 200, { total: packageDms.length, closed: packageDms.filter(dm => !open.has(dm.id)).length });
        },

        'POST /api/notes': async (req, res) => {
            const file = path.join(dir, `notes-${new Date().toISOString().slice(0, 10)}.txt`);
            start(async () => `Notes saved: ${await deps.saveNotes({ token, file, log })}.`);
            send(res, 202, {});
        },

        // no input: it only ever opens <tool folder>/chats
        'POST /api/open-chats': async (req, res) => {
            const chats = path.join(dir, 'chats');
            fs.mkdirSync(chats, { recursive: true });
            (deps.openFolder ?? openFolder)(chats, log);
            send(res, 200, {});
        },

        'POST /api/confirm': async (req, res) => {
            const { id, yes, typed } = await readJson(req);

            if (job?.question && id === job.question.id) {
                const { typed: needed } = job.question;
                const matched = needed === null || needed === undefined || String(typed ?? '').trim() === String(needed);
                if (yes === true && !matched) log("the number didn't match, nothing done");
                job.answer(yes === true && matched);
            }
            send(res, 200, {});
        },

        // first run without a token: check it with Discord, then keep it in .env next to the other settings
        'POST /api/token': async (req, res) => {
            if (token) return send(res, 409, { error: 'a token is already set' });

            const { token: pasted } = await readJson(req);
            // quotes are a common paste leftover; anything outside a token's characters could break .env
            const candidate = typeof pasted === 'string' ? pasted.trim().replace(/^(["'])(.*)\1$/, '$2') : '';
            if (!TOKEN.test(candidate)) return send(res, 400, { error: "that doesn't look like a Discord token" });

            try {
                await deps.listDirectory(candidate);
            } catch (err) {
                if (err.status === 401 || err.status === 403) return send(res, 400, { error: 'Discord rejected that token' });
                throw err;
            }

            const envFile = path.join(dir, '.env');
            const kept = (() => {
                try {
                    return fs.readFileSync(envFile, 'utf8').split(/\r?\n/).filter(line => line && !/^\s*DISCORD_TOKEN\s*=/.test(line));
                } catch (err) {
                    if (err.code !== 'ENOENT') throw err;
                    return [];
                }
            })();
            fs.writeFileSync(envFile, [...kept, `DISCORD_TOKEN=${candidate}`, ''].join('\n'), { mode: 0o600 });

            token = candidate;
            send(res, 200, {});
        },

        'POST /api/pause': async (req, res) => {
            const { paused } = await readJson(req);
            if (typeof paused !== 'boolean') return send(res, 400, { error: 'paused must be true or false' });
            if (job) {
                job.paused = paused;
                setPaused(paused);
                broadcast({ type: 'paused', paused });
            }
            send(res, 200, {});
        },

        'POST /api/stop': (req, res) => {
            job?.answer?.(false);
            job?.controller.abort();
            // a group being emptied finishes its removals without the signal: they must not wait on a pause
            if (job) setPaused(false);
            send(res, 200, {});
        },
    };

    const handle = async (req, res) => {
        const url = new URL(req.url, 'http://localhost');

        // stops DNS rebinding: a page on another site can't pose as 127.0.0.1
        if (req.headers.host !== `127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`) return send(res, 403, { error: 'bad host' });

        if (req.method === 'GET' && url.pathname === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP, 'Referrer-Policy': 'no-referrer' });
            return res.end(token ? PAGE : LOGIN_PAGE);
        }

        // no secrets in these, so they need no key
        const file = req.method === 'GET' && STATIC.get(url.pathname);

        if (file) {
            res.writeHead(200, { 'Content-Type': file.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
            return res.end(file.body);
        }

        const route = routes[`${req.method} ${url.pathname}`];
        if (!route) return send(res, 404, { error: 'not found' });

        // POSTs need the key in a header, which other sites can't send without a CORS preflight we never allow
        const given = req.method === 'GET' ? req.headers['x-key'] ?? url.searchParams.get('key') : req.headers['x-key'];
        if (!sameKey(given, key)) return send(res, 403, { error: 'bad key' });
        if (!token && url.pathname !== '/api/token') return send(res, 401, { error: 'no Discord token yet' });

        if (req.method === 'POST' && job && !url.pathname.match(/^\/api\/(confirm|pause|stop|open-chats)$/)) return send(res, 409, { error: 'a job is already running' });

        await route(req, res);
    };

    const server = http.createServer((req, res) => handle(req, res).catch(err => {
        if (!res.headersSent) send(res, err.status ?? 500, { error: err.message });
        else res.end();
    }));

    return { server, key };
};

const main = () => {
    try {
        process.loadEnvFile(path.join(ROOT, '.env'));
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }

    const token = process.env.DISCORD_TOKEN;

    if (!token) console.log('No DISCORD_TOKEN in .env yet: paste it into the page that opens, and it gets saved there.');

    const { server, key } = createServer({ token });

    server.listen(0, '127.0.0.1', () => {
        const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/?key=${key}`;
        console.log(`Discord cleaner UI: ${url}\nClose this window to stop it.`);
        if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).unref();
    });
};

if (require.main === module) main();

module.exports = { createServer, sameKey, send };
