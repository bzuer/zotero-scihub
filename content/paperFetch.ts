import type { ZoteroItem, IZotero, ZoteroObserver, ViewerBrowser } from '../typings/zotero'
import { ItemPane } from './itemPane'
import { PdfUtil } from './pdfUtil'
import { ToolsPane } from './toolsPane'
import { UrlUtil } from './urlUtil'
import { ZoteroUtil } from './zoteroUtil'

declare const Zotero: IZotero

enum HttpCodes {
  // Zotero.HTTP.request reports 0 when no response came back (DNS failure, connection refused...)
  NO_RESPONSE = 0,
  DONE = 200,
  NOT_FOUND = 404,
}

// Zotero.HTTP.request times out after 30 s by default, short for a large PDF
const PDF_DOWNLOAD_TIMEOUT_MS = 120000
// How long the user has to answer Sci-Hub's robot check before the run stops
const CHECK_TIMEOUT_MS = 300000
const CHECK_POLL_MS = 500
// Longest wait for the robot check window to hand over its page (it may be loading)
const CHECK_QUERY_TIMEOUT_MS = 2000

interface PdfDownload {
  url: URL
  pdf: Uint8Array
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

// Sci-Hub refuses to answer (robot check, DDoS protection, rate limit...): the user
// has to open the page in Zotero to see, and pass, whatever it asks
class BlockedError extends Error {
  // robotCheck: the page asks whether the user is a robot, which can be answered in Zotero
  constructor(message: string, public readonly url: string, public readonly robotCheck: boolean) {
    super(message)
    this.name = 'BlockedError'
    Object.setPrototypeOf(this, BlockedError.prototype)
  }
}

class ItemObserver implements ZoteroObserver {
  // Called when a new item is added to the library
  public async notify(event: string, _type: string, ids: [number], _extraData: Record<string, any>) {
    const automaticPdfDownload = Zotero.PaperFetch.isAutomaticPdfDownload()

    if (event === 'add' && automaticPdfDownload) {
      const items = await Zotero.Items.getAsync(ids)
      await Zotero.PaperFetch.updateItems(items)
    }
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
  // The window in which the current run waits for the robot check to be answered
  private checkWindow: Window | null = null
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
      // The current run waits for the robot check: say so and bring its window back to the front
      ZoteroUtil.showPopup('Waiting for the robot check',
        `Answer it in the Sci-Hub window: ${items.length} item(s) will be processed afterwards`)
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
    // WARN: Sequentially go through items, parallel will fail due to rate-limiting
    for (const item of items) {
      // Skip items which are not processable
      if (!item.isRegularItem()) { continue }

      // Skip items which already have a PDF attached (possibly by a previous run)
      if (this.hasPdfAttachment(item)) {
        Zotero.debug(`paper-fetch: "${item.getField('title')}" already has a PDF attachment`)
        continue
      }

      // Skip items without DOI
      const doi = this.getDoi(item)
      if (!doi) {
        ZoteroUtil.showPopup('DOI is missing', item.getField('title'), true)
        Zotero.debug(`paper-fetch: failed to generate URL for "${item.getField('title')}"`)
        continue
      }

      if (!(await this.processItem(doi, item))) break
    }
  }

  // Downloads the PDF of one item and reports what went wrong. Returns false when the run has to stop
  private async processItem(doi: string, item: ZoteroItem, afterCheck = false): Promise<boolean> {
    const title = item.getField('title')
    try {
      await this.updateItem(doi, item)
    } catch (error) {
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
        if (error.robotCheck && !afterCheck && await this.waitForCheck(error, title)) {
          return this.processItem(doi, item, true)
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
  // is then closed) or the user closes the window, false when the check is not answered in time
  private async waitForCheck(error: BlockedError, title: string): Promise<boolean> {
    Zotero.alert(Zotero.getMainWindow(), 'Sci-Hub',
      `${error.message} while fetching "${title}".\n\
      The Sci-Hub page will open in Zotero: answer the question there ("No").\n\
      The window closes by itself once the check is passed, and the run resumes.`)
    const viewer = Zotero.openInViewer(error.url)
    if (!viewer) return false
    this.checkWindow = viewer
    try {
      // Zotero.openInViewer() offers no event for either outcome: poll the window
      for (let waited = 0; waited < CHECK_TIMEOUT_MS; waited += CHECK_POLL_MS) {
        if (ZoteroUtil.isWindowClosed(viewer)) {
          Zotero.debug(`paper-fetch: robot check window closed, retrying "${title}"`)
          return true
        }
        if (await this.windowShowsCheck(viewer) === false) {
          Zotero.debug(`paper-fetch: robot check passed, retrying "${title}"`)
          viewer.close()
          return true
        }
        await Zotero.Promise.delay(CHECK_POLL_MS)
      }
      Zotero.debug(`paper-fetch: robot check at "${error.url}" not answered within ${CHECK_TIMEOUT_MS} ms`)
      return false
    } finally {
      this.checkWindow = null
    }
  }

  // Whether the page in a Zotero.openInViewer() window is Sci-Hub's robot check, read through
  // Zotero's PageData actor. Null when it cannot be told: page not loaded yet or reloading,
  // window closed, Zotero without that actor (the user then closes the window instead)
  private async windowShowsCheck(viewer: Window): Promise<boolean | null> {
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
      return this.isCaptchaPage(new DOMParser().parseFromString(html, 'text/html').body)
    } catch (error) {
      Zotero.debug(`paper-fetch: cannot read the robot check window: ${error}`)
      return null
    }
  }

  private async updateItem(doi: string, item: ZoteroItem) {
    ZoteroUtil.showPopup('Fetching PDF', item.getField('title'))

    let download: PdfDownload
    try {
      download = await this.downloadPdf(await this.fetchScihubPdfUrl(new URL(doi, this.getBaseScihubUrl())))
    } catch (scihubError) {
      // Robot checks and other unexpected errors are handled by the caller
      if (!(scihubError instanceof PdfNotFoundError) && !(scihubError instanceof NetworkError)) throw scihubError
      // Fall back to Sci-Net for papers Sci-Hub does not have (or cannot serve right now)
      const scinetUrl = new URL(doi, this.getBaseScinetUrl())
      Zotero.debug(`paper-fetch: ${scihubError.message}, trying "${scinetUrl}"`)
      try {
        download = await this.downloadPdf(await this.fetchScinetPdfUrl(scinetUrl))
      } catch (scinetError) {
        // Last resort: let Zotero look for an open-access copy (Unpaywall data),
        // which is what Sci-Hub itself suggests for recent papers
        if (await this.attachOpenAccessPdf(item)) return
        // Report an unreachable Sci-Hub rather than a missing PDF it could not even look for
        if (scihubError instanceof NetworkError) throw scihubError
        // Sci-Hub did answer: a blocked Sci-Net only means this PDF is missing, do not stop the run
        if (scinetError instanceof NetworkError) {
          throw new PdfNotFoundError(`Not on Sci-Hub nor in open access, and ${scinetError.host} cannot be reached`)
        }
        throw new PdfNotFoundError('Not found on Sci-Hub, Sci-Net nor in open access')
      }
    }

    await ZoteroUtil.attachPdfToItem(download.pdf, download.url, item)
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

  private async request(url: URL, responseType: XMLHttpRequestResponseType, timeout?: number): Promise<XMLHttpRequest> {
    const xhr = await Zotero.HTTP.request('GET', url.href, {
      responseType,
      // sci-hub.ru serves its pages with a 10-year max-age: without this a retry
      // after solving the captcha would get the cached captcha page again
      noCache: true,
      // a 404 is Sci-Hub's "no such paper" answer, not a transport error
      successCodes: false,
      headers: { 'User-Agent': PaperFetch.USER_AGENT },
      timeout,
    })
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
    } else if (xhr.status === HttpCodes.DONE && this.isCaptchaPage(body)) {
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
    const xhr = await this.request(url, 'arraybuffer', PDF_DOWNLOAD_TIMEOUT_MS)
    if (xhr.status !== HttpCodes.DONE) {
      Zotero.debug(`paper-fetch: PDF download from "${url}" failed: ${xhr.status} ${xhr.statusText}`)
      throw new PdfNotFoundError(`Pdf download failed (${xhr.status}): ${url}`)
    }

    const data = new Uint8Array((xhr.response as ArrayBuffer | null) ?? new ArrayBuffer(0))
    const pdf = PdfUtil.trimToHeader(data)
    if (pdf) return { url, pdf }

    // An HTML page in place of the PDF, possibly Sci-Hub's robot check
    const htmlSample = 1048576
    const html = new TextDecoder().decode(data.subarray(0, htmlSample))
    const body = new DOMParser().parseFromString(html, 'text/html').body
    if (this.isCaptchaPage(body)) {
      Zotero.debug(`paper-fetch: captcha requested at "${url}"`)
      throw new BlockedError('Sci-Hub asks to verify that you are not a robot', url.href, true)
    }
    const excerpt = 200
    Zotero.debug(`paper-fetch: "${url}" is not a PDF: ${body?.textContent?.trim().slice(0, excerpt)}`)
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

  private isCaptchaPage(body: HTMLElement | null | undefined): boolean {
    // sci-hub.ru serves an ALTCHA "are you a robot?" page (a "question" with a
    // single "answer" button) before giving the PDF. The article page also embeds
    // an altcha-widget (in its "report a problem" form), so the widget alone is not a sign
    return !!body?.querySelector('.question .answer')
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
    const doiField = item.getField('DOI')
    const doiFromExtra = this.getDoiFromExtra(item)
    const doiFromUrl = this.getDoiFromUrl(item)
    const doi = doiField ?? doiFromExtra ?? doiFromUrl

    if (doi && (typeof doi === 'string') && doi.length > 0) {
      return doi
    }
    return null
  }

  private getDoiFromExtra(item: ZoteroItem): string | null {
    // For books "extra" field might contain DOI instead
    // values in extra are <key>: <value> separated by newline
    const extra = item.getField('extra')
    const match = extra?.match(/^DOI: (.+)$/m)
    if (match) {
      return match[1]
    }
    return null
  }

  private getDoiFromUrl(item: ZoteroItem): string | null {
    // If item was added by the doi.org url it can be extracted from its pathname
    const url = item.getField('url')
    const isDoiOrg = url?.match(/\bdoi\.org\b/i)
    if (isDoiOrg) {
      const doiPath = new URL(url).pathname
      return decodeURIComponent(doiPath).replace(/^\//, '')
    }
    return null
  }
}

Zotero.PaperFetch = new PaperFetch()

export { PaperFetch }
