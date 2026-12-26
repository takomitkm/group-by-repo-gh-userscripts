// ==UserScript==
// @name         Group by repo on github
// @namespace    https://github.com/foamzou/group-by-repo-on-github
// @version      0.3.0
// @description  When you search code using github, this script can help you group by repo
// @author       foamzou
// @match        https://github.com/search?*
// @grant        none
// @homepageURL  https://github.com/takomitkm/group-by-repo-on-github
// @supportURL   https://github.com/takomitkm/group-by-repo-on-github/issues
// @updateURL    https://raw.githubusercontent.com/takomitkm/group-by-repo-on-github/main/index.user.js
// @downloadURL  https://raw.githubusercontent.com/takomitkm/group-by-repo-on-github/main/index.user.js
// ==/UserScript==
'use strict';

// ---------------------------------------------------------------------------
// Constants & module state
// ---------------------------------------------------------------------------
const ContentTableUlNodeId = 'contentTableUl';
const BtnGroupById = 'btnGroupBy';
// Keep SCRIPT_VERSION in sync with the @version metadata above.
const SCRIPT_VERSION = '0.3.0';
const UPDATE_CHECK_URL = 'https://raw.githubusercontent.com/takomitkm/group-by-repo-on-github/main/index.user.js';
const RAW_FILE_BASE = 'https://raw.githubusercontent.com/takomitkm/group-by-repo-on-github/main/';

const debug = false;

// Request policy (bounded, observable).
const MAX_PAGE_FETCH_RETRIES = 3;
const MAX_RETRY_WAIT_MS = 30 * 1000;
const PAGE_FETCH_TIMEOUT_MS = 30 * 1000;
const REPO_META_TIMEOUT_MS = 20 * 1000;
const REPO_META_CONCURRENCY = 4;
const DOM_WAIT_TIMEOUT_MS = 20 * 1000;

// Generation guard: every async operation captures state.generation when it
// starts and must drop its result if the generation changed (navigation).
// This is what keeps stale work from mutating the current page.
const state = {
    generation: 0,       // bumped on every SPA navigation / context change
    controller: null,    // AbortController shared by all in-flight requests
    shouldLoading: true, // user-facing abort switch (kept from original design)
    loadingBusy: false,  // guards against concurrent showMore loops
    initBusy: false,     // guards against concurrent tryInit runs
    grouped: false,
};

let pageCount = 0;
// canonical repo id -> { repoName, count }  (rebuilt on each grouping run)
const groupRegistry = new Map();
// Metadata cache keyed by canonical "owner/repo"; values are promises that
// always resolve (never reject) so concurrent lookups deduplicate safely.
const repoMetaCache = new Map();
const metaQueue = { running: 0, pending: [] };

const sleep = ms => new Promise(r => setTimeout(r, ms));
function l(msg) {
    debug && console.log(msg);
}

function newAbortSignal() {
    if (!state.controller) {
        state.controller = new AbortController();
    }
    return state.controller.signal;
}
function cancelInFlight() {
    if (state.controller) {
        try { state.controller.abort(); } catch (e) { l(e); }
        state.controller = null;
    }
}
function isStale(gen) {
    return gen !== state.generation;
}

// ---------------------------------------------------------------------------
// DOM adapter layer
//
// All knowledge about GitHub search page markup lives here (plus extractItem
// below). Variants are tried in order; each has an explicit detect(). No
// positional guessing without validation outside the legacy variant (whose
// markup is frozen history).
//
// Verification status of each selector (recorded 2026-12-26):
//  - VERIFIED: confirmed against GitHub's first-party blackbird-search React
//    bundle (data-testid literals + CodeResult/List JSX) and live anonymous
//    SSR HTML of the same app shell (repositories/issues pages). The code
//    type itself is login-gated for anonymous HTML, but the bundle is the
//    exact code that renders it.
//  - LEGACY: selectors the 2020-era script relied on, kept as fallback.
// ---------------------------------------------------------------------------
const variants = [
    {
        // Current React search UI (post-2023 redesign, "blackbird-search").
        name: 'react-search-2023',
        detect(doc) {
            return Boolean(doc.querySelector('[data-testid="search-sub-header"]')) ||
                Boolean(doc.querySelector('[data-testid="results-list"]'));
        },
        container(doc) {
            return doc.querySelector('[data-testid="results-list"]'); // VERIFIED
        },
        items(doc, container) {
            if (!container) return [];
            // VERIFIED: each code result is a direct child div with a
            // codeResultWrapper-prefixed CSS-module class. The first child
            // can be a non-result duplicateInfoBar, so match by class.
            const cards = container.querySelectorAll(':scope > div[class*="codeResultWrapper"]');
            if (cards && cards.length) return [...cards];
            // Structural fallback (still validated): direct div children that
            // contain a blob link, excluding known non-result bars.
            return [...container.children].filter(node =>
                node.tagName === 'DIV' &&
                !/duplicateInfoBar/i.test(node.className || '') &&
                node.querySelector('a[href*="/blob/"]'));
        },
        toolbar(doc) {
            const observed = doc.querySelector('[data-testid="search-sub-header"] [data-testid="sort-button"]');
            if (observed && observed.parentNode) return observed.parentNode; // VERIFIED anchor
            const header = doc.querySelector('[data-testid="search-sub-header"]'); // VERIFIED
            return header || null;
        },
        pagination(doc) {
            return doc.querySelector('nav[aria-label="Pagination"]'); // VERIFIED
        },
        mount(doc, container, node) {
            if (container && container.parentElement) {
                container.parentElement.insertBefore(node, container.nextSibling);
                return true;
            }
            if (doc.body) { doc.body.appendChild(node); return true; }
            return false;
        },
        skeleton(doc) {
            return doc.querySelector('[data-testid="code-items-skeleton"]'); // VERIFIED loading state
        },
        emptyNotice(doc, container) {
            // Loading skeletons are not emptiness.
            if (this.skeleton(doc)) return false;
            // VERIFIED empty state: the NoResults component *replaces* the
            // list and renders an h3 "Your search did not match any …".
            const headings = doc.querySelectorAll('h3, [class*="heading__"]');
            for (const h of headings) {
                if (/did not match any/i.test(h.textContent || '')) return true;
            }
            // Conservative fallback: a rendered list with zero blob links and
            // no pagination -> nothing groupable.
            if (!container) return false;
            return container.querySelectorAll('a[href*="/blob/"]').length === 0 &&
                !doc.querySelector('nav[aria-label="Pagination"]');
        },
    },
    {
        // Pre-2023 Bootstrap search UI (the markup the original script was
        // written against; selectors LEGACY = verified historically, kept as
        // fallback).
        name: 'legacy-bootstrap',
        detect(doc) {
            return Boolean(doc.querySelector('.codesearch-results'));
        },
        container(doc) {
            return doc.getElementById('code_search_results');
        },
        items(doc) {
            const list = doc.querySelector('ul.code-list') || doc.querySelector('.code-list');
            return list ? [...list.querySelectorAll('.code-list-item')] : [];
        },
        toolbar(doc) {
            const h3s = doc.querySelectorAll('h3'); // LEGACY positional rule, old UI only
            if (h3s.length >= 2 && h3s[1].parentNode) return h3s[1].parentNode;
            return doc.querySelector('.codesearch-results') || null;
        },
        pagination(doc) {
            return doc.querySelector('.paginate-container') || doc.querySelector('.pagination');
        },
        mount(doc, container, node) {
            if (container) {
                container.appendChild(node);
                return true;
            }
            return false;
        },
        skeleton() {
            return null;
        },
        emptyNotice(doc) {
            return Boolean(doc.querySelector('.codesearch-results')) &&
                !doc.querySelector('ul.code-list, .code-list');
        },
    },
];

function activeVariant(doc) {
    for (const v of variants) {
        try {
            if (v.detect(doc)) return v;
        } catch (e) { l(e); }
    }
    return null;
}

// ---------------------------------------------------------------------------
// Identity keys (collision-free)
// ---------------------------------------------------------------------------
function canonicalRepoId(repoName) {
    // GitHub owner/repo names are case-insensitive; normalize the key while
    // display keeps the name as seen.
    return String(repoName).trim().toLowerCase();
}

function hash36(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) {
        h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; // djb2, uint32
    }
    return h.toString(36);
}

const groupKeyMap = new Map(); // canonical id -> unique DOM key
// DOM ids embed a deterministic hash of the full canonical id: names that
// collide under the old lossy '/'->'-' replacement cannot collide here.
// Lookups always go through getElementById with the exact stored string.
function groupKey(repoName) {
    const canonical = canonicalRepoId(repoName);
    let key = groupKeyMap.get(canonical);
    if (!key) {
        key = canonical.replace(/[^a-z0-9._-]/g, '_').slice(0, 60) + '-' + hash36(canonical);
        groupKeyMap.set(canonical, key);
    }
    return key;
}
function getRepoAnchorId(repoName) { return `anchor-id-${groupKey(repoName)}`; }
function sidebarLiId(repoName) { return `contentTableNodeLi-${groupKey(repoName)}`; }
function fileCounterSpanId(repoName) { return `fileCounterSpanNodeId-${groupKey(repoName)}`; }
function groupCounterId(repoName) { return `fileCounterNode-${groupKey(repoName)}`; }

// ---------------------------------------------------------------------------
// Safe DOM construction helpers
// ---------------------------------------------------------------------------
function el(tag, opts = {}) {
    const node = document.createElement(tag);
    if (opts.id) node.id = opts.id;
    if (opts.cls) node.className = opts.cls;
    if (opts.style) node.setAttribute('style', opts.style);
    if (opts.text != null) node.textContent = opts.text; // textContent, never HTML
    if (opts.href) node.setAttribute('href', opts.href);
    return node;
}

// Move a node parsed from a fetched page (different document) into the live
// document. importNode clones+adopts; fall back to adoptNode/cloneNode when a
// host lacks it (keeps event handlers off the adopted copy — we only render).
function adoptIntoLiveDocument(node) {
    try {
        if (typeof document.importNode === 'function') {
            return document.importNode(node, true);
        }
    } catch (e) { l(e); }
    try {
        const c = node.cloneNode(true);
        if (typeof document.adoptNode === 'function') document.adoptNode(c);
        return c;
    } catch (e) {
        l(e);
        return node;
    }
}

// Language icons: keep the original mapping, serve from our own validated raw
// base only (no arbitrary remote image loading).
function getLangIcon(lang) {
    if (!lang) {
        return null;
    }
    lang = String(lang).toLowerCase();
    const config = {
        javascript: 'js',
        python: 'python',
        java: 'java',
        go: 'golang',
        ruby: 'ruby',
        typescript: 'ts',
        'c++': 'cpp',
        php: 'php',
        'c#': 'csharp',
        c: 'c',
        shell: 'shell',
        dart: 'dart',
        rust: 'rust',
        kotlin: 'kotlin',
        swift: 'swift',
    };
    const slug = config[lang];
    if (!slug) {
        return null;
    }
    const url = RAW_FILE_BASE + 'lang-icon/' + slug + '.png';
    if (!/^https:\/\/raw\.githubusercontent\.com\/takomitkm\/group-by-repo-on-github\/main\/lang-icon\/[a-z0-9._-]+\.png$/.test(url)) {
        return null;
    }
    return url;
}

// ---------------------------------------------------------------------------
// Update notification
// ---------------------------------------------------------------------------
async function checkUpdate() {
    // NOTE: Tampermonkey's native @updateURL mechanism covers auto-updates for
    // installs done from the fork. This in-page check is kept (not removed) so
    // users whose manager never auto-checks still get the red banner.
    // It is intentionally fail-silent: any error leaves the banner hidden.
    try {
        const coreTextRes = await fetch(UPDATE_CHECK_URL, { cache: 'no-store', signal: newAbortSignal() });
        if (!coreTextRes.ok) {
            l(`update check failed: HTTP ${coreTextRes.status}`);
            return;
        }
        const coreText = await coreTextRes.text();
        const latestVersionMatch = coreText.match(/^\/\/\s*@version\s+(\S+)/m);
        if (!latestVersionMatch) {
            l('update check: latest @version not found in remote script');
            return;
        }
        const latestVersion = latestVersionMatch[1];
        l(`latest version(${latestVersion}), current version is ${SCRIPT_VERSION}`);
        if (compareVersions(SCRIPT_VERSION, latestVersion) >= 0) {
            return;
        }

        // tips has new version
        l(`need to upgrade to the latest version`);
        const banner = document.getElementById('checkUpdate');
        if (banner) banner.setAttribute('style', 'display:block');
    } catch (e) {
        // network error / abort / malformed response: do not notify
        l(e);
    }
}

// Compares dotted numeric versions (e.g. "0.2.9" < "0.2.10").
// Returns -1 if a < b, 0 if equal, 1 if a > b.
function compareVersions(a, b) {
    const pa = String(a).split('.');
    const pb = String(b).split('.');
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const na = parseInt(pa[i], 10) || 0;
        const nb = parseInt(pb[i], 10) || 0;
        if (na !== nb) {
            return na < nb ? -1 : 1;
        }
    }
    return 0;
}

// ---------------------------------------------------------------------------
// Page detection & initialization
// ---------------------------------------------------------------------------
function isSupportThePage() {
    const u = new URL(location.href);
    if (u.pathname === '/search' && String(u.searchParams.get('type') || '').toLowerCase() === 'code') {
        return true;
    }
    l(`not support ${u.href}`);
    return false;
}

function contextKey() {
    const u = new URL(location.href);
    return ['q', 'type', 'l', 's', 'o', 'p'].map(k => `${k}=${u.searchParams.get(k) || ''}`).join('&');
}

let lastContextKey = null;
let historyPatched = false;
function patchHistoryOnce() {
    if (historyPatched) return; // never double-patch or stack wrappers
    historyPatched = true;
    const originalPush = history.pushState;
    const originalReplace = history.replaceState;
    // Preserve original behavior, arguments, return value and this-binding.
    history.pushState = function (...args) {
        const ret = originalPush.apply(history, args);
        onMaybeNavigation();
        return ret;
    };
    history.replaceState = function (...args) {
        const ret = originalReplace.apply(history, args);
        onMaybeNavigation();
        return ret;
    };
    window.addEventListener('popstate', onMaybeNavigation);
}

let navDebounce = null;
function onMaybeNavigation() {
    if (navDebounce != null) clearTimeout(navDebounce);
    navDebounce = setTimeout(() => {
        navDebounce = null;
        handleNavigation();
    }, 150);
}

function handleNavigation() {
    const key = contextKey();
    if (key === lastContextKey) {
        return; // same query and page: GitHub re-render, nothing to redo
    }
    lastContextKey = key;
    // Invalidate everything tied to the previous page/context.
    state.generation++;
    cancelInFlight();
    state.loadingBusy = false;
    state.grouped = false;
    state.shouldLoading = true;
    groupRegistry.clear();
    stopResultsObserver();
    removeScriptUi();
    tryInit();
}

// Our side panel mounts on document.body, which GitHub's SPA re-renders do
// not clear — remove stale UI explicitly so old results never show on a new
// search page.
function removeScriptUi() {
    for (const id of ['contentTableNode', 'gbrGroups', 'gbrNotice', BtnGroupById]) {
        const node = document.getElementById(id);
        try {
            if (node && node.parentNode) node.parentNode.removeChild(node);
        } catch (e) { l(e); }
    }
}

// Bounded, non-reentrant, but navigation-aware: a nav that arrives while an
// init is in flight re-runs the init after the current attempt goes stale.
let initPending = false;
async function tryInit() {
    if (state.initBusy) {
        initPending = true;
        return;
    }
    state.initBusy = true;
    try {
        for (;;) {
            initPending = false;
            l('tryInit');
            if (!isSupportThePage()) {
                break;
            }
            // record the context we are initializing for, so a popstate that
            // lands back on this same query/type does not reset us
            lastContextKey = contextKey();
            const gen = state.generation;
            const variant = activeVariant(document);
            if (!variant) {
                l('no known search DOM variant on this page');
                break;
            }
            const ready = await waitForCodeResults(variant, gen);
            if (initPending) continue; // navigated during the wait: retry
            if (!ready || isStale(gen)) {
                l('wait for results failed or stale, do not setup init UI');
                break;
            }
            initUI();
            break;
        }
    } catch (e) {
        l(e);
    } finally {
        state.initBusy = false;
    }
}

// Bounded DOM readiness wait: MutationObserver-driven with a slow poll
// fallback, resolves when result items or an empty state appear; returns
// false after a hard timeout. No unbounded polling.
let resultsObserver = null;
function stopResultsObserver() {
    if (resultsObserver) {
        try { resultsObserver.disconnect(); } catch (e) { l(e); }
        resultsObserver = null;
    }
}
function waitForCodeResults(variant, gen) {
    return new Promise((resolve) => {
        stopResultsObserver();
        let pollId = null;
        let done = false;
        const settle = (val) => {
            if (done) return;
            done = true;
            stopResultsObserver();
            if (pollId != null) clearInterval(pollId);
            resolve(isStale(gen) ? false : val);
        };
        const check = () => {
            if (done) return true;
            if (isStale(gen)) { settle(false); return true; }
            const container = variant.container(document);
            const items = variant.items(document, container);
            if (items.length) { settle(true); return true; }
            if (variant.emptyNotice(document, container)) { settle(true); return true; }
            return false;
        };
        if (check()) return;
        const t0 = Date.now();
        try {
            resultsObserver = new MutationObserver(() => {
                if (Date.now() - t0 > DOM_WAIT_TIMEOUT_MS) return;
                check();
            });
            resultsObserver.observe(document.documentElement, { childList: true, subtree: true });
        } catch (e) {
            l(`MutationObserver unavailable, falling back to polling: ${e}`);
        }
        // coarse poll covers environments without observers and lazy re-renders
        pollId = setInterval(() => {
            if (isStale(gen) || Date.now() - t0 > DOM_WAIT_TIMEOUT_MS) { settle(false); return; }
            check();
        }, 500);
        setTimeout(() => settle(false), DOM_WAIT_TIMEOUT_MS);
    });
}

function initUI() {
    if (document.getElementById(BtnGroupById)) {
        l('have created btn, skip');
        return; // idempotent: no duplicate buttons
    }
    const variant = activeVariant(document);
    if (!variant) return;
    const toolbar = variant.toolbar(document);
    if (!toolbar) {
        l('no toolbar found for button placement');
        return;
    }

    const btnNode = el('button', {
        id: BtnGroupById,
        cls: 'text-center btn btn-primary ml-3',
        style: 'padding: 3px 12px;',
        text: 'Start Group By Repo', // presentation preserved (textContent)
    });
    btnNode.addEventListener('click', () => startGroupByRepo(state.generation));
    toolbar.appendChild(btnNode);
}

// ---------------------------------------------------------------------------
// Result item parsing (validated, error-isolated)
// ---------------------------------------------------------------------------
// Returns { repoName } or null. Repository identity comes from the repo
// heading/hovercard link, the verified file-link URL structure, or the legacy
// secondary link — never from file-path segments alone, so repo links and
// file links cannot be confused.
function extractItem(item) {
    try {
        // Current UI (VERIFIED): the primary file link carries
        // data-testid="link-to-search-result" with href
        // "/owner/repo/blob/<sha>/<path>". Derive repo from the URL
        // structure — the only contract the bundle guarantees.
        const fileA = item.querySelector('[data-testid="link-to-search-result"]') ||
            item.querySelector('a[href*="/blob/"]');
        // Explicit repo link (legacy hovercard markup or heading anchor).
        const repoLink = item.querySelector('a[data-hovercard-type="repository"]');
        if (repoLink) {
            const repoName = repoLink.textContent.trim().replace(/^\/+|\/+$/g, '');
            if (repoName.includes('/')) return { repoName };
        }
        const sec = item.querySelector('.Link--secondary'); // LEGACY variant
        if (sec && sec.textContent.trim()) {
            const repoName = sec.textContent.trim().replace(/^\/+|\/+$/g, '');
            if (repoName.includes('/')) return { repoName };
        }
        if (fileA) {
            const href = fileA.getAttribute('href') || '';
            const m = href.match(/^\/([^/]+\/[^/]+)\/(?:blob|tree)\//);
            if (m) return { repoName: m[1] };
        }
        return null;
    } catch (e) {
        l(e);
        return null;
    }
}

// ---------------------------------------------------------------------------
// Grouping (transactional: build off-DOM, verify, commit, then remove source)
// ---------------------------------------------------------------------------
async function startGroupByRepo(gen) {
    if (isStale(gen)) return;
    const variant = activeVariant(document);
    if (!variant) return;
    const container = variant.container(document);
    let items = [];
    const parsed = [];
    let unparsedCount = 0;
    try {
        items = variant.items(document, container);

        if (!items.length) {
            l('no result items to group');
            return;
        }

        // --- parse & validate (per-item error isolation) ---
        const seenNodes = new Set();
        for (const itemNode of items) {
            if (seenNodes.has(itemNode)) continue; // duplicate discovery guard
            seenNodes.add(itemNode);
            const info = extractItem(itemNode);
            if (!info || !info.repoName || !info.repoName.includes('/')) {
                unparsedCount++;
                continue;
            }
            parsed.push({ itemNode, repoName: info.repoName });
        }

        if (!parsed.length) {
            // Original results stay visible; understandable message.
            showNotice(`Could not parse any of the ${items.length} result(s); original results left intact`);
            return;
        }

        // --- build grouped view off-DOM ---
        groupRegistry.clear();
        const groupsWrap = el('div', { id: 'gbrGroups' });
        for (const { itemNode, repoName } of parsed) {
            const canonical = canonicalRepoId(repoName);
            let g = groupRegistry.get(canonical);
            if (!g) {
                g = { repoName, count: 0, node: buildGroupNode(repoName) };
                groupRegistry.set(canonical, g);
                groupsWrap.appendChild(g.node); // repository order = first appearance
            }
            const body = el('div', { cls: 'gbr-file-item' });
            body.appendChild(itemNode.cloneNode(true));
            g.node.appendChild(body); // appends preserve file order within a repo
            g.count += 1;
        }

        // --- verify every parsed result is represented before touching source ---
        let represented = 0;
        for (const g of groupRegistry.values()) represented += g.count;
        if (represented !== parsed.length) {
            l(`representation mismatch: ${represented}/${parsed.length}`);
        }

        pageCount = getPageTotalCount(variant);
        l(`total pages: ${pageCount}`);

        // --- commit ---
        const mounted = variant.mount(document, container, groupsWrap);
        if (!mounted) {
            showNotice('Failed to mount grouped view; original results left intact');
            return;
        }
        state.grouped = true;

        // Only after commit remove the *parsed* source items. Unparsed items
        // are left visible (never silently discarded) with a notice.
        for (const { itemNode } of parsed) {
            try {
                if (itemNode.parentNode) itemNode.parentNode.removeChild(itemNode);
            } catch (e) { l(e); }
        }
        if (unparsedCount > 0) {
            showNotice(`${unparsedCount} result(s) could not be parsed and were left unchanged above`);
        }

        applyLayoutTweaks();
        initSidePanel();

        // version hint + per-repo metadata flow through the side panel
        checkUpdate();
        for (const g of groupRegistry.values()) {
            updateContentTableItem(g.repoName, g.count);
        }

        removeSourcePagination(variant);
        const btn = document.getElementById(BtnGroupById);
        if (btn) btn.remove(); // original behavior: button consumed once grouped
    } catch (e) {
        // any unexpected failure: never leave the user without results
        l(e);
        showNotice('Grouping failed unexpectedly; original results left intact');
        return;
    }

    showMore(state.generation);
}

function showNotice(text) {
    let wrap = document.getElementById('gbrNotice');
    if (!wrap) {
        wrap = el('div', { id: 'gbrNotice', style: 'margin:8px 0;color:#9a6700;' });
        const groupsWrap = document.getElementById('gbrGroups');
        if (groupsWrap && groupsWrap.parentNode) {
            groupsWrap.parentNode.insertBefore(wrap, groupsWrap.nextSibling);
        } else if (document.body) {
            document.body.appendChild(wrap);
        } else {
            return;
        }
    }
    wrap.textContent = text;
}

function buildGroupNode(repoName) {
    const node = el('details', { id: getRepoAnchorId(repoName) });
    node.className = 'gbr-repo-group details-node';
    node.setAttribute('open', '');

    const summaryNode = el('summary', { style: 'font-size: large; cursor: pointer;' });
    const repoLink = el('a', {
        cls: 'Link--primary',
        text: repoName,
        href: `https://github.com/${encodeRepoPath(repoName)}`,
    });
    const fileCounterNode = el('span', {
        id: groupCounterId(repoName),
        text: '0 files',
        style: 'font-size:15px; padding: 1px 5px 1px 5px;border-radius:10px;background-color: #715ce4;color:  white;margin-left: 10px;',
    });
    summaryNode.appendChild(repoLink);
    summaryNode.appendChild(fileCounterNode);
    node.appendChild(summaryNode);
    return node;
}

function encodeRepoPath(repoName) {
    return String(repoName).split('/').map(s => encodeURIComponent(s)).join('/');
}

function applyLayoutTweaks() {
    // Preserve the original full-width layout behavior where its legacy
    // targets exist; all guarded so the new UI simply skips them.
    try {
        const outer = document.querySelector('.container-lg');
        if (outer) outer.style = 'max-width: 100%';
        const res = document.querySelector('.codesearch-results');
        if (res) {
            if (res.className.includes('col-md-9')) {
                res.className = res.className.replace('col-md-9', 'col-md-7');
            }
            const left = res.previousElementSibling;
            if (left && left.className.includes('col-md-3')) {
                left.className = left.className.replace('col-md-3', 'col-md-2');
            }
        }
    } catch (e) { l(e); }
}

function removeSourcePagination(variant) {
    // Old pagination links reload the whole SPA page and lose the grouping.
    try {
        removeElementsByClass('paginate-container');
        const nav = variant.pagination(document);
        if (nav && nav.parentNode) nav.parentNode.removeChild(nav);
    } catch (e) { l(e); }
}

// ---------------------------------------------------------------------------
// Side panel (repository navigation + counters + stars/language)
// ---------------------------------------------------------------------------
function initSidePanel() {
    if (document.getElementById('contentTableNode')) {
        l('side panel already created, skip'); // no duplicate sidebars
        return;
    }
    const contentTableNode = el('div', {
        id: 'contentTableNode',
        style: 'position: fixed; right:1em; top: 62px; border-radius: 15px; background: none repeat scroll 0 0; border: 1px solid #aaa; display: table; margin-bottom: 1em; padding: 20px;',
    });

    const toolBoxNode = el('div', { id: 'toolBoxNode' });
    // Skeleton built with DOM APIs; every dynamic string uses textContent.
    const checkUpdateDiv = el('div', { id: 'checkUpdate', style: 'display: none;' });
    const upgradeA = el('a', {
        style: 'color: red',
        text: 'The plugin have a new version. Click me upgrade!!',
        href: UPDATE_CHECK_URL, // raw userscript in the fork
    });
    upgradeA.setAttribute('target', '_blank');
    checkUpdateDiv.appendChild(upgradeA);
    toolBoxNode.appendChild(checkUpdateDiv);

    const progressRow = el('div', { style: 'height: 30px;' });
    const loadTextNode = el('div', {
        id: 'loadTextNode',
        style: 'text-align: center;width: 200px;float:left;line-height: 30px;',
        text: 'Load 1/1 Page',
    });
    const btnAbort = el('span', { id: 'btnAbortLoading', cls: 'btn btn-sm', style: 'float:right', text: 'Abort Loading' });
    progressRow.appendChild(loadTextNode);
    progressRow.appendChild(btnAbort);
    toolBoxNode.appendChild(progressRow);

    const btnRow = el('div');
    const btnExpand = el('span', { id: 'btnExpandAll', cls: 'btn btn-sm', text: 'Expand all' });
    const btnCollapse = el('span', { id: 'btnCollapseAll', cls: 'btn btn-sm', text: 'Collapse all' });
    const btnBottom = el('span', { id: 'btnButtom', cls: 'btn btn-sm', style: 'float:right;', text: 'Buttom' }); // id kept (compat)
    const btnTop = el('span', { id: 'btnTop', cls: 'btn btn-sm', style: 'float:right;', text: 'Top' });
    for (const b of [btnExpand, btnCollapse, btnBottom, btnTop]) btnRow.appendChild(b);
    toolBoxNode.appendChild(btnRow);
    contentTableNode.appendChild(toolBoxNode);

    const ulNode = el('ul', {
        id: ContentTableUlNodeId,
        style: 'list-style: outside none none !important;margin-top:5px;overflow: scroll;height: 600px',
    });
    contentTableNode.appendChild(ulNode);

    document.body.appendChild(contentTableNode);

    btnAbort.addEventListener('click', abortLoading);
    btnTop.addEventListener('click', toTop);
    btnBottom.addEventListener('click', toButtom);
    btnExpand.addEventListener('click', expandAll);
    btnCollapse.addEventListener('click', collapseAll);

    setProgressText(1, Math.max(pageCount, 1));
}

// Update (or create) the sidebar row for a repo and set its file count.
// Idempotent: duplicates update the existing group/row instead of adding one.
function updateContentTableItem(repoName, fileCount) {
    const liNode = document.getElementById(sidebarLiId(repoName));
    if (!liNode) {
        const ulNode = document.getElementById(ContentTableUlNodeId);
        if (!ulNode) {
            l('sidebar ul missing, skip entry');
            return;
        }
        createSidebarRow(ulNode, repoName, fileCount);
    } else {
        const counter = document.getElementById(fileCounterSpanId(repoName));
        if (counter) counter.textContent = `📃 ${fileCount} `;
        const groupCounter = document.getElementById(groupCounterId(repoName));
        if (groupCounter) groupCounter.textContent = `${fileCount} files`;
    }
}

function createSidebarRow(ulNode, repoName, fileCount) {
    const liNodeId = sidebarLiId(repoName);
    const liNode = el('li', { id: liNodeId });

    const aNode = el('a', { text: repoName }); // textContent: names are never HTML
    aNode.href = `#${getRepoAnchorId(repoName)}`;
    liNode.appendChild(aNode);

    const infoNode = el('div');

    const fileCounterSpanNode = el('span', {
        id: fileCounterSpanId(repoName),
        style: 'width:50px;display:inline-block',
        text: `📃 ${fileCount} `,
    });
    const starCounterNode = el('span', {
        id: `starCounterNode-${groupKey(repoName)}`,
        style: 'padding-left:5px;width:80px;display:inline-block',
        text: '⭐ ?',
    });
    const langNode = el('span', {
        id: `langNode-${groupKey(repoName)}`,
        style: 'padding-left:5px;width:100px;display:inline-block',
    });

    infoNode.appendChild(fileCounterSpanNode);
    infoNode.appendChild(starCounterNode);
    infoNode.appendChild(langNode);
    liNode.appendChild(infoNode);
    liNode.appendChild(el('hr', { style: 'margin:2px;' }));

    ulNode.appendChild(liNode);

    // keep the in-page group counter in sync at creation time
    const groupCounter = document.getElementById(groupCounterId(repoName));
    if (groupCounter) groupCounter.textContent = `${fileCount} files`;

    // Metadata is optional: failure must not affect grouping.
    queueRepoInfo(repoName).then(info => {
        if (!info || !document.getElementById(liNodeId)) return;
        const langText = info.language || '?';
        const iconUrl = getLangIcon(info.language);
        if (iconUrl) {
            const img = el('img', { style: 'width: 15px;' });
            img.alt = langText;
            img.src = iconUrl; // whitelisted raw URL only
            langNode.appendChild(img);
        }
        langNode.appendChild(el('span', { text: ' ' + langText }));
        starCounterNode.textContent = `⭐ ${info.stars != null ? info.stars : '?'}`;
    }).catch(e => l(e));
}

// ---------------------------------------------------------------------------
// Pagination & multi-page loading
// ---------------------------------------------------------------------------
function getPageTotalCount(variant) {
    try {
        const nav = variant.pagination(document);
        if (!nav) return 1;
        let max = 0;
        for (const a of nav.querySelectorAll('a')) {
            const href = a.getAttribute('href');
            let n = NaN;
            if (href && href.includes('p=')) {
                try {
                    n = parseInt(new URL(href, location.origin).searchParams.get('p'), 10);
                } catch (e) { n = NaN; }
            }
            if (!Number.isFinite(n)) {
                const t = (a.getAttribute('aria-label') || a.textContent || '').trim();
                const m = t.match(/^page\s+(\d+)$/i) || t.match(/^(\d+)$/);
                if (m) n = parseInt(m[1], 10);
            }
            if (Number.isFinite(n) && n > max) max = n;
        }
        if (max >= 1) return max;
        // legacy fallback (original rule, now validated): second-to-last link
        const legacy = document.querySelector('.pagination');
        if (legacy) {
            const list = legacy.querySelectorAll('a');
            if (list.length >= 2) {
                const n = parseInt(list[list.length - 2].textContent, 10);
                if (Number.isFinite(n) && n >= 1) return n;
            }
        }
        return 1;
    } catch (e) {
        l(e);
        return 1;
    }
}

// Build page N's URL by *replacing* p, never appending duplicates.
function buildPageUrl(baseUrl, pageNum) {
    const u = new URL(baseUrl);
    u.searchParams.set('p', String(pageNum));
    return u.toString();
}

async function showMore(gen) {
    if (isStale(gen) || state.loadingBusy) return;
    state.loadingBusy = true;
    const baseUrl = location.href; // freeze the search context for all pages
    let currentP = 1;
    try {
        const n = parseInt(new URL(baseUrl).searchParams.get('p'), 10);
        if (Number.isFinite(n) && n >= 1) currentP = n;
    } catch (e) { l(e); }
    try {
        if (pageCount <= 1) {
            setProgressText(0, 0, 'Load Finished');
            return;
        }
        const failedPages = new Set();
        for (let i = 2; i <= pageCount; ++i) {
            if (!state.shouldLoading || isStale(gen)) break;
            if (i === currentP) continue; // duplicate-page prevention (start page)
            l(`load page ${i} ...`);
            const ok = await fetchAndParse(buildPageUrl(baseUrl, i), gen);
            if (isStale(gen)) return;
            if (!state.shouldLoading) break; // user aborted mid-request
            if (!ok) failedPages.add(i);
            setProgressText(i, pageCount);
            await sleep(1000);
        }
        if (isStale(gen)) return;
        if (!state.shouldLoading) {
            setProgressText(0, 0, 'Load Aborted Now');
        } else if (failedPages.size) {
            setProgressText(0, 0, `finished with failures: page(s) ${[...failedPages].join(', ')}`);
        } else {
            setProgressText(0, 0, 'Load Finished');
        }
    } finally {
        if (!isStale(gen)) state.loadingBusy = false;
    }
}

// Bounded, observable fetch+parse of one result page. Resolves true when the
// page was merged, false on permanent failure or cancellation.
async function fetchAndParse(url, gen) {
    for (let attempt = 0; attempt < MAX_PAGE_FETCH_RETRIES; attempt++) {
        if (!state.shouldLoading || isStale(gen)) return false;
        let response;
        try {
            response = await fetchWithTimeout(url, PAGE_FETCH_TIMEOUT_MS);
        } catch (e) {
            if (isStale(gen) || !state.shouldLoading) return false; // cancellation: not an error
            l(`page fetch network error (attempt ${attempt + 1}): ${e}`);
            if (attempt + 1 < MAX_PAGE_FETCH_RETRIES && !(await backoffWait(attempt, null, gen))) return false;
            continue;
        }

        if (response.ok) {
            const htmlText = await safeText(response);
            if (isStale(gen) || !state.shouldLoading) return false;
            if (!htmlText || !/<(div|ul|li|a)[\s>]/i.test(htmlText)) {
                l('page fetch: unexpected payload shape');
                return false; // not retryable-looking
            }
            if (!mergePageIntoDom(htmlText, gen)) return false;
            return true;
        }

        const status = response.status;
        l(`page fetch HTTP ${status} (attempt ${attempt + 1})`);
        if (status === 404 || status === 422) return false; // permanent for this URL
        if (status === 403) return false;                    // rate/auth wall: stop, user intervenes
        if (status === 429 || status >= 500) {
            if (attempt + 1 < MAX_PAGE_FETCH_RETRIES &&
                !(await backoffWait(attempt, safeHeader(response, 'retry-after'), gen))) return false;
            continue;
        }
        return false; // other 4xx: permanent
    }
    l(`page fetch failed after ${MAX_PAGE_FETCH_RETRIES} attempts: ${url}`);
    return false;
}

async function fetchWithTimeout(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const outerSignal = newAbortSignal();
    const onOuterAbort = () => ctrl.abort();
    outerSignal.addEventListener('abort', onOuterAbort);
    try {
        return await fetch(url, { signal: ctrl.signal, cache: 'no-store' });
    } finally {
        clearTimeout(timer);
        try { outerSignal.removeEventListener('abort', onOuterAbort); } catch (e) { l(e); }
    }
}

async function safeHeader(response, name) {
    try { return response.headers && response.headers.get ? response.headers.get(name) : null; }
    catch (e) { return null; }
}

async function backoffWait(attempt, retryAfter, gen) {
    let waitMs = Math.min(1000 * Math.pow(2, attempt), MAX_RETRY_WAIT_MS);
    const ra = parseFloat(retryAfter);
    if (Number.isFinite(ra) && ra > 0) {
        waitMs = Math.min(ra * 1000, MAX_RETRY_WAIT_MS);
    }
    waitMs += Math.floor(Math.random() * 250); // jitter
    if (isStale(gen) || !state.shouldLoading) return false;
    const signal = newAbortSignal();
    if (signal.aborted) return false;
    // Accumulate scheduled wait time (interruptible at each step) rather than
    // spinning on wall clock, so long waits remain cancellable.
    let waited = 0;
    while (waited < waitMs) {
        if (isStale(gen) || !state.shouldLoading || signal.aborted) return false;
        const step = Math.min(250, waitMs - waited);
        await sleep(step);
        waited += step;
    }
    return !isStale(gen) && state.shouldLoading && !signal.aborted;
}

async function safeText(response) {
    try { return await response.text(); } catch (e) { l(e); return ''; }
}

// Parse a fetched page with DOMParser (never injected live), merge its items
// into the grouped view, refresh file counts and page total.
function mergePageIntoDom(htmlText, gen) {
    if (isStale(gen)) return false;
    const doc = new DOMParser().parseFromString(htmlText, 'text/html');
    const variant = activeVariant(doc);
    if (!variant) {
        l('merged page: unknown DOM variant');
        return false;
    }
    const srcContainer = variant.container(doc);
    const srcItems = variant.items(doc, srcContainer);
    if (!srcItems.length) return false;

    const groupsWrap = document.getElementById('gbrGroups');
    if (!groupsWrap) {
        l('grouped view missing during merge');
        return false;
    }

    let merged = 0;
    let skipped = 0;
    for (const itemNode of srcItems) {
        if (isStale(gen)) return false;
        const info = extractItem(itemNode);
        if (!info || !info.repoName || !info.repoName.includes('/')) { skipped++; continue; }
        const canonical = canonicalRepoId(info.repoName);
        let g = groupRegistry.get(canonical);
        if (!g) {
            g = { repoName: info.repoName, count: 0, node: buildGroupNode(info.repoName) };
            groupRegistry.set(canonical, g);
            groupsWrap.appendChild(g.node);
        }
        const body = el('div', { cls: 'gbr-file-item' });
        body.appendChild(adoptIntoLiveDocument(itemNode));
        g.node.appendChild(body); // appends keep file order == result order
        g.count += 1;
        merged++;
    }

    for (const g of groupRegistry.values()) {
        updateContentTableItem(g.repoName, g.count);
    }

    // page total may grow as GitHub reveals later pagination links
    const liveVariant = activeVariant(document);
    if (liveVariant) pageCount = Math.max(pageCount, getPageTotalCount(liveVariant));

    l(`merged page: ${merged} item(s), ${skipped} skipped`);
    return merged > 0;
}

// ---------------------------------------------------------------------------
// Repository metadata (bounded concurrency + cache + validation)
// ---------------------------------------------------------------------------
function queueRepoInfo(repoName) {
    const canonical = canonicalRepoId(repoName);
    const hit = repoMetaCache.get(canonical);
    if (hit) return hit; // no duplicate metadata requests
    const p = new Promise((resolve) => {
        metaQueue.pending.push({ repoName, resolve });
        pumpMetaQueue();
    });
    repoMetaCache.set(canonical, p);
    return p;
}

function pumpMetaQueue() {
    while (metaQueue.running < REPO_META_CONCURRENCY && metaQueue.pending.length) {
        const { repoName, resolve } = metaQueue.pending.shift();
        metaQueue.running++;
        const gen = state.generation;
        fetchRepoInfo(repoName, gen)
            .then(info => resolve(info || null))
            .catch(e => { l(e); resolve(null); })
            .finally(() => {
                metaQueue.running--;
                pumpMetaQueue();
            });
    }
}

async function fetchRepoInfo(repoName, gen) {
    let info = await getRepoInfoByApi(repoName);
    if (info) return info;
    if (isStale(gen)) return null;
    // Fallback HTML scraping only when the API path failed (rate limit,
    // renamed/private repo returns valid JSON anyway). Now DOMParser-based.
    return await getRepoInfoByFetchHtml(repoName);
}

function validateRepoApiPayload(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    if (data.message != null && data.stargazers_count === undefined) return null; // error payload
    const stars = Number.isFinite(data.stargazers_count) ? data.stargazers_count : null;
    const language = (typeof data.language === 'string' && data.language.length && data.language.length < 100)
        ? data.language : null;
    if (stars === null && language === null) return null;
    return { stars, language };
}

async function getRepoInfoByApi(repoName) {
    try {
        l(`try to getRepoInfoByApi: ${repoName}`);
        const response = await fetchWithTimeout(
            `https://api.github.com/repos/${encodeRepoPath(repoName)}`, REPO_META_TIMEOUT_MS);
        if (!response.ok) {
            l(`repo api HTTP ${response.status} for ${repoName}`);
            return false;
        }
        const data = await safeJson(response);
        return validateRepoApiPayload(data) || false;
    } catch (e) {
        l(e);
        return false;
    }
}

async function safeJson(response) {
    try { return await response.json(); } catch (e) { l(e); return null; }
}

// Fallback repo-page parse via DOMParser instead of brittle regexes.
async function getRepoInfoByFetchHtml(repoName) {
    try {
        l(`try to getRepoInfoByFetchHtml: ${repoName}`);
        const response = await fetchWithTimeout(
            `https://github.com/${encodeRepoPath(repoName)}`, REPO_META_TIMEOUT_MS);
        if (!response.ok) return false;
        const htmlText = await safeText(response);
        if (!htmlText) return false;
        const doc = new DOMParser().parseFromString(htmlText, 'text/html');

        let stars = null;
        const starLink = doc.querySelector('a#repo-stars-counter-star, a[href$="/stargazers"]');
        if (starLink) {
            const raw = (starLink.getAttribute('title') || starLink.textContent || '').trim();
            const parsed = parseCompactCount(raw);
            if (parsed != null) stars = parsed;
        }
        let language = null;
        for (const langEl of doc.querySelectorAll('a[href*="/search?l="] span, .Text-language span')) {
            const t = (langEl.textContent || '').trim();
            if (t && t.length < 40) { language = t; break; }
        }
        if (stars === null && !language) return false;
        return { stars, language: language || undefined };
    } catch (e) {
        l(e);
        return false;
    }
}

function parseCompactCount(text) {
    const t = String(text).replace(/,/g, '').trim();
    const m = t.match(/^([\d.]+)\s*k$/i);
    if (m) return Math.round(parseFloat(m[1]) * 1000);
    const n = parseInt(t, 10);
    return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// Progress / controls
// ---------------------------------------------------------------------------
function setProgressText(current, total, content = false) {
    const els = document.getElementById('loadTextNode');
    if (!els) return;
    const btn = document.getElementById('btnAbortLoading');
    if (content) {
        if (btn) btn.remove();
        els.setAttribute('style', 'text-align: center;width: 100%;float:left;line-height: 30px;');
        els.textContent = `${els.textContent}. ${content}`;
    } else {
        els.textContent = `Load ${current}/${total} Page`;
    }
}

function abortLoading() {
    state.shouldLoading = false;
    // Actual cancellation: abort in-flight requests and retry waits.
    cancelInFlight();
    const btn = document.getElementById('btnAbortLoading');
    if (btn) btn.textContent = 'Aborting...';
}

function toTop() {
    window.scrollTo(0, 0);
}
function toButtom() {
    window.scrollTo(0, document.body.scrollHeight);
}
function expandAll() {
    const els = document.querySelectorAll('.details-node');
    for (let i = 0; i < els.length; i++) {
        els[i].setAttribute('open', '');
    }
}
function collapseAll() {
    const els = document.querySelectorAll('.details-node');
    for (let i = 0; i < els.length; i++) {
        els[i].removeAttribute('open');
    }
}

function removeElementsByClass(className) {
    // querySelectorAll-based (no live-collection while-loop dependence)
    const nodes = document.querySelectorAll('*.' + className);
    for (const n of nodes) {
        try { n.parentNode.removeChild(n); } catch (e) { l(e); }
    }
}

// ---------------------------------------------------------------------------
// Bootstrap
// ---------------------------------------------------------------------------
patchHistoryOnce();
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => tryInit(), { once: true });
}
tryInit();

// expose for tests only (no-op in the browser)
if (typeof __GBR_TEST_EXPORTS__ !== 'undefined') {
    __GBR_TEST_EXPORTS__.push({
        variants, activeVariant, extractItem, startGroupByRepo, showMore,
        fetchAndParse, buildPageUrl, getPageTotalCount, tryInit, handleNavigation,
        isSupportThePage, contextKey, compareVersions, checkUpdate, initUI,
        getLangIcon, groupKey, canonicalRepoId, getRepoAnchorId, sidebarLiId,
        fileCounterSpanId, groupCounterId, queueRepoInfo, fetchRepoInfo,
        getRepoInfoByFetchHtml, initSidePanel,
        validateRepoApiPayload, mergePageIntoDom, parseCompactCount,
        state, groupRegistry, repoMetaCache, setProgressText, abortLoading,
        waitForCodeResults, updateContentTableItem,
    });
}
