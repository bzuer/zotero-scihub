# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Paper Fetch: Zotero 7–10 bootstrapped plugin (TypeScript, bundled with esbuild) that downloads PDFs for items with a DOI or a URL from Sci-Hub, falling back to Sci-Net, the address recorded in the item and Zotero's open-access lookup. Use Node.js 22.x (pinned in `.tool-versions`, matches CI).

**Independence from upstream.** The project derives from `ethanwillis/zotero-scihub` (AGPL-3.0: keep `LICENSE` and the credits in `README.md`) and must stay separate from it, so that an upstream release can never replace or disturb a local install. Everything Zotero identifies a plugin by is its own: the ID `paper-fetch@bzuer.github.io`, the `Zotero.PaperFetch` namespace, the `extensions.zotero.paperfetch.*` preferences, the `paper-fetch` prefix of menu IDs, Fluent IDs and debug lines, and the update URL. Do not reuse `scihub@example.com`, `Zotero.Scihub`, `zoteroscihub.*` or an `ethanwillis` URL; "Sci-Hub" in the code only refers to the website. `importLegacyPrefs` is the one exception: it copies the user's `zoteroscihub.*` settings once (`paperfetch.legacy_prefs_imported`) and leaves them in place, because the original plugin may still be installed. The plugin ID must not change after a release, or installed copies stop updating.

Fixes offered to upstream go in `pr/*` branches cut from upstream's `master`, one defect each, with upstream's names and nothing specific to Paper Fetch. Reproduce the defect in upstream's own build first. Never open a pull request from a Paper Fetch branch: it would carry the new identity.

The repository address is written only in `package.json` (`homepage` feeds the manifest and `update.json`; `repository` and `bugs` repeat it) and in `README.md`. The GitHub repository and the local folder are still called `zotero-scihub`.

## Commands

```sh
npm ci                     # install exact lockfile deps; use npm install only when intentionally updating deps
npm test                   # mocha + ts-node under nyc, all tests/**/*.ts
npm run lint               # eslint on .ts files
npm run build              # prebuild runs lint, then tsc --noEmit, then node esbuild.js
npm run coverage           # lcov report

npx mocha -r ts-node/register tests/urlUtil.test.ts            # single file
npx mocha -r ts-node/register 'tests/**/*.ts' -g 'captcha'     # single test by name
```

`npm run build` replaces `build/` with `build/zotero-paper-fetch-<version>.xpi`, the unpacked `build/addon/`, and `build/update.json`. Tests do not replace installing the XPI in Zotero and checking it manually. Do not use `npm audit fix --force`: the legacy dev dependencies have known audit findings, are not shipped, and forced upgrades break the toolchain.

## Architecture

**Loading.** `bootstrap.js` (plain JS, not bundled) waits for `Zotero.initializationPromise`, loads the esbuild IIFE bundle `content/paperFetch.js` with `loadSubScript`, then calls `Zotero.PaperFetch.init()` and `startup()`. Window hooks call `addToWindow`/`removeFromWindow`, which inject/remove the item, collection, and Tools menu entries (tagged with the `paper-fetch-menu` class). There is no chrome registration: every resource is addressed through `rootURI`. `content/paperFetch.ts` is the only bundle entry point and assigns `Zotero.PaperFetch` as a side effect of being imported.

**Packaging.** `esbuild.js` copies non-TS assets into the XPI by an explicit list (`bootstrap.js`, `prefs.js`, `content/preferences.xhtml`, `locale/`, `skin/`) and substitutes `__VERSION__`, `__DESCRIPTION__` and `__HOMEPAGE__` in `manifest.json` from `package.json`. Zotero refuses a plugin without an `update_url`, or with one that is not HTTPS. A new static file must be added to that list. `update.json` is generated from the manifest's Zotero version bounds.

**Download pipeline** (`PaperFetch.updateItems` → `updateItem` in `content/paperFetch.ts`). Items are processed strictly sequentially because Sci-Hub rate-limits, and `updateItems` queues runs: a second run (another menu command, items added by the observer) waits for the current one and skips items that run already attached. `ItemObserver.notify` must never wait for a run: Zotero awaits its observers before it finishes saving, and attaching a PDF is itself an `add`, so the run and the observer would wait for each other and block the queue for good. `shutdown` sets `stopped`, which ends the current and queued runs: anything that waits or loops must check it, or the old instance goes on next to the new one after an update. Regular items without a PDF attachment go through these sources until one has the PDF; the first two and the open-access search need a DOI (from the `DOI` field, a `DOI: ...` line in `extra`, or a `doi.org` URL; `UrlUtil.parseDoi` accepts each as a bare DOI or an address, and `UrlUtil.doiPage` escapes the reserved characters of old DOIs), so an item with only a URL goes straight to the third:

1. Sci-Hub page + PDF download.
2. Sci-Net page + PDF download.
3. The item's `url` field (`attachFromWeb` → `downloadFromSource`): the PDF itself, or a page linking to it through `citation_pdf_url` or `<link type="application/pdf">`. `fetchSourcePdf` follows `<meta http-equiv="refresh">` itself (Elsevier's DOIs need it), because Zotero only does so for the `document` response type. A `doi.org` address counts as an empty field (`getItemUrl`).
4. `Zotero.Attachments.addAvailableFile` restricted to `methods: ['oa']` (Zotero's open-access search; its own DOI-page, URL-page and custom-resolver methods are skipped because they retry paywalled pages until they time out and cannot pass a robot check on a site Zotero does not know).
5. If `url` is empty, the page `https://doi.org/<DOI>` leads to, handled like step 3. It comes after the open-access search because it is often paywalled and may open a robot check window.

The error type decides what happens to the rest of the batch:

- `PdfNotFoundError`: popup, continue with the next item.
- `NetworkError` (`Zotero.HTTP.request` returned status 0, e.g. DNS block, or threw, e.g. timeout): Sci-Hub's still lets the other sources be tried for the item; if none has the PDF, alert, stop the batch.
- `BlockedError` with `robotCheck` (Sci-Hub's "are you a robot?" page, on the article page or at the PDF link): alert, open the page with `Zotero.openInViewer`, then wait for the check to be passed (`waitForCheck`, see below), retry the same item and continue. If Sci-Hub refuses again right after the check, or the time limit is reached, the run stops. In practice sci-hub.ru asks for the check after roughly 25 requests in quick succession.
- `BlockedError` without `robotCheck` (an unexpected HTTP status on Sci-Hub's article page, or 429/503 at its PDF link): alert, open the page, stop the batch. Any other status at the PDF link only concerns that PDF.
- Any other error (file system, database): popup with the message, continue.

A publisher's site never stops the batch, since it says nothing about other items: `downloadFromSource` turns its failures into `PdfNotFoundError`. A `BlockedError` from a publisher's site is handled there too: popup instead of alert (these checks often pass without user action), `waitForCheck`, then the same address again, without going back to Sci-Hub. A site whose check is not passed goes into `refusedHosts` and is not asked again until the next run.

**Robot checks** (`waitForCheck`, `content/robotCheck.ts`). The page opens with `Zotero.openInViewer` because that window shares Zotero's cookie jar; passing the check in an external browser does not help. The plugin polls the window every 500 ms, for 5 minutes at most, and closes it once the check is passed; closing it by hand also resumes the run. While a run waits, `updateItems` tells new runs so and focuses the window. There are two signs that the check is passed:

- The page in the window, read through Zotero's `PageData` actor (`sendQuery('documentHTML')`, available in Zotero 7–10), is no longer the check. The actor returns the page as XML, with the content of `<noscript>` escaped, so do not detect anything by it.
- The window received a PDF. Zotero never shows it: the window keeps the page of the check and Gecko saves the file to the downloads folder, so a `Zotero.MIMETypeHandler` handler intercepts it.

`RobotCheck.isScihubCheck` and `isSiteCheck` are separate because Sci-Hub's selector (`.question .answer`) matches any FAQ. Anti-bot services also add scripts to the pages they let through (`/.bunny-shield/bd/bunnyprint.js`, `/cdn-cgi/challenge-platform/`): a signature must match something only the check has, or the window never closes. Compare the check with a page served after passing it before adding one, and cover both in `tests/robotCheck.test.ts`. The Bunny Shield check of www.scielo.br passes by itself in a few seconds; Cloudflare's waits for the user. The window and the requests to publishers must send the same User-Agent (`getSourceUserAgent`), because the cookie may be tied to it.

The plugin downloads PDFs itself (`downloadPdf` from Sci-Hub and Sci-Net, `requestSource` from publishers) and attaches them with `ZoteroUtil.attachPdfToItem`, which mirrors `Zotero.Attachments.importFromURL` (temporary storage directory, `createURLAttachmentFromTemporaryStorageDirectory`, file named by the user's renaming settings). Do not switch back to `importFromURL`: its file type check requires `%PDF-` at byte 0, and Sci-Hub serves PDFs with a leading newline, so every Sci-Hub PDF would be rejected. `PdfUtil.trimToHeader` accepts the header within the first 1024 bytes and drops what precedes it.

`request` sends every request with `noCache: true` (sci-hub.ru serves a 10-year max-age, so a retry would get the cached captcha page), `successCodes: false` (404 means "no such paper"), and, to Sci-Hub and Sci-Net only, a mobile User-Agent. Relative PDF URLs are resolved against `xhr.responseURL` because mirrors redirect to regional domains.

**Mirror page formats.** Sci-Hub mirrors return different HTML. `extractScihubPdfUrl`, `RobotCheck.isScihubCheck`, and `isPdfNotAvailable` hold selector/regex fallbacks for `.tf`, `.st`, and `.ru` (2026) layouts, including Russian-language "not in database" messages. Add new layouts as further fallbacks instead of replacing existing ones; the project aims to support as many mirrors as possible (CONTRIBUTING.md). Note that the `.ru` article page also embeds an `altcha-widget`, so the widget alone does not indicate a captcha.

**Preferences.** Defaults live in `prefs.js` under `extensions.zotero.paperfetch.*`; code reads them via `Zotero.Prefs.get('paperfetch.<name>')` (Zotero adds the `extensions.zotero.` prefix) and also keeps fallback defaults as constants in `PaperFetch`. Keep both in sync. `content/preferences.xhtml` binds inputs through `preference=` attributes. Menu and preference labels are Fluent strings in `locale/en-US/paper-fetch.ftl`; popup and alert texts are hardcoded English in `paperFetch.ts`.

## Typings and tests

`typings/zotero.d.ts` is a hand-written, minimal model of the Zotero API (`IZotero`, `ZoteroItem`, ...). Using a new Zotero API requires declaring it there and implementing it in `tests/zotero.mock.ts`, which is typed as `IZotero`; `tsc --noEmit` covers `tests/` too, so the build fails otherwise.

Tests install the mock as `globalThis.Zotero` before importing `content/paperFetch`, then replace `XMLHttpRequest` with sinon's `FakeXMLHttpRequest` and a `fakeServer` keyed by mirror URL (jsdom supplies `DOMParser`). Unmatched URLs answer 200 with a blank body, which the plugin treats as "PDF not available", so a PDF link a test expects to attach needs its own response whose body contains `%PDF-`. The mock `Zotero.alert` throws, so a test that expects an alert must stub it. Item fixtures are in `tests/zoteroItem.mock.ts`; build new ones with `makeItem`. `getField` must return `''` for an empty or unknown field, as Zotero does: with `undefined`, the mocks once hid a `??` chain that never reached its fallbacks.

**Checking in Zotero.** The mocks do not model windows, page loads or downloads, so check changes to robot checks or page loading in Zotero itself. This can be automated without touching the user's library: start a second instance with `-no-remote -profile <dir> -datadir <dir>` (both disposable; never omit `-datadir`, the default is the real library), put the XPI in `<profile>/extensions/<plugin ID>.xpi` next to a small driver plugin that creates items and calls `Zotero.PaperFetch.updateItems`, and set `extensions.autoDisableScopes` to 0 and `extensions.startupScanScopes` to 15 in `<profile>/user.js` so that both load.

The `tests/**/*.ts` glob also matches the mock files, and on Node ≥ 22.18 mocha loads them through Node's built-in type stripping instead of ts-node. Mocks therefore cannot use TypeScript syntax that needs code generation, such as constructor parameter properties or enums.

## Code style

ESLint enforces no semicolons, single quotes, multiline interfaces without delimiters, `prefer-arrow-functions`, and `@typescript-eslint/no-magic-numbers` (only -1, 0, 1, 2 allowed). Bind other numbers to a named local constant (e.g. `const excerpt = 200`) or an enum; enums are exempt.

## Releasing

Bump with `npm version <version> --no-git-tag-version` (updates `package.json` and `package-lock.json`) and update `CHANGELOG.md`. Pushing a `v<version>` tag makes the GitHub Actions workflow publish the XPI and `update.json` as a release, with the whole `CHANGELOG.md` as its body. Branch and PR builds only test and build. The manifest's `update_url` points at the latest release's `update.json`, so every release must keep both assets.
