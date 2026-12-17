// @ts-check
// Talks to Discord: retries, backoff and rate limits, so callers only see answers or real errors.

const timers = require('node:timers/promises');

const API = 'https://discord.com/api/v10';
const SNOWFLAKE = /^\d{17,20}$/;
const DELETABLE = new Set([0, 19]); // normal messages and replies; system messages can't be deleted

// message ids from Discord go straight into request paths: only real ids, only from the channel asked about
/** @param {any} msg @param {string | undefined} channelId */
const fromChannel = (msg, channelId) => SNOWFLAKE.test(msg?.id) && msg.channel_id === channelId;
const MAX_RETRIES = 5;

/** @typedef {(ms: number, signal?: AbortSignal) => Promise<void>} Sleep */
/** @typedef {Error & { status?: number, code?: number }} ApiError */

/** @typedef {{ method?: string, body?: unknown, onLimit?: () => void, signal?: AbortSignal, sleep?: Sleep }} ApiOptions */

// rejects with an AbortError as soon as the signal fires, so Stop never waits out a long pause
/** @type {Sleep} */
const sleep = (ms, signal) => timers.setTimeout(ms, undefined, { signal });

/** @param {number} ms */
const jitter = ms => ms * (0.75 + Math.random() / 2); // ±25% so requests don't look machine-timed

/** @param {ApiError} err */
const noAccess = err => err.status === 403 || err.status === 404;

// Log lines carry Discord's text (names, notes, messages): drop control and direction-override characters (one can
// flip the rest of a line), keep line breaks for notes, and cap stacked accent marks so "zalgo" can't cover other lines.
// U+200D stays: it joins emoji like families. U+2068/U+2069 (first-strong isolate) stay: they only let a piece of text
// such as a Hebrew message take its own direction inside the line (see isolate), they can't reverse anything.
/** @param {unknown} line */
const cleanLine = line => String(line ?? '')
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u200b\u200e\u200f\u202a-\u202e\u2066\u2067]/g, '')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1');

// Discord's text in a line, laid out in its own direction: without it a right-to-left message that also has
// Latin words, numbers or punctuation is scrambled inside a left-to-right line
/** @param {string} text */
const isolate = text => `\u2068${text.replace(/[\u2066-\u2069]/g, '')}\u2069`;

// a terminal lays out each line itself, so the isolate marks are dropped there
/** @param {unknown} line */
const say = line => console.log(cleanLine(line).replace(/[\u2068\u2069]/g, ''));

// what Discord's rate-limit headers said: shared by every request in this process, like Discord's own limits
const limits = {
    global: 0,
    /** @type {Map<string, string>} route -> last bucket seen for it */
    routes: new Map(),
    /** @type {Map<string, number>} bucket -> time it refills */
    buckets: new Map(),
};

const resetLimits = () => {
    limits.global = 0;
    limits.routes.clear();
    limits.buckets.clear();
};

// Pause: every request waits here until resumed; Stop still gets through. Module-wide like the limits: one job at a time.
/** @type {{ resumed: Promise<void>, resume: (() => void) | null }} */
const pause = { resumed: Promise.resolve(), resume: null };

/** @param {boolean} on */
const setPaused = on => {
    if (on && !pause.resume) pause.resumed = new Promise(resolve => (pause.resume = resolve));
    if (!on && pause.resume) {
        pause.resume();
        pause.resume = null;
    }
};

/** @param {AbortSignal | undefined} signal @returns {Promise<void>} */
const whilePaused = signal => !pause.resume ? Promise.resolve() : new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    signal?.addEventListener('abort', stop, { once: true });
    pause.resumed.then(() => (signal?.removeEventListener('abort', stop), resolve()));
});

// different message ids share one limit, so they share a route
/** @param {string} method @param {string} path */
const routeOf = (method, path) => `${method} ${path.split('?')[0].replace(/\d{17,20}/g, ':id')}`;

/** @param {string} route @param {AbortSignal | undefined} signal @param {Sleep} sleep */
const waitForLimits = async (route, signal, sleep) => {
    const bucket = limits.routes.get(route);
    const until = Math.max(limits.global, (bucket && limits.buckets.get(bucket)) || 0);
    const wait = until - Date.now();

    if (wait > 0) await sleep(wait, signal);

    // a deadline waited out is used up (the next response says what comes next), unless a newer one replaced it
    if (bucket && (limits.buckets.get(bucket) ?? 0) <= until) limits.buckets.delete(bucket);
    if (limits.global <= until) limits.global = 0;
};

/** @param {Response} res @param {string} route */
const learnLimits = (res, route) => {
    const bucket = res.headers?.get('x-ratelimit-bucket');
    if (!bucket) return;

    limits.routes.set(route, bucket);
    const resetAfter = Number(res.headers.get('x-ratelimit-reset-after'));

    if (res.headers.get('x-ratelimit-remaining') === '0' && resetAfter > 0) limits.buckets.set(bucket, Date.now() + resetAfter * 1000 + jitter(100));
    else limits.buckets.delete(bucket);
};

/**
 * @param {string} token
 * @param {string} path
 * @param {ApiOptions} [options]
 * @returns {Promise<any>} parsed JSON, null for 204, { gone: true } for a DELETE that found nothing
 */
const api = async (token, path, { method = 'GET', body, onLimit = () => {}, signal, sleep: wait = sleep } = {}) => {
    /** @type {Record<string, string>} */
    const headers = { Authorization: token, ...(body ? { 'Content-Type': 'application/json' } : {}) };
    const route = routeOf(method, path);

    for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted();
        await whilePaused(signal);
        await waitForLimits(route, signal, wait);

        // an aborted fetch is Stop, not a network error to retry
        const res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal }).catch(() => {
            signal?.throwIfAborted();
            return null;
        });

        if (res) learnLimits(res, route);

        if (res?.status === 429) {
            const { retry_after = 1, global = false } = await res.json();
            const pause = retry_after * 1000 + jitter(1000);
            onLimit();

            // a global limit pauses every route, so the wait happens before whichever request goes next
            if (global) limits.global = Date.now() + pause;
            else await wait(pause, signal);
            continue;
        }

        // search answers 202 while Discord is still indexing that place
        if (res?.status === 202) {
            if (attempt >= MAX_RETRIES) throw new Error(`${method} ${path} -> search index still not ready, try again later`);
            const { retry_after = 2 } = await res.json();
            await wait(retry_after * 1000 + jitter(1000), signal);
            continue;
        }

        // network error or Discord outage: exponential backoff, then give up
        if (!res || res.status >= 500) {
            if (attempt >= MAX_RETRIES) throw new Error(`${method} ${path} -> ${res?.status ?? 'network error'} after ${MAX_RETRIES} retries`);
            await wait(jitter(1000 * 2 ** attempt), signal);
            continue;
        }

        // 404 on delete = already gone
        if (res.status === 404 && method === 'DELETE') return { gone: true };
        if (res.status === 204) return null;
        if (!res.ok) {
            const text = await res.text();
            const body = (() => { try { return JSON.parse(text); } catch { return undefined; } })();
            // Discord's short message, not a whole error page (a Cloudflare block is HTML)
            const detail = typeof body?.message === 'string' ? body.message : text.replace(/\s+/g, ' ').trim().slice(0, 200);
            throw Object.assign(new Error(`${method} ${path} -> ${res.status} ${detail}`), { status: res.status, code: body?.code });
        }

        return res.json();
    }
};

module.exports = { api, sleep, jitter, noAccess, say, cleanLine, isolate, resetLimits, setPaused, SNOWFLAKE, DELETABLE, fromChannel };
