# group-by-repo-on-github
This is the script of tampermonkey. Before using it, please make sure you have <a href="https://www.tampermonkey.net/" target="_blank">installed</a>

When you search code using github, this script can help you group by repo

> **Maintained fork.** This repository is the maintained fork of
> [foamzou/group-by-repo-on-github](https://github.com/foamzou/group-by-repo-on-github),
> originally written by [foamzou](https://github.com/foamzou). The original implementation,
> authorship, and license (Apache-2.0) belong to the original author; this fork is the
> canonical source for installation, updates, assets, and issue tracking going forward.

## Install
Click the <a href="https://raw.githubusercontent.com/takomitkm/group-by-repo-on-github/main/index.user.js" target="_blank">link</a> to install

The optional topic-filter script installs from
<a href="https://raw.githubusercontent.com/takomitkm/group-by-repo-on-github/main/filter-by-topic.user.js" target="_blank">filter-by-topic.user.js</a>

## Maintenance & Issues
This fork is the canonical place for ongoing maintenance.
Report issues here: <a href="https://github.com/takomitkm/group-by-repo-on-github/issues" target="_blank">takomitkm/group-by-repo-on-github/issues</a>

### Disposition of the upstream tracker
The upstream repository [foamzou/group-by-repo-on-github](https://github.com/foamzou/group-by-repo-on-github)
is **archived** (read-only), so its open items cannot be answered or closed there;
their disposition lives here instead:

* **Upstream issue #2** ("No Longer Works After Github UI Update"): fixed in this
  fork in commit `d981511` (v0.3.0) via a DOM adapter layer for GitHub's current
  React search UI. Pending a logged-in browser confirmation pass; see
  "Known compatibility limitations".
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

## Supported behavior (as of v0.3.0)
* Works on GitHub **code** search result pages (`github.com/search?q=...&type=code`).
  The script targets GitHub's current React search UI and also keeps a fallback for
  the pre-2023 layout it was originally written against.
* Grouping preserves GitHub's native result ordering: repositories appear in the
  order of their first result, files keep their rank inside each repository group.
  (Sorting by stars/forks is not implemented — use GitHub's native sort.)
* Multi-page loading fetches the remaining search pages in order, merges new
  results into the existing groups, and shows progress in the side panel.

## Pagination & cancellation
* Remaining pages load automatically after you click the group button; the
  counter shows `Load n/N Page`.
* **Abort Loading** cancels in-flight requests (real `AbortController`, not just
  a flag), stops further page requests, and marks the run as aborted.
* Transient failures (HTTP 429/5xx) are retried a bounded number of times with
  backoff, honoring `Retry-After`; permanent failures (403/404/etc.) stop the
  chain and are reported in the final status text instead of claiming success.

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
  left in place untouched and counted in a visible notice — they are never
  silently dropped.
* The current-UI selectors were verified against GitHub's shipped search
  bundle; a future GitHub redesign can still break them. The DOM adapter is
  isolated in one section of `index.user.js` so variants can be added quickly
  (see `tests/fixtures/`).
* `filter-by-topic.user.js` is an untouched legacy script from the original
  repository: its `@match` targets the old AfterShip org repositories layout
  (`#org-repositories`, `#sort-options`, `?topic=`), which GitHub has since
  replaced. It is kept only for historical compatibility and is not part of
  the maintained code-search grouping functionality.

## Development / tests
Pure-DOM tests run under Deno (no repo dependencies are installed):

    deno test --allow-read --allow-env tests/

They cover page detection, DOM-variant adaptation, transactional grouping
(order/counts/failure fallback), collision-free repo ids, pagination URL
construction, bounded retries/cancellation, and metadata fetching.

## Thanks
<a href="https://jb.gg/OpenSourceSupport"> <img src="https://resources.jetbrains.com/storage/products/company/brand/logos/jb_beam.svg" /> </a>
