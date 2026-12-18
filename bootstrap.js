/* global Zotero, Services */

function install() {}

async function startup({ id, version, rootURI }) {
  await Zotero.initializationPromise

  // No chrome registration: every resource (icon, preference pane, localization)
  // is addressed through rootURI. Note that registerChrome() in current Firefox
  // only accepts "content", "locale" and "override" entries; a "skin" entry
  // throws NS_ERROR_ILLEGAL_VALUE and aborts the whole startup.
  Services.scriptloader.loadSubScript(`${rootURI}content/paperFetch.js`)
  Zotero.PaperFetch.init({ id, version, rootURI })
  await Zotero.PaperFetch.startup()
}

function onMainWindowLoad({ window }) {
  Zotero.PaperFetch?.addToWindow(window)
}

function onMainWindowUnload({ window }) {
  Zotero.PaperFetch?.removeFromWindow(window)
}

function shutdown() {
  if (Zotero.PaperFetch) {
    Zotero.PaperFetch.shutdown()
    delete Zotero.PaperFetch
  }
}

function uninstall() {}
