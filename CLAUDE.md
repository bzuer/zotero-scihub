# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Zotero 7–10 bootstrapped plugin (TypeScript, bundled with esbuild) that downloads PDFs for items with a DOI from Sci-Hub, falling back to Sci-Net and then Zotero's open-access lookup. Use Node.js 22.x (pinned in `.tool-versions`, matches CI).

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

`npm run build` replaces `build/` with `build/zotero-scihub-<version>.xpi`, the unpacked `build/addon/`, and `build/update.json`. Tests do not replace installing the XPI in Zotero and checking it manually. Do not use `npm audit fix --force`: the legacy dev dependencies have known audit findings, are not shipped, and forced upgrades break the toolchain.

## Architecture

**Loading.** `bootstrap.js` (plain JS, not bundled) waits for `Zotero.initializationPromise`, loads the esbuild IIFE bundle `content/scihub.js` with `loadSubScript`, then calls `Zotero.Scihub.init()` and `startup()`. Window hooks call `addToWindow`/`removeFromWindow`, which inject/remove the item, collection, and Tools menu entries (tagged with the `zotero-scihub-menu` class). There is no chrome registration: every resource is addressed through `rootURI`. `content/scihub.ts` is the only bundle entry point and assigns `Zotero.Scihub` as a side effect of being imported.

**Packaging.** `esbuild.js` copies non-TS assets into the XPI by an explicit list (`bootstrap.js`, `prefs.js`, `content/preferences.xhtml`, `locale/`, `skin/`) and substitutes `__VERSION__` in `manifest.json` from `package.json`. A new static file must be added to that list. `update.json` is generated from the manifest's Zotero version bounds.

**Download pipeline** (`Scihub.updateItems` → `updateItem` in `content/scihub.ts`). Items are processed strictly sequentially because Sci-Hub rate-limits, and `updateItems` queues runs: a second run (another menu command, items added by the observer) waits for the current one and skips items that run already attached. Regular items without a PDF attachment and with a DOI (from the `DOI` field, a `DOI: ...` line in `extra`, or a `doi.org` URL) go through: Sci-Hub page + PDF download → Sci-Net page + PDF download → `Zotero.Attachments.addAvailableFile` restricted to `methods: ['oa']` (Zotero's open-access search; its DOI-page, URL-page and custom-resolver methods are skipped because they mostly hit paywalls and time out). The error type decides what happens to the rest of the batch:

- `PdfNotFoundError`: popup, continue with the next item.
- `NetworkError` (`Zotero.HTTP.request` returned status 0, e.g. DNS block): alert, stop the batch.
- `BlockedError` with `robotCheck` (Sci-Hub's "are you a robot?" page, on the article page or at the PDF link): alert, open the page with `Zotero.openInViewer`, then poll every 500 ms (`waitForCheck`, 5 min limit). Each poll reads the window's page through Zotero's `PageData` actor (`sendQuery('documentHTML')`, available in Zotero 7–10) and applies `isCaptchaPage`; once the page loaded in the window is no longer the check, the plugin closes the window, retries the same item and continues. Closing the window by hand also resumes the run. If Sci-Hub refuses again right after the check, or the limit is reached, the run stops. While a run waits, `updateItems` tells new runs so and focuses the window. The page must open inside Zotero because it shares Zotero's cookie jar; solving the check in an external browser does not help. In practice sci-hub.ru asks for the check after roughly 25 requests in quick succession.
- `BlockedError` without `robotCheck` (an unexpected HTTP status from Sci-Hub): alert, open the page, stop the batch.
- Any other error (file system, database): popup with the message, continue.

The plugin downloads PDFs itself (`downloadPdf`) and attaches them with `ZoteroUtil.attachPdfToItem`, which mirrors `Zotero.Attachments.importFromURL` (temporary storage directory, `createURLAttachmentFromTemporaryStorageDirectory`, file named by the user's renaming settings). Do not switch back to `importFromURL`: its file type check requires `%PDF-` at byte 0, and Sci-Hub serves PDFs with a leading newline, so every Sci-Hub PDF would be rejected. `PdfUtil.trimToHeader` accepts the header within the first 1024 bytes and drops what precedes it.

`request` sends every request with `noCache: true` (sci-hub.ru serves a 10-year max-age, so a retry would get the cached captcha page), `successCodes: false` (404 means "no such paper"), and a mobile User-Agent. Relative PDF URLs are resolved against `xhr.responseURL` because mirrors redirect to regional domains.

**Mirror page formats.** Sci-Hub mirrors return different HTML. `extractScihubPdfUrl`, `isCaptchaPage`, and `isPdfNotAvailable` hold selector/regex fallbacks for `.tf`, `.st`, and `.ru` (2026) layouts, including Russian-language "not in database" messages. Add new layouts as further fallbacks instead of replacing existing ones; the project aims to support as many mirrors as possible (CONTRIBUTING.md). Note that the `.ru` article page also embeds an `altcha-widget`, so the widget alone does not indicate a captcha.

**Preferences.** Defaults live in `prefs.js` under `extensions.zotero.zoteroscihub.*`; code reads them via `Zotero.Prefs.get('zoteroscihub.<name>')` (Zotero adds the `extensions.zotero.` prefix) and also keeps fallback defaults as constants in `Scihub`. Keep both in sync. `content/preferences.xhtml` binds inputs through `preference=` attributes. Menu and preference labels are Fluent strings in `locale/en-US/zotero-scihub.ftl`; popup and alert texts are hardcoded English in `scihub.ts`.

## Typings and tests

`typings/zotero.d.ts` is a hand-written, minimal model of the Zotero API (`IZotero`, `ZoteroItem`, ...). Using a new Zotero API requires declaring it there and implementing it in `tests/zotero.mock.ts`, which is typed as `IZotero`; `tsc --noEmit` covers `tests/` too, so the build fails otherwise.

Tests install the mock as `globalThis.Zotero` before importing `content/scihub`, then replace `XMLHttpRequest` with sinon's `FakeXMLHttpRequest` and a `fakeServer` keyed by mirror URL (jsdom supplies `DOMParser`). Unmatched URLs answer 200 with a blank body, which the plugin treats as "PDF not available", so a PDF link a test expects to attach needs its own response whose body contains `%PDF-`. The mock `Zotero.alert` throws, so a test that expects an alert must stub it. Item fixtures are in `tests/zoteroItem.mock.ts`.

The `tests/**/*.ts` glob also matches the mock files, and on Node ≥ 22.18 mocha loads them through Node's built-in type stripping instead of ts-node. Mocks therefore cannot use TypeScript syntax that needs code generation, such as constructor parameter properties or enums.

## Code style

ESLint enforces no semicolons, single quotes, multiline interfaces without delimiters, `prefer-arrow-functions`, and `@typescript-eslint/no-magic-numbers` (only -1, 0, 1, 2 allowed). Bind other numbers to a named local constant (e.g. `const excerpt = 200`) or an enum; enums are exempt.

## Releasing

Bump with `npm version <version> --no-git-tag-version` (updates `package.json` and `package-lock.json`) and update `CHANGELOG.md`. Pushing a `v<version>` tag makes the GitHub Actions workflow publish the XPI and `update.json` as a release, with the whole `CHANGELOG.md` as its body. Branch and PR builds only test and build. The manifest's `update_url` points at the latest release's `update.json`, so every release must keep both assets.
