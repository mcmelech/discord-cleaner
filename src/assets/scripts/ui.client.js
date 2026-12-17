// @ts-check
// The cleaner page. Loaded after package.js (parsePackage) and pick.js (pickRange, toggleAll, dmPickKey, peopleOf, panelPlan, runBody,
// vanishedKeys, selectionSummary, findAll). One selection, ticked from anywhere; one panel ("To clean") says what happens to it.

/**
 * @typedef {{ id: string, group: boolean, name: string, target: string, icon: string | null, closed?: boolean, owned?: boolean, members?: number, recipient?: string }} Dm
 * @typedef {{ id: string, name: string, icon: string | null }} Guild
 * @typedef {{ id: string, name: string, username: string, icon: string | null }} Friend
 * @typedef {{ id: string, name: string, voice: boolean, category: string }} Channel
 * @typedef {{ dms: Dm[], guilds: Guild[], friends: Friend[] }} Directory
 * @typedef {{ type: string, [detail: string]: any }} Progress
 * @typedef {{ name: string, kind: string, steps: string[], danger?: boolean }} PlanAction
 * @typedef {{ type: 'log', n: number, line: string }
 *     | { type: 'logs', lines: { n: number, line: string }[] }
 *     | { type: 'busy', busy: boolean }
 *     | { type: 'paused', paused: boolean }
 *     | { type: 'progress', event: Progress }
 *     | { type: 'confirm', id: string, found?: number, places: number, unknown?: boolean, names?: string[], counts?: (number | null)[], actions?: PlanAction[], typed?: number | null }} ServerEvent
 */

const key = new URLSearchParams(location.search).get('key') ?? '';
// read before the first render() writes the current view into the address
const startHash = location.hash;
/** @type {(id: string) => any} */
const $ = id => document.getElementById(id);

// builds elements; strings always become text nodes, so Discord names can't inject markup
/** @type {(tag: string, props?: object, ...children: any[]) => any} */
const h = (tag, props = {}, ...children) => {
    const el = Object.assign(document.createElement(tag), props);
    el.append(...children.filter(child => child !== null && child !== undefined && child !== false));
    return el;
};

// a stable name for an element that render() recreates, so focus can find its replacement
/** @type {<T extends HTMLElement>(el: T, name: string) => T} */
const keyed = (el, name) => {
    el.dataset.key = name;
    return el;
};

/** @type {(n: number, one: string, many?: string) => string} */
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// typing in a search box redraws its list once the typing pauses
/** @type {(fn: () => void, ms?: number) => () => void} */
const debounce = (fn, ms = 150) => {
    let timer = 0;
    return () => {
        clearTimeout(timer);
        timer = setTimeout(fn, ms);
    };
};

/** @type {Directory} */
let directory = { dms: [], guilds: [], friends: [] };
/** @type {Map<string, Channel[]>} */
const channels = new Map();
// the one selection: 'friend:ID', 'dm:ID' (a group, or a DM with someone who isn't a friend), 'server:ID', 'channel:SERVER:CHANNEL'
/** @type {Set<string>} */
const selection = new Set();
// what the panel's actions are set to, for this session. Only saving and deleting start on: the rest can't be undone
/** @type {RunChoices} */
const choices = {
    people: { save: true, notes: false, messages: true, unfriend: false, close: false },
    groups: { save: true, messages: true, leave: false, ownedMessages: false, disbandOwned: false },
    places: { save: true, messages: true },
};
let view = 'home'; // 'home' or a server id
let tab = 'people'; // on home: 'people', 'friends' or 'groups'
let peopleSearch = '';
let friendSearch = '';
let groupSearch = '';
let busy = false;
/** @type {string | null} */
let question = null;
let lastJob = '';
let lastLine = '';
let dryRun = false; // the progress rows of a preview say "Checked", since nothing is deleted

// lookups by id, rebuilt on each load
/** @type {Map<string, Dm>} */
let dmById = new Map();
/** @type {Map<string, Guild>} */
let guildById = new Map();
/** @type {Map<string, Friend>} */
let friendById = new Map();
let groupIds = new Set();
let friendIds = new Set();

const index = () => {
    dmById = new Map(directory.dms.map(dm => [dm.id, dm]));
    guildById = new Map(directory.guilds.map(guild => [guild.id, guild]));
    friendById = new Map(directory.friends.map(friend => [friend.id, friend]));
    groupIds = new Set(directory.dms.filter(dm => dm.group).map(dm => dm.id));
    friendIds = new Set(friendById.keys());
};

// ---- talking to the local server

/** @param {string} path @param {object} [body] */
const call = async (path, body) => {
    const res = await fetch(path, {
        method: body ? 'POST' : 'GET',
        headers: { 'X-Key': key, ...(body && { 'Content-Type': 'application/json' }) },
        body: body && JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? res.statusText);
    return data;
};

const output = $('output');

// Lines are added once per frame and only the last ones kept: measuring the log for every line made long runs freeze
const LOG_KEEP = 2000;
/** @type {string[]} */
let pendingLines = [];
const flushLog = () => {
    const stick = output.scrollTop + output.clientHeight >= output.scrollHeight - 4;
    output.append(...pendingLines.slice(-LOG_KEEP).map(line => `${line}\n`));
    pendingLines = [];
    for (let extra = output.childNodes.length - LOG_KEEP; extra > 0; extra--) output.firstChild?.remove();
    if (stick) output.scrollTop = output.scrollHeight;
};
/** @param {string} line */
const print = line => {
    if (!pendingLines.length) requestAnimationFrame(flushLog);
    pendingLines.push(line);
};
// the server's number of the last line shown, so lines it sends again after a reconnect aren't shown twice
let seenLog = 0;

/** @param {string} text */
const say = text => {
    $('status').textContent = text;
};

// Preview and Run also need a ready selection: updatePanel() handles those
const ACTIONS = ['notes', 'reload', 'package'];

/** @param {boolean} paused */
const setPaused = paused => {
    $('pause').textContent = paused ? 'Resume' : 'Pause';
    $('pause').setAttribute('aria-pressed', String(paused));
};

/** @param {boolean} value */
const setBusy = value => {
    busy = value;
    $('stop').disabled = !busy;
    $('pause').disabled = !busy;
    if (!busy) setPaused(false);
    for (const id of ACTIONS) $(id).disabled = busy;
    updatePanel();
};

/** @param {string} name @param {string} path @param {object} body */
const startJob = async (name, path, body) => {
    lastJob = name;
    lastLine = '';
    dryRun = name === 'preview';
    $('run-result').hidden = true;
    setBusy(true);
    // a refused job never sends busy events, so undo the optimistic disable ourselves
    await call(path, body).catch(err => {
        print(`Error: ${err.message}`);
        say(`Error: ${err.message}`);
        lastJob = '';
        setBusy(false);
    });
};

// ---- names and pictures

/** @param {string} id */
const guildOf = id => guildById.get(id);
/** @param {string} name */
const initials = name => name.split(/\s+/).filter(Boolean).map(word => [...word][0]).join('').slice(0, 3) || '?';

// puts the picture (or initials if there is none or it fails to load) into `el`
/** @param {{ name: string, icon: string | null }} item @param {HTMLElement} [el] */
const picture = (item, el = h('span', { className: 'avatar' })) => {
    const fallback = () => el.replaceChildren(initials(item.name));

    if (item.icon) {
        const img = h('img', { src: item.icon, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer' });
        img.onerror = fallback;
        el.replaceChildren(img);
    } else {
        fallback();
    }

    return el;
};

/** @param {string} pick */
const describe = pick => {
    const [kind, id, channelId] = pick.split(':');
    if (kind === 'friend') return friendById.get(id)?.name ?? id;

    if (kind === 'dm') {
        const dm = dmById.get(id);
        return dm ? `${dm.group ? 'Group: ' : ''}${dm.name}` : id;
    }

    if (kind === 'server') return `${guildOf(id)?.name ?? id} (whole server)`;
    const channel = channels.get(id)?.find(c => c.id === channelId);
    return `#${channel?.name ?? channelId} · ${guildOf(id)?.name ?? id}`;
};

// a channel under a ticked whole server shows as ticked too
/** @param {string} pick */
const isOn = pick => selection.has(pick) || (pick.startsWith('channel:') && selection.has(`server:${pick.split(':')[1]}`));

// ---- rows: every checkbox carries its selection key (data-pick); one listener handles them all

/** @type {string | null} */
let anchor = null; // the key clicked last, where a shift-click range starts
let shifted = false;

// a click on a label is forwarded to its checkbox without the Shift key, so remember it from the pointer/key itself
document.addEventListener('pointerdown', event => { shifted = event.shiftKey; }, true);
document.addEventListener('keydown', event => { shifted = event.shiftKey; }, true);

/** @param {Element} list the rows in it that All/None and ranges act on: shown, enabled, not "Whole server" */
const rangeKeys = list => [...list.querySelectorAll('.row:not(.whole) input.check:not(:disabled)')].map(box => /** @type {HTMLElement} */ (box).dataset.pick ?? '');

/** @param {string[]} picks @param {boolean} on */
const pickMany = (picks, on) => {
    for (const pick of picks) on ? selection.add(pick) : selection.delete(pick);
    ticked(picks);
};

// after the selection changed: update the boxes showing those keys and the panel, never rebuild the lists
/** @param {string[]} picks */
const ticked = picks => {
    // a whole server turns its channel rows on and off
    if (picks.includes(`server:${view}`)) render(renderSidebar);

    const boxes = picks.length > 20
        ? document.querySelectorAll('input[data-pick]')
        : picks.flatMap(pick => [...document.querySelectorAll(`input[data-pick="${CSS.escape(pick)}"]`)]);
    for (const box of boxes) box.checked = isOn(box.dataset.pick);

    updatePanel();
    if (!$('results').hidden) renderResults();
};

document.addEventListener('change', event => {
    const box = event.target;
    if (!(box instanceof HTMLInputElement) || !box.dataset.pick) return;

    const pick = box.dataset.pick;
    const list = box.closest('.list');
    const range = shifted && list && !box.closest('.whole') ? pickRange(rangeKeys(list), anchor, pick) : [pick];
    anchor = pick;
    pickMany(range, box.checked);
});

/** @param {{ pick: string, focus: string, name: string, sub?: string | null, lead: HTMLElement, className?: string, disabled?: boolean, extra?: HTMLElement | null }} options */
const row = ({ pick, focus, name, sub = null, lead, className = '', disabled = false, extra = null }) => {
    const box = keyed(h('input', { type: 'checkbox', className: 'check', checked: isOn(pick), disabled }), focus);
    box.dataset.pick = pick;

    return h('label', { className: `row ${className}` },
        lead,
        h('span', { className: 'text' }, h('span', { className: 'name' }, name, extra), sub && h('span', { className: 'sub' }, sub)),
        box);
};

/** @param {string} text */
const matches = text => text.toLowerCase().includes($('side-filter').value.toLowerCase());

/** @param {string} text */
const empty = text => h('p', { className: 'empty' }, text);

/** @param {string} text */
const tag = text => h('span', { className: 'tag' }, text);

// ---- views

const renderRail = () => {
    $('home').setAttribute('aria-current', String(view === 'home'));

    $('servers').replaceChildren(...directory.guilds.map(guild => {
        const button = keyed(picture(guild, h('button', { type: 'button', className: 'rail-btn', title: guild.name })), `guild:${guild.id}`);
        button.setAttribute('aria-current', String(view === guild.id));
        button.addEventListener('click', () => openServer(guild.id));

        const item = h('div', { className: 'rail-item' }, h('span', { className: 'pill' }), button, h('span', { className: 'badge', hidden: true }));
        item.dataset.guild = guild.id;
        return item;
    }));
};

const updateBadges = () => {
    const counts = new Map();

    for (const pick of selection) {
        const [kind, id] = pick.split(':');
        if (kind === 'server' || kind === 'channel') counts.set(id, (counts.get(id) ?? 0) + 1);
    }

    for (const item of $('servers').children) {
        const count = counts.get(item.dataset.guild) ?? 0;
        const badge = item.querySelector('.badge');
        badge.textContent = String(count);
        badge.hidden = !count;
        item.querySelector('.rail-btn').setAttribute('aria-label', `${guildOf(item.dataset.guild)?.name ?? ''}${count ? `, ${count} ticked` : ''}`);
    }
};

const renderSidebar = () => {
    const list = $('side-list');

    if (view === 'home') {
        $('side-title').textContent = 'Direct Messages';
        const filtering = Boolean($('side-filter').value);
        const dms = directory.dms.filter(dm => matches(dm.name));
        const open = dms.filter(dm => !dm.closed);
        const closed = dms.filter(dm => dm.closed);
        // a friend's DM ticks that friend: the same item as their row under People
        /** @param {Dm} dm */
        const dmRow = dm => {
            const pick = dmPickKey(dm, friendIds);
            return row({ pick, focus: `side|${dm.id}`, name: dm.name, sub: dm.group ? 'Group' : pick.startsWith('friend:') ? 'Friend' : null, lead: picture(dm) });
        };

        list.replaceChildren(
            ...(open.length ? open.map(dmRow) : [empty(filtering ? 'No open DMs match.' : 'No open DMs.')]),
            h('h3', { className: 'category' }, `Closed (${closed.length})`),
            ...(closed.length
                ? closed.map(dmRow)
                : [empty(filtering ? 'No closed DMs match.' : 'Discord doesn\'t list DMs you\'ve closed. Load your data package (top bar) to add them here: get package.zip from Discord under Settings → Data & Privacy → Request all of my data.')]),
        );
        return;
    }

    const whole = selection.has(`server:${view}`);
    $('side-title').textContent = guildOf(view)?.name ?? '';

    if (!channels.has(view)) {
        list.replaceChildren(empty('Loading channels…'));
        return;
    }

    const star = h('span', { className: 'glyph' }, '★');
    star.setAttribute('aria-hidden', 'true');
    const rows = [row({ pick: `server:${view}`, focus: `side|server:${view}`, name: 'Whole server', sub: 'Every channel and thread', className: 'whole', lead: star })];
    let category = null;
    const shown = (channels.get(view) ?? []).filter(c => matches(c.name));

    for (const channel of shown) {
        if (channel.category !== category) {
            category = channel.category;
            if (category) rows.push(h('h3', { className: 'category' }, category));
        }

        const glyph = h('span', { className: 'glyph' }, channel.voice ? '🔊' : '#');
        glyph.setAttribute('aria-hidden', 'true');
        const pick = `channel:${view}:${channel.id}`;
        rows.push(row({ pick, focus: `side|${pick}`, name: channel.name, className: 'compact', lead: glyph, disabled: whole }));
    }

    if (!shown.length) rows.push(empty($('side-filter').value ? 'No channels match.' : 'No channels you can see.'));
    list.replaceChildren(...rows);
};

// the search / All / None bar above a main-area list
/** @param {{ value: string, label: string, name: string, onInput: (value: string) => void, onPick: (on: boolean) => void }} options */
const listTools = ({ value, label, name, onInput, onPick }) => {
    const search = keyed(h('input', { type: 'search', placeholder: label, value }), `${name}-search`);
    search.setAttribute('aria-label', label);
    search.addEventListener('input', debounce(() => onInput(search.value)));

    return h('div', { className: 'tools' }, search,
        keyed(h('button', { type: 'button', className: 'link', onclick: () => onPick(true) }, 'All'), `${name}-all`),
        keyed(h('button', { type: 'button', className: 'link', onclick: () => onPick(false) }, 'None'), `${name}-none`));
};

/** @param {string} id @param {string} label @param {HTMLElement[]} rows @param {string} none */
const mainList = (id, label, rows, none) => {
    const list = h('div', { className: 'list', id, role: 'group' }, ...(rows.length ? rows : [empty(none)]));
    list.setAttribute('aria-label', label);
    return list;
};

// one row per person: a friend together with their open DM, or a DM with someone who isn't a friend; friendsOnly for the Friends tab
const peopleList = (friendsOnly = false) => {
    const query = (friendsOnly ? friendSearch : peopleSearch).toLowerCase();
    const people = peopleOf(directory).filter(person => (!friendsOnly || person.friend) && `${person.name} ${person.friend?.username ?? ''} ${person.dm?.name ?? ''}`.toLowerCase().includes(query));
    const [id, label, tabName] = friendsOnly ? ['friend-list', 'Friends', 'friends'] : ['people-list', 'People', 'people'];
    const none = friendsOnly
        ? (directory.friends.length ? 'No friends match.' : 'No friends to show.')
        : (directory.friends.length || directory.dms.length ? 'No one matches.' : 'No friends or DMs to show.');

    return mainList(id, label, people.map(({ key: pick, name, friend, dm }) => row({
        pick, focus: `${tabName}|${pick}`, name, lead: picture(/** @type {any} */ (friend ?? dm)),
        extra: friend ? tag('Friend') : dm?.closed ? tag('Closed') : null,
        sub: friend ? `@${friend.username} · ${dm ? 'open DM' : 'no open DM'}` : dm?.closed ? 'Closed DM, from your data package' : 'DM · not a friend',
    })), none);
};

const groupList = () => {
    const groups = directory.dms.filter(dm => dm.group);
    const visible = groups.filter(dm => dm.name.toLowerCase().includes(groupSearch.toLowerCase()));

    return mainList('group-list', 'Groups', visible.map(dm => row({
        pick: `dm:${dm.id}`, focus: `groups|${dm.id}`, name: dm.name, lead: picture(dm),
        extra: dm.closed ? tag('Closed') : dm.owned ? h('span', { className: 'tag owner' }, 'Owner') : null,
        sub: dm.closed ? 'From your data package' : dm.owned ? `Group DM · you own it · ${plural(dm.members ?? 0, 'other member')}` : 'Group DM',
    })), groups.length ? 'No groups match.' : 'No group DMs. Load your data package (top bar) to find groups you\'ve closed.');
};

/** @param {HTMLElement} body */
const renderPeople = body => body.replaceChildren(
    h('p', { className: 'intro' }, 'Friends and everyone you have a DM with, one row per person. Tick them here or anywhere else, then choose what to do in the panel on the right.'),
    listTools({
        value: peopleSearch, label: 'Search people', name: 'people',
        onInput: value => { peopleSearch = value; $('people-list')?.replaceWith(peopleList()); },
        onPick: on => pickMany(rangeKeys($('people-list')), on),
    }),
    peopleList(),
);

/** @param {HTMLElement} body */
const renderFriends = body => body.replaceChildren(
    h('p', { className: 'intro' }, 'Your friends, with their DM when it\'s open. A friend ticked here is ticked under People too.'),
    listTools({
        value: friendSearch, label: 'Search friends', name: 'friends',
        onInput: value => { friendSearch = value; $('friend-list')?.replaceWith(peopleList(true)); },
        onPick: on => pickMany(rangeKeys($('friend-list')), on),
    }),
    peopleList(true),
);

/** @param {HTMLElement} body */
const renderGroups = body => body.replaceChildren(
    h('p', { className: 'intro' }, 'Group DMs, open and closed. Tick them, then choose what to do in the panel on the right: save, delete your messages, leave quietly.'),
    listTools({
        value: groupSearch, label: 'Search groups', name: 'groups',
        onInput: value => { groupSearch = value; $('group-list')?.replaceWith(groupList()); },
        onPick: on => pickMany(rangeKeys($('group-list')), on),
    }),
    groupList(),
);

const TABS = [['people', 'People'], ['friends', 'Friends'], ['groups', 'Groups']];

/** @param {string} name */
const showTab = name => {
    tab = name;
    render();
    $(`tab-${name}`)?.focus();
};

const renderTabs = () => {
    $('tabs').replaceChildren(...(view === 'home' ? TABS.map(([name, label]) => {
        const button = keyed(h('button', { type: 'button', className: 'tab', id: `tab-${name}`, tabIndex: tab === name ? 0 : -1, onclick: () => showTab(name) },
            label, h('span', { className: 'count', id: `count-${name}`, hidden: true })), `tab:${name}`);
        button.setAttribute('role', 'tab');
        button.setAttribute('aria-selected', String(tab === name));
        button.setAttribute('aria-controls', 'main-body');
        return button;
    }) : []));
};

$('tabs').addEventListener('keydown', event => {
    const at = TABS.findIndex(([name]) => name === tab);
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: TABS.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    showTab(TABS[(next + TABS.length) % TABS.length][0]);
});

const renderMain = () => {
    const body = $('main-body');
    renderTabs();

    if (view === 'home') {
        $('main-title').textContent = 'Home';
        body.setAttribute('role', 'tabpanel');
        body.setAttribute('aria-labelledby', `tab-${tab}`);
        return tab === 'groups' ? renderGroups(body) : tab === 'friends' ? renderFriends(body) : renderPeople(body);
    }

    body.removeAttribute('role');
    body.removeAttribute('aria-labelledby');
    $('main-title').textContent = guildOf(view)?.name ?? '';
    body.replaceChildren(h('div', { className: 'note' },
        h('h2', {}, 'Clean this server'),
        h('p', {}, 'Tick ', h('strong', {}, 'Whole server'), ' to clean every channel and thread, or tick single channels in the list on the left. Shift-click ticks a range.'),
        h('p', {}, 'Everything you tick is counted on the right, with what can be done to it. Only single channels can be saved, not whole servers.'),
    ));
};

// quick-select sets: what each button ticks
const quickSets = () => {
    const people = peopleOf(directory).map(person => person.key);
    const groups = directory.dms.filter(dm => dm.group).map(dm => `dm:${dm.id}`);
    const servers = directory.guilds.map(guild => `server:${guild.id}`);
    return [['people', 'All people', people], ['groups', 'All groups', groups], ['servers', 'All servers', servers], ['all', 'Everything', [...people, ...groups, ...servers]]];
};

/** @type {[string, string, string[]][]} */
let quick = [];

const renderQuick = () => {
    quick = /** @type {any} */ (quickSets());
    $('quick').replaceChildren(...quick.map(([name, label, picks]) => keyed(h('button', {
        type: 'button', className: 'quick-btn', disabled: !picks.length,
        onclick: () => { toggleAll(selection, picks); ticked(picks); },
    }, label), `quick:${name}`)));
};

// ---- the "To clean" panel: counts per kind and only the actions that apply

// why an action can't be ticked right now
const UNAVAILABLE = {
    'people.save': 'None of the ticked people has a DM to save',
    'people.messages': 'None of the ticked people has a DM',
    'people.unfriend': 'Only for friends: none is ticked',
    'people.close': 'None of the ticked people has an open DM',
    'people.notes': 'Only for friends: none is ticked',
    'groups.disbandOwned': 'Tick Leave quietly first',
    'groups.ownedMessages': 'Tick Delete my messages, Leave quietly and Delete groups I own first',
    'places.save': 'Whole servers can\'t be saved: tick single channels',
};

const PICKED_SHOWN = 50;

const renderPicked = () => {
    const picks = [...selection];
    $('picked-list').replaceChildren(
        ...picks.slice(0, PICKED_SHOWN).map(pick => h('li', {}, describe(pick))),
        picks.length > PICKED_SHOWN ? h('li', { className: 'more' }, `…and ${picks.length - PICKED_SHOWN} more`) : null);
};

const updatePanel = () => {
    const plan = panelPlan(selection, directory, choices);

    $('summary').textContent = selectionSummary(selection, groupIds) || 'Nothing ticked yet';
    $('picked').hidden = !selection.size;
    if ($('picked').open) renderPicked();
    $('nothing').hidden = selection.size > 0;

    for (const [kind, { picked, steps }] of Object.entries(plan.kinds)) {
        $(`kind-${kind}`).hidden = !picked;
        $(`n-${kind}`).textContent = `(${picked})`;

        for (const [field, step] of Object.entries(steps)) {
            const box = document.querySelector(`[data-choice="${kind}.${field}"]`);
            box.disabled = busy || !step.enabled;
            box.checked = step.on;
            box.closest('label').title = step.enabled ? '' : UNAVAILABLE[`${kind}.${field}`] ?? '';
            const count = document.querySelector(`[data-count="${kind}.${field}"]`);
            if (count) count.textContent = `(${step.count})`;
        }
    }

    $('no-server-save').hidden = !plan.counts.servers;
    $('run-hint').textContent = busy ? '' : plan.hint;
    $('preview').disabled = busy || !plan.ready;
    $('run').disabled = busy || !plan.ready;

    for (const [name, , picks] of quick) $('quick').querySelector(`[data-key="quick:${name}"]`)?.setAttribute('aria-pressed', String(picks.length > 0 && picks.every(pick => selection.has(pick))));

    for (const [name, count] of [['people', plan.counts.people], ['friends', plan.counts.friends], ['groups', plan.counts.groups]]) {
        const badge = $(`count-${name}`);
        if (!badge) continue;
        badge.textContent = String(count);
        badge.hidden = !count;
    }

    updateBadges();
};

$('picked').addEventListener('toggle', () => $('picked').open && renderPicked());

$('kinds').addEventListener('change', event => {
    const box = event.target;
    if (!(box instanceof HTMLInputElement) || !box.dataset.choice) return;

    const [kind, field] = box.dataset.choice.split('.');
    choices[kind][field] = box.checked;
    // not leaving anymore: deleting owned groups must be ticked again on purpose
    if (kind === 'groups' && field === 'leave' && !box.checked) Object.assign(choices.groups, { disbandOwned: false, ownedMessages: false });
    updatePanel();
});

const SCROLLERS = ['.rail', '#side-list', '#main-body', '#people-list', '#friend-list', '#group-list'];

// rebuilds lists (all of them, or the parts given) after the data or the view changed, keeping focus, caret and scroll where they were
/** @param {...(() => void)} parts */
const render = (...parts) => {
    const active = document.activeElement;
    const focusKey = active instanceof HTMLElement ? active.dataset.key : undefined;
    const caret = active instanceof HTMLInputElement && active.type === 'search' ? [active.selectionStart ?? 0, active.selectionEnd ?? 0] : null;
    const shown = `${view}/${tab}`;
    const scrolls = SCROLLERS.map(selector => [selector, document.querySelector(selector)?.scrollTop ?? 0]);

    for (const part of parts.length ? parts : [renderRail, renderSidebar, renderMain, renderQuick]) part();
    updatePanel();

    // the view in the address, so a reload (or a bookmark) comes back here
    const hash = view === 'home' ? `#view=${tab}` : `#server=${view}`;
    if (location.hash !== hash) history.replaceState(null, '', hash);

    // another view's lists start at the top
    if (`${view}/${tab}` === shown) {
        for (const [selector, top] of scrolls) {
            const el = document.querySelector(selector);
            if (el) el.scrollTop = top;
        }
    }

    if (!focusKey || active?.isConnected) return;

    const again = [...document.querySelectorAll('[data-key]')].find(el => el instanceof HTMLElement && el.dataset.key === focusKey);
    again?.focus({ preventScroll: true });
    if (caret && again instanceof HTMLInputElement) again.setSelectionRange(caret[0], caret[1]);
};

// ---- global search

const search = $('search');
const results = $('results');
/** @type {Found[]} */
let found = [];
let active = 0;
let shownQuery = '';

/** @param {Found} item */
const tick = item => {
    if (item.kind === 'channel' && selection.has(`server:${item.guildId}`)) return say('That channel is already covered: its whole server is ticked.');
    pickMany([item.key], !selection.has(item.key));
};

/** @param {Found} item */
const reveal = async item => {
    closeResults();
    search.value = '';

    if (item.kind === 'server' || item.kind === 'channel') {
        await openServer(item.guildId ?? item.id);
        if (item.kind === 'channel') {
            $('side-filter').value = item.name;
            render(renderSidebar);
        }
        return;
    }

    view = 'home';
    if (item.kind === 'dm') $('side-filter').value = item.name;
    if (item.kind === 'group') [tab, groupSearch] = ['groups', item.name];
    if (item.kind === 'friend') [tab, friendSearch] = ['friends', item.name];
    render();
};

const closeResults = () => {
    results.hidden = true;
    search.setAttribute('aria-expanded', 'false');
    search.removeAttribute('aria-activedescendant');
};

const renderResults = () => {
    shownQuery = search.value;
    if (!search.value.trim()) return closeResults();

    found = findAll(directory, channels, search.value);
    active = Math.min(active, Math.max(found.length - 1, 0));
    const kinds = { dm: 'People (not friends)', group: 'Groups', server: 'Servers', channel: 'Channels (loaded servers)', friend: 'Friends' };
    const items = [];

    found.forEach((item, at) => {
        if (at === 0 || found[at - 1].kind !== item.kind) items.push(h('div', { className: 'result-head', role: 'presentation' }, kinds[item.kind]));

        const on = isOn(item.key);
        const open = h('button', { type: 'button', className: 'link', tabIndex: -1, onclick: event => { event.stopPropagation(); reveal(item); } }, 'Open');
        const option = h('div', { className: 'result', id: `result-${at}`, onclick: () => { active = at; tick(item); } },
            h('span', { className: `tickmark${on ? ' on' : ''}` }),
            h('span', { className: 'text' }, h('span', { className: 'name' }, item.name), h('span', { className: 'sub' }, `${item.label}${on ? ' · ticked' : ''}`)),
            open);
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(at === active));
        option.setAttribute('aria-checked', String(on));
        items.push(option);
    });

    results.replaceChildren(...(items.length ? items : [h('p', { className: 'empty' }, 'Nothing found. Channels show up here once their server has been opened.')]));
    results.hidden = false;
    search.setAttribute('aria-expanded', 'true');

    if (found.length) {
        search.setAttribute('aria-activedescendant', `result-${active}`);
        $(`result-${active}`).scrollIntoView({ block: 'nearest' });
    } else {
        search.removeAttribute('aria-activedescendant');
    }
};

const resultsSoon = debounce(renderResults);

search.addEventListener('input', () => {
    active = 0;
    resultsSoon();
});
search.addEventListener('focus', renderResults);
search.addEventListener('blur', closeResults);
// clicks in the dropdown must not take focus from the search box
results.addEventListener('mousedown', event => event.preventDefault());

search.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
        event.preventDefault();
        search.value = '';
        return closeResults();
    }

    // keys pressed before the debounce caught up act on what was typed, not on older results
    if (search.value !== shownQuery && ['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) renderResults();
    if (!found.length || results.hidden) return;
    const moves = { ArrowDown: 1, ArrowUp: -1 };

    if (event.key in moves) {
        event.preventDefault();
        active = (active + moves[event.key] + found.length) % found.length;
        renderResults();
    } else if (event.key === 'Enter') {
        event.preventDefault();
        event.altKey ? reveal(found[active]) : tick(found[active]);
    }
});

document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && ['k', 'f'].includes(event.key.toLowerCase()) && !$('plan').open) {
        event.preventDefault();
        search.focus();
        search.select();
    }
});

// ---- navigation and loading

/** @param {string} id */
const openServer = async id => {
    view = id;
    $('side-filter').value = '';
    render();

    if (channels.has(id)) return;

    try {
        channels.set(id, await call(`/api/channels?guild=${id}`));
    } catch (err) {
        print(`Error loading channels: ${err.message}`);
        say(`Couldn't load the channels: ${err.message}`);
        return;
    }

    if (view === id) render(renderSidebar);
};

// quiet: keep the status line, e.g. the result of the job that just ended
const load = async (quiet = false) => {
    if (!quiet) say('Loading…');

    try {
        directory = await call('/api/lists');
    } catch (err) {
        say(`Couldn't load your lists: ${err.message}`);
        print(`Error loading lists: ${err.message}`);
        return false;
    }

    index();
    // a refresh keeps every tick whose item is still listed; only closed DMs, left servers and groups, and removed friends go
    // someone who is no longer a friend but still has an open DM stays ticked, by the DM
    for (const pick of [...selection]) {
        const dm = pick.startsWith('friend:') && !friendIds.has(pick.slice(7)) && directory.dms.find(d => !d.group && !d.closed && d.recipient === pick.slice(7));
        if (dm) (selection.delete(pick), selection.add(`dm:${dm.id}`));
    }
    for (const pick of vanishedKeys(selection, directory, channels)) selection.delete(pick);
    // someone ticked by their DM who has become a friend is that friend now (one person, one key)
    for (const pick of [...selection]) {
        const dm = pick.startsWith('dm:') && dmById.get(pick.slice(3));
        if (dm && dmPickKey(dm, friendIds) !== pick) (selection.delete(pick), selection.add(dmPickKey(dm, friendIds)));
    }
    if (view !== 'home' && !guildById.has(view)) view = 'home';

    if (!busy && !quiet) say(`${plural(directory.dms.length - groupIds.size, 'DM')}, ${plural(groupIds.size, 'group')}, ${plural(directory.guilds.length, 'server')}, ${plural(directory.friends.length, 'friend')}`);
    render();
    return true;
};

// #view=people, #view=friends, #view=groups or #server=ID: opens that view
const followHash = () => {
    const params = new URLSearchParams(startHash.slice(1));
    const server = params.get('server');
    if (server && guildOf(server)) return openServer(server);

    const name = { people: 'people', friends: 'friends', groups: 'groups' }[params.get('view') ?? ''];
    if (name) {
        [view, tab] = ['home', name];
        render();
    }
};

// ---- the plan: what the server will do, before anything runs

const planDialog = $('plan');
const typedInput = $('plan-typed');
/** @type {((yes: boolean) => void) | null} */
let planDone = null;
/** @type {number | null} */
let needTyped = null;

const typedOk = () => needTyped === null || typedInput.value.trim() === String(needTyped);

typedInput.addEventListener('input', () => { $('plan-go').disabled = !typedOk(); });
// Enter in the box would press the form's first button (Cancel): press the go button instead, once the number matches
typedInput.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (typedOk()) $('plan-go').click();
});

const KIND_NAMES = { person: 'person', group: 'group', server: 'server', channel: 'channel', dm: 'DM' };

/** @param {PlanAction} action */
const actionItem = ({ name, kind, steps, danger }) => h('li', { className: danger ? 'danger' : '' },
    h('span', { className: 'plan-name' }, danger ? h('span', { className: 'tag danger' }, 'For everyone') : null, name, h('span', { className: 'plan-kind' }, ` · ${KIND_NAMES[kind] ?? kind}`)),
    h('span', { className: 'plan-detail' }, steps.join(' → ')));

/**
 * @param {{ title: string, intro: string, actions?: PlanAction[], items: [string, string][], total: string, go: string, typed?: number | null }} plan
 * @returns {Promise<boolean>}
 */
const showPlan = ({ title, intro, actions = [], items, total, go, typed = null }) => new Promise(resolve => {
    const replaced = planDone;
    planDone = null;
    replaced?.(false);

    $('plan-title').textContent = title;
    $('plan-intro').textContent = intro;
    $('plan-actions').replaceChildren(...actions.map(actionItem));
    $('plan-actions').hidden = !actions.length;
    $('plan-list').replaceChildren(...items.map(([name, detail]) => h('li', {}, h('span', { className: 'plan-name' }, name), h('span', { className: 'plan-detail' }, detail))));
    $('plan-list').hidden = !items.length;
    $('plan-total').textContent = total;
    $('plan-go').textContent = go;

    needTyped = typed;
    typedInput.value = '';
    $('plan-typed-label').textContent = `Type ${typed} to confirm`;
    $('plan-typed-row').hidden = typed === null;
    $('plan-go').disabled = !typedOk();

    planDone = resolve;
    planDialog.returnValue = '';

    if (!planDialog.open) planDialog.showModal();
    /** @type {HTMLElement | null} */ (typed === null ? planDialog.querySelector('[value=no]') : typedInput)?.focus();
});

// Escape and Cancel both close it with no
planDialog.addEventListener('close', () => {
    const done = planDone;
    planDone = null;
    done?.(planDialog.returnValue === 'yes');
});

/** @param {Extract<ServerEvent, { type: 'confirm' }>} event */
const askDelete = event => {
    const names = event.names ?? [];
    const counts = event.counts ?? [];
    const known = counts.filter(count => typeof count === 'number');
    const unknown = event.unknown || known.length < names.length;
    const sum = counts.length ? known.reduce((a, b) => a + b, 0) : event.found ?? 0;
    const places = plural(event.places ?? names.length, 'place');
    const messages = unknown ? `up to ${plural(sum, 'message')} in ${places}, plus places whose count is unknown` : `up to ${plural(sum, 'message')} in ${places}`;
    const items = names.map((name, i) => /** @type {[string, string]} */ ([name, typeof counts[i] === 'number' ? `up to ${plural(counts[i], 'message')}` : 'count unknown']));
    // groups deleted for everyone come first
    const actions = [...(event.actions ?? [])].sort((a, b) => Number(Boolean(b.danger)) - Number(Boolean(a.danger)));
    const typed = typeof event.typed === 'number' ? event.typed : null;
    const changes = actions.some(action => action.steps.some(step => step !== 'save the chat'));

    // the event stream sends a waiting question again after reconnecting: keep the open dialog and what's typed in it
    if (event.id === question && planDialog.open) return;
    question = event.id;

    showPlan(event.actions ? {
        title: changes ? 'Run this plan?' : 'Save these chats?',
        intro: changes
            ? `Nothing has happened yet. Each item, in this order.${actions.some(action => action.danger) ? ' Items marked "For everyone" delete a group for all its members.' : ''} This can't be undone.`
            : 'Every message and file in each chat is saved to the chats folder. Nothing is deleted.',
        actions, items, typed,
        total: `${plural(actions.length, 'item')}${sum || names.length ? `; messages to delete in plain places: ${messages}` : ''}.`,
        go: changes ? 'Run' : 'Save',
    } : {
        title: 'Delete these messages?',
        intro: 'Your own messages in these places will be deleted, one by one. This can\'t be undone.',
        items, typed,
        total: `Total: ${messages}.`,
        go: 'Delete',
    }).then(yes => {
        // a question that ended meanwhile (Stop, job over) needs no answer
        if (question !== event.id) return;
        question = null;
        call('/api/confirm', { id: event.id, yes, ...(typed !== null && { typed: String(typedInput.value.trim()) }) }).catch(err => print(`Error: ${err.message}`));
    });
};

// ---- progress: one row per place from the engine's plan, plus friend/group steps; only changed rows are redrawn, once per frame

// a saved chat has its own row next to the same place's deletes: kind 'save', keyed 'save:' + name
/** @type {Map<string, { count: number | null, done: number, state: 'waiting' | 'working' | 'done' | 'skipped', kind?: 'save' | 'delete', name?: string }>} */
const places = new Map();
/** @type {Map<string, { who: string, states: Map<string, string> }>} id -> its name and step states */
const stepStates = new Map();
/** @type {Map<string, HTMLElement>} 'place|NAME' or 'step|ID' -> its row */
const progressRows = new Map();
const dirty = new Set();
const working = new Set(); // the places being worked on now (normally one), so finishing one needn't scan them all
let nothingToDo = false;
let frame = 0;
const nothingNote = empty('Nothing to clean: no messages of yours were found there.');

const STEP_NAMES = { save: 'Save chat', notes: 'Log note', messages: 'Delete messages', unfriend: 'Unfriend', close: 'Close DM', disband: 'Remove everyone', leave: 'Leave quietly' };
const STATE_NAMES = { start: 'working', done: 'done', skipped: 'skipped' };

/** @param {string} id */
const mark = id => {
    dirty.add(id);
    frame ||= requestAnimationFrame(flush);
};

/** @param {string} name @param {NonNullable<ReturnType<typeof places.get>>} place */
const setPlace = (name, place) => {
    places.set(name, place);
    place.state === 'working' ? working.add(name) : working.delete(name);
    mark(`place|${name}`);
};

/** @param {'waiting' | 'working'} from @param {'done' | 'skipped'} to */
const settle = (from, to) => {
    for (const name of from === 'working' ? [...working] : [...places.keys()]) {
        const place = places.get(name);
        // a save only ever finishes by saying so (saved: true); one still working when the job moves on failed
        if (place?.state === from) setPlace(name, { ...place, state: place.kind === 'save' && to === 'done' ? 'skipped' : to });
    }
};

const resetProgress = () => {
    places.clear();
    stepStates.clear();
    progressRows.clear();
    dirty.clear();
    working.clear();
    cancelAnimationFrame(frame);
    frame = 0;
    nothingToDo = false;
    $('progress').replaceChildren();
    $('sweep').hidden = true;
};

/** @param {Progress} event */
const onProgress = event => {
    const place = event.name && (places.get(event.name) ?? { count: null, done: 0, state: 'waiting' });

    if (event.type === 'plan') {
        for (const { name, count } of event.places) if (!places.has(name)) setPlace(name, { count, done: 0, state: 'waiting' });
        nothingToDo = !places.size;
        mark('nothing');
    } else if (event.type === 'place' || event.type === 'deleted') {
        // one place at a time: whichever was working before is done (a replay may skip straight to 'deleted')
        settle('working', 'done');
        // a place comes again on a repeat sweep: keep what it already shows
        setPlace(event.name, { ...place, count: event.count ?? place.count, done: event.done ?? place.done, state: 'working' });
    } else if (event.type === 'scraped') {
        settle('working', 'done');
        setPlace(`save:${event.name}`, { kind: 'save', name: event.name, count: null, done: event.done, state: event.saved ? 'done' : 'working' });
    } else if (event.type === 'sweep') {
        settle('working', 'done');
        $('sweep').textContent = `Repeat sweep ${event.pass} of ${event.total}: checking again for messages Discord's search missed.`;
        $('sweep').hidden = false;
    } else if (event.type === 'step') {
        const id = event.id ?? event.who;
        if (!stepStates.has(id)) stepStates.set(id, { who: event.who, states: new Map() });
        stepStates.get(id)?.states.set(event.step, STATE_NAMES[event.state] ?? event.state);
        mark(`step|${id}`);
    } else if (event.type === 'finished') {
        settle('working', 'done');
        settle('waiting', 'done');
    } else if (event.type === 'cancelled') {
        settle('working', 'skipped');
        settle('waiting', 'skipped');
    }
};

/** @param {string} name */
const paintPlace = name => {
    const place = places.get(name);
    if (!place) return;
    let el = progressRows.get(`place|${name}`);

    if (!el) {
        const bar = h('progress');
        bar.setAttribute('aria-label', place.name ?? name);
        el = h('div', { className: 'prow' }, h('span', { className: 'pname' }, place.name ?? name), bar, h('span', { className: 'pstate' }));
        progressRows.set(`place|${name}`, el);
        $('progress').append(el);
    }

    const { count, done, state, kind } = place;
    const bar = el.querySelector('progress');
    el.className = `prow ${state}`;
    bar.max = Math.max(count ?? 0, done, 1);
    // no known count while working: an indeterminate bar
    if (state === 'working' && count === null) bar.removeAttribute('value');
    else bar.value = state === 'done' ? bar.max : done;

    const amount = count !== null && done <= count ? `${done} / ${count}` : `${done} deleted`;
    el.querySelector('.pstate').textContent = kind === 'save'
        ? { waiting: 'Waiting', working: `${plural(done, 'message')} saved`, done: `Saved · ${plural(done, 'message')}`, skipped: 'Not saved' }[state]
        : { waiting: count === null ? 'Waiting' : `Waiting · up to ${count}`, working: amount, done: dryRun ? 'Checked' : `Done · ${done} deleted`, skipped: done ? `Skipped · ${done} deleted` : 'Skipped' }[state];
};

/** @param {string} id */
const paintSteps = id => {
    const entry = stepStates.get(id);
    if (!entry) return;
    let el = progressRows.get(`step|${id}`);

    if (!el) {
        el = h('div', { className: 'prow steps-row' }, h('span', { className: 'pname' }, entry.who), h('span', { className: 'pills' }));
        progressRows.set(`step|${id}`, el);
        // step rows stay above the place rows
        $('progress').insertBefore(el, $('progress').querySelector('.prow:not(.steps-row)'));
    }

    el.querySelector('.pills').replaceChildren(...[...entry.states].map(([step, state]) => h('span', { className: `pill-step ${state}` }, `${STEP_NAMES[step] ?? step}: ${state}`)));
};

function flush() {
    frame = 0;

    for (const id of dirty) {
        const at = id.indexOf('|');
        if (id.startsWith('place|')) paintPlace(id.slice(at + 1));
        else if (id.startsWith('step|')) paintSteps(id.slice(at + 1));
    }

    dirty.clear();
    if (nothingToDo && !progressRows.size) $('progress').append(nothingNote);
    else nothingNote.remove();
}

/** @param {string} line */
const showResult = line => {
    $('result-line').textContent = line;
    $('run-result').hidden = !line;
};

// ---- buttons

$('home').addEventListener('click', () => {
    view = 'home';
    $('side-filter').value = '';
    render();
});

$('side-filter').addEventListener('input', debounce(() => render(renderSidebar)));

// All/None act on the rows the filter shows; "Whole server" has its own tick
$('side-all').addEventListener('click', () => pickMany(rangeKeys($('side-list')), true));
$('side-none').addEventListener('click', () => pickMany(rangeKeys($('side-list')), false));
$('unselect').addEventListener('click', () => pickMany([...selection], false));
$('result-clear').addEventListener('click', () => pickMany([...selection], false));
$('preview').addEventListener('click', () => startJob('preview', '/api/run', runBody(selection, directory, choices, true)));
$('run').addEventListener('click', () => startJob('run', '/api/run', runBody(selection, directory, choices, false)));
$('notes').addEventListener('click', () => startJob('notes', '/api/notes', {}));
// not a job: it works while one runs
const openChats = () => call('/api/open-chats', {}).catch(err => print(`Error: ${err.message}`));
$('open-chats').addEventListener('click', openChats);
$('result-chats').addEventListener('click', openChats);
$('reload').addEventListener('click', () => load());
$('package').addEventListener('click', () => $('package-file').click());

$('package-file').addEventListener('change', async () => {
    const file = $('package-file').files[0];
    $('package-file').value = '';
    if (!file) return;

    say('Reading data package…');

    try {
        const dms = await parsePackage(file);
        const { total, closed } = await call('/api/package', { dms });
        print(`Data package: ${total} DMs and group DMs found, ${closed} of them closed. Closed ones are listed under Closed, in People and in Groups.`);
        await load();
        say(`Data package loaded: ${closed} closed DMs and groups added.`);
    } catch (err) {
        say(`Error reading data package: ${err.message}`);
        print(`Error reading data package: ${err.message}`);
    }
});

$('stop').addEventListener('click', () => call('/api/stop', {}).catch(err => print(`Error: ${err.message}`)));
$('pause').addEventListener('click', () => call('/api/pause', { paused: $('pause').getAttribute('aria-pressed') !== 'true' }).catch(err => print(`Error: ${err.message}`)));
$('clear').addEventListener('click', () => (pendingLines = [], output.replaceChildren()));

// ---- live events from the cleaner

const events = new EventSource(`/api/events?key=${encodeURIComponent(key)}`);

events.onopen = () => {
    if ($('status').textContent.startsWith('Lost connection')) say('');
};

events.onerror = () => {
    say('Lost connection to the cleaner. Is its window still open?');
};

events.onmessage = ({ data }) => {
    /** @type {ServerEvent} */
    const event = JSON.parse(data);

    // on (re)connect: the lines missed while away; a restarted server counts from 1 again
    if (event.type === 'logs') {
        const last = event.lines.at(-1)?.n ?? 0;
        if (last < seenLog) (seenLog = 0, print('──── the cleaner restarted ────'));
        const missed = event.lines.filter(entry => entry.n > seenLog);
        if (seenLog && missed.length && missed[0].n > seenLog + 1) print('(some lines were missed while the page was away)');
        for (const entry of missed) print(entry.line);
        seenLog = Math.max(seenLog, last);
    }

    if (event.type === 'log') {
        seenLog = event.n;
        print(event.line);
        // the job's last line is its result
        if (busy) lastLine = event.line;
        if (/^(Would delete|Deleted|Cancelled|Done|Nothing to delete|Notes saved|Saved|Stopped|Error)/.test(event.line)) say(event.line);
    }

    if (event.type === 'progress') onProgress(event.event);

    if (event.type === 'paused') {
        setPaused(event.paused);
        say(event.paused ? 'Paused. Press Resume to carry on.' : 'Working…');
    }

    if (event.type === 'busy') {
        // a new job (or a reload during one, which replays its progress next) starts with an empty panel
        if (event.busy) {
            resetProgress();
            if (!$('status').textContent.startsWith('Lost')) say('Working…');
        }

        setBusy(event.busy);

        if (!event.busy) {
            // stopped or failed: whatever hadn't finished won't
            settle('working', 'skipped');
            settle('waiting', 'skipped');

            if (question) {
                question = null;
                planDialog.close();
            }

            if (lastJob === 'run' || lastJob === 'preview') showResult(lastLine);
            // friends removed, groups left or DMs closed: refresh what's shown (ticks on what's still there stay)
            if (lastJob === 'run') load(true);
            lastJob = '';
        }
    }

    if (event.type === 'confirm') askDelete(event);
};

render();
// ---- keeping the lists fresh: a server you left or a DM you closed in Discord disappears without Reload

const REFRESH_MS = 30_000;
const MIN_GAP_MS = 5_000;
let lastRefresh = Date.now();
let refreshing = false;

// never while a job runs (it needs the request budget), while typing, in a dialog, or for a hidden tab
const refresh = async () => {
    const typing = document.activeElement?.matches?.('input:not([type=checkbox])');
    const dialogOpen = [...document.querySelectorAll('dialog')].some(dialog => dialog.open);
    if (busy || refreshing || typing || dialogOpen || document.hidden || Date.now() - lastRefresh < MIN_GAP_MS) return;

    refreshing = true;
    lastRefresh = Date.now();

    try {
        await load(true);
    } finally {
        refreshing = false;
    }
};

// ±15% so the checks don't hit Discord on an exact beat
const scheduleRefresh = () => setTimeout(async () => {
    await refresh();
    scheduleRefresh();
}, REFRESH_MS * (0.85 + Math.random() * 0.3));

// coming back to the tab or window (e.g. after leaving a server in Discord) checks right away
document.addEventListener('visibilitychange', () => document.hidden || refresh());
window.addEventListener('focus', refresh);

load().then(ok => ok && followHash());
scheduleRefresh();
