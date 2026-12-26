# group-by-repo-gh-userscripts
This is the script of tampermonkey. Before using it, please make sure you have <a href="https://www.tampermonkey.net/" target="_blank">installed</a>

When you search code using github, this script can help you group by repo

> **Maintained fork.** This repository is the maintained fork of
> [foamzou/group-by-repo-on-github](https://github.com/foamzou/group-by-repo-on-github),
> originally written by [foamzou](https://github.com/foamzou). The original implementation,
> authorship, and license (Apache-2.0) belong to the original author; this fork is the
> canonical source for installation, updates, assets, and issue tracking going forward.

## Install
Click the <a href="https://raw.githubusercontent.com/takomitkm/group-by-repo-gh-userscripts/main/index.user.js" target="_blank">link</a> to install

## Maintenance & Issues
This fork is the canonical place for ongoing maintenance.
Report issues here: <a href="https://github.com/takomitkm/group-by-repo-gh-userscripts/issues" target="_blank">takomitkm/group-by-repo-gh-userscripts/issues</a>

### Disposition of the upstream tracker
The upstream repository [foamzou/group-by-repo-on-github](https://github.com/foamzou/group-by-repo-on-github)
is **archived** (read-only), so its open items cannot be answered or closed there;
their disposition lives here instead:

* **Upstream issue #2** ("No Longer Works After Github UI Update"): fixed in this
  fork in commit `6a6500b` (v0.3.0) via a DOM adapter layer for GitHub's current
  React search UI. Verified end-to-end with a logged-in browser session and a
  real code-search DOM capture (commit `a35965c`).
* **Upstream issue #1** (sort the repo list by stars/forks): **deliberately not
  implemented.** GitHub's native search already sorts results (the `&s=`/`&o=`
  parameters), and this script preserves whatever native order the page carries
  when grouping — an in-script sort would fight that contract and re-sort on
  every merged page. Use GitHub's own sort before clicking the group button.
* **Upstream PR #3** (a third-party attempt at issue #2): reviewed; it keeps the
  fragile positional anchors that broke in the first place, so its approach was
  superseded by the adapter layer rather than adopted. The PR itself is no
  longer resolvable via GitHub's API after the upstream archive.

## Feature
* The script will create a button in the page, will group by repo for the search result when you click the button
    <img src="./snapshot/1-1.png" />
* The new page like the follow snapshot
    * Merged Pages: When the search results are paged, the page will be automatically fetched and updated to the current page in real time. If you do not want to continue loading new content, you can click the abort button at any time to terminate the fetch
    * List All Repo: The helper block shows all repo and info, such as stars,language
    <img src="./snapshot/1-2-1.png" />

## Current functionality (v0.3.2)

`index.user.js` is the only script in this fork. What it does:

* **Page detection & button placement** — runs only on GitHub code search result
  pages (`github.com/search?q=...&type=code`), inserting the `Start Group By Repo`
  button into the current React search UI's `search-sub-header` toolbar.
* **Grouped view** — groups results by repository in order of first appearance,
  preserving GitHub's native result order inside each group. Collapsible repo
  groups, per-repo file counts, sidebar navigation (anchor links), expand/collapse
  all, and top/bottom navigation.
* **Multi-page merging** — plans the full page range (1..N) regardless of the
  starting page, skips the page already in the DOM, and rebuilds the grouped
  view in page order (using `URLSearchParams` to replace `p`, no duplicate page
  requests), preserving GitHub's native global result order.
* **Cancellation** — real `AbortController` cancels in-flight requests and retry
  waits, with loading progress and accurate aborted/failed status.
* **Repository metadata** — optional stars/language from the unauthenticated
  GitHub REST API (bounded concurrency queue + canonical-name cache; degrades to
  `⭐ ?` on rate limits without blocking grouping), plus 15 language icons served
  from this fork's raw tree.
* **Update notification** — Tampermonkey's native `@updateURL`/`@downloadURL`
  plus the retained red in-page banner (reads `@version` from this fork's raw
  file, compares numeric dotted versions, fails silently).
* **Lifecycle & safety** — SPA navigation (`pushState`/`replaceState`/`popstate`)
  resets context, a generation counter invalidates stale async work, body-mounted
  UI is torn down on navigation, and transactional grouping leaves the original
  results intact if preparation fails. DOM ids use a hash of the canonical
  `owner/repo`, so similar names cannot collide.

Removed on 2026-12-26: `filter-by-topic.user.js`, the pre-2023 Bootstrap DOM
variant, the repo-page HTML metadata fallback, and all upstream operational URLs.

## Supported behavior (as of v0.3.2)
* Works on GitHub **code** search result pages (`github.com/search?q=...&type=code`)
  using GitHub's current React search UI. Support for the pre-2023 Bootstrap
  layout was removed on 2026-12-26: GitHub rolled out the new code search in
  2023 (GA 2023-05-08) and offers no legacy UI toggle, feature flag, or URL
  parameter on github.com; the old selectors no longer appear in live pages
  or GitHub's shipped search bundle.
* Grouping preserves GitHub's native result ordering: repositories appear in the
  order of their first result, files keep their rank inside each repository group.
  (Sorting by stars/forks is not implemented — use GitHub's native sort.)
* Multi-page loading plans the whole page range (1..N) regardless of which page
  the search URL starts on, never re-requests the page already in the DOM, and
  rebuilds the grouped view in page order so GitHub's native global result order
  (and file order inside each repo) is preserved across pages. Progress is shown
  in the side panel.

## Pagination & cancellation
* Remaining pages load automatically after you click the group button; the
  counter shows `Load n/N Page`. Loading starts from page 1 through the last
  page even when the URL begins on a later page (e.g. `p=2`), skipping only the
  page already present, so no earlier page is missed.
* **Abort Loading** cancels in-flight requests (real `AbortController`, not just
  a flag), stops further page requests, and marks the run as aborted.
* Transient failures (HTTP 429/5xx) are retried a bounded number of times with
  backoff, honoring `Retry-After`; permanent failures (403/404/etc.) stop the
  chain and are reported in the final status text instead of claiming success.
* Failures are reported by kind: a page that could not be requested, a page
  whose structure was not recognized, a page whose cards were all unparseable,
  and a page that was only partially parseable are each called out in the status
  text and in an in-page notice — an incomplete view is never presented as a
  clean `Load Finished`.
* Result cards that cannot be parsed are never dropped: they stay visible in the
  grouped view (under an unparsed-results block) and are counted in a notice.
  A single bad card does not prevent the other cards on the same page from
  being grouped.

## Known compatibility limitations
* GitHub code search requires a logged-in browser session; the script itself
  needs no token and adds none. Repository stars/language come from the
  unauthenticated GitHub REST API; when GitHub rate-limits it, `⭐ ?` is shown
  and grouping continues unaffected. A repo-page HTML fallback was removed
  because GitHub no longer renders those DOM anchors.
* The per-repository language icon set is the small original mapping (JS,
  Python, Java, Go, Ruby, TS, C, C++, C#, PHP, Shell, Dart, Rust, Kotlin,
  Swift); other languages show their name without an icon.
* Result cards that GitHub's markup does not expose in a parseable way are
  never silently dropped: they stay visible in the grouped view (an
  unparsed-results block) and are counted in a visible notice. If a whole page
  cannot be parsed, that is reported as its own failure kind rather than as a
  request failure.
* The current-UI selectors were verified both against GitHub's shipped search
  bundle and against a real logged-in code-search DOM capture
  (`tests/fixtures/live-loggedin-code-search.html`, 33 result cards); a future
  GitHub redesign can still break them. The DOM adapter is isolated in one
  section of `index.user.js` so variants can be added quickly.
* `filter-by-topic.user.js` was removed on 2026-12-26: its `@match` targeted
  the old AfterShip org repositories layout (`#org-repositories`,
  `#sort-options`, `?topic=`), which GitHub replaced with a new Listview
  component and `query=` filtering (introduced as a feature preview on
  2023-12-06, now the only view; `?topic=` has no compatibility shim). The
  original script is preserved in the upstream
  [foamzou/group-by-repo-on-github](https://github.com/foamzou/group-by-repo-on-github)
  archive for historical reference.

## Development / tests
Pure-DOM tests run under Deno (no repo dependencies are installed):

    deno test --allow-read --allow-env tests/

They cover page detection, DOM-variant adaptation, transactional grouping
(order/counts/failure fallback), collision-free repo ids, pagination URL
construction and multi-page ordering (including starting from `p=2`/`p=3`),
bounded retries/cancellation, partial/unparseable-page reporting, repository
URL guarantees, and regression tests against the real logged-in DOM fixture
(69 tests total).

## Thanks
Qwenwork magpie zcode
