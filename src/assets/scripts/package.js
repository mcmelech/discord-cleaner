// @ts-check
// Reads only the small channel.json / index.json files out of Discord's package.zip, in the browser.
// A classic script (its functions become page globals) that Node tests can also require.

/**
 * @typedef {{ name: string, method: number, size: number, local: number }} ZipEntry
 * @typedef {{ id: string, group: boolean, name: string }} PackageDm
 */

/** @param {Blob} file */
const readZip = async file => {
    const tail = new DataView(await file.slice(Math.max(0, file.size - 65557)).arrayBuffer());
    let end = -1;

    for (let i = tail.byteLength - 22; i >= 0; i--) {
        if (tail.getUint32(i, true) === 0x06054b50) {
            end = i;
            break;
        }
    }

    if (end < 0) throw new Error("that isn't a zip file");

    const count = tail.getUint16(end + 10, true);
    const size = tail.getUint32(end + 12, true);
    const offset = tail.getUint32(end + 16, true);
    if (offset === 0xffffffff || count === 0xffff) throw new Error('this zip is too large to read here (ZIP64)');

    const dir = new DataView(await file.slice(offset, offset + size).arrayBuffer());
    const decoder = new TextDecoder();
    /** @type {ZipEntry[]} */
    const entries = [];

    for (let p = 0, n = 0; n < count; n++) {
        if (dir.getUint32(p, true) !== 0x02014b50) throw new Error('the zip file is damaged');
        const nameLength = dir.getUint16(p + 28, true);

        entries.push({
            name: decoder.decode(new Uint8Array(dir.buffer, dir.byteOffset + p + 46, nameLength)),
            method: dir.getUint16(p + 10, true),
            size: dir.getUint32(p + 20, true),
            local: dir.getUint32(p + 42, true),
        });

        p += 46 + nameLength + dir.getUint16(p + 30, true) + dir.getUint16(p + 32, true);
    }

    /** @param {ZipEntry} entry */
    const read = async entry => {
        if (entry.method !== 0 && entry.method !== 8) throw new Error(`unsupported compression in ${entry.name}`);
        const head = new DataView(await file.slice(entry.local, entry.local + 30).arrayBuffer());
        const start = entry.local + 30 + head.getUint16(26, true) + head.getUint16(28, true);
        const data = file.slice(start, start + entry.size).stream();
        return new Response(entry.method === 8 ? data.pipeThrough(new DecompressionStream('deflate-raw')) : data).text();
    };

    return { entries, read };
};

/**
 * DMs and group DMs you've ever been in, from messages/c<id>/channel.json, named via messages/index.json
 * @param {Blob} file
 * @returns {Promise<PackageDm[]>}
 */
const parsePackage = async file => {
    const zip = await readZip(file);
    const channelFiles = zip.entries.filter(entry => /^messages\/c?\d+\/channel\.json$/i.test(entry.name));
    if (!channelFiles.length) throw new Error("no messages folder in it: is this Discord's package.zip?");

    const indexFile = zip.entries.find(entry => /^messages\/index\.json$/i.test(entry.name));
    const index = indexFile ? JSON.parse(await zip.read(indexFile)) : {};
    /** @param {string} id */
    const nameOf = id => String(index[id] ?? '').replace(/^Direct Message with /, '').replace(/#0$/, '').slice(0, 200);
    /** @type {PackageDm[]} */
    const dms = [];

    for (const entry of channelFiles) {
        const channel = JSON.parse(await zip.read(entry));
        const type = String(channel.type);
        const group = type === 'GROUP_DM' || type === '3';
        if (!group && type !== 'DM' && type !== '1') continue;

        const id = String(channel.id);
        dms.push({ id, group, name: nameOf(id) || String(channel.name ?? '').slice(0, 200) || (group ? 'Unnamed group' : `Unknown DM ${id}`) });
    }

    return dms;
};

if (typeof module !== 'undefined') module.exports = { readZip, parsePackage };
