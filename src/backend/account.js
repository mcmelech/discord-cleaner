// @ts-check
// What's in the account: DMs, servers, channels, friends and notes.

const fs = require('node:fs');
const { api, noAccess, say, SNOWFLAKE } = require('./api');

/**
 * A place to clean: a server (optionally one channel in it), or a DM / group DM / channel by id.
 * @typedef {{ name: string, guildId?: string, channelId?: string, full?: boolean }} Target
 */

/**
 * @typedef {{ id: string, group: boolean, name: string, target: string, icon: string | null, last?: string, owned?: boolean, members?: number, recipient?: string }} DirectoryDm
 * @typedef {{ id: string, name: string, icon: string | null }} DirectoryGuild
 * @typedef {{ id: string, name: string, username: string, icon: string | null }} DirectoryFriend
 * @typedef {{ dms: DirectoryDm[], guilds: DirectoryGuild[], friends: DirectoryFriend[] }} Directory
 * @typedef {{ id: string, name: string, voice: boolean, category: string }} ChannelEntry
 */

/** @typedef {(path: string) => Promise<any>} Get */

const CDN = 'https://cdn.discordapp.com';
const TEXT_CHANNELS = new Set([0, 2, 5, 13]); // text, voice (has a chat), announcement, stage
const VOICE_CHANNELS = new Set([2, 13]);

/** @param {any} channel @returns {string} */
const channelName = channel =>
    channel.type === 1 ? `DM ${channel.recipients?.[0]?.username ?? channel.id}`
    : channel.type === 3 ? `group ${channel.name || channel.recipients?.map(/** @param {any} user */ user => user.username).join(', ') || channel.id}`
    : `#${channel.name ?? channel.id}`;

// open DMs and group DMs, then servers; a data-package source would add closed DMs here
/** @param {Get} get @returns {Promise<Target[]>} */
const listTargets = async get => {
    /** @type {any[]} */
    const channels = await get('/users/@me/channels');
    /** @type {any[]} */
    const guilds = await get('/users/@me/guilds?limit=200');

    return [
        ...channels.filter(channel => channel.type === 1 || channel.type === 3).map(channel => ({ channelId: channel.id, name: channelName(channel) })),
        ...guilds.map(guild => ({ guildId: guild.id, name: guild.name })),
    ];
};

/** @param {Get} get @param {string} id @param {boolean} full @returns {Promise<Target>} */
const resolveTarget = async (get, id, full) => {
    // server first: in old servers, #general has the same id as the server itself
    const guild = full ? null : await get(`/guilds/${id}`).catch(err => noAccess(err) ? null : Promise.reject(err));
    if (guild) return { guildId: id, name: guild.name };

    const channel = await get(`/channels/${id}`);
    if (full) return { channelId: id, name: channelName(channel), full: true };

    return channel.guild_id
        ? { guildId: channel.guild_id, channelId: id, name: channelName(channel) }
        : { channelId: id, name: channelName(channel) };
};

/** @param {string} kind @param {string | undefined} id @param {string | null | undefined} hash */
const image = (kind, id, hash) => (hash && id ? `${CDN}/${kind}/${id}/${hash}.png?size=64` : null);
/** @param {any} user @returns {string} */
const userName = user => user?.global_name || user?.username || '';
/** @param {{ last?: string }} a @param {{ last?: string }} b */
const newestFirst = (a, b) => {
    const [x, y] = [BigInt(a.last ?? 0), BigInt(b.last ?? 0)];
    return x === y ? 0 : y > x ? 1 : -1;
};

// what the UI shows: DMs (newest first, like Discord), servers and friends, with their pictures
/** @param {string} token @returns {Promise<Directory>} */
const listDirectory = async token => {
    /** @type {any[][]} */
    const [channels, guilds, relationships, [me]] = await Promise.all([
        api(token, '/users/@me/channels'),
        api(token, '/users/@me/guilds?limit=200'),
        api(token, '/users/@me/relationships'),
        api(token, '/users/@me').then(user => [user]),
    ]);

    const dms = channels.filter(channel => channel.type === 1 || channel.type === 3).map(channel => {
        const other = channel.recipients?.[0];

        return {
            id: channel.id,
            group: channel.type === 3,
            name: channel.type === 3 ? channel.name || channel.recipients?.map(userName).join(', ') || 'Group' : userName(other) || channel.id,
            target: channelName(channel),
            icon: channel.type === 3 ? image('channel-icons', channel.id, channel.icon) : image('avatars', other?.id, other?.avatar),
            last: channel.last_message_id,
            // the other person, so a friend can be matched to the DM that's already open
            ...(channel.type === 1 && other?.id && { recipient: other.id }),
            // only a group's owner can remove its members
            ...(channel.type === 3 && { owned: channel.owner_id === me.id, members: channel.recipients?.length ?? 0 }),
        };
    }).sort(newestFirst);

    return {
        dms,
        guilds: guilds.map(guild => ({ id: guild.id, name: guild.name, icon: image('icons', guild.id, guild.icon) })),
        friends: relationships.filter(rel => rel.type === 1).map(rel => ({
            id: rel.id, name: userName(rel.user), username: rel.user.username, icon: image('avatars', rel.id, rel.user.avatar),
        })).sort((a, b) => a.name.localeCompare(b.name)),
    };
};

// a server's channels that hold messages, in Discord's sidebar order: no category first, text before voice
/** @param {string} token @param {string} guildId @returns {Promise<ChannelEntry[]>} */
const listChannels = async (token, guildId) => {
    /** @type {any[]} */
    const channels = await api(token, `/guilds/${guildId}/channels`);
    const categories = new Map(channels.filter(channel => channel.type === 4).map(channel => [channel.id, channel]));
    /** @param {any} channel @returns {number[]} */
    const rank = channel => [categories.get(channel.parent_id)?.position ?? -1, VOICE_CHANNELS.has(channel.type) ? 1 : 0, channel.position];
    /** @param {any} a @param {any} b */
    const order = (a, b) => rank(a).reduce((diff, value, i) => diff || value - rank(b)[i], 0);

    return channels.filter(channel => TEXT_CHANNELS.has(channel.type)).sort(order).map(channel => ({
        id: channel.id,
        name: channel.name,
        voice: VOICE_CHANNELS.has(channel.type),
        category: categories.get(channel.parent_id)?.name ?? '',
    }));
};

// the private notes you wrote on people's profiles, with their names, as a readable text file
/** @param {{ token: string, file: string, log?: (line: string) => void }} options @returns {Promise<number>} notes saved */
const saveNotes = async ({ token, file, log = say }) => {
    /** @type {[string, string][]} */
    const notes = Object.entries(await api(token, '/users/@me/notes')).filter(([id, note]) => SNOWFLAKE.test(id) && note);
    /** @type {any[]} */
    const relationships = await api(token, '/users/@me/relationships');
    const known = new Map(relationships.map(rel => [rel.id, rel.user]));
    const entries = [];

    for (const [id, note] of notes) {
        const user = known.get(id) ?? await api(token, `/users/${id}`).catch(err => noAccess(err) ? null : Promise.reject(err));
        const name = user ? `${user.global_name || user.username} (@${user.username}, ${id})` : id;
        entries.push(`${name}\n${note.replace(/^/gm, '    ')}\n`);
    }

    fs.writeFileSync(file, entries.join('\n'));
    log(`saved ${notes.length} notes to ${file}`);
    return notes.length;
};

module.exports = { channelName, listTargets, resolveTarget, listDirectory, listChannels, saveNotes };
