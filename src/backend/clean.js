// @ts-check
// Deletes your own messages: everywhere, or in one DM, group DM, server or channel.
// Uses a user token (self-botting): against Discord's ToS, your account can be banned.

const fs = require('node:fs');
const { api, sleep: realSleep, jitter, noAccess, say, isolate, SNOWFLAKE, DELETABLE, fromChannel } = require('./api');
const { listTargets, resolveTarget, listDirectory, listChannels, saveNotes } = require('./account');
const { scrapeChannel } = require('./scrape');

/** @typedef {import('./api').Sleep} Sleep */
/** @typedef {import('./api').ApiOptions} ApiOptions */
/** @typedef {import('./account').Target} Target */

/** @typedef {{ user: string, targets: Target[], cursor: string }} State what a progress file holds */
/** @typedef {{ id: string, channel_id: string, author: { id: string }, type: number, content: string, timestamp: string, hit?: boolean }} Message */
/** @typedef {{ found: number, places: number, names: string[], counts: (number | null)[], unknown: boolean }} Summary what confirm() is asked about; counts aligned with names, null = unknown */

/**
 * @typedef {{ type: 'plan', places: { name: string, count: number | null }[] }
 *     | { type: 'place', name: string, count: number | null }
 *     | { type: 'deleted', name: string, done: number, count: number | null }
 *     | { type: 'sweep', pass: number, total: number }
 *     | { type: 'finished', found: number, deleted: number }
 *     | { type: 'cancelled' }
 *     | { type: 'scraped', name: string, done: number, saved?: boolean }
 *     | { type: 'step', id: string, who: string, step: 'save' | 'notes' | 'messages' | 'unfriend' | 'close' | 'disband' | 'leave', state: 'start' | 'done' | 'skipped' }} ProgressEvent
 */
/** @typedef {(event: ProgressEvent) => void} Progress */

/**
 * @typedef {object} CleanOptions
 * @property {string} token
 * @property {string} [targetId] one DM, group DM, server or channel; none = everywhere
 * @property {Target[]} [targets] places to clean, instead of targetId
 * @property {string[]} [skip] server / channel ids to leave alone
 * @property {boolean} [full] read targetId's whole history instead of searching
 * @property {string} [stateFile] progress file, so a crashed run resumes
 * @property {boolean} [dryRun]
 * @property {number} [delay] base ms between deletes
 * @property {(line: string) => void} [log]
 * @property {(summary: Summary) => Promise<boolean>} [confirm]
 * @property {AbortSignal} [signal] Stop: aborts promptly, even mid-wait
 * @property {Sleep} [sleep] for tests: a clock that doesn't really wait
 * @property {Progress} [progress] live events for the UI
 * @property {string} [me] your user id, when the caller already knows it
 * @property {Message[]} [known] your messages in the one target, from a read of the whole chat (a save): no search, no recount
 * @property {string} [after] with known: the newest message id that read saw; anything newer is checked afterwards
 * @property {(messages: Message[]) => Promise<Set<string> | void>} [onTail] with known: called with each newer page before it's deleted from; returns ids of yours to keep
 */

/** @typedef {{ found: number, deleted: number, skipped: string[], failed: number, cancelled?: boolean }} CleanResult */

/**
 * @typedef {object} Run one clean() call's settings and progress, shared by its steps
 * @property {string} token
 * @property {string} me
 * @property {State} state
 * @property {string} [stateFile]
 * @property {boolean} dryRun
 * @property {number} delay
 * @property {number} pace
 * @property {(line: string) => void} log
 * @property {AbortSignal} [signal]
 * @property {Sleep} sleep
 * @property {number} found
 * @property {number} listed
 * @property {number} deleted
 * @property {string[]} skipped
 * @property {number} failed messages of yours that couldn't be deleted (errors, archived threads, lost access)
 * @property {Set<string>} deadChannels
 * @property {Map<string, number | null>} counts place name -> search's first count
 * @property {Map<string, number>} done place name -> messages deleted there this run
 * @property {Progress} progress
 */

// Discord error codes that hold for a whole channel or thread, so its other messages are skipped without asking
const CHANNEL_WIDE = new Map([[50001, 'no access'], [50083, 'thread is archived']]);

const MAX_DELAY = 30000;
const MAX_SWEEPS = 10;

/** @param {any} target @returns {target is Target} */
const isValidTarget = target =>
    typeof target?.name === 'string' &&
    (target.guildId === undefined || SNOWFLAKE.test(target.guildId)) &&
    (target.channelId === undefined || SNOWFLAKE.test(target.channelId)) &&
    Boolean(target.guildId || target.channelId) &&
    (target.full === undefined || typeof target.full === 'boolean');

/** @param {any} state @returns {state is State} */
const isValidState = state =>
    SNOWFLAKE.test(state?.user) &&
    (state.cursor === '' || SNOWFLAKE.test(state.cursor)) &&
    Array.isArray(state.targets) && state.targets.every(isValidTarget);

/** @param {string} file @returns {State | null} */
const loadState = file => {
    let state;

    try {
        state = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw new Error(`Can't read progress file ${file} (${err.message}); delete it to start over`);
    }

    // ids and cursor go straight into API paths, so only accept real snowflakes
    if (!isValidState(state)) throw new Error(`Progress file ${file} is malformed; delete it to start over`);
    return state;
};

// write-then-rename, so a crash mid-write never leaves a half-written progress file
/** @param {string} file @param {State} state */
const saveState = (file, state) => {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(state));
    fs.renameSync(`${file}.tmp`, file);
};

/** @param {Run} run */
const save = run => run.stateFile && !run.dryRun && saveState(run.stateFile, run.state);
/** @param {Run} run */
const forget = run => run.stateFile && !run.dryRun && fs.rmSync(run.stateFile, { force: true });

// each rate limit doubles the gap between requests; successful deletes ease it back toward the base delay
/** @param {Run} run */
const slowDown = run => {
    run.pace = Math.min(Math.max(run.pace, 500) * 2, MAX_DELAY);
    run.log(`rate limited, slowing to ${run.pace}ms between deletes`);
};

/** @param {Run} run @param {string} path @param {ApiOptions} [options] */
// only a delete's 429 slows down deleting: search has its own, much stricter limit, and waiting it out is enough
const request = (run, path, options) => api(run.token, path, {
    ...(options?.method === 'DELETE' && { onLimit: () => slowDown(run) }),
    signal: run.signal,
    sleep: run.sleep,
    ...options,
});

/** @param {Run} run @param {Message} msg */
const isMine = (run, msg) => msg.author.id === run.me && DELETABLE.has(msg.type);

/** @param {Run} run @param {Target} target */
const markSkipped = (run, target) => {
    run.log(`skipping ${target.name}: no access`);
    if (!run.skipped.includes(target.name)) run.skipped.push(target.name);
};

/** @param {Target} target @param {string} author @param {string} [maxId] */
const searchPath = (target, author, maxId) => {
    const query = new URLSearchParams({ author_id: author, include_nsfw: 'true', sort_by: 'timestamp', sort_order: 'desc' });
    if (target.guildId && target.channelId) query.set('channel_id', target.channelId);
    if (maxId) query.set('max_id', maxId);
    return `${target.guildId ? `/guilds/${target.guildId}` : `/channels/${target.channelId}`}/messages/search?${query}`;
};

// keeps the places search still finds messages in, and adds up how many;
// search's totals include system messages, so it's an upper bound
/** @param {Run} run @param {Target[]} places @returns {Promise<{ left: Target[], total: number, counts: Map<string, number | null> }>} */
const recount = async (run, places) => {
    const left = [];
    const counts = new Map();
    let total = 0;

    for (const target of places) {
        // full-history mode can't count without reading everything
        if (target.full) {
            left.push(target);
            counts.set(target.name, null);
            continue;
        }

        const count = await request(run, searchPath(target, run.me)).then(res => res.total_results, err => {
            if (!noAccess(err)) throw err;
            markSkipped(run, target);
            return 0;
        });

        if (count) left.push(target);
        counts.set(target.name, count);
        total += count;
    }

    return { left, total, counts };
};

// Discord sometimes holds back search results (after a lot of searching) by answering with an empty page
// while still reporting matches. Waiting helps; taking it for "nothing left" would end the run with 0 deleted.
const EMPTY_RETRIES = 4;
const EMPTY_WAIT = 15_000;

/** @param {Run} run @param {Target} target @param {string} cursor @returns {Promise<{ messages: Message[], next: string | null | undefined }>} */
const findPage = async (run, target, cursor) => {
    if (target.full) {
        /** @type {Message[]} */
        const page = await request(run, `/channels/${target.channelId}/messages?limit=100${cursor && `&before=${cursor}`}`);
        // the last id becomes the next cursor (and goes into the progress file)
        if (!page.every(msg => fromChannel(msg, target.channelId))) throw new Error(`Discord sent a message without a valid id in ${target.name}`);
        return { messages: page.filter(msg => isMine(run, msg)), next: page.at(-1)?.id };
    }

    /** @type {Message[][]} */
    let messages = [];

    for (let attempt = 0; ; attempt++) {
        /** @type {{ messages?: Message[][], total_results?: number }} */
        const res = await request(run, searchPath(target, run.me, cursor));
        messages = res.messages ?? [];
        if (messages.length || !res.total_results) break;

        if (attempt >= EMPTY_RETRIES) {
            throw new Error(`Discord's search reports ${res.total_results} of your messages in ${target.name} but won't return them right now (it holds back results after a lot of searching). Try again later, or for one channel use --full.`);
        }

        const wait = EMPTY_WAIT * 2 ** attempt;
        run.log(`search found ${res.total_results} messages but returned none (Discord is holding back results); waiting ${wait / 1000}s`);
        await run.sleep(jitter(wait), run.signal);
    }

    const hits = messages.map(group => group.find(msg => msg.hit) ?? group[0]);
    // a whole-server search finds many channels; one channel's search only that one
    if (!hits.every(msg => SNOWFLAKE.test(msg?.id) && SNOWFLAKE.test(msg.channel_id) && (!target.channelId || msg.channel_id === target.channelId))) {
        throw new Error(`Discord's search sent a message without a valid id in ${target.name}`);
    }
    const oldest = hits.map(msg => BigInt(msg.id)).reduce((/** @type {bigint | null} */ min, id) => (min === null || id < min ? id : min), null);

    // max_id may be inclusive, so step one below the oldest hit to never see it again
    return { messages: hits.filter(msg => isMine(run, msg)), next: oldest === null ? null : String(oldest - 1n) };
};

// 'deleted', 'gone' (search still listed a message that was already deleted) or false (can't be deleted)
/** @param {Run} run @param {Message} msg @returns {Promise<'deleted' | 'gone' | false>} */
const remove = async (run, msg) => {
    try {
        const res = await request(run, `/channels/${msg.channel_id}/messages/${msg.id}`, { method: 'DELETE' });
        return res?.gone ? 'gone' : 'deleted';
    } catch (err) {
        // archived thread, lost permissions...: skip this one message instead of stopping the whole run
        if (err.status !== 400 && err.status !== 403) throw err;
        run.failed++;

        if (CHANNEL_WIDE.has(err.code)) {
            run.deadChannels.add(msg.channel_id);
            run.log(`${CHANNEL_WIDE.get(err.code)}: skipping your other messages in channel ${msg.channel_id}`);
        } else {
            run.log(`skipped ${msg.id}: ${err.message}`);
        }

        return false;
    }
};

const graphemes = new Intl.Segmenter();
// the first 60 characters as people see them (an emoji is never cut in half); custom emoji as :name:
/** @param {string} content */
const previewOf = content => isolate([...graphemes.segment(content.replace(/<a?(:\w+:)\d+>/g, '$1').replace(/\s+/g, ' '))].slice(0, 60).map(part => part.segment).join(''));

/** @param {Run} run @param {Target} target @param {Message[]} messages */
const deletePage = async (run, target, messages) => {
    for (const msg of messages) {
        run.signal?.throwIfAborted();
        const preview = `${msg.timestamp} ${previewOf(msg.content)}`;
        run.listed++;

        if (run.dryRun) {
            run.log(`[dry] ${preview}`);
            continue;
        }

        if (run.deadChannels.has(msg.channel_id)) {
            run.failed++;
            continue;
        }
        if (await remove(run, msg) === 'deleted') {
            run.log(`${++run.deleted}/${run.found || '?'} ${preview}`);
            const done = (run.done.get(target.name) ?? 0) + 1;
            run.done.set(target.name, done);
            run.progress({ type: 'deleted', name: target.name, done, count: run.counts.get(target.name) ?? null });
        }

        await run.sleep(jitter(run.pace), run.signal);
        run.pace = Math.max(run.delay, Math.round(run.pace * 0.95));
    }
};

// one pass over every place still in state.targets
/** @param {Run} run */
const sweep = async run => {
    const { state } = run;

    while (state.targets.length) {
        const target = state.targets[0];
        run.log(`== ${target.name} ==`);
        run.progress({ type: 'place', name: target.name, count: run.counts.get(target.name) ?? null });

        for (;;) {
            run.signal?.throwIfAborted();
            const page = await findPage(run, target, state.cursor).catch(err => {
                if (!noAccess(err)) throw err;
                markSkipped(run, target);
                return { messages: [], next: null };
            });

            await deletePage(run, target, page.messages);

            if (!page.next) break;
            state.cursor = page.next;
            save(run);
        }

        state.targets.shift();
        state.cursor = '';
        save(run);
    }
};

// Search lags behind and can miss messages, so after each sweep look again and keep going without asking.
// Stops when a sweep deletes nothing (only undeletable or already-gone messages left), or after MAX_SWEEPS.
/** @param {Run} run */
const sweepUntilDone = async run => {
    const places = run.state.targets.filter(target => !target.full);

    save(run);

    for (let pass = 1; ; pass++) {
        const before = run.deleted;
        await sweep(run);

        if (run.dryRun || run.deleted === before || pass >= MAX_SWEEPS) break;

        const { left, total } = await recount(run, places.filter(target => !run.skipped.includes(target.name)));
        if (!left.length) break;

        run.log(`Sweep ${pass + 1}: search still finds up to ${total} of your messages, going again.`);
        run.progress({ type: 'sweep', pass: pass + 1, total });
        run.state.targets = left;
        run.state.cursor = '';
        save(run);
    }
};

// The chat was already read whole (to save it): delete from that read, then read only what came after it.
// No search, no recount, no sweeps: one read serves the save and the delete.
/** @param {Run} run @param {Target} target @param {Message[]} known @param {string} cursor @param {((messages: Message[]) => Promise<void>) | undefined} onTail */
const deleteKnown = async (run, target, known, cursor, onTail) => {
    run.log(`== ${target.name} ==`);
    run.progress({ type: 'place', name: target.name, count: run.counts.get(target.name) ?? null });
    await deletePage(run, target, known);

    for (;;) {
        run.signal?.throwIfAborted();
        /** @type {Message[]} */
        const page = await request(run, `/channels/${target.channelId}/messages?limit=100&after=${cursor}`).catch(err => {
            if (!noAccess(err)) throw err;
            markSkipped(run, target);
            return [];
        });
        if (!page.length) break;
        if (!page.every(msg => fromChannel(msg, target.channelId))) throw new Error(`Discord sent a newer message without a valid id in ${target.name}`);

        // newer messages go into the saved chat before any of them is deleted; ones whose files couldn't be saved are kept
        const keep = await onTail?.(page);
        const mine = page.filter(msg => isMine(run, msg) && !keep?.has(msg.id));
        run.found += mine.length;
        run.counts.set(target.name, run.found);
        await deletePage(run, target, mine);

        // Discord's order for `after` pages isn't something to rely on: take the largest id
        cursor = String(page.reduce((max, msg) => (BigInt(msg.id) > max ? BigInt(msg.id) : max), BigInt(cursor)));
    }
};

// Counts your messages in each place (so you can confirm), then walks them page by page, deleting.
// With a stateFile, progress survives a crash and the next run resumes from it.
/** @param {CleanOptions} options @returns {Promise<CleanResult>} */
const runClean = async ({ token, targetId, targets, skip = [], full = false, stateFile, dryRun = false, delay = 1000, log = say, confirm = async () => true, signal, sleep = realSleep, progress = () => {}, me, known, after, onTail }) => {
    if (me !== undefined && !SNOWFLAKE.test(me)) throw new Error('me must be a user id');
    if (after !== undefined && !/^\d{1,20}$/.test(after)) throw new Error('after must be a message id');
    if (known && (stateFile || targets?.length !== 1 || !targets[0].channelId)) throw new Error('known messages need exactly one channel and no progress file');

    const resumed = !dryRun && stateFile ? loadState(stateFile) : null;

    /** @type {Run} */
    const run = {
        token, me: '', state: { user: '', targets: [], cursor: '' }, stateFile, dryRun, delay, pace: delay, log, signal, sleep,
        found: 0, listed: 0, deleted: 0, skipped: [], failed: 0, deadChannels: new Set(), counts: new Map(), done: new Map(), progress,
    };
    /** @param {string} path */
    const get = path => request(run, path);
    run.me = me ?? (await get('/users/@me')).id;

    // another account could delete these messages if it has Manage Messages in a server
    if (resumed && resumed.user !== run.me) throw new Error(`Progress file ${stateFile} belongs to another account; delete it to start over`);

    if (known && !known.every(msg => fromChannel(msg, targets?.[0].channelId) && isMine(run, msg))) {
        throw new Error('known messages must be your own, from that channel');
    }

    run.state = resumed || { user: run.me, targets: targets ?? (targetId ? [await resolveTarget(get, targetId, full)] : await listTargets(get)), cursor: '' };

    const { state } = run;
    const current = state.targets[0];

    if (resumed) log(`Resuming: ${state.targets.length} places left.`);

    state.targets = state.targets.filter(target => ![target.guildId, target.channelId].some(id => id !== undefined && skip.includes(id)));

    if (known) {
        // the read already counted them exactly
        run.found = known.length;
        for (const target of state.targets) run.counts.set(target.name, known.length);
    } else if (!dryRun) {
        ({ left: state.targets, total: run.found, counts: run.counts } = await recount(run, state.targets));
    }

    if (state.targets[0] !== current) state.cursor = '';

    const names = state.targets.map(target => target.name);
    const counts = names.map(name => run.counts.get(name) ?? null);
    progress({ type: 'plan', places: names.map((name, i) => ({ name, count: counts[i] })) });

    if (!state.targets.length) {
        forget(run);
        progress({ type: 'finished', found: 0, deleted: 0 });
        return { found: 0, deleted: 0, skipped: run.skipped, failed: 0 };
    }

    const summary = { found: run.found, places: state.targets.length, names, counts, unknown: state.targets.some(target => Boolean(target.full)) };

    if (!dryRun && !(await confirm(summary))) {
        if (!resumed) forget(run);
        progress({ type: 'cancelled' });
        return { found: run.found, deleted: 0, skipped: run.skipped, failed: 0, cancelled: true };
    }

    if (known) await deleteKnown(run, state.targets[0], known, after ?? '0', dryRun ? undefined : onTail);
    else await sweepUntilDone(run);

    forget(run);
    const found = dryRun ? run.listed : run.found;
    progress({ type: 'finished', found, deleted: run.deleted });
    return { found, deleted: run.deleted, skipped: run.skipped, failed: run.failed };
};

// Stop is reported as 'cancelled' too, then still rejects with the AbortError
/** @param {CleanOptions} options @returns {Promise<CleanResult>} */
const clean = options => runClean(options).catch(err => {
    if (options.signal?.aborted) options.progress?.({ type: 'cancelled' });
    throw err;
});

/** @typedef {import('./scrape').Saved} Saved */
/** @typedef {{ save?: boolean, notes?: boolean, messages?: boolean, unfriend?: boolean, close?: boolean }} FriendSteps */
/** @typedef {{ id: string, name: string, dm?: string }} Friend dm: your DM with them, when it's already open */
/**
 * Leaving a group you own removes everyone first, which deletes it. Your messages there are then only
 * deleted with ownedMessages: nobody can open the group afterwards, but they stay on Discord's servers.
 * disbandOwned: leave groups you own (removing everyone) at all; without it they are not left. undefined counts as
 * true only so the old /api/groups route and older callers keep working; /api/run always passes a real boolean.
 * @typedef {{ save?: boolean, messages?: boolean, leave?: boolean, ownedMessages?: boolean, disbandOwned?: boolean }} GroupSteps
 */
/** @typedef {{ id: string, name: string }} Group a group DM channel */
/** @typedef {'save' | 'notes' | 'messages' | 'unfriend' | 'close' | 'disband' | 'leave'} StepName */
/** @typedef {(step: StepName, state: 'start' | 'done' | 'skipped') => void} Tell */

/**
 * @typedef {object} CleanFriendsOptions
 * @property {string} token
 * @property {Friend[]} friends
 * @property {FriendSteps} steps
 * @property {string} [chatsDir] where saved chats go; needed for steps.save
 * @property {string[]} [savedAlready] DMs this run already saved (a closed DM we couldn't match to the friend), not saved again
 * @property {number} [delay]
 * @property {(line: string) => void} [log]
 * @property {AbortSignal} [signal]
 * @property {Sleep} [sleep]
 * @property {Progress} [progress]
 */

/**
 * @typedef {object} CleanGroupsOptions
 * @property {string} token
 * @property {Group[]} groups
 * @property {GroupSteps} steps
 * @property {string} [chatsDir] where saved chats go; needed for steps.save
 * @property {Record<string, boolean>} [confirmedOwned] group id → owned, as the user confirmed; a group missing or changed since is skipped
 * @property {number} [delay]
 * @property {(line: string) => void} [log]
 * @property {AbortSignal} [signal]
 * @property {Sleep} [sleep]
 * @property {Progress} [progress]
 */

/** @param {Tell} tell @param {StepName} step @param {() => Promise<void>} work */
const doStep = async (tell, step, work) => {
    tell(step, 'start');
    await work();
    tell(step, 'done');
};

// saves a whole chat (both sides, with files); null if that failed, so nothing after it runs:
// the save is what makes deleting safe to do
/** @param {Tell} tell @param {StepName[]} later @param {(line: string) => void} log @param {AbortSignal | undefined} signal @param {() => Promise<Saved>} work */
const saveStep = async (tell, later, log, signal, work) => {
    tell('save', 'start');

    try {
        const saved = await work();
        tell('save', 'done');
        return saved;
    } catch (err) {
        // Stop, or a token that stopped working: nothing more can be done anywhere, so end the run
        if (signal?.aborted || err.status === 401) throw err;
        log(`couldn't save the chat (${err.message}), so nothing else is done there`);
        [/** @type {StepName} */ ('save'), ...later].forEach(step => tell(step, 'skipped'));
        return null;
    }
};

/** @param {Saved | null} saved @param {string} name @param {(line: string) => void} log */
const keptLog = (saved, name, log) => saved?.kept && log(`${saved.kept} of your messages in ${name} were kept because their files couldn't be saved; run again later, or untick "Save chat" to delete them anyway`);

// Deleting after a save: the pages are rebuilt once at the end, even when deleting failed or stopped.
// A failed rebuild is only logged when deleting already failed, so the first error is the one reported.
/** @param {Saved | null} saved @param {(line: string) => void} log @param {() => Promise<CleanResult>} work @returns {Promise<CleanResult>} */
const thenFinish = async (saved, log, work) => {
    let failed = true;

    try {
        const result = await work();
        failed = false;
        return result;
    } finally {
        await saved?.finish().catch(err => {
            if (!failed) throw err;
            log(err.message);
        });
    }
};

// the clean() options for deleting your messages in one chat: from the save's read when there is one
/** @param {Target} target @param {Saved | null} saved @param {boolean} full */
const messageTargets = (target, saved, full) => saved
    ? { targets: [target], known: saved.mine, after: saved.newest, onTail: saved.append }
    : { targets: [{ ...target, full }] };

// deletes your messages in one place; false if it couldn't be read or some messages couldn't be deleted,
// so the steps after it (leaving, unfriending, closing: none can be undone) must not run
// kept: your messages the save kept (a file that may still be downloadable), read after the delete since newer ones add to it
/** @param {Tell} tell @param {StepName[]} later the ticked steps that would follow @param {() => Promise<CleanResult>} work @param {() => number} [kept] */
const messagesStep = async (tell, later, work, kept = () => 0) => {
    tell('messages', 'start');
    const { skipped, failed } = await work();

    if (skipped.length || failed || kept()) {
        [/** @type {StepName} */ ('messages'), ...later].forEach(step => tell(step, 'skipped'));
        return false;
    }

    tell('messages', 'done');
    return true;
};

// For each friend: log your note on them, delete your messages in your DM, unfriend, close the DM. Each step is optional.
/** @param {CleanFriendsOptions} options */
const cleanFriends = async ({ token, friends, steps, chatsDir, savedAlready = [], delay = 1000, log = say, signal, sleep = realSleep, progress = () => {} }) => {
    /** @param {string} path @param {ApiOptions} [options] */
    const call = (path, options) => api(token, path, { signal, sleep, ...options });
    if (steps.save && !chatsDir) throw new Error('saving chats needs a folder to save them in');
    // one request for every note, not one per friend
    /** @type {Record<string, string>} */
    const notes = steps.notes ? await call('/users/@me/notes') : {};
    // once for every friend, not once per DM
    const me = steps.save || steps.messages ? (await call('/users/@me')).id : undefined;

    for (const friend of friends) {
        signal?.throwIfAborted();
        log(`== ${friend.name} ==`);

        /** @type {Tell} */
        const tell = (step, state) => progress({ type: 'step', id: friend.id, who: friend.name, step, state });
        /** @type {StepName[]} */
        const later = [...(steps.unfriend ? ['unfriend'] : []), ...(steps.close ? ['close'] : [])];

        // "opening" a DM that already exists returns it, even if it's closed in your sidebar; an open one needs no request
        const dm = friend.dm && SNOWFLAKE.test(friend.dm) ? { id: friend.dm }
            : (steps.save || steps.messages || steps.close) && await call('/users/@me/channels', { method: 'POST', body: { recipient_id: friend.id } });
        // its id goes into every path below, deletes included
        if (dm && !SNOWFLAKE.test(dm.id)) throw new Error(`Discord sent a DM without a valid id for ${friend.name}`);
        const target = { channelId: dm?.id, name: `DM ${friend.name}` };

        /** @type {StepName[]} */
        const afterSave = [...(steps.notes ? ['notes'] : []), ...(steps.messages ? ['messages'] : []), ...later];
        const saving = steps.save && !savedAlready.includes(dm.id);
        if (steps.save && !saving) log(`the DM with ${friend.name} was already saved in this run`);
        const saved = saving ? await saveStep(tell, afterSave, log, signal, () => scrapeChannel({ token, channelId: dm.id, name: target.name, dir: chatsDir ?? '', me, log, signal, sleep, progress })) : null;
        if (saving && !saved) continue;

        if (steps.notes) await doStep(tell, 'notes', async () => {
            const note = notes[friend.id];
            log(note ? `your note on ${friend.name}:\n${note.replace(/\r\n?/g, '\n').replace(/^/gm, '    ')}` : `no note on ${friend.name}`);
        });

        if (steps.messages) {
            const read = await messagesStep(tell, later, () => thenFinish(saved, log, () => clean({ token, ...messageTargets(target, saved, later.length > 0), me, delay, log, signal, sleep, progress })), () => saved?.kept ?? 0);

            if (!read) {
                keptLog(saved, target.name, log);
                log(`couldn't delete everything in the DM with ${friend.name}, so they stay a friend and the DM stays open`);
                continue;
            }
        }

        if (steps.unfriend) await doStep(tell, 'unfriend', async () => {
            await call(`/users/@me/relationships/${friend.id}`, { method: 'DELETE' });
            log(`removed ${friend.name} as a friend`);
        });

        if (steps.close) await doStep(tell, 'close', async () => {
            await call(`/channels/${dm.id}`, { method: 'DELETE' });
            log(`closed the DM with ${friend.name}`);
        });
    }
};

// For each group DM: delete your messages in it, then leave it. Each step is optional.
/** @param {CleanGroupsOptions} options */
const cleanGroups = async ({ token, groups, steps, chatsDir, confirmedOwned, delay = 1000, log = say, signal, sleep = realSleep, progress = () => {} }) => {
    /** @param {string} path @param {ApiOptions} [options] */
    const call = (path, options) => api(token, path, { signal, sleep, ...options });
    if (steps.save && !chatsDir) throw new Error('saving chats needs a folder to save them in');
    const me = steps.save || steps.messages || steps.leave ? (await call('/users/@me')).id : undefined;
    const disband = steps.disbandOwned ?? true;

    for (const group of groups) {
        signal?.throwIfAborted();
        log(`== ${group.name} ==`);

        /** @type {Tell} */
        const tell = (step, state) => progress({ type: 'step', id: group.id, who: group.name, step, state });

        // ownership decides what leaving means, so ask Discord first; a group you can't open is skipped
        /** @type {any} */
        // only a real group DM (type 3): an id from an uploaded package could be a server channel, and leaving deletes that
        const channel = steps.leave ? await call(`/channels/${group.id}`).then(found => (found?.type === 3 ? found : null), err => (noAccess(err) ? null : Promise.reject(err))) : null;

        if (steps.leave && !channel) {
            log(`can't open the group ${group.name} anymore, skipping it`);
            if (steps.save) tell('save', 'skipped');
            tell('leave', 'skipped');
            continue;
        }

        const owned = Boolean(channel) && channel.owner_id === me;
        if (steps.leave && confirmedOwned && confirmedOwned[group.id] !== owned) {
            log(`who owns ${group.name} changed since you confirmed, so it's skipped; run it again to see the new plan`);
            if (steps.save) tell('save', 'skipped');
            tell('leave', 'skipped');
            continue;
        }
        const disbanding = owned && disband;
        // a group you own is only left by deleting it, so without disbandOwned you stay
        const leaving = Boolean(steps.leave) && (!owned || disband);
        const target = { channelId: group.id, name: `group ${group.name}` };

        /** @type {StepName[]} */
        const afterSave = [...(steps.messages ? ['messages'] : []), ...(disbanding ? ['disband'] : []), ...(leaving ? ['leave'] : [])];
        const saved = steps.save ? await saveStep(tell, afterSave, log, signal, () => scrapeChannel({ token, channelId: group.id, name: target.name, dir: chatsDir ?? '', me, log, signal, sleep, progress })) : null;
        if (steps.save && !saved) continue;

        if (steps.messages && disbanding && !steps.ownedMessages) {
            log(`you own ${group.name}: not deleting your messages, the group gets deleted instead`);
        } else if (steps.messages) {
            const read = await messagesStep(tell, leaving ? ['leave'] : [], () => thenFinish(saved, log, () => clean({ token, ...messageTargets(target, saved, leaving), me, delay, log, signal, sleep, progress })), () => saved?.kept ?? 0);

            if (!read) {
                keptLog(saved, target.name, log);
                log(`couldn't delete everything in the group ${group.name}, so you stay in it`);
                continue;
            }
        }

        if (owned && !disband && steps.leave) {
            log(`you own ${group.name}: staying in it, leaving would delete it for everyone`);
            tell('leave', 'skipped');
            continue;
        }

        // Leaving a group you own: remove every member first, so the group is deleted instead of living on.
        // Every member is tried even if one fails, and any failure keeps you in, so the group isn't left with you gone
        // and members half-removed. Removals can't be undone, so a failure can still leave it partly emptied.
        if (disbanding) {
            signal?.throwIfAborted();
            tell('disband', 'start');
            const others = (channel.recipients ?? []).filter(/** @param {any} user */ user => user.id !== me && SNOWFLAKE.test(user.id));
            let failed = 0;

            for (const user of others) {
                try {
                    // no signal: Stop waits for the last removal instead of leaving the group half-emptied
                    await api(token, `/channels/${group.id}/recipients/${user.id}`, { method: 'DELETE', sleep });
                    log(`removed ${user.global_name || user.username || user.id} from ${group.name}`);
                } catch (err) {
                    if (err.status === 401) throw err;
                    // they already left since we read the group
                    if (err.status === 404) continue;
                    failed++;
                    log(`couldn't remove ${user.global_name || user.username || user.id} from ${group.name}: ${err.message}`);
                }
            }

            if (failed) {
                tell('disband', 'skipped');
                tell('leave', 'skipped');
                log(`${failed} member(s) couldn't be removed from ${group.name}, so you stay in it and it may be partly emptied; run it again to retry`);
                continue;
            }

            tell('disband', 'done');
            signal?.throwIfAborted();
        }

        // silent: the others don't get a "X left the group" message
        if (leaving) await doStep(tell, 'leave', async () => {
            await call(`/channels/${group.id}?silent=true`, { method: 'DELETE' });
            log(`left ${group.name} quietly`);
        });
    }
};

/**
 * @typedef {object} CleanChatsOptions
 * @property {string} token
 * @property {{ channelId: string, name: string }[]} chats DMs or server channels
 * @property {{ save: boolean, messages: boolean }} steps
 * @property {string} [chatsDir] where saved chats go; needed for steps.save
 * @property {number} [delay]
 * @property {(line: string) => void} [log]
 * @property {AbortSignal} [signal]
 * @property {Sleep} [sleep]
 * @property {Progress} [progress]
 */

// For each chat: save it, then delete your messages from that save's read. A failed save skips that chat's delete;
// one chat failing doesn't stop the others, Stop or a dead token does.
/** @param {CleanChatsOptions} options @returns {Promise<{ saved: number, deleted: number, failed: number }>} */
const cleanChats = async ({ token, chats, steps, chatsDir, delay = 1000, log = say, signal, sleep = realSleep, progress = () => {} }) => {
    if (steps.save && !chatsDir) throw new Error('saving chats needs a folder to save them in');
    const me = steps.messages ? (await api(token, '/users/@me', { signal, sleep })).id : undefined;
    const total = { saved: 0, deleted: 0, failed: 0 };

    for (const chat of chats) {
        signal?.throwIfAborted();
        log(`== ${chat.name} ==`);

        /** @type {Tell} */
        const tell = (step, state) => progress({ type: 'step', id: chat.channelId, who: chat.name, step, state });
        const target = { channelId: chat.channelId, name: chat.name };

        try {
            const saved = steps.save ? await saveStep(tell, steps.messages ? ['messages'] : [], log, signal, () => scrapeChannel({ token, channelId: chat.channelId, name: chat.name, dir: chatsDir ?? '', me, log, signal, sleep, progress })) : null;
            if (steps.save && !saved) {
                total.failed++;
                continue;
            }
            if (saved) total.saved++;

            if (steps.messages) {
                const read = await messagesStep(tell, [], () => thenFinish(saved, log, async () => {
                    const result = await clean({ token, ...messageTargets(target, saved, false), me, delay, log, signal, sleep, progress });
                    total.deleted += result.deleted;
                    return result;
                }), () => saved?.kept ?? 0);

                if (!read) {
                    keptLog(saved, chat.name, log);
                    total.failed++;
                }
            }
        } catch (err) {
            if (signal?.aborted || err.status === 401) throw err;
            total.failed++;
            tell(steps.messages ? 'messages' : 'save', 'skipped');
            log(`couldn't clean ${chat.name}: ${err.message}`);
        }
    }

    return total;
};

// for the UI's plan: who you are, and a group's live owner and members
/** @param {string} token @param {AbortSignal} [signal] @returns {Promise<string>} */
const whoAmI = async (token, signal) => (await api(token, '/users/@me', { signal })).id;
/** @param {string} token @param {string} id @param {AbortSignal} [signal] */
const getChannel = (token, id, signal) => api(token, `/channels/${id}`, { signal });

module.exports = { clean, cleanFriends, cleanGroups, cleanChats, whoAmI, getChannel, scrapeChannel, listDirectory, listChannels, saveNotes };

if (require.main === module) require('./cli').run();
