// @ts-check
// The saved-chats reader (npm run view), laid out like the cleaner's app and Discord. Message HTML comes from the server's
// escaping renderer and goes in with innerHTML; everything else (chat names, authors, snippets) only ever as text.

/**
 * @typedef {{ id: string, name: string, channelId: string, exported: string, count: number | null }} Chat
 * @typedef {{ id: string, position: number, time: string | null, html: string }} Message
 * @typedef {{ total: number, start: number, messages: Message[] }} Page
 * @typedef {{ id: string, name: string, count: number }} Person
 * @typedef {{ chat: string, chatName: string, id: string, position: number, time: string | null, author: string, authorId: string | null, snippet: string }} Result
 */

const KEY = new URLSearchParams(location.search).get('key') ?? '';
const PAGE = 100;
const NEAR = 300; // px from the top or bottom that loads the next page
const RETRY_AFTER = 2000; // a failed "load more" tries again after this long
const DAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const FULL = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
const CLOCK = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const SHORT = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric' });
const COUNT = new Intl.NumberFormat('en-GB');

/** @param {string} id */
const $ = id => /** @type {HTMLElement} */ (document.getElementById(id));
const chatList = $('chats');
const chatsEmpty = $('chats-empty');
const filter = /** @type {HTMLInputElement} */ ($('filter'));
const glyph = $('glyph');
const title = $('title');
const info = $('info');
const scroller = $('messages');
const list = $('list');
const status = $('status');
const welcome = $('welcome');
const present = $('present');
const q = /** @type {HTMLInputElement} */ ($('q'));
const hints = $('hints');
const members = $('members');
const people = $('people');
const searchPanel = $('search-panel');
const scopeChat = $('scope-chat');
const scopeAll = $('scope-all');
const results = $('results');
const resultsCount = $('results-count');

/**
 * @template {keyof HTMLElementTagNameMap} T
 * @param {T} tag @param {Partial<HTMLElementTagNameMap[T]>} [props] @param {(Node | string)[]} [children]
 */
const h = (tag, props = {}, children = []) => {
    const el = Object.assign(document.createElement(tag), props);
    el.append(...children);
    return el;
};

/** @param {string} path @param {Record<string, string | number>} params @param {AbortSignal} [signal] */
const api = async (path, params, signal) => {
    const res = await fetch(`${path}?${new URLSearchParams(/** @type {any} */ (params))}`, { headers: { 'x-key': KEY }, signal });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `the server said ${res.status}`);
    return body;
};

// ---- names, colours and times, the way Discord shows them

// saves are named "DM <name>" or "group <name>" by the cleaner
/** @param {string} name */
const kindOf = name => (/^group /.test(name) ? 'group' : /^DM /.test(name) ? 'dm' : 'channel');
/** @param {string} name */
const bare = name => name.replace(/^(DM|group) /, '');
/** @param {string} name */
const initials = name => name.split(/\s+/).filter(Boolean).map(word => [...word][0]).join('').slice(0, 2).toUpperCase() || '?';
// the 8 avatar colours the messages use (c0…c7 in chat.css), from an id
/** @param {string | null | undefined} id */
const colour = id => `c${/^\d{1,20}$/.test(id ?? '') ? Number(BigInt(/** @type {string} */ (id)) % 8n) : 0}`;
/** @param {string} name @param {string | null | undefined} id @param {string} [extra] */
const avatar = (name, id, extra = '') => h('span', { className: `avatar ${colour(id)} ${extra}`.trim(), ariaHidden: 'true' }, [initials(name)]);

/** @param {Date} date */
const dayNumber = date => Math.floor((date.getTime() - date.getTimezoneOffset() * 60_000) / 86_400_000);
/** @param {Date} date "Today at 23:58", "Yesterday at 09:38", else "16/12/2026 09:38" */
const discordTime = date => {
    const ago = dayNumber(new Date()) - dayNumber(date);
    const clock = CLOCK.format(date);
    return ago === 0 ? `Today at ${clock}` : ago === 1 ? `Yesterday at ${clock}` : `${SHORT.format(date)} ${clock}`;
};
/** @param {string | null} time */
const dayOf = time => (time ? DAY.format(new Date(time)) : 'Unknown date');
/** @param {number} n @param {string} word */
const plural = (n, word) => `${COUNT.format(n)} ${word}${n === 1 ? '' : 's'}`;

// ---- state

/** @type {Chat[]} */
let chats = [];
// what's on screen: one chat, its messages at positions [start, end) of total
let view = { chat: '', start: 0, end: 0, total: 0 };
// bumped on every chat switch or jump, so an older answer that arrives late is dropped
let generation = 0;
let busy = false;
// the chat being opened or shown, set before its messages arrive, so "This chat" searches the right one
let current = '';
let failedAt = 0;
let flashTimer = 0;
// kept at the newest message while things above it settle (pictures loading, heights of messages shown for the first time)
let stick = false;
// likewise a message jumped to stays in the middle
let pin = '';
// where the last scroll left off, to tell scrolling up from down
let lastTop = 0;
let searchAll = false;

/** @param {string} text */
const say = text => (status.textContent = text);

// ---- messages

/** @param {string} day */
const separator = day => {
    const li = h('li', { className: 'day-sep' }, [h('h3', {}, [day])]);
    li.dataset.day = day;
    return li;
};

// messages in order, with a day line wherever the day changes; day: the one just before them
/** @param {Message[]} messages @param {string | null} day */
const build = (messages, day) => {
    const fragment = document.createDocumentFragment();
    for (const msg of messages) {
        const today = dayOf(msg.time);
        if (today !== day) fragment.append(separator(today));
        day = today;
        const li = document.createElement('li');
        li.dataset.day = today;
        li.innerHTML = msg.html; // made by the server's escaping renderer
        // the header time the Discord way; the full time stays in its title, the hover time beside grouped lines stays short
        for (const time of li.querySelectorAll('article > header time')) {
            const date = new Date(time.getAttribute('datetime') ?? '');
            if (!Number.isNaN(date.getTime())) time.textContent = discordTime(date);
        }
        fragment.append(li);
    }
    return fragment;
};

// the beginning of the chat, once its first message is loaded; the bar back to the newest, while it isn't
const edges = () => {
    welcome.hidden = !view.chat || view.start > 0;
    present.hidden = !view.chat || view.end >= view.total;
};

// in the middle, or from its start when it's taller than the view
/** @param {Element} article */
const reveal = article => article.scrollIntoView({ block: article.getBoundingClientRect().height > scroller.clientHeight - 32 ? 'start' : 'center' });

const toBottom = () => {
    scroller.scrollTop = scroller.scrollHeight;
    lastTop = scroller.scrollTop;
};
new ResizeObserver(() => {
    if (stick) toBottom();
    else if (pin && document.getElementById(`m${pin}`)) reveal(/** @type {Element} */ (document.getElementById(`m${pin}`)));
}).observe(list);

/** @param {string} id */
const highlight = id => {
    const article = document.getElementById(`m${id}`);
    if (!article) return false;
    article.tabIndex = -1;
    article.focus({ preventScroll: true });
    // after the focus, which would let go of it
    stick = false;
    pin = id;
    reveal(article);
    // a second jump restarts the highlight instead of the first one's timer ending it early
    clearTimeout(flashTimer);
    for (const old of list.querySelectorAll('.flash')) old.classList.remove('flash');
    article.classList.add('flash');
    flashTimer = window.setTimeout(() => article.classList.remove('flash'), 1600);
    return true;
};

// two people, Discord's group DM icon
const groupIcon = () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const shape = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    for (const [name, value] of [['width', '22'], ['height', '22'], ['viewBox', '0 0 24 24']]) svg.setAttribute(name, value);
    shape.setAttribute('fill', 'currentColor');
    shape.setAttribute('d', 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm7.5 0a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7ZM1 20c0-3.3 3.6-6 8-6s8 2.7 8 6v1H1v-1Zm17.5 1v-1c0-2-1-3.8-2.6-5.1 3.6.2 6.1 2.4 6.1 5.1v1h-3.5Z');
    svg.append(shape);
    return svg;
};

/** @param {Chat} chat */
const showHeader = chat => {
    const name = bare(chat.name);
    const kind = kindOf(chat.name);
    if (kind === 'group') glyph.replaceChildren(groupIcon());
    else glyph.textContent = kind === 'dm' ? '@' : '#';
    title.textContent = name;
    const saved = Number.isNaN(Date.parse(chat.exported)) ? '' : `Saved ${FULL.format(new Date(chat.exported))}`;
    info.textContent = [saved, chat.count === null ? '' : plural(chat.count, 'message')].filter(Boolean).join(' · ');
    document.title = `${name} · Saved chats`;
    $('welcome-av').replaceChildren(initials(name));
    $('welcome-av').className = `welcome-av avatar ${colour(chat.channelId)}`;
    $('welcome-name').textContent = name;
    $('welcome-text').textContent = kind === 'group' ? `This is the beginning of your saved group chat ${name}.`
        : kind === 'dm' ? `This is the beginning of your saved chat with ${name}.` : `This is the beginning of your saved copy of ${name}.`;
};

/** @param {string} chat */
const showPeople = async chat => {
    people.replaceChildren();
    $('members-head').textContent = 'Members';
    try {
        /** @type {{ total: number, people: Person[] }} */
        const found = await api('/api/people', { chat });
        if (chat !== current) return;
        $('members-head').textContent = `Members — ${COUNT.format(found.total)}`;
        people.replaceChildren(...found.people.map(person => {
            const button = h('button', { type: 'button', className: 'row', title: `Search messages from ${person.name}` }, [
                avatar(person.name, person.id),
                h('span', { className: 'text' }, [h('span', { className: 'name' }, [person.name]), h('span', { className: 'sub' }, [plural(person.count, 'message')])]),
            ]);
            // Discord's from: search, in this chat, by the member's id (so a renamed one keeps their messages); the box only shows the name
            button.addEventListener('click', () => {
                const token = `from:${/\s|"/.test(person.name) ? `"${person.name.replace(/"/g, '')}"` : person.name}`;
                member = { id: person.id, token };
                q.value = token;
                setScope(false);
            });
            return h('li', {}, [button]);
        }));
    } catch {
        // the messages say what's wrong with this chat
    }
};

/** @param {string} chat @param {string} [around] a message to show and highlight; else the newest page */
const openChat = async (chat, around) => {
    const mine = ++generation;
    busy = true;
    const switched = chat !== current;
    current = chat;
    failedAt = 0;
    const known = chats.find(item => item.id === chat);
    if (known) showHeader(known);
    for (const button of chatList.querySelectorAll('button')) button.setAttribute('aria-current', String(/** @type {HTMLElement} */ (button).dataset.chat === chat));
    if (switched) {
        list.replaceChildren();
        view = { chat: '', start: 0, end: 0, total: 0 };
        edges();
        showPeople(chat);
    }
    say('Loading…');

    try {
        /** @type {Page} */
        const page = await api('/api/messages', around ? { chat, around, limit: PAGE } : { chat, limit: PAGE });
        if (mine !== generation) return;

        view = { chat, start: page.start, end: page.start + page.messages.length, total: page.total };
        list.replaceChildren(build(page.messages, null));
        edges();
        say(page.total ? '' : 'No messages were saved in this chat.');
        if (around) highlight(around);
        else {
            stick = true;
            pin = '';
            toBottom();
        }
    } catch (err) {
        if (mine !== generation) return;
        view = { chat: '', start: 0, end: 0, total: 0 };
        list.replaceChildren();
        edges();
        say(`Couldn't open this chat: ${err.message}`);
    } finally {
        if (mine === generation) busy = false;
    }
    if (mine === generation) more();
};

// scrolled near the top: older messages above, the view kept where it was; near the bottom (after a jump): newer ones below
const more = async () => {
    if (busy || !view.chat || Date.now() - failedAt < RETRY_AFTER) return;
    const top = scroller.scrollTop < NEAR && view.start > 0;
    const bottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR && view.end < view.total;
    if (!top && !bottom) return;

    const mine = generation;
    busy = true;

    try {
        /** @type {Page} */
        const page = await api('/api/messages', { chat: view.chat, before: top ? view.start + 1 : Math.min(view.end + PAGE, view.total), limit: PAGE + 1 });
        if (mine !== generation) return;
        // the page overlaps the message at the edge of what's on screen: another one in its place means the save changed
        // and positions moved, so start over around that message instead of skipping or repeating some
        const articles = list.querySelectorAll(':scope > li > article');
        const edge = articles[top ? 0 : articles.length - 1].id.slice(1);
        if (page.messages.find(msg => msg.position === (top ? view.start : view.end - 1))?.id !== edge) {
            openChat(view.chat, edge);
            return;
        }
        // only what isn't on screen yet (the chat may have grown since)
        const fresh = page.messages.filter(msg => (top ? msg.position < view.start : msg.position >= view.end));
        if (!fresh.length) return;

        if (top) {
            // the first message on screen stays where it was: measured, so it's right whether or not the browser anchored the scroll itself
            const anchor = list.querySelector('li:not(.day-sep)');
            const was = anchor?.getBoundingClientRect().top ?? 0;
            const first = /** @type {HTMLElement | null} */ (list.firstElementChild);
            // the same day on both sides of the seam: one day line, not two
            if (first?.classList.contains('day-sep') && first.dataset.day === dayOf(fresh[fresh.length - 1].time)) first.remove();
            list.prepend(build(fresh, null));
            view.start = fresh[0].position;
            edges();
            if (anchor && !pin) scroller.scrollTop += anchor.getBoundingClientRect().top - was;
        } else {
            list.append(build(fresh, /** @type {HTMLElement | null} */ (list.lastElementChild)?.dataset.day ?? null));
            view.end = fresh[fresh.length - 1].position + 1;
        }
        view.total = page.total;
        edges();
        say('');
    } catch (err) {
        if (mine !== generation) return;
        failedAt = Date.now();
        say(`Couldn't load more messages: ${err.message}`);
        // at the very top no scroll event would come to try again
        setTimeout(() => {
            if (mine !== generation) return;
            failedAt = 0;
            more();
        }, RETRY_AFTER);
        return;
    } finally {
        if (mine === generation) busy = false;
    }
    // a short page may not fill the screen: keep going until it does
    if (mine === generation) more();
};

/** @param {string} chat @param {string} id */
const jump = (chat, id) => {
    // narrow windows show the results over the messages: close them (the query stays) so the message is visible
    if (matchMedia('(max-width: 999px)').matches) closeSearch();
    if (chat === view.chat && highlight(id)) return;
    stick = false;
    openChat(chat, id);
};

// ---- the list of saved chats

const showChats = async () => {
    try {
        chats = await api('/api/chats', {});
    } catch (err) {
        say(`Couldn't list the saved chats: ${err.message}`);
        return;
    }

    chatList.replaceChildren(...chats.map(chat => {
        const name = bare(chat.name);
        const saved = Number.isNaN(Date.parse(chat.exported)) ? chat.exported : SHORT.format(new Date(chat.exported));
        const sub = [kindOf(chat.name) === 'group' ? 'Group' : '', saved, chat.count === null ? '' : plural(chat.count, 'message')].filter(Boolean).join(' · ');
        const button = h('button', { type: 'button', className: 'row' }, [
            avatar(name, chat.channelId),
            h('span', { className: 'text' }, [h('span', { className: 'name' }, [name]), h('span', { className: 'sub' }, [sub])]),
        ]);
        button.dataset.chat = chat.id;
        button.addEventListener('click', () => {
            openChat(chat.id);
            if (!searchAll && !searchPanel.hidden) search();
        });
        const li = h('li', {}, [button]);
        li.dataset.name = name.toLowerCase();
        return li;
    }));

    if (chats.length) openChat(chats[0].id);
    else {
        chatsEmpty.hidden = false;
        chatsEmpty.textContent = 'No saved chats yet.';
        say('No saved chats yet. Save one with npm run scrape, or Save chat in the cleaner.');
    }
};

filter.addEventListener('input', () => {
    const wanted = filter.value.trim().toLowerCase();
    let shown = 0;
    for (const li of /** @type {NodeListOf<HTMLElement>} */ (chatList.querySelectorAll('li'))) {
        li.hidden = !(li.dataset.name ?? '').includes(wanted);
        if (!li.hidden) shown++;
    }
    chatsEmpty.hidden = shown > 0 || !chats.length;
    chatsEmpty.textContent = 'No chat by that name.';
});

// ---- search: Discord's syntax, from:name (quotes for spaces) and in:all / in:this; the rest is the text

/** @param {string} input */
const parse = input => {
    let author = '';
    /** @type {boolean | null} */
    let all = null;
    const text = input.replace(/(?<!\S)(from|in):(?:"([^"]*)"?|(\S*))/gi, (match, key, quoted, plain) => {
        const value = (quoted ?? plain ?? '').trim();
        if (key.toLowerCase() === 'from') author = value;
        else if (/^(all|this)$/i.test(value)) all = value.toLowerCase() === 'all';
        else return match;
        return ' ';
    });
    return { text: text.replace(/\s+/g, ' ').trim(), author, all };
};

/** @type {AbortController | null} */
let searching = null;
// the member clicked last, and the from: it put in the box: while the box still has it, the search is by their id
/** @type {{ id: string, token: string } | null} */
let member = null;
let timer = 0;

const closeSearch = () => {
    searching?.abort();
    clearTimeout(timer);
    searchPanel.hidden = true;
    members.hidden = false;
    results.replaceChildren();
};

// the snippet as text, with each match in a <mark>
/** @param {string} snippet @param {string} needle */
const marked = (snippet, needle) => {
    const lower = snippet.toLowerCase();
    // lowercasing can change the length (a few letters): then no marks rather than wrong ones
    if (!needle || lower.length !== snippet.length) return [snippet];
    /** @type {(Node | string)[]} */
    const parts = [];
    let from = 0;
    for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + needle.length)) {
        parts.push(snippet.slice(from, at), h('mark', {}, [snippet.slice(at, at + needle.length)]));
        from = at + needle.length;
    }
    parts.push(snippet.slice(from));
    return parts;
};

/** @param {Result} result @param {string} needle */
const resultCard = (result, needle) => {
    const when = result.time ? discordTime(new Date(result.time)) : '';
    const button = h('button', { type: 'button', className: 'result' }, [
        avatar(result.author, result.authorId),
        h('span', { className: 'result-body' }, [
            h('span', { className: 'result-top' }, [h('span', { className: 'result-author' }, [result.author]), h('span', { className: 'result-time' }, [when])]),
            h('span', { className: 'result-text' }, marked(result.snippet, needle)),
        ]),
        h('span', { className: 'jump' }, ['Jump']),
    ]);
    button.addEventListener('click', () => jump(result.chat, result.id));
    return h('li', {}, [button]);
};

const search = async () => {
    clearTimeout(timer);
    searching?.abort();
    if (member && !q.value.includes(member.token)) member = null;
    const byId = member;
    const { text, author, all } = parse(byId ? q.value.replace(byId.token, ' ') : q.value);
    // the scope first: in:all alone switches the tabs, with nothing to search yet
    if (all !== null) showScope(all);
    if (!text && !author && !byId) return closeSearch();

    const controller = (searching = new AbortController());
    /** @type {Record<string, string>} */
    const params = { q: text.slice(0, 200) };
    if (byId) params.authorId = byId.id;
    if (author) params.author = author.slice(0, 100);

    searchPanel.hidden = false;
    members.hidden = true;
    showMembers(false);
    if (!searchAll && !current) {
        results.replaceChildren();
        resultsCount.textContent = 'Open a chat to search it';
        return;
    }
    if (!searchAll) params.chat = current;
    resultsCount.textContent = 'Searching…';

    /** @type {Result[]} */
    let found;
    try {
        found = (await api('/api/search', params, controller.signal)).results ?? [];
    } catch (err) {
        if (!controller.signal.aborted) resultsCount.textContent = err.message;
        return;
    }
    // aborted while the answer was being read: api() gave back an empty body
    if (controller.signal.aborted) return;

    const needle = text.toLowerCase();
    if (searchAll) {
        // under each chat's name, chats in the order of their newest result
        /** @type {Map<string, Result[]>} */
        const byChat = new Map();
        for (const result of found) byChat.set(result.chat, [...byChat.get(result.chat) ?? [], result]);
        results.replaceChildren(...[...byChat.values()].flatMap(group => [
            h('h3', { className: 'result-chat' }, [bare(group[0].chatName)]),
            h('ul', { className: 'result-list' }, group.map(result => resultCard(result, needle))),
        ]));
    } else {
        results.replaceChildren(h('ul', { className: 'result-list' }, found.map(result => resultCard(result, needle))));
    }
    resultsCount.textContent = found.length ? `${plural(found.length, 'result')}${found.length === 200 ? ' (the newest)' : ''}` : 'No results';
};

const searchSoon = () => {
    clearTimeout(timer);
    timer = window.setTimeout(search, 250);
};

/** @param {boolean} all */
const showScope = all => {
    searchAll = all;
    scopeAll.setAttribute('aria-pressed', String(all));
    scopeChat.setAttribute('aria-pressed', String(!all));
};

// a tab wins over an in: in the box, which it takes out
/** @param {boolean} all */
const setScope = all => {
    showScope(all);
    q.value = q.value.replace(/(?<!\S)in:(all|this)(?!\S)/gi, '').replace(/\s+/g, ' ').trim();
    search();
};

// open while the box is empty and focus is anywhere in the search box (the box or a hint)
const searchBox = /** @type {HTMLElement} */ (q.closest('.search-box'));
const showHints = () => {
    hints.hidden = !searchBox.contains(document.activeElement) || q.value !== '';
};

q.addEventListener('input', () => {
    showHints();
    searchSoon();
});
searchBox.addEventListener('focusin', showHints);
searchBox.addEventListener('focusout', () => setTimeout(showHints));
for (const hint of /** @type {NodeListOf<HTMLElement>} */ (hints.querySelectorAll('.hint'))) {
    // mousedown: the box keeps its focus
    hint.addEventListener('mousedown', event => event.preventDefault());
    hint.addEventListener('click', () => {
        q.value = hint.dataset.insert ?? '';
        q.focus();
        showHints();
    });
}
scopeChat.addEventListener('click', () => setScope(false));
scopeAll.addEventListener('click', () => setScope(true));
$('close-results').addEventListener('click', () => {
    q.value = '';
    closeSearch();
    q.focus();
});
$('jump-present').addEventListener('click', () => openChat(current));

// narrow windows hide the members list; this button shows it, like Discord's
const app = /** @type {HTMLElement} */ (document.querySelector('.app'));
const membersToggle = $('members-toggle');
/** @param {boolean} show */
const showMembers = show => {
    app.classList.toggle('show-members', show);
    membersToggle.setAttribute('aria-pressed', String(show));
    membersToggle.setAttribute('aria-label', show ? 'Hide members' : 'Show members');
};
membersToggle.addEventListener('click', () => {
    const show = !app.classList.contains('show-members');
    showMembers(show);
    if (show && !searchPanel.hidden) {
        q.value = '';
        closeSearch();
    }
});

q.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
        q.value = '';
        closeSearch();
        q.blur();
    } else if (event.key === 'Enter') {
        search();
    } else if (event.key === 'ArrowDown') {
        const first = /** @type {HTMLElement | null} */ ((hints.hidden ? results : hints).querySelector('button'));
        if (first) {
            event.preventDefault();
            first.focus();
        }
    }
});

// arrow keys move through the results and the hints; Enter (a real button) opens one
for (const box of [results, hints]) {
    box.addEventListener('keydown', event => {
        const buttons = [...box.querySelectorAll('button')];
        const at = buttons.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
        if (at === -1) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const next = at + (event.key === 'ArrowDown' ? 1 : -1);
            if (next < 0) q.focus();
            else buttons[Math.min(next, buttons.length - 1)].focus();
        } else if (event.key === 'Escape') {
            q.focus();
        }
    });
}

document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && (event.key === 'k' || event.key === 'f')) {
        event.preventDefault();
        q.focus();
        q.select();
    } else if (event.key === 'Escape' && !searchPanel.hidden && !event.defaultPrevented && !searchBox.contains(/** @type {Node} */ (event.target))) {
        // from anywhere (say a message after Jump): the search closes
        q.value = '';
        closeSearch();
    }
});

// reply links jump inside the app; downloads download; other links (and saved pictures) open in a new tab, so the chat stays open
list.addEventListener('click', event => {
    const link = /** @type {HTMLElement} */ (event.target).closest?.('a');
    if (!link || link.hasAttribute('download')) return;
    event.preventDefault();
    const href = link.getAttribute('href') ?? '';
    if (/^#m\d+$/.test(href)) jump(view.chat, href.slice(2));
    else window.open(/** @type {HTMLAnchorElement} */ (link).href, '_blank', 'noopener,noreferrer');
});

// the reader scrolling: any way lets go of a message jumped to; only up lets go of the newest message.
// Layout changes that move the scroll (pictures, messages shown for the first time, pages loaded) don't
/** @param {boolean} up */
const userScroll = up => {
    pin = '';
    if (up) stick = false;
};
const UP_KEYS = ['ArrowUp', 'PageUp', 'Home'];
const DOWN_KEYS = ['ArrowDown', 'PageDown', 'End'];
scroller.addEventListener('wheel', event => userScroll(event.deltaY < 0), { passive: true });
// the scrollbar only: clicking a picture or selecting text isn't scrolling
scroller.addEventListener('pointerdown', event => event.offsetX >= scroller.clientWidth && userScroll(true));
scroller.addEventListener('touchmove', () => userScroll(true), { passive: true });
scroller.addEventListener('keydown', event => {
    const space = event.key === ' ';
    if (UP_KEYS.includes(event.key) || (space && event.shiftKey)) userScroll(true);
    else if (DOWN_KEYS.includes(event.key) || space) userScroll(false);
});
// Tab to an older link in the list
list.addEventListener('focusin', () => userScroll(true));
scroller.addEventListener('scroll', () => {
    // down to the newest: follow it again. Not on the way up: the first pixels of a smooth scroll are still this close to it
    const top = scroller.scrollTop;
    const atEnd = scroller.scrollHeight - top - scroller.clientHeight < 4;
    if (top > lastTop && atEnd && view.end >= view.total) stick = true;
    else if (top < lastTop && !atEnd) stick = false;
    lastTop = top;
    more();
}, { passive: true });

showChats();
