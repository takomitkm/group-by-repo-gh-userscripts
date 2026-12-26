// Test harness for index.user.js.
//
// linkedom provides the HTML parser + DOM tree; a window-ish shim adds the
// APIs the script references (history, timers, fetch, DOMParser, events) and
// a VIRTUAL clock so bounded waits complete deterministically.
// The userscript is evaluated in a function scope whose parameters shadow
// the globals it uses — like a content-script injection, but inspectable.
//
// Usage: import { makeEnv, fixture, response, SCRIPT_PATH } from './harness.mjs';

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'npm:linkedom@0.18.12';

const HERE = dirname(fileURLToPath(import.meta.url));
export const SCRIPT_PATH = join(HERE, '..', 'index.user.js');
export const FILTER_SCRIPT_PATH = join(HERE, '..', 'filter-by-topic.user.js');

// linkedom's own Event is required for node.dispatchEvent to work (it writes
// internal fields that the native Event lacks).
const { Event: LinkedomEvent } = parseHTML('<html>');

export function fixture(name) {
    return readFileSync(join(HERE, 'fixtures', name), 'utf8');
}

export function scriptSource() {
    return readFileSync(SCRIPT_PATH, 'utf8');
}

class FakeMutationObserver {
    constructor(cb) { this.cb = cb; this.disconnected = false; FakeMutationObserver.last = this; }
    observe() { this.observed = true; }
    disconnect() { this.disconnected = true; }
    takeRecords() { return []; }
    trigger() { if (!this.disconnected) this.cb([]); }
}

export function response({ ok = true, status = 200, body = '', headers = {}, json = null }) {
    const hdr = new Headers(headers);
    return {
        ok,
        status,
        headers: hdr,
        async text() { return body; },
        async json() { if (json !== null) return json; throw new Error('no json'); },
    };
}

/**
 * Fresh isolated environment for one test.
 * opts: { url, fetchImpl }
 */
export function makeEnv(html, opts = {}) {
    const url = opts.url ?? 'https://github.com/search?q=react&type=code';
    const { document } = parseHTML(html);

    const env = {
        document,
        fetchCalls: [],
        fetchImpl: opts.fetchImpl || (() => { throw new Error('fetch not stubbed'); }),
        windowEvents: {},
        historyCalls: { push: 0, replace: 0 },
        timerError: null,
        _url: url,
        _vnow: 0,
        _timers: [],   // {id, fn, due, intervalMs?}
        _seq: 0,
    };

    const location = {
        get href() { return env._url; },
        get search() { return new URL(env._url).search; },
        get origin() { return new URL(env._url).origin; },
        get pathname() { return new URL(env._url).pathname; },
    };

    const history = {
        pushState(stateArg, title, u) {
            env.historyCalls.push++;
            if (u != null) env._url = new URL(u, env._url).href;
        },
        replaceState(stateArg, title, u) {
            env.historyCalls.replace++;
            if (u != null) env._url = new URL(u, env._url).href;
        },
    };
    env.history = history;

    const setTimeoutShim = (fn, ms = 0) => {
        const id = ++env._seq;
        env._timers.push({ id, fn, due: env._vnow + (Number(ms) || 0) });
        return id;
    };
    const setIntervalShim = (fn, ms = 0) => {
        const id = ++env._seq;
        env._timers.push({ id, fn, due: env._vnow + (Number(ms) || 0), every: Number(ms) || 0, count: 0 });
        return id;
    };
    const clearShim = (id) => { env._timers = env._timers.filter(t => t.id !== id); };

    const VirtualDate = { now: () => env._vnow };

    const window = {
        history,
        location,
        document,
        Event: LinkedomEvent,
        addEventListener: (type, fn) => { (env.windowEvents[type] ||= []).push(fn); },
        removeEventListener: (type, fn) => {
            env.windowEvents[type] = (env.windowEvents[type] || []).filter(f => f !== fn);
        },
        setTimeout: setTimeoutShim,
        clearTimeout: clearShim,
        setInterval: setIntervalShim,
        clearInterval: clearShim,
        scrollTo: (x, y) => { env.scroll = { x, y }; },
        AbortController: globalThis.AbortController,
        DOMParser: class {
            parseFromString(str) { return parseHTML(str).document; }
        },
        MutationObserver: FakeMutationObserver,
        URL: globalThis.URL,
        URLSearchParams: globalThis.URLSearchParams,
        innerHeight: 800,
        innerWidth: 1200,
    };

    document.readyState = 'complete';

    const fetchStub = async (input, init = {}) => {
        const u = String(typeof input === 'object' && input ? input.url : input);
        env.fetchCalls.push({ url: u, init });
        // dynamic lookup so tests can re-assign env.fetchImpl after load
        return env.fetchImpl(u, init);
    };

    env.loadScript = () => {
        const src = scriptSource();
        const run = new Function(
            'window', 'document', 'history', 'location', 'fetch', 'AbortController',
            'DOMParser', 'MutationObserver', 'setTimeout', 'clearTimeout', 'setInterval',
            'clearInterval', '__GBR_TEST_EXPORTS__', 'URL', 'URLSearchParams', 'Date', 'console',
            src
        );
        const exports = [];
        const quietConsole = { log: () => {} };
        run(window, document, history, location, fetchStub, globalThis.AbortController,
            window.DOMParser, FakeMutationObserver, setTimeoutShim, clearShim,
            setIntervalShim, clearShim, exports, globalThis.URL, globalThis.URLSearchParams,
            VirtualDate, quietConsole);
        if (!exports.length) throw new Error('script did not export test hooks');
        env.api = exports[0];
        return env.api;
    };

    // Drive the virtual clock: run due timers in due-order until quiet or the
    // step budget is exhausted. Intervals that repeat are dropped after 50
    // iterations to keep tests terminating.
    env.advance = async (maxSteps = 3000) => {
        for (let i = 0; i < maxSteps; i++) {
            if (!env._timers.length) return;
            env._timers.sort((a, b) => a.due - b.due || a.id - b.id);
            const t = env._timers[0];
            env._vnow = Math.max(env._vnow, t.due);
            if (t.every != null) {
                t.count++;
                t.due = env._vnow + t.every;
                if (t.count > 50) { clearShim(t.id); }
            } else {
                env._timers.shift();
            }
            try { await t.fn(); } catch (e) { env.timerError = e; }
            await new Promise(r => setImmediate(r));
        }
    };
    // Run advance() concurrently with an awaited promise (for chains that
    // sleep), returning the promise result. Throws on deadlock (no timers
    // left and the promise never settled).
    env.drive = async (p, maxStuckRounds = 2000) => {
        let done = false, value, error;
        p.then(v => { value = v; done = true; }, e => { error = e; done = true; });
        let stuck = 0;
        while (!done && stuck < maxStuckRounds) {
            await env.advance(200);
            if (done) break;
            await new Promise(r => setImmediate(r));
            if (!env._timers.length) stuck++;
        }
        if (!done) throw new Error('drive: promise deadlocked (no pending timers)');
        if (error) throw error;
        return value;
    };

    // linkedom requires its own Event class for node.dispatchEvent
    env.click = (node) => node.dispatchEvent(new LinkedomEvent('click'));

    return env;
}
