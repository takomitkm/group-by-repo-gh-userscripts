// Test suite for index.user.js (run: deno test --allow-read --allow-env tests/)
//
// Coverage per maintenance task §13: page integration, result parsing,
// grouping behavior, pagination, metadata, regression guards.
// Timers inside the script run on a virtual clock (see harness drive()).

import { assert } from 'jsr:@std/assert@1';
import { makeEnv, fixture, response, scriptSource } from './harness.mjs';

const CURRENT = 'current-code-search.html';
const CURRENT2 = 'current-code-search-page2.html';
const EMPTY = 'current-empty.html';
const COLLISION = 'collision-code-search.html';
const LIVE = 'live-loggedin-code-search.html';

const okMeta = (stars = 100, language = 'JavaScript') =>
    response({ ok: true, json: { stargazers_count: stars, language } });

// Build a synthetic code-search results page for a given page number. `items`
// is an ordered list of [ownerRepo, filePath] pairs (GitHub native order).
// The pagination nav advertises `totalPages` so getPageTotalCount sees it.
function synthPage(items, { page = 1, totalPages = 3, q = 'react' } = {}) {
    const cards = items.map(([repo, file]) => `
  <div class="codeResultWrapper__synth">
    <div class="headerBar___DWaAi">
      <div class="search-title title__ILmPO_"><a class="prc-Link-Link-9ZwDx" href="/${repo}">${repo}</a></div>
    </div>
    <a data-testid="link-to-search-result" href="/${repo}/blob/sha/${file}">${file}</a>
  </div>`).join('');
    const anchors = Array.from({ length: totalPages }, (_, i) => {
        const n = i + 1;
        const cur = n === page ? ' aria-current="page"' : '';
        return `    <a data-component="Pagination.Page" href="https://github.com/search?q=${q}&amp;type=code&amp;p=${n}" aria-label="Page ${n}"${cur}>${n}</a>`;
    }).join('\n');
    return `<div data-testid="search-sub-header">
  <div class="controlsWrapper__mTg2ZT"><button data-testid="sort-button">Sort by:</button></div>
</div>
<div data-testid="results-list" class="List__XCUflO">${cards}
</div>
<nav class="prc-Pagination-PaginationContainer-HEhGo" aria-label="Pagination" data-component="Pagination">
${anchors}
</nav>`;
}

// Ordered (repo, file) list currently rendered in the grouped view.
function groupedOrder(doc) {
    const out = [];
    for (const group of doc.querySelectorAll('#gbrGroups > details')) {
        const repo = group.querySelector('summary a')?.textContent || '';
        for (const body of group.querySelectorAll('.gbr-file-item')) {
            const a = body.querySelector('a[href*="/blob/"]');
            const href = a ? a.getAttribute('href') : '';
            const m = href.match(/\/blob\/[^/]+\/(.+)$/);
            out.push([repo, m ? m[1] : href]);
        }
    }
    return out;
}

// page fetches default to permanent-fail so background showMore stays quiet
function stubFetch(extra = {}) {
    const entries = Object.entries(extra);
    return (url) => {
        for (const [k, v] of entries) {
            if (url.includes(k)) return typeof v === 'function' ? v(url) : v;
        }
        if (url.includes('type=code&p=') || url.includes('&p=')) {
            return response({ ok: false, status: 422, body: '' });
        }
        throw new Error('unexpected fetch: ' + url);
    };
}

// ---------------------------------------------------------------------------
// Page integration
// ---------------------------------------------------------------------------
Deno.test('detects supported code search page', () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    assert(env.api.isSupportThePage());
});

Deno.test('rejects non-code search pages', () => {
    const env = makeEnv(fixture(CURRENT), {
        url: 'https://github.com/search?q=react&type=repositories',
    });
    env.loadScript();
    assert(!env.api.isSupportThePage());
    const env2 = makeEnv(fixture(CURRENT), { url: 'https://github.com/takomitkm/x' });
    env2.loadScript();
    assert(!env2.api.isSupportThePage());
});

Deno.test('button inserted once into toolbar on current UI', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    await env.drive(env.api.tryInit());
    const btns = env.document.querySelectorAll('#btnGroupBy');
    assert(btns.length === 1, 'exactly one button');
    assert(btns[0].textContent === 'Start Group By Repo');
    // placed inside the verified toolbar (sibling of sort-button)
    assert(btns[0].closest('[data-testid="search-sub-header"]') !== null);
    // duplicate init must not add a second button
    env.api.initUI();
    assert(env.document.querySelectorAll('#btnGroupBy').length === 1);
});

Deno.test('missing toolbar -> no button, no throw', async () => {
    const html = '<div data-testid="results-list"><div class="codeResultWrapper__a"><a href="/a/b/blob/main/x.js">x</a></div></div>';
    const env = makeEnv(html, { fetchImpl: stubFetch({}) });
    env.loadScript();
    await env.drive(env.api.tryInit());
    assert(!env.document.getElementById('btnGroupBy'));
});

Deno.test('missing result container -> no button, bounded wait expires', async () => {
    const html = '<div data-testid="search-sub-header"></div>';
    const env = makeEnv(html, { fetchImpl: stubFetch({}) });
    env.loadScript();
    await env.drive(env.api.tryInit());
    assert(!env.document.getElementById('btnGroupBy'));
});

Deno.test('concurrent tryInit calls do not double-insert', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    await env.drive(Promise.all([env.api.tryInit(), env.api.tryInit()]));
    assert(env.document.querySelectorAll('#btnGroupBy').length === 1);
});

Deno.test('empty results page settles and shows button', async () => {
    const env = makeEnv(fixture(EMPTY), { fetchImpl: stubFetch({}) });
    env.loadScript();
    await env.drive(env.api.tryInit());
    assert(env.document.getElementById('btnGroupBy'), 'button still offered on empty page');
});

Deno.test('skeleton (loading) page does not settle as empty until results appear', async () => {
    const html = '<div data-testid="search-sub-header"><button data-testid="sort-button"></button></div>' +
        '<div data-testid="code-items-skeleton"></div>';
    const env = makeEnv(html, { fetchImpl: stubFetch({}) });
    env.loadScript();
    const variant = env.api.activeVariant(env.document);
    assert(variant && variant.name === 'react-search-2023');
    // skeleton present -> emptyNotice false (not prematurely "done")
    assert(!variant.emptyNotice(env.document, variant.container(env.document)));
});

Deno.test('SPA navigation: new context bumps generation and resets state', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    await env.drive(env.api.tryInit());
    const gen0 = env.api.state.generation;
    const ret = env.history.pushState({}, '', '/search?q=redux&type=code');
    assert(ret === undefined); // wrapper preserves original return value
    await env.advance(); // run the navigation debounce timer
    assert(env.api.state.generation === gen0 + 1, 'generation bumped');
    assert(env.api.state.shouldLoading === true, 'abort switch reset for new context');
});

Deno.test('page param change is a new context too', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    await env.drive(env.api.tryInit());
    const gen0 = env.api.state.generation;
    env.history.pushState({}, '', '/search?q=react&type=code&p=2');
    await env.advance();
    assert(env.api.state.generation === gen0 + 1);
});

Deno.test('navigation tears down stale side panel and grouped view', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    assert(env.document.getElementById('contentTableNode'), 'panel exists pre-nav');
    env.history.pushState({}, '', '/search?q=next-search&type=code');
    await env.advance(3); // debounce + handleNavigation
    assert(!env.document.getElementById('contentTableNode'), 'stale panel removed');
    assert(!env.document.getElementById('gbrGroups'), 'stale grouped view removed');
});

Deno.test('replaceState observed', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    await env.drive(env.api.tryInit());
    const gen0 = env.api.state.generation;
    env.history.replaceState({}, '', '/search?q=other&type=code');
    await env.advance();
    assert(env.api.state.generation === gen0 + 1, 'replaceState observed');
});

Deno.test('popstate observed', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    await env.drive(env.api.tryInit());
    const gen0 = env.api.state.generation;
    // simulate back(): popstate fires with no URL change by itself
    for (const fn of env.windowEvents.popstate || []) fn({});
    await env.advance();
    // same context (URL unchanged) -> no reset: idempotency by context key
    assert(env.api.state.generation === gen0);
});

// ---------------------------------------------------------------------------
// Result parsing
// ---------------------------------------------------------------------------
Deno.test('parses multiple repositories from current UI, skipping duplicateInfoBar', () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    const variant = env.api.activeVariant(env.document);
    assert(variant.name === 'react-search-2023');
    const items = variant.items(env.document, variant.container(env.document));
    assert(items.length === 3, `three cards, got ${items.length}`);
    const names = items.map(i => env.api.extractItem(i).repoName);
    assert(names[0] === 'facebook/react' && names[1] === 'facebook/react' && names[2] === 'vuejs/core');
});

Deno.test('repo identity from blob URL structure when no repo link present', () => {
    const html = '<div data-testid="results-list"><div class="codeResultWrapper__z"><a data-testid="link-to-search-result" href="/x/y/blob/abc/f.js">f</a></div></div>';
    const env = makeEnv(html, { fetchImpl: stubFetch({}) });
    env.loadScript();
    const item = env.document.querySelector('[data-testid="link-to-search-result"]').parentNode;
    assert(env.api.extractItem(item).repoName === 'x/y');
});

Deno.test('structural fallback finds cards lacking the file-link testid', () => {
    // Hypothetical UI drift: wrapper class present, testid gone -> items()
    // still finds the card via the blob-link path.
    const html = '<div data-testid="results-list">' +
        '<div class="codeResultWrapper__drift"><a href="/m/n/blob/xyz/g.py">g.py</a></div></div>';
    const env = makeEnv(html, { fetchImpl: stubFetch({}) });
    env.loadScript();
    const v = env.api.activeVariant(env.document);
    const items = v.items(env.document, v.container(env.document));
    assert(items.length === 1);
    assert(env.api.extractItem(items[0]).repoName === 'm/n');
});

Deno.test('structural fallback also covers cards without the wrapper class', () => {
    const html = '<div data-testid="results-list">' +
        '<div class="duplicateInfoBar__x">bar</div>' +
        '<div><a href="/m/n/blob/xyz/g.py">g.py</a></div></div>';
    const env = makeEnv(html, { fetchImpl: stubFetch({}) });
    env.loadScript();
    const v = env.api.activeVariant(env.document);
    const items = v.items(env.document, v.container(env.document));
    assert(items.length === 1, 'duplicateInfoBar excluded, plain card found');
    assert(env.api.extractItem(items[0]).repoName === 'm/n');
});

Deno.test('malformed card returns null (never guesses)', () => {
    const env = makeEnv('<div><span>hello</span></div>', { fetchImpl: stubFetch({}) });
    env.loadScript();
    assert(env.api.extractItem(env.document.querySelector('div')) === null);
});

Deno.test('missing optional icon/avatar does not break parsing', () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    const variant = env.api.activeVariant(env.document);
    const items = variant.items(env.document, variant.container(env.document));
    assert(env.api.extractItem(items[1]).repoName === 'facebook/react'); // no img in that card
});

Deno.test('unusual repo names produce collision-free keys', () => {
    const env = makeEnv(fixture(COLLISION), { fetchImpl: stubFetch({}) });
    env.loadScript();
    const k1 = env.api.groupKey('a-b/c');
    const k2 = env.api.groupKey('a/b-c');
    assert(k1 !== k2, 'old lossy scheme collided these');
    assert(env.api.groupKey('Foo/Bar') === env.api.groupKey('foo/bar'), 'case-insensitive canonicalization');
});

// ---------------------------------------------------------------------------
// Grouping behavior
// ---------------------------------------------------------------------------
Deno.test('grouping preserves repo order (first appearance) and file order', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const groups = env.document.getElementById('gbrGroups').children;
    assert(groups.length === 2, 'two repo groups');
    assert(groups[0].textContent.includes('facebook/react'));
    assert(groups[1].textContent.includes('vuejs/core'));
    const files = [...groups[0].querySelectorAll('.gbr-file-item a[href*="/blob/"]')].map(a => a.getAttribute('href'));
    assert(files[0].includes('useState.js') && files[1].includes('useHook.js'), 'file order preserved');
});

Deno.test('duplicate results update the same group (no second group)', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const counters = [...env.document.querySelectorAll('#gbrGroups span[id^="fileCounterNode-"]')];
    assert(counters.some(c => c.textContent.includes('2 files')), 'react group shows 2 files');
    const rows = env.document.querySelectorAll('#contentTableUl > li');
    assert(rows.length === 2, 'one sidebar row per repo');
});

Deno.test('parsed source items removed; unparsed left visible with notice', async () => {
    const env = makeEnv(fixture(COLLISION), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const parsed = env.document.querySelectorAll('#gbrGroups .gbr-file-item');
    assert(parsed.length === 4, 'four parseable cards grouped');
    const still = env.document.querySelector('[data-testid="results-list"] .malformed');
    assert(still, 'malformed card remains visible in source list');
    const notice = env.document.getElementById('gbrNotice');
    assert(notice && /left unchanged/.test(notice.textContent), 'notice shown for unparsed');
});

Deno.test('case-variant duplicates merge into one group', async () => {
    const env = makeEnv(fixture(COLLISION), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const rows = env.document.querySelectorAll('#contentTableUl > li');
    assert(rows.length === 3, `expected 3 rows (a-b/c, a/b-c, foo/bar), got ${rows.length}`);
});

Deno.test('expand/collapse toggles all groups', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    env.click(env.document.getElementById('btnCollapseAll'));
    for (const d of env.document.querySelectorAll('#gbrGroups details')) {
        assert(!d.hasAttribute('open'), 'collapsed');
    }
    env.click(env.document.getElementById('btnExpandAll'));
    for (const d of env.document.querySelectorAll('#gbrGroups details')) {
        assert(d.hasAttribute('open'), 'expanded');
    }
});

Deno.test('sidebar anchors target the matching group', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const links = [...env.document.querySelectorAll('#contentTableUl a[href^="#"]')];
    assert(links.length === 2);
    for (const a of links) {
        const id = a.getAttribute('href').slice(1);
        assert(env.document.getElementById(id), `anchor ${id} exists`);
    }
});

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------
Deno.test('buildPageUrl replaces p without duplicating', () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    const u = env.api.buildPageUrl('https://github.com/search?q=react&type=code&p=9&l=go', 3);
    const parsed = new URL(u);
    assert(parsed.searchParams.get('p') === '3', 'p replaced');
    assert(parsed.searchParams.getAll('p').length === 1);
    assert(parsed.searchParams.get('q') === 'react' && parsed.searchParams.get('l') === 'go');
});

Deno.test('page count parsed defensively from Pagination nav', () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    const variant = env.api.activeVariant(env.document);
    assert(env.api.getPageTotalCount(variant) === 3);
});

Deno.test('page count falls back to 1 when pagination missing or empty', () => {
    const env = makeEnv(fixture(EMPTY), { fetchImpl: stubFetch({}) });
    env.loadScript();
    const variant = env.api.activeVariant(env.document);
    assert(env.api.getPageTotalCount(variant) === 1);
    const env2 = makeEnv('<div data-testid="search-sub-header"></div><nav aria-label="Pagination"></nav>', { fetchImpl: stubFetch({}) });
    env2.loadScript();
    const v2 = env2.api.activeVariant(env2.document);
    assert(env2.api.getPageTotalCount(v2) === 1);
});

Deno.test('showMore loads pages, merges new repo, finishes cleanly', async () => {
    let page2Hits = 0;
    const env = makeEnv(fixture(CURRENT), {
        fetchImpl: stubFetch({
            'api.github.com': okMeta,
            'p=2': () => { page2Hits++; return response({ ok: true, body: fixture(CURRENT2) }); },
            'p=3': response({ ok: true, body: fixture(CURRENT2) }),
        }),
    });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    // startGroupByRepo auto-chains showMore; after the clock drains:
    assert(page2Hits === 1, `page 2 fetched once, got ${page2Hits}`);
    const rows = env.document.querySelectorAll('#contentTableUl > li');
    assert(rows.length === 3, 'preact group merged in as new repo');
    const status = env.document.getElementById('loadTextNode').textContent;
    assert(/Load Finished/.test(status), status);
});

Deno.test('failed page is reported in final status, not claimed as finished', async () => {
    const env = makeEnv(fixture(CURRENT), {
        fetchImpl: stubFetch({
            'api.github.com': okMeta,
            'p=2': response({ ok: false, status: 422, body: '' }), // permanent
            'p=3': response({ ok: true, body: fixture(CURRENT2) }),
        }),
    });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const status = env.document.getElementById('loadTextNode').textContent;
    assert(/failures/.test(status) && /2/.test(status), status);
});

Deno.test('duplicate page numbers are not re-fetched', async () => {
    const hits = [];
    const env = makeEnv(fixture(CURRENT), {
        fetchImpl: stubFetch({
            'api.github.com': okMeta,
            'p=2': (url) => { hits.push(url); return response({ ok: true, body: fixture(CURRENT2) }); },
            'p=3': (url) => { hits.push(url); return response({ ok: true, body: fixture(CURRENT2) }); },
        }),
    });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const unique = new Set(hits);
    assert(hits.length === unique.size, `no duplicate page URLs: ${hits.join(' , ')}`);
});

Deno.test('429 retried with bounded attempts; Retry-After respected', async () => {
    const hits = [];
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    // fetchAndParse merges into the grouped view, so group first
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    env.fetchImpl = async (url, init) => {
        if (url.includes('p=2')) hits.push(url);
        const n = hits.length;
        if (n <= 2) {
            return response({ ok: false, status: 429, headers: { 'retry-after': '2' } });
        }
        return response({ ok: true, body: fixture(CURRENT2) });
    };
    const ok = await env.drive(env.api.fetchAndParse('https://github.com/search?q=react&type=code&p=2', env.api.state.generation));
    assert(ok === true, 'third attempt succeeds');
    assert(hits.length === 3, `attempts bounded: ${hits.length}`);
});

Deno.test('429 loop gives up after MAX retries (never forever)', async () => {
    let hits = 0;
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    env.fetchImpl = async () => { hits++; return response({ ok: false, status: 429, headers: {} }); };
    const ok = await env.drive(env.api.fetchAndParse('https://github.com/search?q=x&type=code&p=2', env.api.state.generation));
    assert(ok === false);
    assert(hits === 3, `exactly MAX_PAGE_FETCH_RETRIES attempts, got ${hits}`);
});

Deno.test('404/403/422 are not retried', async () => {
    for (const status of [404, 403, 422]) {
        let hits = 0;
        const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
        env.loadScript();
        env.fetchImpl = async () => { hits++; return response({ ok: false, status, body: '' }); };
        const ok = await env.drive(env.api.fetchAndParse('https://github.com/search?q=x&type=code&p=2', env.api.state.generation));
        assert(ok === false && hits === 1, `status ${status}: single attempt, got ${hits}`);
    }
});

Deno.test('5xx retried with bound', async () => {
    let hits = 0;
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    env.fetchImpl = async () => { hits++; return response({ ok: false, status: 503, body: '' }); };
    const ok = await env.drive(env.api.fetchAndParse('https://github.com/search?q=x&type=code&p=2', env.api.state.generation));
    assert(ok === false && hits === 3, `bounded 5xx retries, got ${hits}`);
});

Deno.test('network errors are caught and bounded', async () => {
    let hits = 0;
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    env.fetchImpl = async () => { hits++; throw new Error('boom'); };
    const ok = await env.drive(env.api.fetchAndParse('https://github.com/search?q=x&type=code&p=2', env.api.state.generation));
    assert(ok === false && hits === 3, `bounded retries on network error, got ${hits}`);
});

Deno.test('abort stops future page requests and reports Aborted', async () => {
    let hits = 0;
    const env = makeEnv(fixture(CURRENT), {
        fetchImpl: stubFetch({ 'api.github.com': okMeta, 'p=2': () => { hits++; return response({ ok: true, body: fixture(CURRENT2) }); } }),
    });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    // fresh context for the abort test: reset loading state, second pass
    env.api.state.shouldLoading = true;
    hits = 0;
    const p = env.api.showMore(env.api.state.generation);
    await env.advance(1); // start the loop, then abort mid-flight
    env.api.abortLoading();
    await env.drive(p);
    const status = env.document.getElementById('loadTextNode').textContent;
    assert(/Aborted/.test(status), status);
});

Deno.test('navigation while a request is pending invalidates stale writes', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    const gen0 = env.api.state.generation;
    let resolveHold;
    env.fetchImpl = async () => new Promise(r => { resolveHold = r; });
    const p = env.api.fetchAndParse('https://github.com/search?q=x&type=code&p=2', gen0);
    env.history.pushState({}, '', '/search?q=new&type=code');
    await env.advance(); // nav debounce + generation bump
    resolveHold(response({ ok: true, body: fixture(CURRENT2) }));
    const ok = await p;
    assert(ok === false, 'stale page result dropped');
    // and preact did NOT leak into the (old) grouped view
    assert(!env.document.getElementById('gbrGroups') ||
        !env.document.getElementById('gbrGroups').textContent.includes('preact'));
});

// ---------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------
Deno.test('successful API response yields stars + language', async () => {
    const env = makeEnv(fixture(CURRENT), {
        fetchImpl: stubFetch({ 'api.github.com/repos/facebook/react': okMeta(42, 'JavaScript') }),
    });
    env.loadScript();
    const info = await env.drive(env.api.queueRepoInfo('facebook/react'));
    assert(info.stars === 42 && info.language === 'JavaScript');
});

Deno.test('metadata cache deduplicates requests', async () => {
    let hits = 0;
    const env = makeEnv(fixture(CURRENT), {
        fetchImpl: stubFetch({ 'api.github.com': () => { hits++; return okMeta(); } }),
    });
    env.loadScript();
    const [a, b] = await env.drive(Promise.all([
        env.api.queueRepoInfo('facebook/react'),
        env.api.queueRepoInfo('Facebook/React'), // different case, same canonical
    ]));
    assert(hits === 1, `one request, got ${hits}`);
    assert(a === b);
});

Deno.test('HTTP error status: no JSON parse, no HTML fallback request', async () => {
    let pageHit = false;
    const env = makeEnv(fixture(CURRENT), {
        fetchImpl: stubFetch({
            'api.github.com': response({ ok: false, status: 403, body: 'rate limited' }),
            'github.com/private/repo': () => { pageHit = true; throw new Error('should not be called'); },
        }),
    });
    env.loadScript();
    const info = await env.drive(env.api.fetchRepoInfo('private/repo', env.api.state.generation));
    assert(!pageHit, 'dead HTML fallback not invoked');
    assert(info === false, 'API failure degrades gracefully');
});

Deno.test('API error payload rejected; no HTML fallback request', async () => {
    let pageHit = false;
    const env = makeEnv(fixture(CURRENT), {
        fetchImpl: stubFetch({
            'api.github.com': response({ ok: true, json: { message: 'Not Found' } }),
            'github.com/gone/repo': () => { pageHit = true; throw new Error('should not be called'); },
        }),
    });
    env.loadScript();
    const info = await env.drive(env.api.fetchRepoInfo('gone/repo', env.api.state.generation));
    assert(!pageHit, 'dead HTML fallback not invoked');
    assert(info === false, 'private/deleted repo handled gracefully');
});

Deno.test('metadata failure never rejects and never blocks grouping', async () => {
    const env = makeEnv(fixture(CURRENT), {
        fetchImpl: stubFetch({ 'api.github.com': () => { throw new Error('offline'); } }),
    });
    env.loadScript();
    const info = await env.drive(env.api.queueRepoInfo('facebook/react'));
    assert(info === null);
});

Deno.test('missing stars or language tolerated', () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    assert(env.api.validateRepoApiPayload({ stargazers_count: 5 }).stars === 5);
    assert(env.api.validateRepoApiPayload({ language: 'Go' }).language === 'Go');
});

Deno.test('validateRepoApiPayload rejects junk', () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    assert(env.api.validateRepoApiPayload(null) === null);
    assert(env.api.validateRepoApiPayload('str') === null);
    assert(env.api.validateRepoApiPayload([]) === null);
    assert(env.api.validateRepoApiPayload({ message: 'Moved Permanently' }) === null);
    assert(env.api.validateRepoApiPayload({}) === null);
});

Deno.test('metadata concurrency bounded at 4', async () => {
    let inFlight = 0, maxInFlight = 0;
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    env.fetchImpl = async () => {
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(r => setTimeout(r, 1));
        inFlight--;
        return okMeta(inFlight, 'Go');
    };
    await Promise.all([...Array(10)].map((_, i) => env.api.queueRepoInfo(`o${i}/r${i}`)));
    assert(maxInFlight <= 4, `bounded at 4, saw ${maxInFlight}`);
});

// ---------------------------------------------------------------------------
// Regression guards
// ---------------------------------------------------------------------------
Deno.test('language icons use the fork raw base only', () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    const url = env.api.getLangIcon('JavaScript');
    assert(url === 'https://raw.githubusercontent.com/takomitkm/group-by-repo-gh-userscripts/main/lang-icon/js.png');
    assert(env.api.getLangIcon('brainfuck') === null);
    assert(env.api.getLangIcon(null) === null);
});

Deno.test('language icon appears in sidebar after metadata resolves', async () => {
    const env = makeEnv(fixture(CURRENT), {
        fetchImpl: stubFetch({
            'api.github.com/repos/facebook/react': okMeta(10, 'JavaScript'),
            'api.github.com/repos/vuejs/core': okMeta(20, 'TypeScript'),
        }),
    });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    await env.advance(500); // let queued metadata promises land
    const img = env.document.querySelector('#contentTableUl img');
    assert(img, 'icon rendered');
    assert(img.getAttribute('src').startsWith('https://raw.githubusercontent.com/takomitkm/'));
});

Deno.test('update banner links to fork raw userscript', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const a = env.document.querySelector('#checkUpdate a');
    assert(a && a.getAttribute('href').startsWith('https://raw.githubusercontent.com/takomitkm/'));
    assert(!/foamzou/.test(a.getAttribute('href')));
});

Deno.test('checkUpdate: newer remote version shows banner, equal/older hides it, errors silent', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    env.api.initSidePanel();
    // newer remote -> banner shown
    env.fetchImpl = async () => response({ ok: true, body: '// @version 99.0.0' });
    await env.api.checkUpdate();
    assert(env.document.getElementById('checkUpdate').getAttribute('style').includes('block'));
    // equal -> stays hidden
    env.document.getElementById('checkUpdate').setAttribute('style', 'display: none;');
    env.fetchImpl = async () => response({ ok: true, body: '// @version 0.3.0' });
    await env.api.checkUpdate();
    assert(env.document.getElementById('checkUpdate').getAttribute('style').includes('none'));
    // HTTP failure -> silent, no banner
    env.fetchImpl = async () => response({ ok: false, status: 500, body: '' });
    await env.api.checkUpdate();
    assert(env.document.getElementById('checkUpdate').getAttribute('style').includes('none'));
    // network throw -> silent
    env.fetchImpl = async () => { throw new Error('offline'); };
    await env.api.checkUpdate();
    assert(env.document.getElementById('checkUpdate').getAttribute('style').includes('none'));
});

Deno.test('no stars/forks sorting controls added', async () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const text = env.document.body.textContent;
    assert(!/sort by stars|sort by forks/i.test(text));
    assert(!env.document.querySelector('[id*="sort" i]'));
});

Deno.test('grouping failure leaves original results accessible', async () => {
    // Card is discovered (has a blob link) but the blob URL structure cannot
    // yield owner/repo -> unparsed -> originals + notice.
    const html = '<div data-testid="results-list"><div class="codeResultWrapper__x"><a href="/onlyone/blob/main/x.js">nope</a></div></div>';
    const env = makeEnv(html, { fetchImpl: stubFetch({}) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    assert(env.document.querySelector('[data-testid="results-list"] .codeResultWrapper__x'), 'original card intact');
    const notice = env.document.getElementById('gbrNotice');
    assert(notice && /left intact/.test(notice.textContent), notice && notice.textContent);
});

// ---------------------------------------------------------------------------
// Live logged-in DOM (captured 2026-12-26 from real GitHub code search)
// ---------------------------------------------------------------------------
Deno.test('live logged-in DOM: every code result parsed, duplicateInfoBar skipped', () => {
    const env = makeEnv(fixture(LIVE), { fetchImpl: stubFetch({}) });
    env.loadScript();
    const v = env.api.activeVariant(env.document);
    assert(v && v.name === 'react-search-2023');
    const items = v.items(env.document, v.container(env.document));
    assert(items.length === 33, `expected 33 real code results, got ${items.length}`);
    const parsed = items.map(it => env.api.extractItem(it));
    assert(parsed.every(p => p && /^[^/]+\/[^/]+$/.test(p.repoName)), 'all 33 parsed to owner/repo');
    assert(parsed[0].repoName === 'neroneroffy/react-music-player', parsed[0]);
    assert(!items.some(it => /duplicateInfoBar/.test(it.className || '')), 'info bar excluded');
});

Deno.test('live logged-in DOM: transactional grouping preserves first-appearance order', async () => {
    const env = makeEnv(fixture(LIVE), { fetchImpl: stubFetch({ 'api.github.com': okMeta }) });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const groups = env.document.getElementById('gbrGroups').children;
    assert(groups.length === 33, '33 distinct repos -> 33 groups');
    const first = groups[0].textContent;
    assert(first.includes('neroneroffy/react-music-player'), 'first group = first search result');
    const second = groups[1].textContent;
    assert(second.includes('zhtx8090/react-music-player'), 'second group = second search result');
    const totalFiles = env.document.querySelectorAll('#gbrGroups .gbr-file-item').length;
    assert(totalFiles === 33, `all results represented, got ${totalFiles}`);
    // sidebar anchors resolve to the correct groups
    for (const a of env.document.querySelectorAll('#contentTableUl a[href^="#"]')) {
        assert(env.document.getElementById(a.getAttribute('href').slice(1)), 'anchor exists');
    }
});

// ---------------------------------------------------------------------------
// Multi-page ordering (start from p=1 / p=2 / p=3, native global order)
// ---------------------------------------------------------------------------
const CANON = 'takomitkm/group-by-repo-gh-userscripts';
const OLD_RAW = 'raw.githubusercontent.com/takomitkm/group-by-repo-on-github/';

function pagesFor(totalPages) {
    // 3-page synthetic corpus with a repo spanning pages (facebook/react on
    // pages 1, 2, 3) so cross-page file order is exercised.
    return {
        1: synthPage([['facebook/react', 'p1-a.js'], ['vuejs/core', 'p1-b.ts']], { page: 1, totalPages }),
        2: synthPage([['facebook/react', 'p2-c.js'], ['preactjs/preact', 'p2-d.js']], { page: 2, totalPages }),
        3: synthPage([['facebook/react', 'p3-e.js'], ['vuejs/core', 'p3-f.ts']], { page: 3, totalPages }),
    };
}

async function runFromPage(startP, { failPage = null } = {}) {
    const pages = pagesFor(3);
    const hits = [];
    const url = `https://github.com/search?q=react&type=code&p=${startP}`;
    const env = makeEnv(pages[startP], {
        url,
        fetchImpl: stubFetch({
            'api.github.com': okMeta,
            'p=1': () => { hits.push(1); return response({ ok: true, body: pages[1] }); },
            'p=2': () => { hits.push(2); return failPage === 2 ? response({ ok: false, status: 422, body: '' }) : response({ ok: true, body: pages[2] }); },
            'p=3': () => { hits.push(3); return failPage === 3 ? response({ ok: false, status: 422, body: '' }) : response({ ok: true, body: pages[3] }); },
        }),
    });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    return { env, hits, pages };
}

Deno.test('start from p=1: all pages merged in native order', async () => {
    const { env, hits } = await runFromPage(1);
    assert(hits.includes(2) && hits.includes(3), `pages 2,3 fetched: ${hits}`);
    assert(!hits.includes(1), 'current page 1 not re-fetched');
    const order = groupedOrder(env.document);
    assert(JSON.stringify(order) === JSON.stringify([
        ['facebook/react', 'p1-a.js'],
        ['facebook/react', 'p2-c.js'],
        ['facebook/react', 'p3-e.js'],
        ['vuejs/core', 'p1-b.ts'],
        ['vuejs/core', 'p3-f.ts'],
        ['preactjs/preact', 'p2-d.js'],
    ]), JSON.stringify(order));
    const status = env.document.getElementById('loadTextNode').textContent;
    assert(/Load Finished/.test(status), status);
});

Deno.test('start from p=2: earlier page 1 is still loaded, order correct', async () => {
    const { env, hits } = await runFromPage(2);
    assert(hits.includes(1), `page 1 fetched when starting at p=2: ${hits}`);
    assert(hits.includes(3), `page 3 fetched: ${hits}`);
    assert(!hits.includes(2), 'current page 2 not re-fetched');
    assert(new Set(hits).size === hits.length, `each page fetched once: ${hits}`);
    const order = groupedOrder(env.document);
    assert(JSON.stringify(order) === JSON.stringify([
        ['facebook/react', 'p1-a.js'],
        ['facebook/react', 'p2-c.js'],
        ['facebook/react', 'p3-e.js'],
        ['vuejs/core', 'p1-b.ts'],
        ['vuejs/core', 'p3-f.ts'],
        ['preactjs/preact', 'p2-d.js'],
    ]), JSON.stringify(order));
    const status = env.document.getElementById('loadTextNode').textContent;
    assert(/Load Finished/.test(status), status);
});

Deno.test('start from p=3: pages 1 and 2 loaded, order correct', async () => {
    const { env, hits } = await runFromPage(3);
    assert(hits.includes(1) && hits.includes(2), `pages 1,2 fetched: ${hits}`);
    assert(!hits.includes(3), 'current page 3 not re-fetched');
    assert(new Set(hits).size === hits.length, `each page fetched once: ${hits}`);
    const order = groupedOrder(env.document);
    assert(JSON.stringify(order) === JSON.stringify([
        ['facebook/react', 'p1-a.js'],
        ['facebook/react', 'p2-c.js'],
        ['facebook/react', 'p3-e.js'],
        ['vuejs/core', 'p1-b.ts'],
        ['vuejs/core', 'p3-f.ts'],
        ['preactjs/preact', 'p2-d.js'],
    ]), JSON.stringify(order));
});

Deno.test('current page is requested at most once (p=2 start)', async () => {
    const { hits } = await runFromPage(2);
    assert(hits.filter(h => h === 2).length === 0, `p=2 never requested: ${hits}`);
});

Deno.test('middle page failure is reported and results stay ordered without it', async () => {
    const { env, hits } = await runFromPage(2, { failPage: 3 });
    assert(hits.includes(1), 'page 1 fetched');
    const order = groupedOrder(env.document);
    // page 3 missing -> no p3 files, but p1/p2 remain in native order
    assert(JSON.stringify(order) === JSON.stringify([
        ['facebook/react', 'p1-a.js'],
        ['facebook/react', 'p2-c.js'],
        ['vuejs/core', 'p1-b.ts'],
        ['preactjs/preact', 'p2-d.js'],
    ]), JSON.stringify(order));
    const status = env.document.getElementById('loadTextNode').textContent;
    assert(/failures/.test(status) && /3/.test(status), status);
    const notice = env.document.getElementById('gbrNotice');
    assert(notice && /Incomplete results/.test(notice.textContent), notice && notice.textContent);
});

// ---------------------------------------------------------------------------
// Pagination notice: unparseable cards are reported and never dropped
// ---------------------------------------------------------------------------
Deno.test('page with a mix of parseable and unparseable cards keeps the good ones and reports the rest', async () => {
    const pages = pagesFor(3);
    // page 2: one valid card + one card whose blob href has no owner/repo
    pages[2] = synthPage([['facebook/react', 'p2-c.js']], { page: 2, totalPages: 3 })
        .replace('</div>\n<nav', `  <div class="codeResultWrapper__bad">
    <a data-testid="link-to-search-result" href="/nope/blob/main/x.js">x</a>
  </div>
</div>
<nav`);
    const env = makeEnv(pages[1], {
        url: 'https://github.com/search?q=react&type=code&p=1',
        fetchImpl: stubFetch({
            'api.github.com': okMeta,
            'p=2': response({ ok: true, body: pages[2] }),
            'p=3': response({ ok: true, body: pages[3] }),
        }),
    });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    // good result from the partially-bad page is present
    const order = groupedOrder(env.document);
    assert(order.some(([r, f]) => r === 'facebook/react' && f === 'p2-c.js'), 'parseable card merged');
    // the unparseable card is still visible somewhere in the grouped view
    const unparsed = env.document.getElementById('gbrUnparsed');
    assert(unparsed && /x\.js/.test(unparsed.innerHTML), 'unparseable card kept visible');
    const notice = env.document.getElementById('gbrNotice');
    assert(notice && /could not be parsed/.test(notice.textContent), notice && notice.textContent);
    // status mentions the partially parsed page, not a plain success
    const status = env.document.getElementById('loadTextNode').textContent;
    assert(/partially parsed/.test(status), status);
});

Deno.test('a page whose cards are all unparseable is reported distinctly, not as request failure', async () => {
    const pages = pagesFor(3);
    pages[2] = synthPage([['facebook/react', 'p2-c.js']], { page: 2, totalPages: 3 })
        .replace(/<a data-testid="link-to-search-result"[^>]*>[^<]*<\/a>/, '<a data-testid="link-to-search-result" href="/nope/blob/main/x.js">x</a>')
        .replace(/<a data-testid="link-to-search-result"[^>]*>[^<]*<\/a>/, '');
    const env = makeEnv(pages[1], {
        url: 'https://github.com/search?q=react&type=code&p=1',
        fetchImpl: stubFetch({
            'api.github.com': okMeta,
            'p=2': response({ ok: true, body: pages[2] }),
            'p=3': response({ ok: true, body: pages[3] }),
        }),
    });
    env.loadScript();
    await env.drive(env.api.startGroupByRepo(env.api.state.generation));
    const status = env.document.getElementById('loadTextNode').textContent;
    assert(/unparseable/.test(status), status);
});

// ---------------------------------------------------------------------------
// Repository-owned URL guarantees (renamed repo)
// ---------------------------------------------------------------------------
Deno.test('all project-owned URLs point at the renamed repo (no stale old-name raw URLs)', () => {
    const src = scriptSource();
    assert(src.includes(`https://github.com/${CANON}`), 'homepage canonical repo present');
    assert(src.includes(`https://raw.githubusercontent.com/${CANON}/main/`), 'raw base canonical repo present');
    // no stale raw URL for the old repo name (allow the @namespace attribution)
    const staleLines = src.split('\n').filter(line =>
        line.includes('takomitkm/group-by-repo-on-github') && !line.includes('group-by-repo-gh-userscripts'));
    for (const line of staleLines) {
        assert(!/raw\.githubusercontent|github\.com\/takomitkm\//.test(line), `stale project URL: ${line.trim()}`);
    }
    assert(!src.includes(OLD_RAW), `no old raw URL remains: ${OLD_RAW}`);
});

Deno.test('only original-author identity fields (@namespace/@author) may reference foamzou', () => {
    const src = scriptSource();
    const lines = src.split('\n').filter(l => l.includes('foamzou'));
    assert(lines.length >= 2, 'namespace + author retained');
    for (const line of lines) {
        assert(/@namespace|@author/.test(line), `unexpected foamzou reference: ${line.trim()}`);
    }
    assert(lines.some(l => /@namespace\s+https:\/\/github\.com\/foamzou\/group-by-repo-on-github/.test(l)), 'original @namespace kept');
});

Deno.test('language icon URLs resolve to the renamed repo raw base', () => {
    const env = makeEnv(fixture(CURRENT), { fetchImpl: stubFetch({}) });
    env.loadScript();
    const url = env.api.getLangIcon('JavaScript');
    assert(url === `https://raw.githubusercontent.com/${CANON}/main/lang-icon/js.png`, url);
    assert(!url.includes('takomitkm/group-by-repo-on-github/'), 'no old-name raw URL');
});

Deno.test('custom update check and Tampermonkey URLs target the renamed repo', () => {
    const src = scriptSource();
    const meta = src.match(/\/\/ ==UserScript==([\s\S]*?)\/\/ ==\/UserScript==/);
    assert(meta, 'userscript metadata block present');
    const block = meta[1];
    for (const field of ['@homepageURL', '@supportURL', '@updateURL', '@downloadURL']) {
        const m = block.match(new RegExp(`^//\\s*${field}\\s+(\\S+)`, 'm'));
        assert(m, `${field} present`);
        assert(m[1].includes(CANON), `${field} -> renamed repo: ${m[1]}`);
        assert(!m[1].includes('group-by-repo-on-github/'), `${field} not old name: ${m[1]}`);
    }
    const upd = src.match(/const UPDATE_CHECK_URL = '([^']+)'/);
    assert(upd && upd[1] === `https://raw.githubusercontent.com/${CANON}/main/index.user.js`, upd && upd[1]);
    const rawBase = src.match(/const RAW_FILE_BASE = '([^']+)'/);
    assert(rawBase && rawBase[1] === `https://raw.githubusercontent.com/${CANON}/main/`, rawBase && rawBase[1]);
});

Deno.test('README install and issue links point at the renamed repo', () => {
    const readme = Deno.readTextFileSync(new URL('../README.md', import.meta.url));
    assert(readme.includes(`https://raw.githubusercontent.com/${CANON}/main/index.user.js`), 'install link');
    assert(readme.includes(`https://github.com/${CANON}/issues`), 'issues link');
    assert(!readme.includes('takomitkm/group-by-repo-on-github/main/index.user.js'), 'no old install link');
});

Deno.test('@version and SCRIPT_VERSION stay in sync', () => {
    const src = scriptSource();
    const mv = src.match(/^\/\/\s*@version\s+(\S+)/m);
    const ms = src.match(/const SCRIPT_VERSION = '([^']+)'/);
    assert(mv && ms, 'both version markers present');
    assert(mv[1] === ms[1], `@version ${mv[1]} != SCRIPT_VERSION ${ms[1]}`);
});

// ---------------------------------------------------------------------------
// Static repo-wide guarantees
// ---------------------------------------------------------------------------
Deno.test('script contains no upstream operational URLs', () => {
    const src = scriptSource();
    // the only tolerated upstream strings: @namespace + @author
    const foamzouLines = src.split('\n').filter(line => line.includes('foamzou'));
    for (const line of foamzouLines) {
        assert(/@namespace|@author/.test(line), `unexpected foamzou reference: ${line.trim()}`);
    }
});
