import type { ZoteroItem, IZotero, ZoteroObserver, ViewerBrowser, MIMETypeHandlers } from '../typings/zotero'
import { ItemPane } from './itemPane'
import { PdfUtil } from './pdfUtil'
import { RobotCheck } from './robotCheck'
import { ToolsPane } from './toolsPane'
import { UrlUtil } from './urlUtil'
import { ZoteroUtil } from './zoteroUtil'

declare const Zotero: IZotero

enum HttpCodes {
  // Zotero.HTTP.request reports 0 when no response came back (DNS failure, connection refused...)
  NO_RESPONSE = 0,
  DONE = 200,
  NOT_FOUND = 404,
  TOO_MANY_REQUESTS = 429,
  UNAVAILABLE = 503,
}

// Zotero.HTTP.request times out after 30 s by default, short for a large PDF
const PDF_DOWNLOAD_TIMEOUT_MS = 120000
// How long a robot check may take to be passed before the plugin gives up on it
const CHECK_TIMEOUT_MS = 300000
const CHECK_POLL_MS = 500
// Longest wait for the robot check window to hand over its page (it may be loading)
const CHECK_QUERY_TIMEOUT_MS = 2000

interface PdfDownload {
  url: URL
  pdf: Uint8Array
}

// What the address an item indicates answers: a PDF, or the page in its place
interface SourceResponse {
  url: URL
  pdf: Uint8Array | null
  doc: Document | null
}

class PdfNotFoundError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PdfNotFoundError'
    Object.setPrototypeOf(this, PdfNotFoundError.prototype)
  }
}

class NetworkError extends Error {
  constructor(public readonly host: string) {
    super(`Cannot reach ${host}`)
    this.name = 'NetworkError'
    Object.setPrototypeOf(this, NetworkError.prototype)
  }
}

// A site refuses to answer (robot check, DDoS protection, rate limit...): the page has
// to be opened in Zotero to see, and pass, whatever it asks
class BlockedError extends Error {
  // robotCheck: the page is a robot check, which can be passed in a Zotero window
  constructor(message: string, public readonly url: string, public readonly robotCheck: boolean) {
    super(message)
    this.name = 'BlockedError'
    Object.setPrototypeOf(this, BlockedError.prototype)
  }
}

class ItemObserver implements ZoteroObserver {
  // Called when a new item is added to the library. Zotero waits for its observers before it
  // finishes saving, so this must not wait for the download: attaching the PDF is itself an
  // 'add', and the run would wait for an observer which waits for the run
  public async notify(event: string, _type: string, ids: [number], _extraData: Record<string, any>) {
    if (event !== 'add' || !Zotero.PaperFetch.isAutomaticPdfDownload()) return
    const items = (await Zotero.Items.getAsync(ids)).filter(item => item.isRegularItem())
    if (!items.length) return
    Zotero.PaperFetch.updateItems(items).catch((err: unknown) => Zotero.logError(err instanceof Error ? err : String(err)))
  }
}

class PaperFetch {
  // TOOD: only bulk-update items which are missing paper attachement
  private static readonly DEFAULT_SCIHUB_URL = 'https://sci-hub.ru/'
  // Sci-Hub stopped adding papers in 2022; newer ones are often uploaded to Sci-Net
  private static readonly DEFAULT_SCINET_URL = 'https://sci-net.xyz/'
  private static readonly DEFAULT_AUTOMATIC_PDF_DOWNLOAD = true
  private static readonly MENU_ELEMENT_CLASS = 'paper-fetch-menu'
  private static readonly USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 11_3_1 like Mac OS X) AppleWebKit/603.1.30 (KHTML, like Gecko) Version/10.0 Mobile/14E304 Safari/602.1'
  private observerId: string | null = null
  private prefPaneId: string | null = null
  private initialized = false
  private pluginId = ''
  private rootURI = ''
  // Runs process one at a time: concurrent runs (several menu commands, or items added
  // while a run is in progress) would multiply the request rate and all stop on the robot check
  private runQueue: Promise<void> = Promise.resolve()
  private pendingRuns = 0
  // The plugin was disabled, removed or updated: the runs end, or they would go on along with
  // those of the next instance of the plugin
  private stopped = false
  // The window in which the current run waits for a robot check to be passed
  private checkWindow: Window | null = null
  // Publisher sites whose robot check was not passed in the current run: not tried again
  private refusedHosts = new Set<string>()
  public ItemPane: ItemPane
  public ToolsPane: ToolsPane

  constructor() {
    this.ItemPane = new ItemPane()
    this.ToolsPane = new ToolsPane()
  }

  public init({ id, rootURI }: { id: string, version: string, rootURI: string }): void {
    this.pluginId = id
    this.rootURI = rootURI
  }

  public getBaseScihubUrl(): string {
    if (Zotero.Prefs.get('paperfetch.scihub_url') === undefined) {
      Zotero.Prefs.set('paperfetch.scihub_url', PaperFetch.DEFAULT_SCIHUB_URL)
    }

    return (Zotero.Prefs.get('paperfetch.scihub_url') as string).trim()
  }

  public getBaseScinetUrl(): string {
    if (Zotero.Prefs.get('paperfetch.scinet_url') === undefined) {
      Zotero.Prefs.set('paperfetch.scinet_url', PaperFetch.DEFAULT_SCINET_URL)
    }

    return (Zotero.Prefs.get('paperfetch.scinet_url') as string).trim()
  }

  public isAutomaticPdfDownload(): boolean {
    if (Zotero.Prefs.get('paperfetch.automatic_pdf_download') === undefined) {
      Zotero.Prefs.set('paperfetch.automatic_pdf_download', PaperFetch.DEFAULT_AUTOMATIC_PDF_DOWNLOAD)
    }

    return Zotero.Prefs.get('paperfetch.automatic_pdf_download') as boolean
  }

  // Copies, once, the settings the user changed in the Sci-Hub plugin this one derives from.
  // They are left in place since that plugin may still be installed
  private importLegacyPrefs(): void {
    if (Zotero.Prefs.get('paperfetch.legacy_prefs_imported')) return
    for (const name of ['scihub_url', 'scinet_url', 'automatic_pdf_download']) {
      if (Zotero.Prefs.prefHasUserValue(`zoteroscihub.${name}`)) {
        Zotero.Prefs.set(`paperfetch.${name}`, Zotero.Prefs.get(`zoteroscihub.${name}`))
      }
    }
    Zotero.Prefs.set('paperfetch.legacy_prefs_imported', true)
  }

  public async startup(): Promise<void> {
    if (this.initialized) return
    this.stopped = false
    this.importLegacyPrefs()
    // Register the callback in Zotero as an item observer
    this.observerId = Zotero.Notifier.registerObserver(new ItemObserver(), ['item'], 'PaperFetch')
    this.prefPaneId = await Zotero.PreferencePanes.register({
      pluginID: this.pluginId,
      src: `${this.rootURI}content/preferences.xhtml`,
      label: 'Paper Fetch',
      image: `${this.rootURI}skin/default/paper-fetch.svg`,
    })
    for (const win of Zotero.getMainWindows()) {
      if (win.ZoteroPane) this.addToWindow(win)
    }
    this.initialized = true
  }

  public shutdown(): void {
    this.stopped = true
    try {
      this.checkWindow?.close()
    } catch {
      // Already closed
    }
    if (this.observerId) {
      Zotero.Notifier.unregisterObserver(this.observerId)
      this.observerId = null
    }
    if (this.prefPaneId) {
      Zotero.PreferencePanes.unregister(this.prefPaneId)
      this.prefPaneId = null
    }
    for (const win of Zotero.getMainWindows()) {
      this.removeFromWindow(win)
    }
    this.initialized = false
  }

  public addToWindow(win: Window & Record<string, any>): void {
    const doc = win.document as Document & { createXULElement: (tagName: string) => HTMLElement }
    if (doc.querySelector(`.${PaperFetch.MENU_ELEMENT_CLASS}`)) return
    win.MozXULElement.insertFTLIfNeeded('paper-fetch.ftl')

    const icon = `${this.rootURI}skin/default/paper-fetch.svg`
    const addMenu = (popupId: string, menuId: string, l10nId: string, command: () => Promise<void>) => {
      const popup = doc.getElementById(popupId)
      if (!popup) return
      const separator = doc.createXULElement('menuseparator')
      separator.classList.add(PaperFetch.MENU_ELEMENT_CLASS)
      const menuitem = doc.createXULElement('menuitem')
      menuitem.id = menuId
      menuitem.classList.add('menuitem-iconic', PaperFetch.MENU_ELEMENT_CLASS)
      menuitem.setAttribute('data-l10n-id', l10nId)
      menuitem.setAttribute('image', icon)
      menuitem.addEventListener('command', () => {
        command().catch((err: unknown) => Zotero.logError(err instanceof Error ? err : String(err)))
      })
      popup.append(separator, menuitem)
    }

    addMenu('zotero-itemmenu', 'zotero-itemmenu-paper-fetch', 'paper-fetch-update-item', () => this.ItemPane.updateSelectedItems())
    addMenu('zotero-collectionmenu', 'zotero-collectionmenu-paper-fetch', 'paper-fetch-update-collection', () => this.ItemPane.updateSelectedEntity())
    addMenu('menu_ToolsPopup', 'menu_ToolsPopup-paper-fetch', 'paper-fetch-update-all', () => this.ToolsPane.updateAll())
  }

  public removeFromWindow(win: Window): void {
    for (const elem of Array.from(win.document.querySelectorAll(`.${PaperFetch.MENU_ELEMENT_CLASS}`))) {
      elem.remove()
    }
    win.document.querySelector('[href="paper-fetch.ftl"]')?.remove()
  }

  public async updateItems(items: ZoteroItem[]): Promise<void> {
    if (this.checkWindow) {
      // The current run waits for a robot check: say so and bring its window back to the front
      ZoteroUtil.showPopup('Waiting for the robot check',
        `Pass it in the window that opened: ${items.length} item(s) will be processed afterwards`)
      try {
        this.checkWindow.focus()
      } catch {
        // Closed meanwhile: the run is about to resume
      }
    } else if (this.pendingRuns > 0) {
      ZoteroUtil.showPopup('Queued', `${items.length} item(s) will be processed after the current run`)
    }
    this.pendingRuns++
    const run = this.runQueue.then(() => this.processItems(items))
    // A failed run must not block the next ones
    const done = () => { this.pendingRuns-- }
    this.runQueue = run.then(done, done)
    return run
  }

  private async processItems(items: ZoteroItem[]): Promise<void> {
    this.refusedHosts.clear()
    // WARN: Sequentially go through items, parallel will fail due to rate-limiting
    for (const item of items) {
      if (this.stopped) return
      // Skip items which are not processable
      if (!item.isRegularItem()) { continue }

      // Skip items which already have a PDF attached (possibly by a previous run)
      if (this.hasPdfAttachment(item)) {
        Zotero.debug(`paper-fetch: "${item.getField('title')}" already has a PDF attachment`)
        continue
      }

      // Skip items which do not say where to look
      if (!this.getDoi(item) && !this.getItemUrl(item)) {
        ZoteroUtil.showPopup('DOI and URL are missing', item.getField('title'), true)
        Zotero.debug(`paper-fetch: neither DOI nor URL in "${item.getField('title')}"`)
        continue
      }

      if (!(await this.processItem(item))) break
    }
  }

  // Downloads the PDF of one item and reports what went wrong. Returns false when the run has to stop
  private async processItem(item: ZoteroItem, afterCheck = false): Promise<boolean> {
    const title = item.getField('title')
    try {
      await this.updateItem(item)
    } catch (error) {
      if (this.stopped) return false
      if (error instanceof PdfNotFoundError) {
        // Do not stop traversing items if PDF is missing for one of them
        ZoteroUtil.showPopup('PDF not available', `${error.message}.\n"${title}"`, true)
      } else if (error instanceof NetworkError) {
        // Nothing will work for the other items either: stop, without opening any page
        Zotero.alert(Zotero.getMainWindow(), 'Sci-Hub',
          `Cannot reach ${error.host}.\n\
          Your network may block it (DNS): try another Sci-Hub mirror in the plugin preferences\n\
          (e.g. https://sci-hub.box/) or another network.`)
        return false
      } else if (error instanceof BlockedError) {
        // The other items would be refused too. A robot check can be answered in Zotero: wait for it,
        // then retry this item. A refusal right after the check means it was not passed: stop
        if (error.robotCheck && !afterCheck) {
          Zotero.alert(Zotero.getMainWindow(), 'Sci-Hub',
            `${error.message} while fetching "${title}".\n\
            The Sci-Hub page will open in Zotero: answer the question there ("No").\n\
            The window closes by itself once the check is passed, and the run resumes.`)
          if (await this.waitForCheck(error.url, title, doc => RobotCheck.isScihubCheck(doc))) {
            return this.processItem(item, true)
          }
          if (this.stopped) return false
        }
        Zotero.alert(Zotero.getMainWindow(), 'Sci-Hub',
          `${error.message} while fetching "${title}".\n\
          The run stops and the Sci-Hub page opens in Zotero: if it asks whether\n\
          you are a robot, answer it there, then run "Fetch PDF" again.`)
        Zotero.openInViewer(error.url)
        return false
      } else {
        // Unexpected failure (file system, database...): report it and go on with the other items
        Zotero.logError(error instanceof Error ? error : String(error))
        ZoteroUtil.showPopup('Download failed', `${error}\n"${title}"`, true)
      }
    }
    return true
  }

  // Opens the page in Zotero's own browser window, which shares Zotero's cookie jar: once the
  // check is passed there, the next Zotero.HTTP.request goes through (an external browser keeps
  // the cookie for itself). Resolves true once the page no longer shows the check (the window
  // is then closed) or the user closes the window, false when the check is not passed in time or
  // the plugin is shut down
  private async waitForCheck(url: string, title: string, isCheck: (doc: Document) => boolean, customUserAgent?: string): Promise<boolean> {
    const viewer = Zotero.openInViewer(url, { customUserAgent })
    if (!viewer) return false
    this.checkWindow = viewer
    // A PDF behind the check never shows in the window, which keeps the page of the check: Gecko
    // would save it to the downloads folder. Take it as the sign that the check is passed
    let pdfServed = false
    const pdfHandlers: MIMETypeHandlers = {
      onContent: (_blob, _url, _type, channel) => {
        if (!ZoteroUtil.isLoadedBy(channel, viewer)) return false
        pdfServed = true
        return true
      },
    }
    Zotero.MIMETypeHandler.addHandlers('application/pdf', pdfHandlers, true)
    try {
      // Zotero.openInViewer() offers no event for either outcome: poll the window
      for (let waited = 0; waited < CHECK_TIMEOUT_MS; waited += CHECK_POLL_MS) {
        if (this.stopped) return false
        if (ZoteroUtil.isWindowClosed(viewer)) {
          Zotero.debug(`paper-fetch: robot check window closed, retrying "${title}"`)
          return true
        }
        if (pdfServed || await this.windowShowsCheck(viewer, isCheck) === false) {
          Zotero.debug(`paper-fetch: robot check passed, retrying "${title}"`)
          viewer.close()
          return true
        }
        await Zotero.Promise.delay(CHECK_POLL_MS)
      }
      Zotero.debug(`paper-fetch: robot check at "${url}" not passed within ${CHECK_TIMEOUT_MS} ms`)
      return false
    } finally {
      this.checkWindow = null
      Zotero.MIMETypeHandler.removeHandlers('application/pdf', pdfHandlers)
    }
  }

  // Whether the page in a Zotero.openInViewer() window is still the robot check, read through
  // Zotero's PageData actor. Null when it cannot be told: page not loaded yet or reloading,
  // window closed, Zotero without that actor (the user then closes the window instead)
  private async windowShowsCheck(viewer: Window, isCheck: (doc: Document) => boolean): Promise<boolean | null> {
    try {
      const browser = viewer.document.querySelector<ViewerBrowser>('browser')
      if (!browser || !/^https?:/.test(browser.currentURI?.spec ?? '')) return null
      const actor = browser.browsingContext?.currentWindowGlobal?.getActor('PageData')
      if (!actor) return null
      const html = await Promise.race([
        actor.sendQuery('documentHTML'),
        Zotero.Promise.delay(CHECK_QUERY_TIMEOUT_MS).then(() => null),
      ])
      if (typeof html !== 'string') return null
      return isCheck(new DOMParser().parseFromString(html, 'text/html'))
    } catch (error) {
      Zotero.debug(`paper-fetch: cannot read the robot check window: ${error}`)
      return null
    }
  }

  private async updateItem(item: ZoteroItem) {
    ZoteroUtil.showPopup('Fetching PDF', item.getField('title'))

    const doi = this.getDoi(item)
    if (!doi) {
      await this.attachFromWeb(item)
      return
    }

    let download: PdfDownload
    try {
      download = await this.downloadPdf(await this.fetchScihubPdfUrl(UrlUtil.doiPage(doi, this.getBaseScihubUrl())))
    } catch (scihubError) {
      // Robot checks and other unexpected errors are handled by the caller
      if (!(scihubError instanceof PdfNotFoundError) && !(scihubError instanceof NetworkError)) throw scihubError
      // Fall back to Sci-Net for papers Sci-Hub does not have (or cannot serve right now)
      const scinetUrl = UrlUtil.doiPage(doi, this.getBaseScinetUrl())
      Zotero.debug(`paper-fetch: ${scihubError.message}, trying "${scinetUrl}"`)
      try {
        download = await this.downloadPdf(await this.fetchScinetPdfUrl(scinetUrl))
      } catch (scinetError) {
        try {
          await this.attachFromWeb(item)
          return
        } catch (webError) {
          if (!(webError instanceof PdfNotFoundError)) throw webError
          // Report an unreachable Sci-Hub rather than a missing PDF it could not even look for
          if (scihubError instanceof NetworkError) throw scihubError
          // Sci-Hub did answer: a blocked Sci-Net only means this PDF is missing, do not stop the run
          const where = scinetError instanceof NetworkError
            ? `Not on Sci-Hub nor in open access, and ${scinetError.host} cannot be reached`
            : 'Not found on Sci-Hub, Sci-Net nor in open access'
          throw new PdfNotFoundError(`${where}. ${webError.message}`)
        }
      }
    }

    await ZoteroUtil.attachPdfToItem(download.pdf, download.url, item)
  }

  // Looks for the PDF outside Sci-Hub and Sci-Net: at the item's URL, then in Zotero's open-access
  // search and, if the item has no URL, on the page its DOI leads to. That page comes last because
  // it is often paywalled, possibly after a robot check the user would pass for nothing
  private async attachFromWeb(item: ZoteroItem): Promise<void> {
    const itemUrl = this.getItemUrl(item)
    const doi = this.getDoi(item)
    let notFound = new PdfNotFoundError('The item has neither DOI nor URL')
    if (itemUrl) {
      try {
        await this.attachFromSource(itemUrl, item)
        return
      } catch (error) {
        if (!(error instanceof PdfNotFoundError)) throw error
        notFound = error
      }
    }
    if (doi && await this.attachOpenAccessPdf(item)) return
    if (!doi || itemUrl) throw notFound
    await this.attachFromSource(UrlUtil.doiPage(doi, 'https://doi.org/'), item)
  }

  private async attachFromSource(sourceUrl: URL, item: ZoteroItem): Promise<void> {
    const { pdf, url } = await this.downloadFromSource(sourceUrl, item.getField('title'))
    await ZoteroUtil.attachPdfToItem(pdf, url, item)
  }

  // Downloads the PDF from an address the item indicates, which is either the PDF itself or a
  // page linking to it. A publisher's site which does not answer, or refuses to, is reported as
  // a PdfNotFoundError, since it says nothing about the other items
  private async downloadFromSource(sourceUrl: URL, title: string, checkedHosts = new Set<string>()): Promise<PdfDownload> {
    try {
      return await this.fetchSourcePdf(sourceUrl)
    } catch (error) {
      Zotero.debug(`paper-fetch: no PDF from "${sourceUrl}": ${error}`)
      if (error instanceof NetworkError) throw new PdfNotFoundError(`${error.host} did not answer`)
      if (!(error instanceof BlockedError)) throw error

      const { host } = new URL(error.url)
      if (!this.refusedHosts.has(host) && !checkedHosts.has(host)) {
        // No alert, unlike for Sci-Hub: these checks often pass without any action from the user
        ZoteroUtil.showPopup('Robot check', `${host} checks that you are not a robot: if the window that opens asks for it, answer there`)
        if (await this.waitForCheck(error.url, title, doc => RobotCheck.isSiteCheck(doc), this.getSourceUserAgent())) {
          // The page and its PDF may be on two sites, each with its own check
          return this.downloadFromSource(sourceUrl, title, checkedHosts.add(host))
        }
        if (this.stopped) throw new Error('The plugin was shut down')
      }
      this.refusedHosts.add(host)
      throw new PdfNotFoundError(`The robot check of ${host} was not passed`)
    }
  }

  private async fetchSourcePdf(sourceUrl: URL): Promise<PdfDownload> {
    const maxRefreshes = 5
    let page = await this.requestSource(sourceUrl)
    let pdfUrl = this.extractSourcePdfUrl(page.doc, page.url)
    for (let refreshes = 0; !page.pdf && !pdfUrl && refreshes < maxRefreshes; refreshes++) {
      // Zotero.HTTP.request only follows these redirects when asked for a document
      const refreshUrl = this.extractRefreshUrl(page.doc, page.url)
      if (!refreshUrl) break
      page = await this.requestSource(refreshUrl)
      pdfUrl = this.extractSourcePdfUrl(page.doc, page.url)
    }
    if (page.pdf) return { url: page.url, pdf: page.pdf }
    if (!pdfUrl) throw new PdfNotFoundError(`No PDF link at ${page.url.host}`)
    const file = await this.requestSource(pdfUrl)
    if (!file.pdf) throw new PdfNotFoundError(`The PDF link at ${page.url.host} does not return a PDF`)
    return { url: file.url, pdf: file.pdf }
  }

  private async requestSource(sourceUrl: URL): Promise<SourceResponse> {
    const userAgent = this.getSourceUserAgent()
    const xhr = await this.request(sourceUrl, 'arraybuffer', {
      timeout: PDF_DOWNLOAD_TIMEOUT_MS,
      headers: userAgent ? { 'User-Agent': userAgent } : {},
    })
    const url = new URL(xhr.responseURL || sourceUrl.href)
    const data = new Uint8Array((xhr.response as ArrayBuffer | null) ?? new ArrayBuffer(0))
    const pdf = xhr.status === HttpCodes.DONE ? PdfUtil.trimToHeader(data) : null
    const doc = pdf ? null : this.parseHtml(data)
    // Robot checks come with an error status (403, 503...)
    if (RobotCheck.isSiteCheck(doc)) {
      throw new BlockedError(`${url.host} asks to verify that you are not a robot`, url.href, true)
    }
    if (xhr.status !== HttpCodes.DONE) throw new PdfNotFoundError(`${url.host} answered ${xhr.status}`)
    return { url, pdf, doc }
  }

  // The cookie a robot check gives may only be valid for the User-Agent that passed it, so the
  // window and the requests must send the same one. Zotero 10 provides the one it uses itself for
  // such checks; older versions send their own from both
  private getSourceUserAgent(): string | undefined {
    return Zotero.VersionHeader?.getPlainFirefoxUA?.()
  }

  private extractSourcePdfUrl(doc: Document | null, baseUrl: URL): URL | null {
    // citation_pdf_url is the tag Google Scholar asks publishers for
    const rawUrl = doc?.querySelector('meta[name="citation_pdf_url" i][content]')?.getAttribute('content')
      || doc?.querySelector('link[type="application/pdf"][href]')?.getAttribute('href')
    return rawUrl ? UrlUtil.parseWebUrl(rawUrl, baseUrl) : null
  }

  // Where the page redirects to with a <meta http-equiv="refresh">, as the DOIs of Elsevier do
  private extractRefreshUrl(doc: Document | null, baseUrl: URL): URL | null {
    const meta = doc?.querySelector('meta[http-equiv="refresh" i]')
    // In a <noscript>, it is for browsers without JavaScript
    if (!meta || meta.closest('noscript')) return null
    const [, delay, , rawUrl] = /^\s*(\d+)\s*;\s*url\s*=\s*(['"]?)(.+?)\2\s*$/i.exec(meta.getAttribute('content') ?? '') ?? []
    // As Zotero does, take a longer delay for a page which reloads, not for a redirect
    const maxDelay = 15
    return rawUrl && Number(delay) <= maxDelay ? UrlUtil.parseWebUrl(rawUrl, baseUrl) : null
  }

  // Null for a doi.org address: it says no more than the DOI, and leads to the same page
  private getItemUrl(item: ZoteroItem): URL | null {
    const url = UrlUtil.parseWebUrl(item.getField('url'))
    return url && !UrlUtil.isDoiUrl(url) ? url : null
  }

  private parseHtml(data: Uint8Array): Document {
    const sampleSize = 1048576
    return new DOMParser().parseFromString(new TextDecoder().decode(data.subarray(0, sampleSize)), 'text/html')
  }

  private async attachOpenAccessPdf(item: ZoteroItem): Promise<boolean> {
    Zotero.debug(`paper-fetch: looking for an open-access copy of "${item.getField('title')}"`)
    try {
      // Only the open-access search: Zotero's other methods load the DOI and URL pages, which
      // without institutional access answer 403 or time out (3 x 30 s per page), and run the
      // user's custom resolvers, typically a Sci-Hub mirror this plugin already covers
      return !!(await Zotero.Attachments.addAvailableFile(item, { methods: ['oa'] }))
    } catch (error) {
      Zotero.debug(`paper-fetch: open-access lookup failed: ${error}`)
      return false
    }
  }

  private async request(url: URL, responseType: XMLHttpRequestResponseType,
    { timeout, headers = { 'User-Agent': PaperFetch.USER_AGENT } }: { timeout?: number, headers?: Record<string, string> } = {}
  ): Promise<XMLHttpRequest> {
    const options = {
      responseType,
      // sci-hub.ru serves its pages with a 10-year max-age: without this a retry
      // after solving the captcha would get the cached captcha page again
      noCache: true,
      // a 404 is Sci-Hub's "no such paper" answer, not a transport error
      successCodes: false as const,
      headers,
      timeout,
    }
    let xhr: XMLHttpRequest
    try {
      xhr = await Zotero.HTTP.request('GET', url.href, options)
    } catch (error) {
      // Every status being accepted, only a timeout or Zotero being offline end up here: no
      // answer either, as when a firewall drops the packets instead of refusing the connection
      Zotero.debug(`paper-fetch: no response from "${url}": ${error}`)
      throw new NetworkError(url.host)
    }
    if (xhr.status === HttpCodes.NO_RESPONSE) {
      // The Gecko error code (e.g. NS_ERROR_UNKNOWN_HOST) tells DNS, TLS and connection problems apart
      const channelStatus = (xhr as XMLHttpRequest & { channel?: { status: number } }).channel?.status
      const hex = 16
      Zotero.debug(`paper-fetch: no response from "${url}" (DNS or network problem? channel status 0x${(channelStatus ?? 0).toString(hex)})`)
      throw new NetworkError(url.host)
    }
    return xhr
  }

  private async fetchScihubPdfUrl(scihubUrl: URL): Promise<string> {
    const xhr = await this.request(scihubUrl, 'document')
    // Mirrors such as sci-hub.box redirect to a regional domain: resolve links against the final URL
    const pdfUrl = this.extractScihubPdfUrl(xhr.responseXML, xhr.responseURL || scihubUrl.href)
    const body = xhr.responseXML?.querySelector('body')

    if (xhr.status === HttpCodes.DONE && pdfUrl) {
      return pdfUrl
    } else if (xhr.status === HttpCodes.DONE && RobotCheck.isScihubCheck(xhr.responseXML)) {
      Zotero.debug(`paper-fetch: captcha requested at "${scihubUrl}"`)
      throw new BlockedError('Sci-Hub asks to verify that you are not a robot', scihubUrl.href, true)
    } else if (xhr.status === HttpCodes.NOT_FOUND || xhr.status === HttpCodes.DONE) {
      // Any other 200 page (empty page, "not in the database", "try Sci-Net"...) means no PDF here
      if (!this.isPdfNotAvailable(body)) {
        const excerpt = 200
        Zotero.debug(`paper-fetch: unrecognised page at "${scihubUrl}": ${body?.innerText?.trim().slice(0, excerpt)}`)
      }
      Zotero.debug(`paper-fetch: PDF is not available at the moment "${scihubUrl}"`)
      throw new PdfNotFoundError(`Pdf is not available: ${scihubUrl}`)
    } else {
      Zotero.debug(`paper-fetch: failed to fetch PDF from "${scihubUrl}"`)
      throw new BlockedError(`Sci-Hub answered ${xhr.status} ${xhr.statusText}`, scihubUrl.href, false)
    }
  }

  private async fetchScinetPdfUrl(scinetUrl: URL): Promise<string> {
    const xhr = await this.request(scinetUrl, 'document')
    // Sci-Net shows the paper in an iframe; unknown DOIs are redirected to the home page
    const rawUrl = xhr.responseXML?.querySelector('iframe[src*=".pdf"]')?.getAttribute('src')
    if (xhr.status === HttpCodes.DONE && rawUrl) {
      return new URL(rawUrl, xhr.responseURL || scinetUrl.href).href
    }
    Zotero.debug(`paper-fetch: PDF is not available on Sci-Net "${scinetUrl}"`)
    throw new PdfNotFoundError(`Pdf is not available: ${scinetUrl}`)
  }

  private async downloadPdf(rawUrl: string): Promise<PdfDownload> {
    const url = UrlUtil.urlToHttps(rawUrl)
    const xhr = await this.request(url, 'arraybuffer', { timeout: PDF_DOWNLOAD_TIMEOUT_MS })
    const data = new Uint8Array((xhr.response as ArrayBuffer | null) ?? new ArrayBuffer(0))
    const pdf = xhr.status === HttpCodes.DONE ? PdfUtil.trimToHeader(data) : null
    if (pdf) return { url, pdf }

    // An HTML page in place of the PDF, possibly Sci-Hub's robot check, whatever its status
    const doc = this.parseHtml(data)
    if (RobotCheck.isScihubCheck(doc)) {
      Zotero.debug(`paper-fetch: captcha requested at "${url}"`)
      throw new BlockedError('Sci-Hub asks to verify that you are not a robot', url.href, true)
    }
    if (xhr.status === HttpCodes.TOO_MANY_REQUESTS || xhr.status === HttpCodes.UNAVAILABLE) {
      // Not about this PDF: the next ones would be refused too, and asking for them makes it worse
      throw new BlockedError(`Sci-Hub answered ${xhr.status} ${xhr.statusText}`, url.href, false)
    }
    if (xhr.status !== HttpCodes.DONE) {
      Zotero.debug(`paper-fetch: PDF download from "${url}" failed: ${xhr.status} ${xhr.statusText}`)
      throw new PdfNotFoundError(`Pdf download failed (${xhr.status}): ${url}`)
    }
    const excerpt = 200
    Zotero.debug(`paper-fetch: "${url}" is not a PDF: ${doc.body?.textContent?.trim().slice(0, excerpt)}`)
    throw new PdfNotFoundError(`Not a PDF: ${url}`)
  }

  private extractScihubPdfUrl(doc: Document | null | undefined, baseUrl: string): string | null {
    if (!doc) return null
    // older .tf domains have an iframe#pdf, .st domains an embed#pdf, and the
    // .ru domain (2026) a citation_pdf_url meta, an <object> and a download link
    const rawUrl = doc.querySelector('#pdf')?.getAttribute('src')
      ?? doc.querySelector('meta[name="citation_pdf_url"]')?.getAttribute('content')
      ?? doc.querySelector('object[type="application/pdf"]')?.getAttribute('data')
      ?? doc.querySelector('.download a')?.getAttribute('href')
    if (!rawUrl) return null
    // Resolve relative and protocol-relative ("//host/file.pdf") urls against the page
    return new URL(rawUrl, baseUrl).href
  }

  private isPdfNotAvailable(body: HTMLBodyElement | null | undefined): boolean {
    const innerHTML = body?.innerHTML
    // older .tf domain return rich error message
    // newer .st domains return empty page if pdf is not available
    // sci-hub.ru (2026) answers a 200 page "статья отсутствует в базе" (article not in
    // the database) for papers published after 2021, pointing to Sci-Net
    if (!innerHTML || innerHTML?.trim() === '' ||
      innerHTML?.match(/Please try to search again using DOI/im) ||
      innerHTML?.match(/статья не найдена в базе/im) ||
      innerHTML?.match(/(отсутствует|нет) в (моей )?базе/im)) {
      return true
    }
    return false
  }

  private hasPdfAttachment(item: ZoteroItem): boolean {
    return Zotero.Items.get(item.getAttachments()).some(attachment => attachment.isPDFAttachment())
  }

  private getDoi(item: ZoteroItem): string | null {
    // Zotero returns '' for a field which is empty or which the item type does not have
    return UrlUtil.parseDoi(item.getField('DOI')) || this.getDoiFromExtra(item) || this.getDoiFromUrl(item)
  }

  private getDoiFromExtra(item: ZoteroItem): string | null {
    // For books "extra" field might contain DOI instead
    // values in extra are <key>: <value> separated by newline
    const extra = item.getField('extra')
    const match = extra?.match(/^DOI: (.+)$/m)
    return match ? UrlUtil.parseDoi(match[1]) : null
  }

  private getDoiFromUrl(item: ZoteroItem): string | null {
    // If item was added by the doi.org url it can be extracted from its pathname
    const url = UrlUtil.parseWebUrl(item.getField('url'))
    return url ? UrlUtil.parseDoi(url.href) : null
  }
}

Zotero.PaperFetch = new PaperFetch()

export { PaperFetch }
