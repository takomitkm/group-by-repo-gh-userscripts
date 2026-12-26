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

## Feature
* The script will create a button in the page, will group by repo for the search result when you click the button
    <img src="./snapshot/1-1.png" />
* The new page like the follow snapshot
    * Merged Pages: When the search results are paged, the page will be automatically fetched and updated to the current page in real time. If you do not want to continue loading new content, you can click the abort button at any time to terminate the fetch
    * List All Repo: The helper block shows all repo and info, such as stars,language
    <img src="./snapshot/1-2-1.png" />

## Thanks
<a href="https://jb.gg/OpenSourceSupport"> <img src="https://resources.jetbrains.com/storage/products/company/brand/logos/jb_beam.svg" /> </a>
