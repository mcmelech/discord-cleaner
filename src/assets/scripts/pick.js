// @ts-check
// Pure helpers for picking things in the page: range ticks, quick-select sets, the one selection ("to clean") and global search.
// A classic script (its names become page globals, so they must not clash with ui.client.js) that Node tests can also require.

/**
 * @typedef {{ id: string, group: boolean, name: string, closed?: boolean, owned?: boolean, recipient?: string }} PickDm
 * @typedef {{ id: string, name: string, username: string }} PickFriend
 * @typedef {{ dms: PickDm[], guilds: { id: string, name: string }[], friends: PickFriend[] }} PickDirectory
 * @typedef {{ people: Record<string, boolean>, groups: Record<string, boolean>, places: Record<string, boolean> }} RunChoices
 */

// each kind's steps for POST /api/run, in the order the server reads them
const RUN_FIELDS = {
    people: ['save', 'notes', 'messages', 'unfriend', 'close'],
    groups: ['save', 'messages', 'leave', 'ownedMessages', 'disbandOwned'],
    places: ['save', 'messages'],
};

/**
 * The keys from `anchor` to `key` (inclusive, either direction) in list order; just `key` when the anchor isn't in this list.
 * @param {string[]} keys @param {string | null} anchor @param {string} key
 */
const pickRange = (keys, anchor, key) => {
    const from = anchor === null ? -1 : keys.indexOf(anchor);
    const to = keys.indexOf(key);
    if (from < 0 || to < 0) return [key];
    return keys.slice(Math.min(from, to), Math.max(from, to) + 1);
};

/**
 * Quick-select toggle: ticks every key, or unticks them all if they all are ticked already. Returns whether they're now ticked.
 * @param {Set<string>} set @param {string[]} keys
 */
const toggleAll = (set, keys) => {
    const on = !keys.every(key => set.has(key));
    for (const key of keys) on ? set.add(key) : set.delete(key);
    return on;
};

/** @param {PickDirectory} directory */
const friendIdsOf = directory => new Set(directory.friends.map(friend => friend.id));

/**
 * The key a DM is ticked under: an open 1:1 DM with a friend is that friend, so one person is one item (the server merges them the same way).
 * @param {PickDm} dm @param {Set<string>} friendIds
 */
const dmPickKey = (dm, friendIds) => (!dm.group && !dm.closed && dm.recipient && friendIds.has(dm.recipient) ? `friend:${dm.recipient}` : `dm:${dm.id}`);

/**
 * People: each friend with their open DM (if any), then every 1:1 DM that isn't a friend's (other people, closed package DMs).
 * @param {PickDirectory} directory
 * @returns {{ key: string, name: string, friend: PickFriend | null, dm: PickDm | null }[]}
 */
const peopleOf = directory => {
    const friendIds = friendIdsOf(directory);
    /** @type {Map<string, PickDm>} */
    const dmOf = new Map();
    for (const dm of directory.dms) if (dm.recipient && dmPickKey(dm, friendIds) === `friend:${dm.recipient}` && !dmOf.has(dm.recipient)) dmOf.set(dm.recipient, dm);

    return [
        ...directory.friends.map(friend => ({ key: `friend:${friend.id}`, name: friend.name, friend, dm: dmOf.get(friend.id) ?? null })),
        ...directory.dms.filter(dm => !dm.group && dmPickKey(dm, friendIds) === `dm:${dm.id}`).map(dm => ({ key: `dm:${dm.id}`, name: dm.name, friend: null, dm })),
    ];
};

/**
 * How many of each thing the selection holds, sorted by what the lists say it is (like the server does).
 * Channels under a ticked whole server are covered by it, so they don't count.
 * @param {Iterable<string>} keys @param {PickDirectory} directory
 */
const countPicked = (keys, directory) => {
    const friendIds = friendIdsOf(directory);
    const dms = new Map(directory.dms.map(dm => [dm.id, dm]));
    const withDm = new Set(peopleOf(directory).filter(person => person.friend && person.dm).map(person => person.friend?.id));
    const friends = new Set();
    let dmOnly = 0, openDms = 0, groups = 0, owned = 0;
    const servers = new Set();
    const channels = [];

    for (const key of keys) {
        const [kind, id, channelId] = key.split(':');
        const dm = kind === 'dm' ? dms.get(id) : undefined;
        if (kind === 'friend') friends.add(id);
        else if (dm?.group) (groups++, dm.owned && owned++);
        else if (dm) dmPickKey(dm, friendIds).startsWith('friend:') ? friends.add(dm.recipient) : (dmOnly++, !dm.closed && openDms++);
        else if (kind === 'server') servers.add(id);
        else if (kind === 'channel') channels.push([id, channelId]);
    }

    const friendDms = [...friends].filter(id => withDm.has(id)).length;
    const channelCount = channels.filter(([guildId]) => !servers.has(guildId)).length;
    return { people: friends.size + dmOnly, friends: friends.size, friendDms, dmOnly, openDms, groups, owned, servers: servers.size, channels: channelCount };
};

/**
 * What the "To clean" panel offers: per picked kind, each step's count, whether it can be ticked, and whether it's on.
 * A step that applies to nothing picked (or whose prerequisite is off) is never on, so the run body only carries steps that can happen.
 * @param {Iterable<string>} keys @param {PickDirectory} directory @param {RunChoices} choices
 */
const panelPlan = (keys, directory, choices) => {
    const c = countPicked(keys, directory);
    const g = choices.groups;
    // the server opens a DM for a friend who has none, so every friend counts; anyone else's DM can only be closed while it's open
    const chats = c.friends + c.dmOnly;
    // groups you own are only left when they're deleted for everyone
    const leaving = c.groups - (g.leave && g.disbandOwned ? 0 : c.owned);
    /** @type {Record<string, Record<string, [number, boolean]>>} [count, can be ticked] */
    const offer = {
        people: { save: [chats, chats > 0], notes: [c.friends, c.friends > 0], messages: [chats, chats > 0], unfriend: [c.friends, c.friends > 0], close: [c.friends + c.openDms, c.friends + c.openDms > 0] },
        groups: {
            save: [c.groups, true], messages: [c.groups, true], leave: [leaving, true],
            // deleting a group for everyone is its own explicit step, and only means anything when leaving
            disbandOwned: [c.owned, g.leave],
            ownedMessages: [c.owned, g.leave && g.disbandOwned && g.messages],
        },
        places: { save: [c.channels, c.channels > 0], messages: [c.servers + c.channels, true] },
    };
    const picked = { people: c.people, groups: c.groups, places: c.servers + c.channels };

    const kinds = Object.fromEntries(Object.entries(RUN_FIELDS).map(([kind, fields]) => {
        const steps = Object.fromEntries(fields.map(field => {
            const [count, enabled] = offer[kind][field];
            return [field, { count, enabled, on: enabled && choices[kind][field] === true }];
        }));
        return [kind, { picked: picked[kind], steps, ready: Object.values(steps).some(step => step.on) }];
    }));

    const waiting = Object.entries(kinds).find(([, kind]) => kind.picked && !kind.ready);
    const hints = {
        people: c.friends ? 'Tick at least one action for the people.'
            : c.openDms ? 'Tick Save chat, Delete my messages or Close DM: only those apply to people who aren\'t friends.'
            : 'Tick Save chat or Delete my messages: only those apply to closed DMs with people who aren\'t friends.',
        groups: 'Tick at least one action for the groups.',
        places: c.channels ? 'Tick at least one action for the servers and channels.' : 'Tick Delete my messages: a whole server can\'t be saved, only single channels.',
    };
    const any = Object.values(picked).some(Boolean);
    return { counts: c, kinds, ready: any && !waiting, hint: !any ? 'Tick something to clean first.' : waiting ? hints[waiting[0]] : '' };
};

/**
 * The body for POST /api/run: the selection as it is, plus steps (all real booleans) for each picked kind only.
 * @param {Iterable<string>} keys @param {PickDirectory} directory @param {RunChoices} choices @param {boolean} dryRun
 */
const runBody = (keys, directory, choices, dryRun) => {
    const items = [...keys];
    const { kinds } = panelPlan(items, directory, choices);
    const steps = Object.fromEntries(Object.entries(kinds).filter(([, kind]) => kind.picked)
        .map(([name, kind]) => [name, Object.fromEntries(Object.entries(kind.steps).map(([field, step]) => [field, step.on]))]));
    return { items, steps, dryRun };
};

/**
 * The ticks whose item is gone from fresh lists (closed DMs, left servers and groups, removed friends); everything else stays ticked.
 * @param {Iterable<string>} keys @param {PickDirectory} directory @param {Map<string, { id: string }[]>} channels loaded channels by server id
 */
const vanishedKeys = (keys, directory, channels) => {
    const dms = new Set(directory.dms.map(dm => dm.id));
    const guilds = new Set(directory.guilds.map(guild => guild.id));
    const friends = friendIdsOf(directory);

    return [...keys].filter(key => {
        const [kind, id, channelId] = key.split(':');
        if (kind === 'dm') return !dms.has(id);
        if (kind === 'friend') return !friends.has(id);
        if (kind === 'server') return !guilds.has(id);
        // a server whose channels weren't loaded again keeps its channel ticks
        if (kind === 'channel') return !guilds.has(id) || Boolean(channels.get(id) && !channels.get(id)?.some(channel => channel.id === channelId));
        return true;
    });
};

/**
 * "3 people · 2 groups · 1 server · 4 channels" for the selection keys ('friend:ID' and 1:1 'dm:ID' are people).
 * @param {Iterable<string>} keys @param {Set<string>} groupIds ids of the DMs that are groups
 */
const selectionSummary = (keys, groupIds) => {
    const count = { person: 0, group: 0, server: 0, channel: 0 };

    for (const key of keys) {
        const [kind, id] = key.split(':');
        if (kind === 'dm') groupIds.has(id) ? count.group++ : count.person++;
        else if (kind === 'friend') count.person++;
        else if (kind in count) count[kind]++;
    }

    /** @param {number} n @param {string} one @param {string} many */
    const part = (n, one, many) => n && `${n} ${n === 1 ? one : many}`;
    return [part(count.person, 'person', 'people'), part(count.group, 'group', 'groups'), part(count.server, 'server', 'servers'), part(count.channel, 'channel', 'channels')].filter(Boolean).join(' · ');
};

/**
 * @typedef {{ kind: 'dm' | 'group' | 'server' | 'channel' | 'friend', id: string, key: string, guildId?: string, name: string, label: string }} Found
 */

/**
 * Everything whose name contains `query` (case-insensitive), grouped in this order: DMs, groups, servers, channels, friends; at most `limit` per kind.
 * A friend's open DM is found as that friend (by either name), never twice. `key` is what ticking it puts in the selection.
 * @param {PickDirectory} directory
 * @param {Map<string, { id: string, name: string }[]>} channels loaded channels by server id
 * @param {string} query
 * @returns {Found[]}
 */
const findAll = (directory, channels, query, limit = 8) => {
    const q = query.trim().toLowerCase();
    if (!q) return [];

    /** @param {string} text */
    const hit = text => text.toLowerCase().includes(q);
    const guildName = id => directory.guilds.find(guild => guild.id === id)?.name ?? id;
    const people = peopleOf(directory);

    /** @type {Found[][]} */
    const kinds = [
        people.filter(person => !person.friend && hit(person.name)).map(({ dm, key, name }) => ({ kind: 'dm', id: dm?.id ?? '', key, name, label: dm?.closed ? 'DM · closed' : 'DM' })),
        directory.dms.filter(dm => dm.group && hit(dm.name)).map(dm => ({ kind: 'group', id: dm.id, key: `dm:${dm.id}`, name: dm.name, label: 'Group' })),
        directory.guilds.filter(guild => hit(guild.name)).map(guild => ({ kind: 'server', id: guild.id, key: `server:${guild.id}`, name: guild.name, label: 'Server' })),
        [...channels].flatMap(([guildId, list]) => list.filter(channel => hit(channel.name))
            .map(channel => ({ kind: 'channel', id: channel.id, key: `channel:${guildId}:${channel.id}`, guildId, name: channel.name, label: `#channel · ${guildName(guildId)}` }))),
        people.filter(person => person.friend && hit(`${person.friend.name} ${person.friend.username} ${person.dm?.name ?? ''}`))
            .map(({ friend, key, name, dm }) => ({ kind: 'friend', id: friend?.id ?? '', key, name, label: dm ? 'Friend · DM' : 'Friend' })),
    ];

    return kinds.flatMap(found => found.slice(0, limit));
};

if (typeof module !== 'undefined') module.exports = { RUN_FIELDS, pickRange, toggleAll, dmPickKey, peopleOf, countPicked, panelPlan, runBody, vanishedKeys, selectionSummary, findAll };
