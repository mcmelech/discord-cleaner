// @ts-check
// The terminal front end: npm run clean -- [id] [--skip id,id] [--full] [--dry-run] [--yes]

const path = require('node:path');
const readline = require('node:readline/promises');
const { parseArgs } = require('node:util');
const { clean } = require('./clean');
const { SNOWFLAKE } = require('./api');

// the tool's top folder: .env and progress files live there, not next to the code
const ROOT = path.join(__dirname, '..', '..');

/** @typedef {import('./clean').Summary} Summary */

/** @param {string} question */
const ask = async question => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(question);
    rl.close();
    return /^y(es)?$/i.test(answer.trim());
};

const USAGE = `Usage: npm run clean -- [id] [--skip id,id] [--full] [--dry-run] [--yes]

  (no id)       clean every open DM, group DM and server you're in
  id            clean one DM, group DM, server or channel
  --skip        servers, DMs or group DMs to leave alone
  --full        read one channel's whole history instead of searching (slower, misses nothing)
  --dry-run     list what would be deleted, delete nothing
  --yes         don't ask before deleting

DISCORD_TOKEN comes from the environment or a .env file in the discord-cleaner folder.`;

const main = async () => {
    try {
        process.loadEnvFile(path.join(ROOT, '.env'));
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }

    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            skip: { type: 'string', default: '' },
            full: { type: 'boolean', default: false },
            'dry-run': { type: 'boolean', default: false },
            yes: { type: 'boolean', default: false },
        },
    });

    const [targetId] = positionals;
    const skip = values.skip.split(',').filter(Boolean);
    const token = process.env.DISCORD_TOKEN;
    const ids = [...skip, ...positionals];

    if (!token || positionals.length > 1 || !ids.every(id => SNOWFLAKE.test(id)) || (values.full && !targetId)) {
        console.error(USAGE);
        process.exit(1);
    }

    /** @param {Summary} summary */
    const confirm = async ({ found, places, names, unknown }) => {
        const where = names.length > 5 ? `${names.slice(0, 5).join(', ')} and ${names.length - 5} more` : names.join(', ');
        const question = `Delete ${unknown ? 'all your' : `up to ${found}`} messages in ${places} place${places === 1 ? '' : 's'} (${where})? [y/N] `.replace(/[\x00-\x1f\x7f-\x9f]/g, '');
        if (values.yes) return true;
        if (!process.stdin.isTTY) throw new Error(`${question.replace(' [y/N] ', '')} Pass --yes to delete without a terminal to confirm in.`);
        return ask(question);
    };

    const stateFile = path.join(ROOT, `.clean-${targetId ?? 'all'}.json`);
    const result = await clean({ token, targetId, skip, full: values.full, stateFile, dryRun: values['dry-run'], confirm });

    if (values['dry-run']) console.log(`Would delete ${result.found} messages.`);
    else if (result.cancelled) console.log('Cancelled, nothing deleted.');
    else console.log(`Deleted ${result.deleted} messages.`);
};

const run = () => main().catch(err => {
    console.error(err.message);
    process.exit(1);
});

module.exports = { main, run };

if (require.main === module) run();
