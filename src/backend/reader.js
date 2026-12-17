// @ts-check
// npm run view: a local, read-only app to read the saved chats in chats/ and search them. No Discord requests, no token.
// Listens on 127.0.0.1 only; every API call and file needs the random key from the URL it opens. Nothing is ever written.

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream');
const { sameKey, send } = require('./ui');
const { SNOWFLAKE } = require('./api');
const { indexLines, findId, messageHtml, readMeta, readHead, sentAt, displayName, text, oneLine, esc, tick, MESSAGE_CSS, IMAGE, VIDEO, AUDIO } = require('./viewer');

const ROOT = path.join(__dirname, '..', '..');
const SITE = path.join(__dirname, '..');

const PAGE = fs.readFileSync(path.join(SITE, 'reader.html'));
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

// the page's own files, by exact path only: nothing else on disk is reachable
const STATIC = new Map([
    ['/assets/styles/reader.css', 'text/css; charset=utf-8'],
    ['/assets/scripts/reader.client.js', 'text/javascript; charset=utf-8'],
].map(([file, type]) => [file, { type, body: fs.readFileSync(path.join(SITE, file)) }]));
STATIC.set('/assets/styles/chat.css', { type: 'text/css; charset=utf-8', body: Buffer.from(MESSAGE_CSS) });

const PAGE_LIMIT = 100;
const MAX_PAGE = 500;
const MAX_RESULTS = 200;
const MAX_PEOPLE = 200; // members listed for one chat
const YIELD_EVERY = 1000; // messages searched between yields to the event loop
const MAX_INDEXES = 8; // chats whose index stays in memory, the least recently used go first
const WINDOW = 1 << 20; // messages.jsonl is read back 1 MB at a time
const FILE_NAME = /^\d{17,20}(\.[a-z0-9]{1,10})?$/i; // what viewer's fileName() saves
// the extensions viewer shows inline (IMAGE, VIDEO, AUDIO); anything else is only ever a download
/** @type {Record<string, string>} */
const MEDIA = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
};

/** @param {string} message */
const bad = message => Object.assign(new Error(message), { status: 400 });

/** @param {URL} url @param {string} name @param {number} fallback @param {number} max a whole number from 0 to max, or the fallback when absent */
const whole = (url, name, fallback, max = Number.MAX_SAFE_INTEGER) => {
    const value = url.searchParams.get(name);
    if (value === null) return fallback;
    if (!/^\d{1,15}$/.test(value) || Number(value) > max) throw bad(`${name} must be a whole number up to ${max}`);
    return Number(value);
};

/** @param {{ root?: string, key?: string, log?: (line: string) => void }} [options] */
const createServer = ({ root = ROOT, key = crypto.randomBytes(24).toString('hex'), log = console.error } = {}) => {
    const chats = path.join(root, 'chats');

    // finished saves: real folders directly in chats/ (no links), not .tmp, with a messages.jsonl; folder name -> real path
    const saves = () => {
        let entries;
        try {
            entries = fs.readdirSync(chats, { withFileTypes: true });
        } catch (err) {
            if (err.code === 'ENOENT') return new Map();
            throw err;
        }
        const base = fs.realpathSync.native(chats);
        return new Map(entries.filter(entry => entry.isDirectory() && !/\.tmp$/i.test(entry.name))
            .map(entry => [entry.name, path.join(base, entry.name)])
            .filter(([, folder]) => fs.existsSync(path.join(folder, 'messages.jsonl'))));
    };

    // only the asked-for folder is checked, with saves()'s rules; realpath on both sides, like npm run view -- <folder>,
    // so a link or junction can't point the app elsewhere
    /** @param {string | null} id @returns {string | null} */
    const folderOf = id => {
        if (!id || id === '.' || id === '..' || /[\\/:\0]/.test(id) || /\.tmp$/i.test(id)) return null;

        try {
            const folder = path.join(chats, id);
            if (!fs.lstatSync(folder).isDirectory()) return null;
            const real = fs.realpathSync.native(folder);
            if (path.dirname(real) !== fs.realpathSync.native(chats) || /\.tmp$/i.test(real)) return null;
            return fs.existsSync(path.join(real, 'messages.jsonl')) ? real : null;
        } catch {
            return null;
        }
    };

    /** @param {URL} url */
    const chatParam = url => {
        const id = url.searchParams.get('chat');
        const folder = folderOf(id);
        if (!folder) throw Object.assign(new Error('no such saved chat'), { status: 404 });
        return { id: /** @type {string} */ (id), folder };
    };

    // indexes of the chats opened or searched last, kept until messages.jsonl changes; the promise is kept so two requests
    // don't index twice. Async, so a save that can't be read rejects instead of throwing
    /** @typedef {Awaited<ReturnType<typeof indexLines>> & { files: Set<string> }} Index */
    /** @type {Map<string, { stamp: string, index: Promise<Index> }>} oldest use first */
    const indexes = new Map();
    /** @param {string} folder @returns {Promise<Index>} */
    const indexOf = async folder => {
        const file = path.join(folder, 'messages.jsonl');
        const stat = fs.statSync(file);
        const stamp = `${stat.mtimeMs}:${stat.size}`;
        const kept = indexes.get(folder);
        indexes.delete(folder);
        if (kept?.stamp === stamp) {
            indexes.set(folder, kept);
            return kept.index;
        }

        /** @type {string[]} */
        let names = [];
        try {
            names = fs.readdirSync(path.join(folder, 'files'));
        } catch (err) {
            if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err; // no files/ folder: no files saved
        }
        const files = new Set(names);
        const entry = { stamp, index: indexLines(file, files, undefined).then(found => ({ ...found, files })) };
        // a failed index isn't kept: the next request tries again
        entry.index.catch(() => indexes.get(folder) === entry && indexes.delete(folder));
        indexes.set(folder, entry);
        for (const oldest of indexes.keys()) {
            if (indexes.size <= MAX_INDEXES) break;
            indexes.delete(oldest);
        }
        return entry.index;
    };

    // messages by position, oldest first, through one window of the file refilled only when a line is outside it;
    // the file is only appended to, so the offsets stay right
    /** @param {string} folder @param {Index} index */
    const openLines = (folder, { sorted, offsets, lengths }) => {
        const fd = fs.openSync(path.join(folder, 'messages.jsonl'), 'r');
        let window = Buffer.allocUnsafe(WINDOW);
        let from = 0;
        let filled = 0;

        return {
            /** @param {number} position @returns {any} */
            at: position => {
                const line = sorted[position];
                const [offset, length] = [offsets[line], lengths[line]];

                if (offset < from || offset + length > from + filled) {
                    // lines are read both ways (paging up, searching down), so the window starts half before the line
                    from = Math.max(0, offset - (length > WINDOW / 2 ? 0 : WINDOW / 2));
                    if (window.length < offset - from + length) window = Buffer.allocUnsafe(offset - from + length);
                    filled = fs.readSync(fd, window, 0, window.length, from);
                    if (offset + length > from + filled) throw new Error('messages.jsonl got shorter while it was read');
                }

                return JSON.parse(window.toString('utf8', offset - from, offset - from + length));
            },
            close: () => fs.closeSync(fd),
        };
    };

    // the count in chat.txt's header, if chat.txt was written after the last change to messages.jsonl; else null
    /** @param {string} folder */
    const savedCount = folder => {
        const txt = path.join(folder, 'chat.txt');
        if (!fs.existsSync(txt) || fs.statSync(txt).mtimeMs < fs.statSync(path.join(folder, 'messages.jsonl')).mtimeMs) return null;
        const count = (readHead(txt) ?? '').split('\n', 6).find(line => /^Messages: \d+$/.test(line));
        return count ? Number(count.slice('Messages: '.length)) : null;
    };

    /** @param {any} msg */
    const timeOf = msg => sentAt(msg)?.toISOString() ?? null;

    /** @type {Record<string, (url: URL, res: http.ServerResponse, signal: AbortSignal) => Promise<void>>} */
    const routes = {
        '/api/chats': async (url, res) => {
            const list = [];
            // nothing is indexed here: the count comes from chat.txt; a save that can't be read is still listed, opening it says so
            for (const [id, folder] of saves()) {
                try {
                    const meta = readMeta(folder);
                    list.push({ id, name: oneLine(meta.name), channelId: oneLine(meta.channelId), exported: oneLine(meta.exported), count: savedCount(folder) });
                } catch (err) {
                    log(`${id}: ${err.message}`);
                    list.push({ id, name: oneLine(id), channelId: '', exported: '', count: null });
                }
            }
            list.sort((a, b) => (Date.parse(b.exported) || 0) - (Date.parse(a.exported) || 0));
            send(res, 200, list);
        },

        // the newest page, the page before a position, or the page around a message id
        '/api/messages': async (url, res) => {
            const { id, folder } = chatParam(url);
            const limit = Math.max(1, whole(url, 'limit', PAGE_LIMIT, MAX_PAGE));
            const around = url.searchParams.get('around');
            if (around !== null && url.searchParams.has('before')) throw bad('use before or around, not both');
            if (around !== null && !SNOWFLAKE.test(around)) throw bad('around must be a message id');
            const before = whole(url, 'before', Infinity);

            const index = await indexOf(folder);
            const total = index.sorted.length;
            let start;

            if (around !== null) {
                const at = findId(index.sortedIds, BigInt(around));
                if (at === -1) throw Object.assign(new Error('that message is not in this save'), { status: 404 });
                start = Math.max(0, Math.min(at - Math.floor(limit / 2), total - limit));
            } else {
                start = Math.max(0, Math.min(before, total) - limit);
            }
            const end = Math.min(total, start + limit, around === null ? before : Infinity);

            const lines = openLines(folder, index);
            const messages = [];

            try {
                // files come from this server, with the key: <img> and <video> can't send a header
                /** @param {string} name */
                const fileUrl = name => esc(`/files/${encodeURIComponent(id)}/${name}?key=${key}`);
                /** @param {string} ref */
                const original = ref => {
                    const at = findId(index.sortedIds, BigInt(ref));
                    return at === -1 ? null : { msg: lines.at(at), position: at };
                };
                // the message before the page, so grouping is the same however the chat is paged
                let previous = start ? lines.at(start - 1) : null;

                for (let position = start; position < end; position++) {
                    const msg = lines.at(position);
                    messages.push({ id: msg.id, position, time: timeOf(msg), html: messageHtml(msg, { names: index.names, files: index.files, previous, original, fileUrl, fileCard: true }) });
                    previous = msg;
                }
            } finally {
                lines.close();
            }

            send(res, 200, { total, start, messages });
        },

        // who wrote in a chat (the members list), most messages first
        '/api/people': async (url, res) => {
            const { folder } = chatParam(url);
            const { people } = await indexOf(folder);
            send(res, 200, { total: people.length, people: [...people].sort((a, b) => b.count - a.count).slice(0, MAX_PEOPLE) });
        },

        // newest first, in one chat or all of them; snippets are plain text. Only an author (from:someone, or a member's id) lists all they wrote
        '/api/search': async (url, res, signal) => {
            const q = (url.searchParams.get('q') ?? '').trim();
            const author = (url.searchParams.get('author') ?? '').trim().toLowerCase();
            const authorId = url.searchParams.get('authorId');
            if (authorId !== null && !SNOWFLAKE.test(authorId)) throw bad('authorId must be a user id');
            if ((!q && !author && !authorId) || q.length > 200) throw bad('search for 1 to 200 characters');
            if (author.length > 100) throw bad('the author filter is up to 100 characters');
            const limit = Math.max(1, whole(url, 'limit', MAX_RESULTS, MAX_RESULTS));
            const one = url.searchParams.has('chat') && chatParam(url);
            const targets = one ? [[one.id, one.folder]] : [...saves()];
            const needle = q.toLowerCase();

            /** @type {{ chat: string, chatName: string, id: string, position: number, time: string | null, author: string, authorId: string | null, snippet: string }[]} */
            const results = [];
            let searched = 0;

            /** @param {string} chat @param {string} folder */
            const searchSave = async (chat, folder) => {
                const index = await indexOf(folder);
                const chatName = oneLine(readMeta(folder).name);
                const lines = openLines(folder, index);
                const hits = [];
                let found = 0;

                try {
                    // newest first, one line in memory at a time; each chat stops at the limit, then the newest of all are kept
                    for (let position = index.sorted.length - 1; position >= 0 && found < limit; position--) {
                        if (++searched % YIELD_EVERY === 0) await tick(signal);
                        const msg = lines.at(position);

                        if (authorId && msg.author?.id !== authorId) continue;
                        if (author && ![displayName(msg.author), msg.author?.username].some(name => String(name ?? '').toLowerCase().includes(author))) continue;

                        const line = oneLine(msg.content);
                        const at = line.toLowerCase().indexOf(needle);
                        let snippet;

                        if (!needle) {
                            const files = Array.isArray(msg.attachments) ? msg.attachments.length : 0;
                            snippet = line.length > 120 ? `${line.slice(0, 120)}…` : line || (files ? '(file)' : '(no text)');
                        } else if (at !== -1) {
                            const [from, to] = [Math.max(0, at - 40), Math.min(line.length, at + needle.length + 80)];
                            snippet = `${from ? '…' : ''}${line.slice(from, to)}${to < line.length ? '…' : ''}`;
                        } else {
                            const file = (Array.isArray(msg.attachments) ? msg.attachments : []).find(attachment => text(attachment?.filename).toLowerCase().includes(needle));
                            if (!file) continue;
                            snippet = `(file) ${oneLine(file.filename)}`;
                        }

                        found++;
                        hits.push({ chat, chatName, id: msg.id, position, time: timeOf(msg), author: oneLine(displayName(msg.author) ?? 'unknown'), authorId: SNOWFLAKE.test(msg.author?.id) ? msg.author.id : null, snippet });
                    }
                } finally {
                    lines.close();
                }
                return hits;
            };

            for (const [chat, folder] of targets) {
                if (one) {
                    results.push(...await searchSave(chat, folder));
                    continue;
                }
                try {
                    results.push(...await searchSave(chat, folder));
                } catch (err) {
                    if (signal.aborted) throw err;
                    log(`${chat}: ${err.message}`); // a save that can't be read is left out of an all-chats search; opening it says why
                }
            }

            results.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : BigInt(a.id) > BigInt(b.id) ? -1 : 0));
            send(res, 200, { results: results.slice(0, limit) });
        },
    };

    // a saved picture, video or sound from one save's files/; anything else only as a download
    /** @param {URL} url @param {http.ServerResponse} res */
    const serveFile = async (url, res) => {
        const [, chat = '', name = ''] = url.pathname.match(/^\/files\/([^/]+)\/([^/]+)$/) ?? [];
        let id;
        try {
            id = decodeURIComponent(chat);
        } catch {
            throw bad('bad chat id');
        }
        const missing = () => send(res, 404, { error: 'not found' });
        const folder = folderOf(id);
        if (!folder || !FILE_NAME.test(name)) return missing();

        let real;
        try {
            real = fs.realpathSync.native(path.join(folder, 'files', name));
        } catch {
            return missing();
        }
        // the file itself, or files/, could be a link out of the save
        if (path.dirname(real) !== path.join(folder, 'files')) return missing();
        const stat = fs.statSync(real);
        if (!stat.isFile()) return missing();

        const ext = path.extname(name);
        const type = [IMAGE, VIDEO, AUDIO].some(media => media.test(ext)) ? MEDIA[ext.toLowerCase()] : undefined;
        res.writeHead(200, {
            'Content-Type': type ?? 'application/octet-stream',
            ...(!type && { 'Content-Disposition': 'attachment' }),
            'Content-Length': stat.size,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "sandbox; default-src 'none'",
            'Cache-Control': 'no-store',
        });
        // shortcut: no Range requests, so a long video can't be seeked before it has loaded; add them if that matters
        // pipeline closes the file when the page stops loading it halfway
        pipeline(fs.createReadStream(real), res, () => {});
    };

    /** @param {http.IncomingMessage} req @param {http.ServerResponse} res */
    const handle = async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost');

        // stops DNS rebinding: a page on another site can't pose as 127.0.0.1
        if (req.headers.host !== `127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`) return send(res, 403, { error: 'bad host' });
        if (req.method !== 'GET') {
            res.setHeader('Allow', 'GET');
            return send(res, 405, { error: 'read only' });
        }

        if (url.pathname === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP, 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
            return res.end(PAGE);
        }

        // no secrets in these, so they need no key
        const file = STATIC.get(url.pathname);
        if (file) {
            res.writeHead(200, { 'Content-Type': file.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
            return res.end(file.body);
        }

        // before the route lookup, so without the key nothing tells which paths exist.
        // The page sends the key in a header; <img> and <video> can only put it in the URL
        const keyed = /^\/(api|files)\//.test(url.pathname);
        if (keyed && !sameKey(req.headers['x-key'] ?? url.searchParams.get('key'), key)) return send(res, 403, { error: 'bad key' });

        const route = keyed && (routes[url.pathname] ?? (url.pathname.startsWith('/files/') ? serveFile : null));
        if (!route) return send(res, 404, { error: 'not found' });

        // a search the page gave up on (a newer one replaced it) stops at its next yield
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        await route(url, res, controller.signal);
    };

    const server = http.createServer((req, res) => handle(req, res).catch(err => {
        if (err.name === 'AbortError') return void res.destroy();
        // our own messages for bad requests; anything else (it may hold a path) goes to the console only
        if (!err.status) log(`${req.url?.split('?')[0]}: ${err.message}`);
        if (!res.headersSent) send(res, err.status ?? 500, { error: err.status ? err.message : "couldn't read this saved chat, see the console" });
        else res.destroy();
    }));

    return { server, key };
};

/** @param {{ root?: string, log?: (line: string) => void }} [options] */
const start = ({ root = ROOT, log = console.log } = {}) => {
    const { server, key } = createServer({ root });

    server.listen(0, '127.0.0.1', () => {
        const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/?key=${key}`;
        log(`Saved chats: ${url}\nClose this window to stop it.`);
        // the full path: a bare name could be looked up in the current folder first; a failed start only costs the auto-open
        const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
        if (process.platform === 'win32') spawn(cmd, ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).on('error', err => log(`Couldn't open the browser: ${err.message}`)).unref();
    });

    return server;
};

if (require.main === module) start();

module.exports = { createServer, start };
