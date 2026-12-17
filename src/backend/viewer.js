// @ts-check
// Turns a saved chat's messages.jsonl into chat.txt and offline pages (chat.html, chat-2.html…): npm run view -- --build [<folder> …]
// (npm run view alone opens the reader app, reader.js, which shows messages with the same renderer)
// Streams: one pass indexes every line (id, byte offset, length), then the messages are read back one by one, oldest first.
// The pages load nothing from the internet and run no script: what others wrote is only ever text.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { say, SNOWFLAKE, DELETABLE } = require('./api');

/** @typedef {{ name: string, channelId: string, exported: string }} Meta what a save is, kept in meta.json */
/** @typedef {{ log?: (line: string) => void, pageSize?: number, signal?: AbortSignal }} RenderOptions */

const ROOT = path.join(__dirname, '..', '..');
const PAGE_SIZE = 5000;
const BLOCK = 1 << 20; // messages.jsonl is read 1 MB at a time
const BATCH = 1000; // lines collected before each write
const MARKDOWN_LIMIT = 10_000; // Discord allows 4,000 characters: anything longer is shown as plain text
const GROUP_GAP = 7 * 60 * 1000;
const DISCORD_EPOCH = 1420070400000;
const MAX_ID = 2n ** 64n;
const YIELD_EVERY = 1000; // messages written between yields to the event loop
const YIELD_BYTES = 4 * BLOCK; // bytes indexed between yields

// lets Stop, pause and live progress through while a big chat renders
/** @param {AbortSignal | undefined} signal */
const tick = async signal => {
    await new Promise(resolve => setImmediate(resolve));
    signal?.throwIfAborted();
};

// Windows acts on these just by showing the folder (icons, shortcuts, themes), so they're saved as .bin
const RISKY_EXTENSIONS = new Set(['.url', '.scf', '.lnk', '.website', '.theme', '.themepack']);
const IMAGE = /^\.(png|jpe?g|gif|webp)$/i;
const VIDEO = /^\.(mp4|webm)$/i;
const AUDIO = /^\.(mp3|ogg|wav|m4a)$/i;

// control characters (tab and newline stay) and bidi overrides, which can make text read as something else
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f‪-‮⁦-⁩]/g;
/** @type {Record<string, string>} */
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** @type {Record<string, string>} */
const UNESCAPES = { '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&amp;': '&' };

/** @param {unknown} value */
const text = value => String(value ?? '').replace(/\r\n?/g, '\n').replace(CONTROLS, '');
/** @param {unknown} value */
const oneLine = value => text(value).replace(/\n/g, ' ');
/** @param {string} value */
const esc = value => value.replace(/[&<>"']/g, char => ESCAPES[char]);
/** @param {unknown} value one line of text from Discord, ready for HTML */
const safe = value => esc(oneLine(value));
/** @param {unknown} value @returns {any[]} */
const list = value => (Array.isArray(value) ? value : []);
/** @param {any} user */
const displayName = user => user?.global_name || user?.username || user?.id;

// files/<attachment id><ext>: the id is checked, the extension kept only if it's plain
/** @param {any} file @returns {string | null} */
const fileName = file => {
    if (!SNOWFLAKE.test(file?.id)) return null;
    const ext = path.extname(String(file.filename ?? ''));
    if (RISKY_EXTENSIONS.has(ext.toLowerCase())) return `${file.id}.bin`;
    return `${file.id}${/^\.[a-z0-9]{1,10}$/i.test(ext) ? ext : ''}`;
};

/** @param {Set<string>} files saved file names @param {any} msg */
const transcriptLine = (files, msg) => {
    const when = oneLine(msg.timestamp);
    if (!DELETABLE.has(msg.type)) return `[${when}] * system message (type ${oneLine(msg.type)})`;

    const author = oneLine(displayName(msg.author));
    const notes = [msg.edited_timestamp ? ' (edited)' : '', msg.message_reference?.message_id ? ` (reply to ${oneLine(msg.message_reference.message_id)})` : ''].join('');
    const attached = list(msg.attachments).map(file => {
        const name = fileName(file);
        return name && files.has(name) ? `    [file: files/${name} (${oneLine(file.filename)})]` : `    [file missing: ${oneLine(file?.filename)}]`;
    });

    return [`[${when}] ${author}: ${text(msg.content).replace(/\n/g, '\n    ')}${notes}`, ...attached].join('\n');
};

// ---- times: the machine's own timezone

const DAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const TIME = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const FULL = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });

// a timestamp that doesn't parse falls back to the time inside the message id
/** @param {any} msg @returns {Date | null} */
const sentAt = msg => {
    const date = new Date(msg.timestamp);
    if (!Number.isNaN(date.getTime())) return date;
    return SNOWFLAKE.test(msg.id) ? new Date(Number(BigInt(msg.id) >> 22n) + DISCORD_EPOCH) : null;
};

/** @param {Date} date @param {Intl.DateTimeFormat} format */
const timeTag = (date, format) => {
    const iso = date.toISOString();
    return `<time datetime="${iso}" title="${iso}">${esc(format.format(date))}</time>`;
};

// ---- Discord's markdown, on text that is already escaped

/** @param {string} value */
const unescape = value => value.replace(/&(?:lt|gt|quot|#39|amp);/g, entity => UNESCAPES[entity]);

// stops before an escaped < > " ' and the placeholder mark, so a link never swallows them
// also before ||, ** and ~~, so a link inside a spoiler, bold or strike leaves its closing marker
const URL_PATTERN = /https?:\/\/(?:(?!&(?:lt|gt|quot|#39);|\|\||\*\*|~~)[^\s\u0000])+/g;

/** @param {unknown} raw @param {Map<string, string>} names */
const markdown = (raw, names) => {
    const body = esc(text(raw));
    if (body.length > MARKDOWN_LIMIT) return body.replace(/\n/g, '<br>');

    // finished html is parked behind a mark (\0 can't come from Discord: text() strips it) so later rules can't touch it
    /** @type {string[]} */
    const held = [];
    /** @param {string} html */
    const hold = html => `\u0000${held.push(html) - 1}\u0000`;

    /** @param {string} match */
    const link = match => {
        const url = match.replace(/[.,:!?)\]]+$/, '');
        let parsed;
        try {
            parsed = new URL(unescape(url));
        } catch {
            return match;
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return match;
        return hold(`<a href="${esc(parsed.href)}" rel="noopener noreferrer">${url}</a>`) + match.slice(url.length);
    };

    const out = body
        .replace(/```(?:[a-z0-9+-]{1,20}\n)?([\s\S]*?)```/g, (_, code) => hold(`<pre><code>${code}</code></pre>`))
        .replace(/`([^`\n]+)`/g, (_, code) => hold(`<code>${code}</code>`))
        .replace(/&lt;@!?(\d{17,20})&gt;/g, (_, id) => hold(`<span class="mention">@${safe(names.get(id) ?? 'unknown-user')}</span>`))
        .replace(/&lt;@&amp;\d{17,20}&gt;/g, () => hold('<span class="mention">@role</span>'))
        .replace(/&lt;#\d{17,20}&gt;/g, () => hold('<span class="mention">#channel</span>'))
        .replace(/&lt;a?:(\w{1,32}):\d{17,20}&gt;/g, (_, name) => hold(`:${name}:`))
        .replace(/&lt;t:(-?\d{1,13})(?::[tTdDfFR])?&gt;/g, (match, unix) => {
            const date = new Date(Number(unix) * 1000);
            return Number.isNaN(date.getTime()) ? match : hold(timeTag(date, FULL));
        })
        .replace(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,2000})\)/g, '$1 ($2)')
        .replace(URL_PATTERN, link)
        // each inner pattern stops at its own delimiter, so an unclosed one costs one scan, not one per character
        .replace(/\*\*((?:[^*\n]|\*(?!\*))+?)\*\*/g, '<strong>$1</strong>')
        .replace(/__((?:[^_\n]|_(?!_))+?)__/g, '<u>$1</u>')
        .replace(/\*([^*\n]+?)\*/g, '<em>$1</em>')
        .replace(/(^|\W)_([^_\n]+?)_(?!\w)/gm, '$1<em>$2</em>')
        .replace(/~~((?:[^~\n]|~(?!~))+?)~~/g, '<s>$1</s>')
        .replace(/\|\|((?:[^|\n]|\|(?!\|))+?)\|\|/g, '<span class="spoiler" tabindex="0"><span class="sr-only">Spoiler: </span>$1</span>')
        .replace(/^&gt; (.*)$/gm, '<span class="quote">$1</span>')
        .replace(/\n/g, '<br>');

    // a parked piece can hold another (a code block inside inline code): put them back until none is left
    let html = out;
    for (let round = 0; round <= held.length && html.includes('\u0000'); round++) html = html.replace(/\u0000(\d+)\u0000/g, (_, i) => held[Number(i)]);
    return html;
};

// the reply line's snippet: plain words, no formatting
/** @param {any} msg @param {Map<string, string>} names */
const snippet = (msg, names) => {
    const words = oneLine(msg?.content)
        .replace(/\|\|.+?\|\|/g, '(spoiler)')
        .replace(/<@!?(\d{17,20})>/g, (_, id) => `@${names.get(id) ?? 'unknown-user'}`)
        .replace(/`{1,3}|\*\*|__|~~|[*_]|^> /g, '')
        .trim();
    return safe((words || (list(msg?.attachments).length ? '(attachment)' : '')).slice(0, 100));
};

// ---- the page

// the messages' own rules, also served to the reader app (npm run view)
const MESSAGE_CSS = `.msgs { list-style: none; margin: 0; padding: 0; }
.msg { position: relative; padding: 1px 0 1px 56px; }
.msg:not(.cont) { margin-top: 14px; min-height: 44px; }
.msg header { display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; }
.who { color: var(--bright); font-weight: 600; }
time { font-size: 12px; color: var(--muted); }
.side { position: absolute; left: 0; top: 3px; width: 48px; text-align: right; opacity: 0; }
.msg:hover .side, .msg:focus-within .side { opacity: 1; }
.av { position: absolute; left: 0; top: 2px; width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center; font-weight: 600; color: #fff; }
.reply ~ .av { top: 22px; }
.c0 { background: #5865f2; } .c1 { background: #3ba55c; } .c2 { background: #faa61a; } .c3 { background: #ed4245; }
.c4 { background: #eb459e; } .c5 { background: #747f8d; } .c6 { background: #1abc9c; } .c7 { background: #9b59b6; }
.reply { margin: 0; font-size: 13px; }
.body { white-space: normal; }
code { padding: 0 4px; border-radius: 4px; background: var(--code); font: 13px Consolas, "Courier New", monospace; }
pre { margin: 4px 0; padding: 8px; border-radius: 4px; background: var(--code); white-space: pre-wrap; }
pre code { padding: 0; }
.quote { display: inline-block; padding-left: 8px; border-left: 4px solid var(--line); }
.mention { padding: 0 2px; border-radius: 3px; background: rgba(88, 101, 242, .3); }
.spoiler { border-radius: 3px; background: var(--muted); color: transparent; }
.spoiler:hover, .spoiler:focus { background: var(--code); color: inherit; }
.file { margin: 4px 0; }
.file img, .file video { display: block; max-width: min(400px, 100%); height: auto; border-radius: 4px; }
.system { padding-left: 56px; color: var(--muted); font-style: italic; }
.msg.system { min-height: 0; margin-top: 4px; }
.system p, .msg p { margin: 0; }
`;

const CSS = `:root { color-scheme: dark; --bg: #313338; --raised: #2b2d31; --code: #1e1f22; --text: #dbdee1; --bright: #f2f3f5; --muted: #a2a8b0; --line: #3f4147; --accent: #5865f2; --link: #00a8fc; }
@media (prefers-color-scheme: light) { :root { color-scheme: light; --bg: #ffffff; --raised: #f2f3f5; --code: #ebedef; --text: #313338; --bright: #060607; --muted: #5c5e66; --line: #e3e5e8; --accent: #4752c4; --link: #006ce7; } }
* { box-sizing: border-box; }
body { margin: 0; font: 15px/1.45 "Segoe UI", system-ui, sans-serif; background: var(--bg); color: var(--text); overflow-wrap: anywhere; }
a { color: var(--link); }
:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.top { padding: 24px 24px 12px; background: var(--raised); border-bottom: 1px solid var(--line); }
h1 { margin: 0 0 4px; font-size: 22px; color: var(--bright); }
.info, .muted, .off, .reply { color: var(--muted); }
.info { margin: 0; font-size: 13px; }
.pages { display: flex; flex-wrap: wrap; gap: 16px; padding: 12px 24px; }
main { padding: 0 24px 24px; }
.day { content-visibility: auto; contain-intrinsic-size: auto 2000px; }
h2 { display: flex; align-items: center; gap: 8px; margin: 20px 0 4px; font-size: 12px; font-weight: 600; color: var(--muted); }
h2::before, h2::after { content: ""; flex: 1; border-top: 1px solid var(--line); }
${MESSAGE_CSS}@media print {
  :root { color-scheme: light; --bg: #fff; --raised: #fff; --code: #eee; --text: #000; --bright: #000; --muted: #444; --link: #000; }
  .pages, .av { display: none; }
  .side { position: static; opacity: 1; }
  .msg, .system { padding-left: 0; }
  .day { content-visibility: visible; }
  .spoiler { background: none; color: inherit; }
}
`;
const CSP = `default-src 'none'; style-src 'sha256-${crypto.createHash('sha256').update(CSS).digest('base64')}'; img-src 'self' file:; media-src 'self' file:; base-uri 'none'; form-action 'none'`;

/** @param {number} page */
const pageFile = page => (page === 1 ? 'chat.html' : `chat-${page}.html`);

/** @param {number} page @param {number} pages @param {string} where */
const nav = (page, pages, where) => {
    if (pages < 2) return '';
    /** @param {string} label @param {number} to */
    const go = (label, to) => (to < 1 || to > pages || to === page ? `<span class="off">${label}</span>` : `<a href="${pageFile(to)}">${label}</a>`);
    return `<nav class="pages" aria-label="Pages (${where})">${go('First', 1)} ${go('Previous', page - 1)} <span aria-current="page">Page ${page} of ${pages}</span> ${go('Next', page + 1)} ${go('Last', pages)}</nav>\n`;
};

/** @param {Meta} meta @param {number} page @param {number} pages @param {number} count @param {number} missing */
const pageHead = (meta, page, pages, count, missing) => {
    const exported = new Date(meta.exported);
    const when = Number.isNaN(exported.getTime()) ? safe(meta.exported) : timeTag(exported, FULL);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const info = [`Channel ${safe(meta.channelId)}`, `Exported ${when}`, `${count} message${count === 1 ? '' : 's'}`, `${missing} file${missing === 1 ? '' : 's'} not saved`, `Times in ${safe(zone)}`];

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safe(meta.name)}${pages > 1 ? ` · page ${page} of ${pages}` : ''}</title>
<style>${CSS}</style>
</head>
<body>
<header class="top"><h1>${safe(meta.name)}</h1><p class="info">${info.join(' · ')}</p></header>
${nav(page, pages, 'top')}<main>
`;
};

/** @param {number} page @param {number} pages */
const pageFoot = (page, pages) => `</main>\n${nav(page, pages, 'bottom')}</body>\n</html>\n`;

/** @type {Record<number, (who: string, other: string, content: string) => string>} */
const SYSTEM = {
    1: (who, other) => `${who} added ${other} to the group`,
    2: (who, other) => `${who} removed ${other} from the group`,
    3: who => `${who} started a call`,
    4: (who, other, content) => `${who} changed the name to ${content}`,
    6: who => `${who} pinned a message`,
    7: who => `${who} joined`,
};

/**
 * @param {any} file @param {Set<string>} files @param {(name: string) => string} [fileUrl] where the page loads a saved file from, escaped for an attribute
 * @param {boolean} [fileCard] other files as a card with a download link (the reader app, whose server sends them only as downloads); else as text
 */
const fileHtml = (file, files, fileUrl = name => `files/${name}`, fileCard = false) => {
    const label = safe(file?.filename ?? 'file');
    const name = fileName(file);
    if (!name || !files.has(name)) return `<p class="file muted">${label} — not saved</p>`;

    // name is an id plus a plain extension, so it needs no escaping
    const src = fileUrl(name);
    const ext = path.extname(name);

    if (IMAGE.test(ext)) {
        const size = ['width', 'height'].filter(key => Number.isInteger(file[key]) && file[key] > 0).map(key => ` ${key}="${file[key]}"`).join('');
        return `<p class="file"><a href="${src}"><img src="${src}" loading="lazy" decoding="async" alt="${label}"${size}></a></p>`;
    }
    if (VIDEO.test(ext)) return `<p class="file"><video controls preload="none" src="${src}"></video></p>`;
    if (AUDIO.test(ext)) return `<p class="file"><audio controls preload="none" src="${src}"></audio></p>`;
    // svg, html, pdf…: other people's files are never opened from the page; the text says where it is in the save
    if (!fileCard) return `<p class="file">${label} — files/${name}</p>`;
    const size = Number.isSafeInteger(file.size) && file.size >= 0 ? `<span class="file-size">${fileSize(file.size)}</span>` : '';
    return `<div class="file file-card"><svg class="file-icon" width="30" height="40" viewBox="0 0 30 40" aria-hidden="true"><path fill="currentColor" d="M2 0h18l10 10v28a2 2 0 0 1-2 2H2a2 2 0 0 1-2-2V2a2 2 0 0 1 2-2Zm18 1.5V10h8.5Z"/></svg>`
        + `<span class="file-text"><a href="${src}" download>${label}</a>${size}</span></div>`;
};

/** @param {number} bytes */
const fileSize = bytes => {
    const [unit, value] = [['GB', 2 ** 30], ['MB', 2 ** 20], ['KB', 2 ** 10]].find(([, size]) => bytes >= Number(size)) ?? ['bytes', 1];
    return `${Number((bytes / Number(value)).toFixed(unit === 'bytes' ? 0 : 2))} ${unit}`;
};

// Discord's grouping: the same author again within 7 minutes on the same day, after a normal message, and not a reply
/** @param {any} previous the message just before, or null at the start of a page @param {any} msg */
const continues = (previous, msg) => {
    if (!previous || !DELETABLE.has(previous.type) || !DELETABLE.has(msg.type) || msg.type === 19) return false;
    const author = SNOWFLAKE.test(msg.author?.id) ? msg.author.id : '';
    if (author === '' || !SNOWFLAKE.test(previous.author?.id) || previous.author.id !== author) return false;
    const [before, when] = [sentAt(previous), sentAt(msg)];
    const time = when?.getTime() ?? NaN;
    const last = before?.getTime() ?? NaN;
    return (before ? DAY.format(before) : 'Unknown date') === (when ? DAY.format(when) : 'Unknown date') && time - last < GROUP_GAP && time >= last;
};

/**
 * @typedef {{
 *     names: Map<string, string>, files: Set<string>, previous: any,
 *     original: (id: string) => { msg: any, position: number } | null,
 *     replyHref?: (id: string, position: number) => string, fileUrl?: (name: string) => string, fileCard?: boolean,
 * }} MessageContext previous: the message just before (null at the start of a page); original: a replied-to message, if saved;
 *     fileCard: files that aren't pictures, video or audio as download cards (the reader app) instead of text
 */

/** One message as an <article>; everything from Discord is escaped. @param {any} msg @param {MessageContext} ctx */
const messageHtml = (msg, { names, files, previous, original, replyHref = id => `#m${id}`, fileUrl, fileCard }) => {
    const when = sentAt(msg);
    const author = SNOWFLAKE.test(msg.author?.id) ? msg.author.id : '';
    const who = safe(displayName(msg.author) ?? 'unknown');
    const stamp = when ? timeTag(when, TIME) : `<span class="muted">${safe(msg.timestamp)}</span>`;

    if (!DELETABLE.has(msg.type)) {
        const other = safe(displayName(list(msg.mentions)[0]) ?? 'someone');
        const line = SYSTEM[msg.type]?.(who, other, safe(msg.content)) ?? `system message (type ${safe(msg.type)})`;
        return `<article class="msg system" id="m${msg.id}"><p>${line} ${stamp}</p></article>`;
    }

    const grouped = continues(previous, msg);
    const parts = [];

    if (msg.type === 19) {
        const ref = msg.message_reference?.message_id;
        const found = SNOWFLAKE.test(ref) ? original(ref) : null;

        if (found) {
            parts.push(`<p class="reply">↪ <a href="${replyHref(ref, found.position)}">${safe(displayName(found.msg.author))}: ${snippet(found.msg, names)}</a></p>`);
        } else if (msg.referenced_message) {
            parts.push(`<p class="reply">↪ ${safe(displayName(msg.referenced_message.author))}: ${snippet(msg.referenced_message, names)} (not saved)</p>`);
        } else {
            parts.push('<p class="reply">↪ original message was deleted</p>');
        }
    }

    if (grouped) {
        parts.push(`<span class="side">${stamp}</span>`);
    } else {
        const color = author ? Number(BigInt(author) % 8n) : 0;
        const initial = [...oneLine(displayName(msg.author) ?? '?')][0]?.toUpperCase() ?? '?';
        parts.push(`<span class="av c${color}" aria-hidden="true">${esc(initial)}</span><header><span class="who">${who}</span> ${stamp}</header>`);
    }

    const content = text(msg.content);
    if (content) parts.push(`<div class="body">${markdown(content, names)}${msg.edited_timestamp ? ' <span class="muted">(edited)</span>' : ''}</div>`);
    parts.push(...list(msg.attachments).map(file => fileHtml(file, files, fileUrl, fileCard)));

    return `<article class="msg${grouped ? ' cont' : ''}" id="m${msg.id}">${parts.join('')}</article>`;
};

// ---- reading messages.jsonl

/**
 * One pass, 1 MB at a time: each line's id, where it starts and how long it is, plus everyone's names for mentions.
 * Every line is checked here, before any output file is opened.
 */
/** @param {string} file @param {Set<string>} files @param {AbortSignal | undefined} signal */
const indexLines = async (file, files, signal) => {
    let ids = new BigUint64Array(1024);
    let offsets = new Float64Array(1024);
    let lengths = new Uint32Array(1024);
    let misses = new Uint32Array(1024); // files not saved, per line: counted after the copies of an id are dropped
    let authors = new Uint32Array(1024); // who wrote each line, as 1 + their place in authorIds (0: no valid author)
    /** @type {string[]} */
    const authorIds = [];
    /** @type {Map<string, number>} */
    const authorSlots = new Map();
    let count = 0;
    let number = 0;
    /** @type {Map<string, string>} */
    const names = new Map();

    /** @param {Buffer} line @param {number} offset */
    const add = (line, offset) => {
        number++;
        if (!line.length) return;

        let msg;
        try {
            msg = JSON.parse(line.toString('utf8'));
        } catch {
            throw new Error(`messages.jsonl line ${number} isn't a whole message: the save may be cut off`);
        }
        if (!SNOWFLAKE.test(msg?.id) || BigInt(msg.id) >= MAX_ID) throw new Error(`messages.jsonl line ${number} has no valid message id`);

        if (count === ids.length) {
            [ids, offsets, lengths, misses, authors] = [ids, offsets, lengths, misses, authors].map(array => {
                const bigger = new /** @type {any} */ (array.constructor)(array.length * 2);
                bigger.set(array);
                return bigger;
            });
        }

        ids[count] = BigInt(msg.id);
        offsets[count] = offset;
        lengths[count] = line.length;
        misses[count] = list(msg.attachments).filter(attachment => !files.has(fileName(attachment) ?? '')).length;
        if (SNOWFLAKE.test(msg.author?.id) && !authorSlots.has(msg.author.id)) authorSlots.set(msg.author.id, authorIds.push(msg.author.id));
        authors[count] = authorSlots.get(msg.author?.id) ?? 0;
        count++;

        for (const user of [msg.author, ...list(msg.mentions)]) if (SNOWFLAKE.test(user?.id) && !names.has(user.id)) names.set(user.id, displayName(user));
    };

    const fd = fs.openSync(file, 'r');
    const block = Buffer.allocUnsafe(BLOCK);
    let carry = Buffer.alloc(0);
    let carryAt = 0;

    try {
        for (let position = 0; ;) {
            const read = fs.readSync(fd, block, 0, BLOCK, position);
            if (!read) break;

            const chunk = carry.length ? Buffer.concat([carry, block.subarray(0, read)]) : block.subarray(0, read);
            let start = 0;

            for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
                add(chunk.subarray(start, end), carryAt + start);
                start = end + 1;
            }

            // the block is reused, so the unfinished line is copied out
            carry = Buffer.from(chunk.subarray(start));
            carryAt += start;
            position += read;
            if (position % YIELD_BYTES === 0) await tick(signal);
        }
    } finally {
        fs.closeSync(fd);
    }

    if (carry.toString('latin1').trim()) throw new Error(`messages.jsonl ends in the middle of a message (line ${number + 1}): the save may be cut off`);

    // oldest first, whatever order the lines were written in (newest first, then late messages appended); one copy of each id
    const order = new Uint32Array(count).map((_, i) => i).sort((a, b) => (ids[a] < ids[b] ? -1 : ids[a] > ids[b] ? 1 : a - b));
    let unique = 0;
    for (let i = 0; i < count; i++) if (!unique || ids[order[i]] !== ids[order[unique - 1]]) order[unique++] = order[i];

    const sorted = order.subarray(0, unique);
    const sortedIds = new BigUint64Array(unique).map((_, i) => ids[sorted[i]]);
    const missing = sorted.reduce((sum, line) => sum + misses[line], 0);
    // messages per author, each message once
    const written = new Uint32Array(authorIds.length + 1);
    for (const line of sorted) written[authors[line]]++;
    const people = authorIds.map((id, i) => ({ id, name: oneLine(names.get(id) ?? id), count: written[i + 1] }));
    return { sorted, sortedIds, offsets, lengths, names, missing, people };
};

/** @param {BigUint64Array} sortedIds @param {bigint} id @returns {number} position, -1 if not saved */
const findId = (sortedIds, id) => {
    let [low, high] = [0, sortedIds.length - 1];

    while (low <= high) {
        const mid = (low + high) >>> 1;
        if (sortedIds[mid] === id) return mid;
        if (sortedIds[mid] < id) low = mid + 1;
        else high = mid - 1;
    }

    return -1;
};

/** @param {string} file @returns {string | null} the first few KB, without reading a whole (maybe huge) file */
const readHead = file => {
    let fd;

    try {
        fd = fs.openSync(file, 'r');
    } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
    }

    try {
        const buffer = Buffer.alloc(4096);
        return buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
    } finally {
        fs.closeSync(fd);
    }
};

// meta.json; older saves: chat.txt's header; else what the folder name says
/** @param {string} folder @returns {Meta} */
const readMeta = folder => {
    try {
        const meta = JSON.parse(fs.readFileSync(path.join(folder, 'meta.json'), 'utf8'));
        // a meta.json without a real name is treated like a missing one
        if (typeof meta?.name === 'string' && meta.name) return { name: String(meta.name ?? ''), channelId: String(meta.channelId ?? ''), exported: String(meta.exported ?? '') };
    } catch (err) {
        if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    }

    const lines = (readHead(path.join(folder, 'chat.txt')) ?? '').split('\n');
    const channel = lines.find(line => line.startsWith('Channel: '));
    const exported = lines.find(line => line.startsWith('Exported: '));
    if (channel && exported) return { name: lines[0], channelId: channel.slice('Channel: '.length), exported: exported.slice('Exported: '.length) };

    const [, channelId = '', stamp = ''] = path.basename(folder).match(/^(\d{17,20})-(.*)$/) ?? [];
    return { name: channelId ? `Chat ${channelId}` : path.basename(folder), channelId, exported: stamp.replace(/T(\d\d)-(\d\d)-(\d\d).*$/, 'T$1:$2:$3Z') };
};

/** @param {string} file */
const writer = file => {
    const fd = fs.openSync(file, 'w');
    /** @type {string[]} */
    let parts = [];
    const flush = () => {
        if (parts.length) fs.writeSync(fd, parts.join(''));
        parts = [];
    };

    return {
        /** @param {string} part */
        write: part => {
            parts.push(part);
            if (parts.length >= BATCH) flush();
        },
        close: () => {
            flush();
            fs.closeSync(fd);
        },
        abandon: () => fs.closeSync(fd),
    };
};

/**
 * (Re)builds chat.txt and the pages from messages.jsonl alone, so the same save always gives the same files.
 * Each file is written under a temporary name and renamed over the old one only when all of them are done.
 * @param {string} folder @param {Meta} [meta] @param {RenderOptions} [options]
 */
const render = async (folder, meta = readMeta(folder), { log = say, pageSize = PAGE_SIZE, signal } = {}) => {
    const filesDir = path.join(folder, 'files');
    const files = new Set(fs.existsSync(filesDir) ? fs.readdirSync(filesDir) : []);
    const { sorted, sortedIds, offsets, lengths, names, missing } = await indexLines(path.join(folder, 'messages.jsonl'), files, signal);
    const count = sorted.length;
    const pages = Math.max(1, Math.ceil(count / pageSize));

    /** @type {[string, string][]} temporary name -> final name */
    const outputs = [];
    /** @type {ReturnType<typeof writer>[]} */
    const open = [];
    /** @param {string} name */
    const create = name => {
        const final = path.join(folder, name);
        outputs.push([`${final}.part`, final]);
        const out = writer(`${final}.part`);
        open.push(out);
        return out;
    };
    /** @param {ReturnType<typeof writer>} out */
    const finish = out => {
        out.close();
        open.splice(open.indexOf(out), 1);
    };

    const fd = fs.openSync(path.join(folder, 'messages.jsonl'), 'r');
    let buffer = Buffer.alloc(64 * 1024);
    /** @param {number} position @returns {any} */
    const readAt = position => {
        const line = sorted[position];
        if (buffer.length < lengths[line]) buffer = Buffer.alloc(lengths[line] * 2);
        fs.readSync(fd, buffer, 0, lengths[line], offsets[line]);
        return JSON.parse(buffer.toString('utf8', 0, lengths[line]));
    };

    try {
        const txt = create('chat.txt');
        txt.write([oneLine(meta.name), `Channel: ${oneLine(meta.channelId)}`, `Exported: ${oneLine(meta.exported)}`, `Messages: ${count}`, ''].join('\n') + '\n');

        let page = 0;
        let html = create(pageFile(1));
        /** @type {string | null} */
        let day = null;
        /** @type {any} the message just before on this page */
        let previous = null;
        /** @param {string} id */
        const original = id => {
            const at = findId(sortedIds, BigInt(id));
            return at === -1 ? null : { msg: readAt(at), position: at };
        };
        /** @param {string} id @param {number} at */
        const replyHref = (id, at) => {
            const onPage = Math.floor(at / pageSize) + 1;
            return onPage === page ? `#m${id}` : `${pageFile(onPage)}#m${id}`;
        };

        /** @param {number} next */
        const openPage = next => {
            if (page) {
                if (day !== null) html.write('</ol></section>\n');
                html.write(pageFoot(page, pages));
                finish(html);
                html = create(pageFile(next));
            }
            page = next;
            day = null;
            previous = null;
            html.write(pageHead(meta, page, pages, count, missing));
        };

        openPage(1);
        if (!count) html.write('<p class="muted">No messages were saved.</p>\n');

        for (let position = 0; position < count; position++) {
            const target = Math.floor(position / pageSize) + 1;
            if (target !== page) openPage(target);
            if (position && position % YIELD_EVERY === 0) await tick(signal);

            const msg = readAt(position);
            txt.write(`${transcriptLine(files, msg)}\n`);

            const when = sentAt(msg);
            const today = when ? DAY.format(when) : 'Unknown date';
            if (today !== day) {
                if (day !== null) html.write('</ol></section>\n');
                html.write(`<section class="day"><h2>${esc(today)}</h2><ol class="msgs">\n`);
                day = today;
            }

            html.write(`<li>${messageHtml(msg, { names, files, previous, original, replyHref })}</li>\n`);
            previous = msg;
        }

        if (day !== null) html.write('</ol></section>\n');
        html.write(pageFoot(page, pages));
        finish(html);
        finish(txt);
    } catch (err) {
        for (const out of open) out.abandon();
        for (const [part] of outputs) fs.rmSync(part, { force: true });
        throw err;
    } finally {
        fs.closeSync(fd);
    }

    try {
        for (const [part, final] of outputs) fs.renameSync(part, final);
    } finally {
        // a file that couldn't be renamed (held open on Windows) leaves no half-done copy; nothing is rolled back
        for (const [part] of outputs) fs.rmSync(part, { force: true });
    }

    // fewer pages than last time: the old extra pages go
    for (const name of fs.readdirSync(folder)) {
        const extra = name.match(/^chat-(\d+)\.html$/);
        if (extra && Number(extra[1]) > pages) fs.rmSync(path.join(folder, name), { force: true });
    }

    log(`wrote chat.txt and ${pages} page${pages === 1 ? '' : 's'} (chat.html) for ${count} messages`);
    return { count, pages };
};

// ---- npm run view

const USAGE = `Usage: npm run view [-- --build] [-- [--build] <folder> …]

  (nothing)     open the saved chats in your browser, with search (a local app on 127.0.0.1)
  --build       build chat.txt and the offline pages (chat.html) for every saved chat in the chats folder that doesn't have them, or whose pages are older than its messages
  folder        rebuild chat.txt and the pages of these saves (folders inside chats/); --build <folder> … does the same

Reads only the saved files: no Discord requests, no token needed.`;

/** @param {string} arg @param {string} chats @returns {string} */
const savedFolder = (arg, chats) => {
    const folder = path.resolve(arg);
    const unfinished = () => new Error(`${arg} is an unfinished save (.tmp); if an error said the chat was saved, rename it without .tmp first`);
    if (/\.tmp$/i.test(folder)) throw unfinished();

    let real;
    let base;

    try {
        real = fs.realpathSync.native(folder);
        base = fs.realpathSync.native(chats);
    } catch {
        throw new Error(`${arg} isn't a saved chat in ${chats}`);
    }

    // realpath on both sides: a link or junction can't point the viewer elsewhere
    if (/\.tmp$/i.test(real)) throw unfinished();
    if (path.dirname(real) !== base) throw new Error(`${arg} isn't a saved chat in ${chats}`);
    if (!fs.existsSync(path.join(real, 'messages.jsonl'))) throw new Error(`${arg} has no messages.jsonl`);
    return real;
};

// with no folder: saves without pages, or whose messages.jsonl changed after them (newer messages whose rebuild failed)
/** @param {string} folder */
const outdated = folder => {
    const pages = path.join(folder, 'chat.html');
    return !fs.existsSync(pages) || fs.statSync(pages).mtimeMs < fs.statSync(path.join(folder, 'messages.jsonl')).mtimeMs;
};

/** @param {string[]} [all] @param {{ root?: string, log?: (line: string) => void }} [options] @returns {Promise<number>} saves rendered */
const main = async (all = process.argv.slice(2), { root = ROOT, log = console.log } = {}) => {
    const build = all.includes('--build');
    const args = all.filter(arg => arg !== '--build');
    if (args.some(arg => arg.startsWith('-'))) {
        log(USAGE);
        return 0;
    }

    // nothing asked: the reader app, which the require.main block below starts, so calling main([]) never listens
    if (!build && !args.length) return 0;

    const chats = path.join(root, 'chats');
    const folders = args.length ? args.map(arg => savedFolder(arg, chats))
        : (fs.existsSync(chats) ? fs.readdirSync(chats, { withFileTypes: true }) : [])
            .filter(entry => entry.isDirectory() && !/\.tmp$/i.test(entry.name))
            .map(entry => path.join(chats, entry.name))
            .filter(folder => fs.existsSync(path.join(folder, 'messages.jsonl')) && outdated(folder));

    let failed = 0;

    // one broken save doesn't stop the others
    for (const folder of folders) {
        try {
            await render(folder, undefined, { log: line => log(`${path.basename(folder)}: ${line}`) });
        } catch (err) {
            failed++;
            log(`${path.basename(folder)}: ${err.message}`);
        }
    }

    log(folders.length ? `Done: ${folders.length - failed} saved chat${folders.length - failed === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}.` : 'Every saved chat already has its pages.');
    if (failed) throw new Error(`${failed} saved chat${failed === 1 ? '' : 's'} couldn't be rendered, see above`);
    return folders.length - failed;
};

module.exports = {
    render, readMeta, readHead, main, fileName, text, oneLine, esc, markdown, messageHtml, indexLines, findId, sentAt, displayName, tick,
    PAGE_SIZE, CSS, MESSAGE_CSS, IMAGE, VIDEO, AUDIO,
};

// required here, not at the top: reader.js requires this file
if (require.main === module && !process.argv.slice(2).length) require('./reader').start();
else if (require.main === module) {
    main().catch(err => {
        console.error(err.message);
        process.exit(1);
    });
}
