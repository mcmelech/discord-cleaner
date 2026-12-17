// @ts-check
// Saves a whole chat (DM, group DM or one channel), both sides, with its files: npm run scrape -- <id> [<id>…]
// Read once: the same read gives the cleaner your messages, so deleting after a save needs no search.

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { api, sleep: realSleep, jitter, say, SNOWFLAKE, DELETABLE, fromChannel } = require('./api');
const { channelName } = require('./account');
const { render, fileName } = require('./viewer');

/** @typedef {import('./api').Sleep} Sleep */
/** @typedef {import('./clean').Message} Message */
/** @typedef {import('./clean').Progress} Progress */

/**
 * @typedef {object} Saved
 * @property {string} folder where the chat was saved
 * @property {number} count messages saved
 * @property {number} missingFiles attachments not in the save: gone on Discord, refused, or not on Discord's CDN
 * @property {number} kept your messages left out of mine: a file of theirs couldn't be saved but may still be downloadable later
 * @property {string} newest the largest message id read, '0' if none
 * @property {Message[]} mine your deletable messages, trimmed to what deleting needs; only when `me` was given
 * @property {(messages: Message[]) => Promise<Set<string>>} append adds messages that arrived after the save to messages.jsonl; returns the ids of yours it kept
 * @property {() => Promise<void>} finish rebuilds chat.txt and the pages once, if append added anything
 */

/**
 * @typedef {object} ScrapeOptions
 * @property {string} token
 * @property {string} channelId
 * @property {string} name shown in logs, progress and the transcript; never used in paths
 * @property {string} dir the chats folder
 * @property {string} [me] your user id; without it `mine` stays empty (a save on its own needs no extra request)
 * @property {AbortSignal} [signal]
 * @property {Sleep} [sleep]
 * @property {(line: string) => void} [log]
 * @property {Progress} [progress]
 * @property {number} [delay] base ms between page reads
 */

const ROOT = path.join(__dirname, '..', '..');
// Discord's file hosts; anything else in an attachment url is not fetched
const CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const DOWNLOAD_TIMEOUT = 120_000;
const DOWNLOAD_RETRIES = 3;
const RM = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 };
// what Windows says while an antivirus or the indexer still holds a folder open
const LOCKED = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_TRIES = 14; // 50 ms doubling, at most 1 s a wait: about 10 s in all
const MESSAGE_CHANNELS = new Set([0, 1, 2, 3, 5, 10, 11, 12, 13]); // text, DM, voice, group DM, announcement, threads, stage

/** @param {any} a @param {any} b */
const oldestFirst = (a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1);

/** @param {unknown} url @returns {string | null} */
const cdnUrl = url => {
    try {
        const parsed = new URL(String(url));
        return parsed.protocol === 'https:' && CDN_HOSTS.has(parsed.host) ? parsed.href : null;
    } catch {
        return null;
    }
};

// Mark of the Web: Windows treats the file like any other download (SmartScreen, Protected View)
/** @param {string} file */
const markDownloaded = file => {
    if (process.platform !== 'win32') return;

    try {
        fs.writeFileSync(`${file}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
    } catch {
        // not NTFS (FAT drive, network share): the file itself is saved, only the mark is missing
    }
};

/** @param {string} from @param {string} to @param {Sleep} sleep @param {AbortSignal | undefined} signal */
const renameWithRetry = async (from, to, sleep, signal) => {
    for (let attempt = 0; ; attempt++) {
        try {
            fs.renameSync(from, to);
            return;
        } catch (err) {
            if (!LOCKED.has(err.code) || attempt >= RENAME_TRIES - 1) throw err;
        }

        await sleep(Math.min(50 * 2 ** attempt, 1000), signal);
    }
};

// Plain fetch, never api(): that one adds your token, and the CDN doesn't need it.
// 'gone' = deleted on Discord (404); 'kept' = refused (403) or redirected off the CDN, so maybe downloadable later.
// Network errors and outages are retried, then the save fails.
/** @param {string} url @param {string} file @param {number} size bytes, as Discord reports it @param {AbortSignal | undefined} signal @param {Sleep} sleep @returns {Promise<'saved' | 'gone' | 'kept'>} */
const download = async (url, file, size, signal, sleep) => {
    for (let attempt = 0; ; attempt++) {
        // the timeout covers the body too, so big files get time for at least 100 kB/s
        const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT + Math.ceil(size / 100));

        try {
            const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
            // an unread body keeps its connection busy
            if (res.status === 403 || res.status === 404) return (await res.body?.cancel(), res.status === 404 ? 'gone' : 'kept');
            if (!res.ok || !res.body) throw (await res.body?.cancel(), new Error(`HTTP ${res.status}`));
            // redirected off Discord's CDN: no token was sent, but foreign bytes aren't kept
            if (!cdnUrl(res.url)) return (await res.body.cancel(), 'kept');
            await pipeline(Readable.fromWeb(/** @type {any} */ (res.body)), fs.createWriteStream(file));
            markDownloaded(file);
            return 'saved';
        } catch (err) {
            // Stop is not a network error; a timeout is
            signal?.throwIfAborted();
            if (attempt >= DOWNLOAD_RETRIES) throw new Error(`couldn't download ${path.basename(file)}: ${err.message}`);
        }

        await sleep(jitter(1000 * 2 ** attempt), signal);
    }
};

// missing: files not in the save; kept: the names of those that may still be downloadable later
/** @param {string} folder @param {any} msg @param {AbortSignal | undefined} signal @param {Sleep} sleep @param {(line: string) => void} log @returns {Promise<{ missing: number, kept: string[] }>} */
const saveFiles = async (folder, msg, signal, sleep, log) => {
    let missing = 0;
    /** @type {string[]} */
    const kept = [];

    for (const file of msg.attachments ?? []) {
        const name = fileName(file);
        const url = cdnUrl(file?.url);
        const outcome = name && url ? await download(url, path.join(folder, 'files', name), Number(file.size) || 0, signal, sleep) : 'kept';
        if (outcome === 'saved') continue;

        missing++;
        if (outcome === 'kept') kept.push(String(file?.filename));
        log(outcome === 'gone' ? `${file.filename} is already gone from Discord` : `couldn't download ${file?.filename}${name && url ? '' : ': not a Discord file link'}`);
    }

    return { missing, kept };
};

/** @param {any} msg @returns {Message} */
const trim = msg => ({ id: msg.id, channel_id: msg.channel_id, author: { id: msg.author.id }, type: msg.type, content: String(msg.content ?? '').slice(0, 60), timestamp: msg.timestamp });

// Reads the whole chat newest first, writing each page as it comes, then the readable transcript.
// Everything goes into <folder>.tmp, renamed only once all of it worked: a folder without .tmp is a complete save.
/** @param {ScrapeOptions} options @returns {Promise<Saved>} */
const scrapeChannel = async ({ token, channelId, name, dir, me, signal, sleep = realSleep, log = say, progress = () => {}, delay = 500 }) => {
    if (!SNOWFLAKE.test(channelId)) throw new Error(`not a channel id: ${channelId}`);

    /** @param {string} route */
    const get = route => api(token, route, { signal, sleep });
    const exported = new Date().toISOString();
    const base = path.join(dir, `${channelId}-${exported.slice(0, 19).replace(/[:.]/g, '-')}`);
    // the same chat saved twice in one second gets -2, -3…: never touches an earlier save or its .tmp
    let folder = base;
    for (let n = 2; fs.existsSync(folder) || fs.existsSync(`${folder}.tmp`); n++) folder = `${base}-${n}`;
    const tmp = `${folder}.tmp`;
    const jsonl = path.join(tmp, 'messages.jsonl');

    /** @type {Saved} */
    const saved = { folder, count: 0, missingFiles: 0, kept: 0, newest: '0', mine: [], append: async () => new Set(), finish: async () => {} };
    let newest = 0n;

    // a message of yours whose file may still come back later isn't handed over for deleting
    /** @param {any} msg @param {{ missing: number, kept: string[] }} files @returns {boolean} kept */
    const keep = (msg, files) => {
        saved.missingFiles += files.missing;
        if (!me || msg.author?.id !== me || !DELETABLE.has(msg.type) || !files.kept.length) return false;
        saved.kept++;
        log(`kept your message ${msg.id} (${files.kept[0]} couldn't be saved; it may still be downloadable later)`);
        return true;
    };

    fs.rmSync(tmp, RM);
    fs.mkdirSync(path.join(tmp, 'files'), { recursive: true });
    const meta = { name, channelId, exported };

    try {
        fs.writeFileSync(path.join(tmp, 'meta.json'), JSON.stringify(meta));
        fs.writeFileSync(jsonl, '');

        for (let before = ''; ;) {
            if (before) await sleep(jitter(delay), signal);

            /** @type {any[]} */
            const page = await get(`/channels/${channelId}/messages?limit=100${before && `&before=${before}`}`);
            if (!page.length) break;
            // ids go into the next page's path and into delete paths
            if (!page.every(msg => fromChannel(msg, channelId))) throw new Error(`Discord sent a message without a valid id in ${name}`);

            fs.appendFileSync(jsonl, page.map(msg => `${JSON.stringify(msg)}\n`).join(''));

            for (const msg of page) {
                const kept = keep(msg, await saveFiles(tmp, msg, signal, sleep, log));
                if (!kept && me && msg.author?.id === me && DELETABLE.has(msg.type)) saved.mine.push(trim(msg));
                if (BigInt(msg.id) > newest) newest = BigInt(msg.id);
            }

            saved.count += page.length;
            before = page.at(-1).id;
            log(`saved ${saved.count} messages from ${name}`);
            progress({ type: 'scraped', name, done: saved.count });
            // a short page is the start of the chat: saves asking for an empty one
            if (page.length < 100) break;
        }

        // Stop during the last page still stops: no request comes after it to notice
        signal?.throwIfAborted();
    } catch (err) {
        try {
            fs.rmSync(tmp, RM);
        } catch (cleanup) {
            log(`couldn't remove ${tmp}: ${cleanup.message}`);
        }
        throw err;
    }

    // Outside the cleanup above on purpose: from here the .tmp folder is a complete save and must never be deleted.
    // Stop still reads as Stop, but the hint where the save is gets logged first
    /** @param {Error} err @param {string} hint */
    const savedAnyway = (err, hint) => {
        if (err.name === 'AbortError') {
            log(hint);
            return err;
        }
        return new Error(hint);
    };

    try {
        saved.count = (await render(tmp, meta, { log, signal })).count;
    } catch (err) {
        throw savedAnyway(err, `the chat was saved, but its pages couldn't be written (${err.message}): it's in ${tmp}; rename it without .tmp, then run npm run view -- <that folder>`);
    }

    await renameWithRetry(tmp, folder, sleep, signal).catch(err => {
        throw savedAnyway(err, LOCKED.has(err.code) ? `the chat was saved, but Windows kept the folder locked: it's in ${tmp}; rename it without .tmp`
            : `the chat was saved, but its folder couldn't be renamed (${err.message}): it's in ${tmp}; rename it without .tmp`);
    });

    saved.newest = String(newest);
    // Late messages go to the end of messages.jsonl, the source of truth: never rolled back, they may be deleted on Discord next.
    // chat.txt and the pages are rebuilt from it once, by finish(), not once per page of newer messages.
    let changed = false;
    saved.append = async messages => {
        const late = [...messages].sort(oldestFirst);
        // files first: if one fails, messages.jsonl stays as it was and nothing gets deleted
        /** @type {Set<string>} */
        const kept = new Set();
        for (const msg of late) if (keep(msg, await saveFiles(folder, msg, signal, sleep, log))) kept.add(msg.id);
        fs.appendFileSync(path.join(folder, 'messages.jsonl'), late.map(msg => `${JSON.stringify(msg)}\n`).join(''));
        changed = true;
        // dated back to 1970 until finish() rebuilds them, so npm run view -- --build sees they're behind even if that fails
        fs.utimesSync(path.join(folder, 'chat.html'), 0, 0);
        log(`added ${late.length} newer messages to the saved chat`);
        return kept;
    };
    saved.finish = async () => {
        if (!changed) return;

        try {
            saved.count = (await render(folder, meta, { log, signal })).count;
            changed = false;
        } catch (err) {
            throw savedAnyway(err, `the chat is saved in ${path.join(folder, 'messages.jsonl')}, but its pages couldn't be rebuilt (${err.message}); run npm run view -- ${folder}`);
        }
    };

    log(`saved ${saved.count} messages from ${name} to ${folder}${saved.missingFiles ? ` (${saved.missingFiles} files couldn't be saved${saved.kept ? `; ${saved.kept} of your messages kept` : ''})` : ''}`);
    progress({ type: 'scraped', name, done: saved.count, saved: true });
    return saved;
};

const USAGE = `Usage: npm run scrape -- <id> [<id>…]

  id    a DM, group DM or channel to save: every message (both sides) and its files, into the chats folder

DISCORD_TOKEN comes from the environment or a .env file in the discord-cleaner folder.`;

const main = async () => {
    try {
        process.loadEnvFile(path.join(ROOT, '.env'));
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }

    const ids = process.argv.slice(2);
    const token = process.env.DISCORD_TOKEN;

    if (!token || !ids.length || !ids.every(id => SNOWFLAKE.test(id))) {
        console.error(USAGE);
        process.exit(1);
    }

    // Ctrl+C stops cleanly, so no half-saved .tmp folder is left behind
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort());
    const { signal } = controller;
    /** @param {string} id */
    const notChat = id => new Error(`${id}: only DMs, group DMs and channels can be saved`);

    for (const id of ids) {
        const channel = await api(token, `/channels/${id}`, { signal }).catch(err => Promise.reject(err.status === 404 ? notChat(id) : err));
        if (!MESSAGE_CHANNELS.has(channel.type)) throw notChat(id);

        const saved = await scrapeChannel({ token, channelId: id, name: channelName(channel), dir: path.join(ROOT, 'chats'), signal });
        console.log(`Saved ${saved.count} messages to ${saved.folder}.`);
    }
};

module.exports = { scrapeChannel };

if (require.main === module) {
    main().catch(err => {
        console.error(err.name === 'AbortError' ? 'Stopped.' : err.message);
        process.exit(1);
    });
}
