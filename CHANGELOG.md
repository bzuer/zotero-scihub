# Changelog

## 3.0.0 — Paper Fetch

The plugin is now an independent project, derived from
[zotero-scihub](https://github.com/ethanwillis/zotero-scihub) 2.0.1. Checked on Zotero 10.0.11.

### New identity

- New name, plugin ID (`paper-fetch@bzuer.github.io`), preferences (`paperfetch.*`), icon and
  update channel: releases of the original plugin can no longer replace this one.
- Zotero installs it next to the original plugin instead of updating it. Remove the original
  one; the settings changed in it are copied at the first start.

### PDFs from the address in the item

- When neither Sci-Hub nor Sci-Net has the PDF, it is downloaded from the item's URL, which may
  be the PDF or an article page linking to it. Without a URL, or with a doi.org one, the page of
  the DOI is used, after the open-access search. Items with a URL and no DOI are now processed too.
- If the site checks for robots (Bunny Shield, as on www.scielo.br, and Cloudflare are
  recognized), the page opens in a Zotero window and the run resumes once the check is passed.
  A site whose check is not passed is skipped for the rest of the run.

### Sci-Hub

- Attach the PDFs Sci-Hub serves with a newline before their header.
- Wait for the robot check to be answered, close its window and resume with the same item,
  also when the check hides a PDF, which Zotero used to save to the downloads folder.
- Process one batch at a time, and end it when the plugin is disabled, removed or updated.
- Try the other sources when Sci-Hub does not answer in time.
- Stop the run when Sci-Hub limits the requests for PDFs (HTTP 429 or 503).
- Restrict Zotero's own lookup to its open-access search.

### Fixes

- Adding an item no longer waits for its PDF to be downloaded.
- Read the DOI from the _Extra_ and _URL_ fields: it was ignored because Zotero reports an
  empty DOI field as an empty string.
- Accept DOIs written as addresses (`https://doi.org/...`) or containing `#` or `?`.

## 2.0.1 — PDF file renaming

- Downloaded PDFs now use Zotero's file renaming settings and parent-item
  metadata instead of a filename taken from the download URL.
- Fix duplicate `.pdf.pdf` extensions and respect the user's choice of file
  types to rename under **Settings → General → File Renaming**.
- Includes [#110](https://github.com/ethanwillis/zotero-scihub/pull/110).

## 2.0.0 — Zotero 7 to 10

Port of the plugin to the bootstrap plugin architecture (Zotero 7+), checked on
Zotero 10.0.3 (Firefox ESR 140) with sci-hub.ru in September 2026.

### Build and release maintenance

- Verified a clean `npm ci` build on Node 22, including lint, type checking,
  all 17 existing tests, and a packaged bootstrap lifecycle smoke check with
  simulated Zotero APIs (not an interactive Zotero installation).
- Updated the TypeScript ESLint parser and plugin together to support the
  locked TypeScript version. Fixed the newly detected unsafe item lookup type
  and normalized non-Error menu command rejections before logging.
- Documented reproducible builds, artifact locations, and SSH/tag-based
  publishing. Releases now include these notes and fail on missing assets.
- Legacy development dependencies still have npm audit findings and
  deprecation warnings; they are not included in the XPI.

### Zotero 10 compatibility

- `bootstrap.js` no longer calls `registerChrome()`: on Firefox ESR 140 the
  call only accepts `content`, `locale` and `override` entries, and the `skin`
  entry threw `NS_ERROR_ILLEGAL_VALUE`, aborting the plugin startup. Every
  resource is addressed through `rootURI` instead.
- `Zotero.Item.isCollection()` does not exist anymore; `isRegularItem()` is enough.
- `Zotero.alert()` is called directly: there is no `alert()` in the plugin
  bootstrap sandbox.

### Sci-Hub site changes

- PDF url read from `citation_pdf_url` / `<object>` / the download link (no more
  `#pdf` element), resolved against the final URL after mirror redirects.
- HTTP cache bypassed: Sci-Hub serves its pages, captcha included, with a 10-year
  `max-age`.
- 404 and any 200 page without a PDF mean "not available"; only the "are you a
  robot?" page is treated as a captcha.
- The captcha page opens in Zotero's own viewer, which shares Zotero's cookie jar,
  so solving it there unblocks the next request (an external browser never could).
- A host that cannot be reached (DNS block, TLS failure) is reported as such
  instead of as a captcha.

### Fallbacks for papers Sci-Hub does not have (optional additions)

Sci-Hub stopped adding papers in 2022; for a paper it does not have the plugin
now tries, in order:

1. [Sci-Net](https://sci-net.xyz/), where newer papers are uploaded by the
   community (URL configurable in the preferences);
2. Zotero's own open-access lookup (`Zotero.Attachments.addAvailableFile()`:
   Unpaywall, OpenAlex, publisher page), which is what Sci-Hub itself suggests.

Items which already have a PDF attachment are skipped, so "Update All" and
re-runs no longer create duplicate attachments. When Sci-Hub answered but the
Sci-Net host cannot be reached, only that item is reported as unavailable and
the run continues.
