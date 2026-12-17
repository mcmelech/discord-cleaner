// A small fake of the Discord API for the tests: no network, no real waiting.

const { resetLimits } = require('../../src/backend/api');

const reply = (status, body, headers = {}) => ({ status, ok: status < 300, headers: new Headers(headers), json: async () => body, text: async () => JSON.stringify(body) });
const sf = (kind, n) => String(BigInt(kind) * 10n ** 17n + BigInt(n)); // 18-digit snowflake ids

const ME = sf(1, 1);
const OTHER = sf(1, 2);
const DM = sf(2, 1);
const GROUP = sf(2, 2);
const GUILD = sf(3, 1);
const GENERAL = sf(2, 3);
const MEMES = sf(2, 4);
const BOB = sf(1, 5);
const CAROL = sf(1, 6);
const ALICE = sf(1, 3);
const STRANGER = sf(1, 4);

const channels = [
    { id: DM, type: 1, recipients: [{ id: ALICE, username: 'alice' }], last_message_id: sf(9, 5) },
    { id: GROUP, type: 3, name: null, owner_id: OTHER, recipients: [{ id: BOB, username: 'bob' }, { id: CAROL, username: 'carol' }], last_message_id: sf(9, 8) },
];
const guildChannels = [
    { id: GENERAL, type: 0, guild_id: GUILD, name: 'general' },
    { id: MEMES, type: 0, guild_id: GUILD, name: 'memes' },
];
const guilds = [{ id: GUILD, name: 'Server' }];
const relationships = [
    { id: ALICE, type: 1, user: { id: ALICE, username: 'alice', global_name: 'Alice' } },
    { id: OTHER, type: 2, user: { id: OTHER, username: 'blocked' } },
];
const notes = { [ALICE]: 'met at\nthe con', [STRANGER]: 'owes me 5', [OTHER]: '' };

let next = 0;
const msg = (channel, { author = ME, type = 0, guild, attachments } = {}) => ({
    id: sf(9, ++next), channel_id: channel, guild_id: guild, author: { id: author }, type, content: `m${next}`, timestamp: 't', ...(attachments && { attachments }),
});
const file = (n, filename) => ({ id: sf(5, n), filename, url: `https://cdn.discordapp.com/attachments/${DM}/${sf(5, n)}/${filename}?ex=1` });

// DM: 3 mine + 2 alice, one file each; group: 2 mine + 1 undeletable system message; server: 30 mine over 2 channels (> one 25-hit search page) + 5 other
const world = () => {
    next = 0;
    return [
        msg(DM, { attachments: [file(1, 'cat.png')] }),
        ...Array.from({ length: 2 }, () => msg(DM)),
        msg(DM, { author: OTHER, attachments: [file(2, 'notes.txt')] }),
        msg(DM, { author: OTHER }),
        ...Array.from({ length: 2 }, () => msg(GROUP)),
        msg(GROUP, { type: 6 }),
        ...Array.from({ length: 30 }, (_, i) => msg(i % 2 ? GENERAL : MEMES, { guild: GUILD })),
        ...Array.from({ length: 5 }, () => msg(GENERAL, { guild: GUILD, author: OTHER })),
    ];
};

const mineIn = (messages, ...places) => messages
    .filter(m => m.author.id === ME && m.type === 0 && (places.includes(m.channel_id) || places.includes(m.guild_id)))
    .map(m => m.id).sort();

const desc = (a, b) => (BigInt(b.id) > BigInt(a.id) ? 1 : -1);
const deletesSoFar = calls => calls.filter(call => call.startsWith('DELETE')).length;

// a clock that never really waits, but still stops on abort like the real one
const fakeSleep = async (ms, signal) => signal?.throwIfAborted();

// a small fake of the Discord API; `fail(method, route, calls)` can return a response to inject errors
// files on Discord's CDN answer with their own path as bytes; `downloads` records each request and whether it carried a token
// `owner`: who owns the group DM (someone else unless a test says it's you)
const fakeDiscord = ({ messages = world(), user = ME, owner = OTHER, fail = () => null } = {}) => {
    const calls = [];
    const deleted = [];
    const downloads = [];

    // rate-limit state from the previous test must not slow this one down
    resetLimits();

    global.fetch = async (url, { method = 'GET', body, headers = {} } = {}) => {
        const { host, pathname, searchParams } = new URL(url);

        if (host !== 'discord.com') {
            downloads.push({ url, auth: 'Authorization' in headers });
            // a real fetch's Response knows where it ended up
            return fail(method, pathname, calls) ?? Object.defineProperty(new Response(`bytes of ${pathname}`), 'url', { value: url });
        }

        const route = pathname.replace('/api/v10', '');
        calls.push(`${method} ${route}${searchParams.size ? `?${searchParams}` : ''}`);

        const failure = fail(method, route, calls);
        if (failure) return failure;

        const live = messages.filter(m => !deleted.includes(m.id));
        let match;

        if (route === '/users/@me') return reply(200, { id: user });
        if (route === '/users/@me/relationships') return reply(200, relationships);
        if (route === '/users/@me/notes') return reply(200, notes);
        if (route === `/users/${STRANGER}`) return reply(200, { id: STRANGER, username: 'stranger', global_name: null });
        if (route === '/users/@me/channels' && method === 'POST') return JSON.parse(body).recipient_id === ALICE ? reply(200, { id: DM, type: 1 }) : reply(400, {});
        if (route.startsWith('/users/@me/relationships/') && method === 'DELETE') return reply(204);
        if (/^\/channels\/\d+$/.test(route) && method === 'DELETE') return reply(200, {});
        if (route === '/users/@me/channels') return reply(200, channels.map(c => (c.id === GROUP ? { ...c, owner_id: owner } : c)));
        if (route === '/users/@me/guilds') return reply(200, guilds);

        if ((match = route.match(/^\/(guilds|channels)\/(\d+)\/messages\/search$/))) {
            const [, kind, id] = match;
            const maxId = searchParams.get('max_id');
            const channelId = searchParams.get('channel_id');

            const hits = live
                .filter(m => (kind === 'guilds' ? m.guild_id === id : m.channel_id === id))
                .filter(m => m.author.id === searchParams.get('author_id') && (!channelId || m.channel_id === channelId))
                .filter(m => !maxId || BigInt(m.id) <= BigInt(maxId)) // inclusive, the worst case for paging
                .sort(desc);

            return reply(200, { total_results: hits.length, messages: hits.slice(0, 25).map(m => [{ ...m, hit: true }]) });
        }

        if (/^\/channels\/\d+\/recipients\/\d+$/.test(route) && method === 'DELETE') return reply(204);

        if ((match = route.match(/^\/channels\/(\d+)\/messages\/(\d+)$/)) && method === 'DELETE') {
            deleted.push(match[2]);
            return reply(204);
        }

        if ((match = route.match(/^\/channels\/(\d+)\/messages$/))) {
            const before = searchParams.get('before');
            const after = searchParams.get('after');
            const page = live.filter(m => m.channel_id === match[1] && (!before || BigInt(m.id) < BigInt(before)) && (!after || BigInt(m.id) > BigInt(after))).sort(desc);
            // like Discord: `after` gives the oldest messages after it, still newest first
            return reply(200, after ? page.slice(-100) : page.slice(0, 100));
        }

        if (route === `/guilds/${GUILD}/channels`) {
            return reply(200, [
                { id: sf(4, 1), type: 4, name: 'Voice', position: 1 },
                { id: sf(4, 2), type: 4, name: 'Text', position: 0 },
                { id: sf(2, 10), type: 2, name: 'lounge', position: 0, parent_id: sf(4, 1) },
                { id: sf(2, 11), type: 0, name: 'rules', position: 0 },
                { id: sf(2, 12), type: 0, name: 'memes', position: 1, parent_id: sf(4, 2) },
                { id: sf(2, 13), type: 0, name: 'general', position: 0, parent_id: sf(4, 2) },
                { id: sf(2, 14), type: 2, name: 'talk', position: 2, parent_id: sf(4, 2) },
            ]);
        }

        if ((match = route.match(/^\/guilds\/(\d+)$/))) {
            const guild = guilds.find(g => g.id === match[1]);
            return guild ? reply(200, guild) : reply(404, {});
        }

        if ((match = route.match(/^\/channels\/(\d+)$/))) {
            const channel = [...channels, ...guildChannels].find(c => c.id === match[1]);
            return channel ? reply(200, channel.id === GROUP ? { ...channel, owner_id: owner } : channel) : reply(404, {});
        }

        throw new Error(`unmocked ${method} ${route}`);
    };

    return { calls, deleted, messages, downloads };
};

module.exports = { fakeDiscord, fakeSleep, reply, sf, world, mineIn, deletesSoFar, ME, OTHER, DM, GROUP, GUILD, GENERAL, MEMES, ALICE, STRANGER, BOB, CAROL };
