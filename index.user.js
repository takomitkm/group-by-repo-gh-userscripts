// ==UserScript==
// @name         Group by repo on github
// @namespace    https://github.com/foamzou/group-by-repo-on-github
// @version      0.3.2
// @description  When you search code using github, this script can help you group by repo
// @author       foamzou
// @match        https://github.com/search?*
// @grant        none
// @homepageURL  https://github.com/takomitkm/group-by-repo-gh-userscripts
// @supportURL   https://github.com/takomitkm/group-by-repo-gh-userscripts/issues
// @updateURL    https://raw.githubusercontent.com/takomitkm/group-by-repo-gh-userscripts/main/index.user.js
// @downloadURL  https://raw.githubusercontent.com/takomitkm/group-by-repo-gh-userscripts/main/index.user.js
// ==/UserScript==
'use strict';

// ---------------------------------------------------------------------------
// Constants & module state
// ---------------------------------------------------------------------------
const ContentTableUlNodeId = 'contentTableUl';
const BtnGroupById = 'btnGroupBy';
// Keep SCRIPT_VERSION in sync with the @version metadata above.
const SCRIPT_VERSION = '0.3.2';
const UPDATE_CHECK_URL = 'https://raw.githubusercontent.com/takomitkm/group-by-repo-gh-userscripts/main/index.user.js';
const RAW_FILE_BASE = 'https://raw.githubusercontent.com/takomitkm/group-by-repo-gh-userscripts/main/';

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
// Module state for the multi-page merge, mirroring `pageCount`: the search
// page currently rendered (`currentPage`) and, for every successfully loaded
// page, its ordered result items (`pageResults`, entries {p, items}). The
// grouped view is rebuilt from these ordered page records, which is what
// preserves GitHub's native global order no matter which page grouping
// started from and which page is fetched later.
let currentPage = 1;
let pageResults = [];
// Unparseable cards from fetched pages: kept visible (never dropped), each
// { p, node } in page order, re-rendered with the grouped view.
let unparsedRecords = [];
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
// All knowledge about GitHub's current React search page markup lives here
// (plus extractItem below), with explicit detection and structural fallbacks.
// The pre-2023 Bootstrap layout was removed on 2026-12-26 after verifying no
// legacy entry point remains on github.com: live anonymous pages and GitHub's
// shipped blackbird-search bundle contain none of the old selectors.
//
// Verification status of each selector (recorded 2026-12-26):
//  - VERIFIED: confirmed against GitHub's first-party blackbird-search React
//    bundle (data-testid literals + CodeResult/List JSX) and live anonymous
//    SSR HTML of the same app shell (repositories/issues pages). The code
//    type itself is login-gated for anonymous HTML, but the bundle is the
//    exact code that renders it.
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
            // VERIFIED: each code result is a div with a codeResultWrapper-
            // prefixed CSS-module class. GitHub can nest "duplicate files"
            // cards inside another result, so collect all matching wrappers
            // in document order (fallback: direct div children with a blob
            // link, excluding the non-result duplicateInfoBar).
            const cards = container.querySelectorAll('div[class*="codeResultWrapper"]');
            if (cards && cards.length) return [...cards];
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
    if (!/^https:\/\/raw\.githubusercontent\.com\/takomitkm\/group-by-repo-gh-userscripts\/main\/lang-icon\/[a-z0-9._-]+\.png$/.test(url)) {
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
    pageResults = [];
    unparsedRecords = [];
    pageOutcomes.clear();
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
// Returns { repoName } or null. Repository identity comes from the verified
// file-link URL structure ("/owner/repo/blob/<sha>/<path>"), never from file
// path segments alone, so repo links and file links cannot be confused.
function extractItem(item) {
    try {
        const fileA = item.querySelector('[data-testid="link-to-search-result"]') ||
            item.querySelector('a[href*="/blob/"]');
        if (!fileA) return null;
        const href = fileA.getAttribute('href') || '';
        const m = href.match(/^\/([^/]+\/[^/]+)\/(?:blob|tree)\//);
        return m ? { repoName: m[1] } : null;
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
        currentPage = currentPFromUrl();
        // The page currently in the DOM is the starting page of the merge; its
        // items are already in native order, so keep them as the first record.
        pageResults = [{ p: currentPage, items: parsed }];
        unparsedRecords = [];
        pageOutcomes.clear();
        const groupsWrap = el('div', { id: 'gbrGroups' });
        buildGroupedViewInto(groupsWrap, parsed);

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

function showNotice(text, append = false) {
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
    // Append (rather than overwrite) notices: page-1 leftovers and per-page
    // pagination gaps are separate facts the user must see together.
    if (append && wrap.textContent) wrap.textContent += ' | ' + text;
    else wrap.textContent = text;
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

function removeSourcePagination(variant) {
    // In-SPA pagination links reload the whole page and lose the grouping.
    try {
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
function getPageTotalCount(variant, doc = document) {
    try {
        const nav = variant.pagination(doc);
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

// The page number carried by the search URL ('p' param); 1 when absent.
function currentPFromUrl() {
    try {
        const n = parseInt(new URL(location.href).searchParams.get('p'), 10);
        if (Number.isFinite(n) && n >= 1) return n;
    } catch (e) { l(e); }
    return 1;
}

// Build the grouped view (groups in first-appearance order, files in
// first-appearance order inside each group) from an ordered item list.
function buildGroupedViewInto(groupsWrap, orderedItems) {
    groupRegistry.clear();
    while (groupsWrap.firstChild) groupsWrap.removeChild(groupsWrap.firstChild);
    for (const { itemNode, repoName } of orderedItems) {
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
}

// Rebuild the mounted grouped view from pageResults, which are kept in page
// order (1, 2, 3, ...) so the result sequence always matches GitHub's native
// global order even when pages were fetched in a different order.
function rebuildGroupedView() {
    const groupsWrap = document.getElementById('gbrGroups');
    if (!groupsWrap) {
        l('grouped view missing during rebuild');
        return false;
    }
    const orderedItems = [];
    for (const entry of pageResults) {
        for (const item of entry.items) orderedItems.push(item);
    }
    buildGroupedViewInto(groupsWrap, orderedItems);
    for (const g of groupRegistry.values()) {
        updateContentTableItem(g.repoName, g.count);
    }
    // Re-append unparsed cards (kept visible, never dropped) after the groups.
    if (unparsedRecords.length) {
        const wrap = el('div', { id: 'gbrUnparsed' });
        for (const record of unparsedRecords) {
            const body = el('div', { cls: 'gbr-file-item gbr-unparsed' });
            body.appendChild(record.node.cloneNode(true));
            wrap.appendChild(body);
        }
        groupsWrap.appendChild(wrap);
    }
    return true;
}

async function showMore(gen) {
    if (isStale(gen) || state.loadingBusy) return;
    state.loadingBusy = true;
    const baseUrl = location.href; // freeze the search context for all pages
    try {
        if (pageCount <= 1) {
            setProgressText(0, 0, 'Load Finished');
            return;
        }
        // Plan the full page order (1..pageCount), not just "after page 2":
        // starting from p=2/p=3 must still load the earlier pages, and the
        // current page is already in the DOM so it is never requested again.
        const failedPages = new Set();
        const partialPages = new Set();
        for (let i = 1; i <= pageCount; ++i) {
            if (!state.shouldLoading || isStale(gen)) break;
            if (i === currentPage) continue; // duplicate-page prevention (start page)
            l(`load page ${i} ...`);
            const ok = await fetchAndParse(buildPageUrl(baseUrl, i), gen);
            if (isStale(gen)) return;
            if (!state.shouldLoading) break; // user aborted mid-request
            const outcome = pageOutcomes.get(i);
            if (!ok) failedPages.add(i);
            else if (outcome && outcome.kind === 'partial') partialPages.add(i);
            setProgressText(i, pageCount);
            await sleep(1000);
        }
        if (isStale(gen)) return;
        if (!state.shouldLoading) {
            setProgressText(0, 0, 'Load Aborted Now');
        } else if (failedPages.size || partialPages.size) {
            // Report gaps explicitly instead of presenting an incomplete view
            // as complete. Distinguish request failures from page-structure
            // problems, fully-unparseable pages, and partially-parsed pages.
            const kindOf = p => (pageOutcomes.get(p) || {}).kind;
            const reqFailed = [...failedPages].filter(p => kindOf(p) === 'request-failed');
            const unrecognized = [...failedPages].filter(p => kindOf(p) === 'unrecognized');
            const unparseable = [...failedPages].filter(p => kindOf(p) === 'unparseable');
            const partial = [...partialPages];
            const parts = [];
            if (reqFailed.length) parts.push(`page(s) ${reqFailed.join(', ')} failed to load`);
            if (unrecognized.length) parts.push(`page(s) ${unrecognized.join(', ')} had an unrecognized page structure`);
            if (unparseable.length) parts.push(`page(s) ${unparseable.join(', ')} contained only unparseable results`);
            if (partial.length) parts.push(`page(s) ${partial.join(', ')} partially parsed`);
            const summary = parts.join('; ');
            setProgressText(0, 0, `finished with failures: ${summary}`);
            showNotice(`Incomplete results: ${summary}`, true);
        } else {
            setProgressText(0, 0, 'Load Finished');
        }
    } finally {
        if (!isStale(gen)) state.loadingBusy = false;
    }
}

// Page number carried by a page URL ('p' param); 1 when absent.
function pageNumFromUrl(url) {
    try {
        const n = parseInt(new URL(url, location.origin).searchParams.get('p'), 10);
        if (Number.isFinite(n) && n >= 1) return n;
    } catch (e) { l(e); }
    return 1;
}

// Outcome of the most recent load attempt per page number:
// { kind: 'ok' | 'partial' | 'unparseable' | 'unrecognized' | 'request-failed',
//   parsed, skipped, detail }. Lets showMore report *why* a page is incomplete
// instead of lumping every failure together.
const pageOutcomes = new Map();
function recordPageOutcome(page, outcome) {
    pageOutcomes.set(page, outcome);
}

// Bounded, observable fetch+parse of one result page. Resolves true when the
// page contributed at least one parsed result, false on permanent failure or
// cancellation. Detailed classification lives in pageOutcomes.
async function fetchAndParse(url, gen) {
    const page = pageNumFromUrl(url);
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
                recordPageOutcome(page, { kind: 'unrecognized', parsed: 0, skipped: 0, detail: 'unexpected payload shape' });
                return false; // not retryable-looking
            }
            return mergePageIntoDom(htmlText, gen, page);
        }

        const status = response.status;
        l(`page fetch HTTP ${status} (attempt ${attempt + 1})`);
        if (status === 404 || status === 422) {
            recordPageOutcome(page, { kind: 'request-failed', parsed: 0, skipped: 0, detail: `HTTP ${status}` });
            return false; // permanent for this URL
        }
        if (status === 403) {
            recordPageOutcome(page, { kind: 'request-failed', parsed: 0, skipped: 0, detail: `HTTP ${status}` });
            return false; // rate/auth wall: stop, user intervenes
        }
        if (status === 429 || status >= 500) {
            if (attempt + 1 < MAX_PAGE_FETCH_RETRIES &&
                !(await backoffWait(attempt, safeHeader(response, 'retry-after'), gen))) return false;
            continue;
        }
        recordPageOutcome(page, { kind: 'request-failed', parsed: 0, skipped: 0, detail: `HTTP ${status}` });
        return false; // other 4xx: permanent
    }
    l(`page fetch failed after ${MAX_PAGE_FETCH_RETRIES} attempts: ${url}`);
    recordPageOutcome(page, { kind: 'request-failed', parsed: 0, skipped: 0, detail: `failed after ${MAX_PAGE_FETCH_RETRIES} attempts` });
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

// Parse a fetched page with DOMParser (never injected live). Parsed items are
// recorded as a page-ordered result set (pageResults) and the grouped view is
// rebuilt in page order, so native global order is preserved regardless of the
// order pages were fetched. Unparseable cards are never dropped: they are kept
// as a page-ordered record and shown as a visible notice.
function mergePageIntoDom(htmlText, gen, pageNum = null) {
    if (isStale(gen)) return false;
    const page = Number.isFinite(pageNum) ? pageNum : currentPage;
    const doc = new DOMParser().parseFromString(htmlText, 'text/html');
    const variant = activeVariant(doc);
    if (!variant) {
        l('merged page: unknown DOM variant');
        recordPageOutcome(page, { kind: 'unrecognized', parsed: 0, skipped: 0, detail: 'unknown DOM variant' });
        return false;
    }
    const srcContainer = variant.container(doc);
    const srcItems = variant.items(doc, srcContainer);
    if (!srcItems.length) {
        l(`merged page ${page}: no result cards found`);
        recordPageOutcome(page, { kind: 'unrecognized', parsed: 0, skipped: 0, detail: 'no result cards' });
        return false;
    }

    const groupsWrap = document.getElementById('gbrGroups');
    if (!groupsWrap) {
        l('grouped view missing during merge');
        recordPageOutcome(page, { kind: 'unrecognized', parsed: 0, skipped: 0, detail: 'grouped view missing' });
        return false;
    }

    // Collect parsed items in native order for this page; isolate per-card
    // parse failures so one bad card never drops the rest of the page.
    const parsedItems = [];
    const unparsedNodes = [];
    for (const itemNode of srcItems) {
        if (isStale(gen)) return false;
        let info = null;
        try {
            info = extractItem(itemNode);
        } catch (e) {
            l(e);
            info = null;
        }
        if (!info || !info.repoName || !info.repoName.includes('/')) {
            unparsedNodes.push(itemNode);
            continue;
        }
        parsedItems.push({ itemNode: adoptIntoLiveDocument(itemNode), repoName: info.repoName });
    }

    if (parsedItems.length) {
        // Record the page's parsed items; replace any prior record for the
        // same page so a retry does not duplicate results.
        pageResults = pageResults.filter(entry => entry.p !== page);
        pageResults.push({ p: page, items: parsedItems });
        pageResults.sort((a, b) => a.p - b.p);
    }

    // Unparseable cards are kept visible (never silently discarded): record
    // them by page so they are re-rendered alongside the grouped view.
    if (unparsedNodes.length) {
        unparsedRecords = unparsedRecords.filter(record => record.p !== page);
        for (const node of unparsedNodes) {
            unparsedRecords.push({ p: page, node: adoptIntoLiveDocument(node) });
        }
        unparsedRecords.sort((a, b) => a.p - b.p);
        showNotice(`${unparsedNodes.length} result(s) on page ${page} could not be parsed and were left visible`, true);
    }

    if (parsedItems.length || unparsedNodes.length) {
        rebuildGroupedView();
    }

    // page total may grow as GitHub reveals later pagination links
    const liveVariant = activeVariant(document);
    if (liveVariant) pageCount = Math.max(pageCount, getPageTotalCount(liveVariant));
    pageCount = Math.max(pageCount, getPageTotalCount(variant, doc));

    const merged = parsedItems.length;
    const skipped = unparsedNodes.length;
    l(`merged page: ${merged} item(s), ${skipped} skipped`);
    if (merged > 0 && skipped > 0) {
        recordPageOutcome(page, { kind: 'partial', parsed: merged, skipped, detail: `${skipped} result(s) unparsed` });
    } else if (merged > 0) {
        recordPageOutcome(page, { kind: 'ok', parsed: merged, skipped: 0, detail: '' });
    } else {
        recordPageOutcome(page, { kind: 'unparseable', parsed: 0, skipped, detail: `all ${skipped} result(s) unparsed` });
    }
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
    if (isStale(gen)) return null;
    // Stars/language are optional; the unauthenticated REST API is the only
    // supported source. A repo-page HTML fallback was removed on 2026-12-26
    // after live checks showed GitHub no longer renders those DOM anchors.
    return await getRepoInfoByApi(repoName);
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
        initSidePanel, validateRepoApiPayload, mergePageIntoDom,
        state, groupRegistry, repoMetaCache, setProgressText, abortLoading,
        waitForCodeResults, updateContentTableItem,
    });
}
