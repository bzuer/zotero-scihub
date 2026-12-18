/* eslint-disable @typescript-eslint/no-unused-expressions */
/* eslint-disable @typescript-eslint/no-magic-numbers */

import { expect } from 'chai'
import { spy, stub, match, FakeXMLHttpRequest, fakeServer } from 'sinon'
// DOMParser is requited to support sinon fake xhr document parser
import { JSDOM } from 'jsdom'
globalThis.DOMParser = new JSDOM().window.DOMParser

import { Zotero, progressWindowSpy } from './zotero.mock'
import { makeItem, attachmentsById, collectionItem, itemWithoutDOI, itemWithPdf, regularItem1, regularItem2, DOIinExtraItem, DOIinUrlItem, captchaItem, unavailableItem } from './zoteroItem.mock'
globalThis.Zotero = Zotero

import { PaperFetch } from '../content/paperFetch'
import type { DocumentChannel, MIMETypeHandlers } from '../typings/zotero'
Zotero.PaperFetch = new PaperFetch()

describe('PaperFetch test', () => {
  describe('startup', () => {
    const prefs = ['zoteroscihub.automatic_pdf_download', 'paperfetch.automatic_pdf_download',
      'paperfetch.scihub_url', 'paperfetch.legacy_prefs_imported']
    const clearPrefs = () => prefs.forEach(pref => { delete (Zotero.Prefs as any).prefs[pref] })

    beforeEach(clearPrefs)
    afterEach(clearPrefs)

    it('imports the settings changed in the Sci-Hub plugin only once', async () => {
      Zotero.Prefs.set('zoteroscihub.automatic_pdf_download', false)

      const first = new PaperFetch()
      await first.startup()
      expect(Zotero.Prefs.get('paperfetch.automatic_pdf_download')).to.be.false
      expect(Zotero.Prefs.get('paperfetch.scihub_url')).to.be.undefined

      // Changed in this plugin since: the next startup keeps it
      Zotero.Prefs.set('paperfetch.automatic_pdf_download', true)
      await new PaperFetch().startup()
      expect(Zotero.Prefs.get('paperfetch.automatic_pdf_download')).to.be.true
    })
  })

  describe('updateItems', () => {
    let attachmentSpy
    let server

    beforeEach(() => {
      attachmentSpy = spy(Zotero.Attachments, 'createURLAttachmentFromTemporaryStorageDirectory')

      // Allows sinon to enable FakeXHR module, since xhr is not available otherwise
      globalThis.XMLHttpRequest = FakeXMLHttpRequest
      server = fakeServer.create({ respondImmediately: true })
      server.respondWith('GET', 'https://sci-hub.ru/10.1037/a0023781', [
        200, { 'Content-Type': 'text/html+xml' },
        '<html><body><iframe id="pdf" src="http://example.com/regular_item_1.pdf" /></body></html>',
      ])
      server.respondWith('GET', 'https://sci-hub.ru/10.1029/2018JA025877', [
        200, { 'Content-Type': 'application/xml' },
        '<html><body><iframe id="pdf" src="https://example.com/doi_in_extra_item.pdf?param=val#tag" /></body></html>',
      ])
      // 2026 sci-hub.ru layout: no #pdf element, citation_pdf_url meta with a protocol-relative url
      server.respondWith('GET', 'https://sci-hub.ru/10.1080/00224490902775827', [
        200, { 'Content-Type': 'application/xml' },
        '<html><head><meta name="citation_pdf_url" content="//example.com/doi_in_url_item.pdf"/></head>' +
        '<body><object type="application/pdf" data="//example.com/doi_in_url_item.pdf#view=FitH"></object>' +
        '<altcha-widget></altcha-widget></body></html>',
      ])
      // sci-hub.ru "are you a robot?" page
      server.respondWith('GET', 'https://sci-hub.ru/captcha', [
        200, { 'Content-Type': 'application/xml' },
        '<html><body><div class="question"><div class="ask">Вы робот?</div><div class="answer">Нет</div></div>' +
        '<altcha-widget></altcha-widget></body></html>',
      ])
      // PDFs linked from the pages above; Sci-Hub serves them with a newline before the header
      server.respondWith('GET', 'https://example.com/regular_item_1.pdf', [
        200, { 'Content-Type': 'application/pdf' }, '%PDF-1.4 regular item 1'])
      server.respondWith('GET', 'https://example.com/doi_in_extra_item.pdf?param=val#tag', [
        200, { 'Content-Type': 'application/pdf' }, '\n%PDF-1.4 doi in extra item'])
      server.respondWith('GET', 'https://example.com/doi_in_url_item.pdf', [
        200, { 'Content-Type': 'application/pdf' }, '\n%PDF-1.4 doi in url item'])
      server.respondWith('GET', 'https://sci-hub.ru/42.0/69', [
        404, { 'Content-Type': 'application/xml' },
        '<html><body>статьи по запросу не найдены</body></html>',
      ])
      server.respondWith([
        200, { 'Content-Type': 'application/xml' },
        '   '])
    })

    afterEach(() => {
      attachmentSpy.restore()
      server.restore()
      progressWindowSpy.resetHistory()
    })

    it('does nothing if there is no items to update', async () => {
      await Zotero.PaperFetch.updateItems([])
      expect(attachmentSpy.notCalled).to.be.true
    })

    it('skips collection items', async () => {
      await Zotero.PaperFetch.updateItems([collectionItem])
      expect(attachmentSpy.notCalled).to.be.true
    })

    it('skips items with neither DOI nor URL', async () => {
      await Zotero.PaperFetch.updateItems([itemWithoutDOI])
      expect(attachmentSpy.notCalled).to.be.true
    })

    it('skips items which already have a PDF attachment', async () => {
      await Zotero.PaperFetch.updateItems([itemWithPdf])
      expect(attachmentSpy.notCalled).to.be.true
    })

    it('treats the "article not in the database" page as not available and tries Sci-Net', async () => {
      server.respondWith('GET', 'https://sci-hub.ru/10.1119/1.2805241', [
        200, { 'Content-Type': 'application/xml' },
        '<html><body><div class="explanation">Полного текста этой статьи нет в моей базе. Статья относительно новая</div></body></html>',
      ])
      server.respondWith('GET', 'https://sci-net.xyz/10.1119/1.2805241', [
        200, { 'Content-Type': 'application/xml' },
        '<html><body><div class="pdf"><iframe src="/storage/2024/paper.pdf"></iframe></div></body></html>',
      ])
      server.respondWith('GET', 'https://sci-net.xyz/storage/2024/paper.pdf', [
        200, { 'Content-Type': 'application/pdf' }, '%PDF-1.7 sci-net paper'])

      await Zotero.PaperFetch.updateItems([regularItem2])

      expect(attachmentSpy.calledOnce).to.be.true
      expect(attachmentSpy.firstCall.args[0].url).to.equal('https://sci-net.xyz/storage/2024/paper.pdf')
    })

    it('attaches PDFs to items it processes', async () => {
      await Zotero.PaperFetch.updateItems([regularItem1, DOIinExtraItem, DOIinUrlItem])

      expect(attachmentSpy.callCount).to.equals(3)

      expect(attachmentSpy.firstCall.args[0].url).to.equal('https://example.com/regular_item_1.pdf')
      expect(attachmentSpy.firstCall.args[0].filename).to.equal('Renamed - regularItemTitle1.pdf')
      expect(attachmentSpy.firstCall.args[0].title).to.equal('regularItemTitle1')

      expect(attachmentSpy.secondCall.args[0].url).to.equal('https://example.com/doi_in_extra_item.pdf?param=val#tag')
      expect(attachmentSpy.secondCall.args[0].filename).to.equal('Renamed - DOIinExtraItemTitle.pdf')
      expect(attachmentSpy.secondCall.args[0].title).to.equal('DOIinExtraItemTitle')

      expect(attachmentSpy.thirdCall.args[0].url).to.equal('https://example.com/doi_in_url_item.pdf')
      expect(attachmentSpy.thirdCall.args[0].filename).to.equal('Renamed - DOIinUrlItemTitle.pdf')
      expect(attachmentSpy.thirdCall.args[0].title).to.equal('DOIinUrlItemTitle')
    })

    it('runs one batch at a time', async () => {
      const requestSpy = spy(Zotero.HTTP, 'request')

      await Promise.all([
        Zotero.PaperFetch.updateItems([regularItem1, DOIinExtraItem]),
        Zotero.PaperFetch.updateItems([DOIinUrlItem]),
      ])

      expect(requestSpy.getCalls().map(call => String(call.args[1]))).to.deep.equal([
        'https://sci-hub.ru/10.1037/a0023781', 'https://example.com/regular_item_1.pdf',
        'https://sci-hub.ru/10.1029/2018JA025877', 'https://example.com/doi_in_extra_item.pdf?param=val#tag',
        'https://sci-hub.ru/10.1080/00224490902775827', 'https://example.com/doi_in_url_item.pdf',
      ])
      expect(progressWindowSpy.calledWith('Paper Fetch: Queued')).to.be.true

      requestSpy.restore()
    })

    it('does not make Zotero wait for the PDFs of the items it adds', async () => {
      const registerSpy = spy(Zotero.Notifier, 'registerObserver')
      const plugin = new PaperFetch()
      await plugin.startup()
      const observer = registerSpy.firstCall.args[0]
      registerSpy.restore()
      const autoStub = stub(Zotero.PaperFetch, 'isAutomaticPdfDownload').returns(true)
      const updateSpy = spy(Zotero.PaperFetch, 'updateItems')
      const itemsStub = stub(Zotero.Items, 'getAsync')
      itemsStub.onFirstCall().resolves([regularItem1] as any)
      itemsStub.resolves([attachmentsById[100]] as any)
      // Zotero saves an attachment only once the observers it notifies are done
      attachmentSpy.restore()
      attachmentSpy = stub(Zotero.Attachments, 'createURLAttachmentFromTemporaryStorageDirectory').callsFake(async () => {
        await observer.notify('add', 'item', [100], {})
        return regularItem1
      })

      await observer.notify('add', 'item', [1], {})
      expect(attachmentSpy.notCalled).to.be.true
      // Ends with the run the observer started
      await Zotero.PaperFetch.updateItems([])

      expect(attachmentSpy.calledOnce).to.be.true
      // The attachment itself does not start a run
      expect(updateSpy.calledTwice).to.be.true

      autoStub.restore()
      updateSpy.restore()
      itemsStub.restore()
    })

    it('starts the next batch when the previous one fails', async () => {
      const itemsStub = stub(Zotero.Items, 'get').callThrough()
      itemsStub.onFirstCall().throws(new Error('database is locked'))

      const first = Zotero.PaperFetch.updateItems([regularItem1])
      const second = Zotero.PaperFetch.updateItems([DOIinExtraItem])
      let error: Error | undefined
      try {
        await first
      } catch (err) {
        error = err as Error
      }
      await second

      expect(error?.message).to.equal('database is locked')
      expect(attachmentSpy.calledOnce).to.be.true
      expect(attachmentSpy.firstCall.args[0].title).to.equal('DOIinExtraItemTitle')

      itemsStub.restore()
    })

    it('stores a PDF served with a newline before its header from the header on', async () => {
      const writeSpy = spy(Zotero.File, 'putContentsAsync')

      await Zotero.PaperFetch.updateItems([DOIinUrlItem])

      expect(attachmentSpy.calledOnce).to.be.true
      expect(await (writeSpy.firstCall.args[1] as Blob).text()).to.equal('%PDF-1.4 doi in url item')

      writeSpy.restore()
    })

    it('reports a PDF link that does not return a PDF and continues execution', async () => {
      const openInViewerSpy = spy(Zotero, 'openInViewer')
      server.respondWith('GET', 'https://sci-hub.ru/10.1119/1.2805241', [
        200, { 'Content-Type': 'application/xml' },
        '<html><body><iframe id="pdf" src="https://example.com/not_a_pdf.pdf" /></body></html>',
      ])
      server.respondWith('GET', 'https://example.com/not_a_pdf.pdf', [
        200, { 'Content-Type': 'text/html' }, '<html><body>File not found</body></html>'])

      await Zotero.PaperFetch.updateItems([regularItem2, regularItem1])

      expect(progressWindowSpy.calledWith('Error')).to.be.true
      expect(openInViewerSpy.notCalled).to.be.true
      expect(attachmentSpy.calledOnce).to.be.true
      expect(attachmentSpy.firstCall.args[0].url).to.equal('https://example.com/regular_item_1.pdf')

      openInViewerSpy.restore()
    })

    it('tries the other sources when Sci-Hub does not answer in time, and stops if they do not have the PDF', async () => {
      const alertStub = stub(Zotero, 'alert')
      const openAccessStub = stub(Zotero.Attachments, 'addAvailableFile').resolves(false)
      openAccessStub.onFirstCall().resolves(regularItem1)
      const requestStub = stub(Zotero.HTTP, 'request').callThrough()
      requestStub.withArgs('GET', match('https://sci-hub.ru/')).rejects(new Error('Request timed out after 30000 ms'))

      await Zotero.PaperFetch.updateItems([regularItem1, regularItem2, DOIinExtraItem])

      expect(openAccessStub.calledTwice).to.be.true
      expect(alertStub.calledOnce).to.be.true
      expect(alertStub.firstCall.args[2]).to.contain('Cannot reach sci-hub.ru')

      requestStub.restore()
      openAccessStub.restore()
      alertStub.restore()
    })

    it('stops when Sci-Hub limits the requests for PDFs, but not when it lacks one of them', async () => {
      const alertStub = stub(Zotero, 'alert')
      server.respondWith('GET', 'https://example.com/regular_item_1.pdf', [403, {}, 'Forbidden'])
      server.respondWith('GET', 'https://example.com/doi_in_extra_item.pdf?param=val#tag', [429, {}, 'Too many requests'])

      await Zotero.PaperFetch.updateItems([regularItem1, DOIinExtraItem, DOIinUrlItem])

      expect(progressWindowSpy.calledWith('Error')).to.be.true
      expect(alertStub.calledOnce).to.be.true
      expect(alertStub.firstCall.args[2]).to.contain('Sci-Hub answered 429')
      expect(attachmentSpy.notCalled).to.be.true

      alertStub.restore()
    })

    it('opens the PDF link and stops execution when it answers with the robot check', async () => {
      const openInViewerSpy = spy(Zotero, 'openInViewer')
      const alertStub = stub(Zotero, 'alert')
      server.respondWith('GET', 'https://sci-hub.ru/10.1119/1.2805241', [
        200, { 'Content-Type': 'application/xml' },
        '<html><body><iframe id="pdf" src="/storage/gated.pdf" /></body></html>',
      ])
      server.respondWith('GET', 'https://sci-hub.ru/storage/gated.pdf', [
        403, { 'Content-Type': 'text/html' },
        '<html><body><div class="question"><div class="ask">Вы робот?</div><div class="answer">Нет</div></div></body></html>',
      ])

      await Zotero.PaperFetch.updateItems([regularItem2, regularItem1])

      // The window could not be opened (mock): the run stops and the page is offered again
      expect(alertStub.calledTwice).to.be.true
      expect(openInViewerSpy.calledTwice).to.be.true
      expect(openInViewerSpy.alwaysCalledWith('https://sci-hub.ru/storage/gated.pdf')).to.be.true
      expect(attachmentSpy.notCalled).to.be.true

      openInViewerSpy.restore()
      alertStub.restore()
    })

    it('reports unexpected errors without opening Sci-Hub and continues execution', async () => {
      const openInViewerSpy = spy(Zotero, 'openInViewer')
      attachmentSpy.restore()
      attachmentSpy = stub(Zotero.Attachments, 'createURLAttachmentFromTemporaryStorageDirectory')
      attachmentSpy.onFirstCall().rejects(new Error('disk full'))
      attachmentSpy.resolves(regularItem1)

      await Zotero.PaperFetch.updateItems([regularItem1, DOIinExtraItem])

      expect(progressWindowSpy.calledWith('Error')).to.be.true
      expect(openInViewerSpy.notCalled).to.be.true
      expect(attachmentSpy.callCount).to.equal(2)

      openInViewerSpy.restore()
    })

    it('unavailable item shows popup and continues execution', async () => {
      // regularItem2 has no PDF available
      await Zotero.PaperFetch.updateItems([regularItem2, regularItem1])

      expect(progressWindowSpy.calledWith('Error')).to.be.true
      expect(attachmentSpy.calledOnce).to.be.true
    })

    it('unavailable item with rich error message shows popup and continues execution', async () => {
      // unavailableItem has no PDF available, but reports different error
      await Zotero.PaperFetch.updateItems([unavailableItem, regularItem1])

      expect(progressWindowSpy.calledWith('Error')).to.be.true
      expect(attachmentSpy.calledOnce).to.be.true
    })

    it('falls back to Sci-Net when Sci-Hub does not have the PDF', async () => {
      // regularItem2 has no PDF on Sci-Hub; Sci-Net shows it in an iframe
      server.respondWith('GET', 'https://sci-net.xyz/10.1119/1.2805241', [
        200, { 'Content-Type': 'application/xml' },
        '<html><body><div class="pdf"><iframe src="/storage/2024/paper.pdf#view=FitH"></iframe></div></body></html>',
      ])
      server.respondWith('GET', 'https://sci-net.xyz/storage/2024/paper.pdf#view=FitH', [
        200, { 'Content-Type': 'application/pdf' }, '%PDF-1.7 sci-net paper'])

      await Zotero.PaperFetch.updateItems([regularItem2])

      expect(attachmentSpy.calledOnce).to.be.true
      expect(attachmentSpy.firstCall.args[0].url).to.equal('https://sci-net.xyz/storage/2024/paper.pdf#view=FitH')
      expect(attachmentSpy.firstCall.args[0].filename).to.equal('Renamed - regularItemTitle2.pdf')
    })

    it('attaches an open-access copy when neither Sci-Hub nor Sci-Net have the PDF', async () => {
      const openAccessStub = stub(Zotero.Attachments, 'addAvailableFile').resolves(regularItem2)

      // regularItem2 is on neither site
      await Zotero.PaperFetch.updateItems([regularItem2])

      expect(openAccessStub.calledOnceWith(regularItem2, { methods: ['oa'] })).to.be.true
      expect(attachmentSpy.notCalled).to.be.true
      expect(progressWindowSpy.calledWith('Error')).to.be.false

      openAccessStub.restore()
    })

    it('captcha redirects user and stops execution', async () => {
      const openInViewerSpy = spy(Zotero, 'openInViewer')
      const alertStub = stub(Zotero, 'alert')

      // captachItem has weird response
      await Zotero.PaperFetch.updateItems([captchaItem, regularItem1])

      expect(openInViewerSpy.alwaysCalledWith('https://sci-hub.ru/captcha')).to.be.true
      expect(attachmentSpy.notCalled).to.be.true

      openInViewerSpy.restore()
      alertStub.restore()
    })

    it('resumes the run when the user closes the robot check window', async () => {
      const viewer = { closed: false }
      const openInViewerStub = stub(Zotero, 'openInViewer').returns(viewer as unknown as Window)
      const alertStub = stub(Zotero, 'alert')
      // The user answers the question and closes the window while the plugin waits
      const delayStub = stub(Zotero.Promise, 'delay').callsFake(async () => {
        server.respondWith('GET', 'https://sci-hub.ru/captcha', [
          200, { 'Content-Type': 'application/xml' },
          '<html><body><iframe id="pdf" src="https://example.com/regular_item_1.pdf" /></body></html>',
        ])
        viewer.closed = true
        return Promise.resolve()
      })

      await Zotero.PaperFetch.updateItems([captchaItem, DOIinExtraItem])

      expect(alertStub.calledOnce).to.be.true
      expect(openInViewerStub.calledOnceWith('https://sci-hub.ru/captcha')).to.be.true
      expect(attachmentSpy.callCount).to.equal(2)
      expect(attachmentSpy.firstCall.args[0].title).to.equal('captchaItemTitle')
      expect(attachmentSpy.secondCall.args[0].title).to.equal('DOIinExtraItemTitle')

      openInViewerStub.restore()
      alertStub.restore()
      delayStub.restore()
    })

    it('stops the run when Sci-Hub still asks after the window is closed', async () => {
      const openInViewerStub = stub(Zotero, 'openInViewer').returns({ closed: true } as unknown as Window)
      const alertStub = stub(Zotero, 'alert')

      await Zotero.PaperFetch.updateItems([captchaItem, regularItem1])

      expect(alertStub.calledTwice).to.be.true
      expect(openInViewerStub.calledTwice).to.be.true
      expect(attachmentSpy.notCalled).to.be.true

      openInViewerStub.restore()
      alertStub.restore()
    })

    it('stops the run when the robot check is not answered within 5 minutes', async () => {
      const openInViewerStub = stub(Zotero, 'openInViewer').returns({ closed: false } as unknown as Window)
      const alertStub = stub(Zotero, 'alert')
      const delaySpy = spy(Zotero.Promise, 'delay')

      await Zotero.PaperFetch.updateItems([captchaItem, regularItem1])

      // 5 minutes of 500 ms polls
      expect(delaySpy.callCount).to.equal(600)
      expect(alertStub.calledTwice).to.be.true
      expect(attachmentSpy.notCalled).to.be.true

      openInViewerStub.restore()
      alertStub.restore()
      delaySpy.restore()
    })

    it('closes the robot check window by itself once the check is answered and resumes the run', async () => {
      const robotPage = '<html><body><div class="question"><div class="ask">Вы робот?</div>' +
        '<div class="answer" style="display: none">Нет</div></div><altcha-widget></altcha-widget></body></html>'
      const articlePage = '<html><body><object type="application/pdf" data="/storage/paper.pdf"></object>' +
        '<altcha-widget></altcha-widget></body></html>'
      // What Zotero's PageData actor returns for the page in the window, poll after poll
      const pages = [robotPage, robotPage, articlePage]
      const sendQuery = async (_message: string) => {
        const page = pages.shift() ?? articlePage
        if (page === articlePage) {
          // The user answered: Sci-Hub now serves the article
          server.respondWith('GET', 'https://sci-hub.ru/captcha', [
            200, { 'Content-Type': 'application/xml' },
            '<html><body><iframe id="pdf" src="https://example.com/regular_item_1.pdf" /></body></html>',
          ])
        }
        return Promise.resolve(page)
      }
      const browser = {
        currentURI: { spec: 'https://sci-hub.ru/captcha' },
        browsingContext: { currentWindowGlobal: { getActor: (_name: string) => ({ sendQuery }) } },
      }
      const viewer = { closed: false, close: spy(), document: { querySelector: (_selector: string) => browser } }
      const openInViewerStub = stub(Zotero, 'openInViewer').returns(viewer as unknown as Window)
      const alertStub = stub(Zotero, 'alert')

      await Zotero.PaperFetch.updateItems([captchaItem, DOIinExtraItem])

      expect(viewer.close.calledOnce).to.be.true
      expect(alertStub.calledOnce).to.be.true
      expect(attachmentSpy.callCount).to.equal(2)
      expect(attachmentSpy.firstCall.args[0].title).to.equal('captchaItemTitle')

      openInViewerStub.restore()
      alertStub.restore()
    })

    it('stops at once, without waiting, when Sci-Hub answers an unexpected HTTP status', async () => {
      server.respondWith('GET', 'https://sci-hub.ru/10.1119/1.2805241', [
        503, { 'Content-Type': 'text/html' }, '<html><body>Service unavailable</body></html>'])
      const openInViewerSpy = spy(Zotero, 'openInViewer')
      const alertStub = stub(Zotero, 'alert')
      const delaySpy = spy(Zotero.Promise, 'delay')

      await Zotero.PaperFetch.updateItems([regularItem2, regularItem1])

      expect(alertStub.calledOnce).to.be.true
      expect(openInViewerSpy.calledOnceWith('https://sci-hub.ru/10.1119/1.2805241')).to.be.true
      expect(delaySpy.notCalled).to.be.true
      expect(attachmentSpy.notCalled).to.be.true

      openInViewerSpy.restore()
      alertStub.restore()
      delaySpy.restore()
    })

    it('tells a run started during a robot check what it waits for and shows the window again', async () => {
      const viewer = { closed: false, focus: spy() }
      const openInViewerStub = stub(Zotero, 'openInViewer').returns(viewer as unknown as Window)
      const alertStub = stub(Zotero, 'alert')
      let second: Promise<void> | undefined
      const delayStub = stub(Zotero.Promise, 'delay').callsFake(async () => {
        // The user starts another run while the first one waits, then closes the window
        if (second) {
          viewer.closed = true
        } else {
          second = Zotero.PaperFetch.updateItems([DOIinExtraItem])
        }
        return Promise.resolve()
      })

      await Zotero.PaperFetch.updateItems([captchaItem])
      await second

      expect(progressWindowSpy.calledWith('Paper Fetch: Waiting for the robot check')).to.be.true
      expect(viewer.focus.calledOnce).to.be.true
      // The first run stops (still refused after the window closed), then the second one runs
      expect(attachmentSpy.calledOnce).to.be.true
      expect(attachmentSpy.firstCall.args[0].title).to.equal('DOIinExtraItemTitle')

      openInViewerStub.restore()
      alertStub.restore()
      delayStub.restore()
    })

    describe('item URL', () => {
      const html = (body: string, head = '') => [200, { 'Content-Type': 'text/html' }, `<html><head>${head}</head><body>${body}</body></html>`]
      const pdf = (text: string) => [200, { 'Content-Type': 'application/pdf' }, `%PDF-1.4 ${text}`]
      const bunnyShield = [403, { 'Content-Type': 'text/html' },
        '<html><head><title>Establishing a secure connection ...</title>' +
        '<script src="/.bunny-shield/assets/shield-challenge.js"></script></head><body></body></html>']
      const articleHead = '<meta name="citation_pdf_url" content="/j/sant/a/1/?format=pdf"/>'
      // Both are on neither Sci-Hub nor Sci-Net
      const pdfItem = makeItem('20', { title: 'pdfItem', DOI: '10.1590/1', url: 'https://www.scielo.br/j/sant/a/1/?lang=pt&format=pdf' })
      const articleItem = makeItem('21', { title: 'articleItem', DOI: '10.1590/2', url: 'https://www.scielo.br/j/sant/a/1/' })
      let requestSpy
      let openInViewerStub
      let alertStub

      const requestedUrls = () => (requestSpy.getCalls() as any[]).map(call => String(call.args[1]))

      beforeEach(() => {
        requestSpy = spy(Zotero.HTTP, 'request')
        openInViewerStub = stub(Zotero, 'openInViewer').returns(null)
        alertStub = stub(Zotero, 'alert')
      })

      afterEach(() => {
        requestSpy.restore()
        openInViewerStub.restore()
        alertStub.restore()
      })

      it('attaches the PDF the URL points to when Sci-Hub and Sci-Net do not have it', async () => {
        server.respondWith('GET', 'https://www.scielo.br/j/sant/a/1/?lang=pt&format=pdf', pdf('article'))

        await Zotero.PaperFetch.updateItems([pdfItem])

        expect(requestedUrls()).to.deep.equal([
          'https://sci-hub.ru/10.1590/1', 'https://sci-net.xyz/10.1590/1', 'https://www.scielo.br/j/sant/a/1/?lang=pt&format=pdf'])
        expect(attachmentSpy.calledOnce).to.be.true
        expect(attachmentSpy.firstCall.args[0].url).to.equal('https://www.scielo.br/j/sant/a/1/?lang=pt&format=pdf')
        expect(openInViewerStub.notCalled).to.be.true
      })

      it('follows the PDF link of the page the URL points to', async () => {
        server.respondWith('GET', 'https://www.scielo.br/j/sant/a/1/', html('Article', articleHead))
        server.respondWith('GET', 'https://www.scielo.br/j/sant/a/1/?format=pdf', pdf('article'))

        await Zotero.PaperFetch.updateItems([articleItem])

        expect(attachmentSpy.calledOnce).to.be.true
        expect(attachmentSpy.firstCall.args[0].url).to.equal('https://www.scielo.br/j/sant/a/1/?format=pdf')
      })

      it('goes to the page of the DOI when the URL field is empty', async () => {
        server.respondWith('GET', 'https://doi.org/10.1590/4', html('Article', '<meta name="citation_pdf_url" content="https://www.scielo.br/4.pdf"/>'))
        server.respondWith('GET', 'https://www.scielo.br/4.pdf', pdf('article'))

        await Zotero.PaperFetch.updateItems([makeItem('25', { title: 'doiOnly', DOI: '10.1590/4' })])

        expect(attachmentSpy.calledOnce).to.be.true
        expect(attachmentSpy.firstCall.args[0].url).to.equal('https://www.scielo.br/4.pdf')
      })

      it('does not load the page of the DOI when there is an open-access copy', async () => {
        const openAccessStub = stub(Zotero.Attachments, 'addAvailableFile').resolves(articleItem)

        await Zotero.PaperFetch.updateItems([makeItem('25', { title: 'doiOnly', DOI: '10.1590/4' })])

        expect(requestedUrls()).to.deep.equal(['https://sci-hub.ru/10.1590/4', 'https://sci-net.xyz/10.1590/4'])

        openAccessStub.restore()
      })

      it('follows the redirects of a page and gives up on endless ones', async () => {
        server.respondWith('GET', 'https://linkinghub.example.com/1', html('Redirecting',
          '<meta HTTP-EQUIV="REFRESH" content="2; url=\'/select?a=b&amp;c=d\'"/>'))
        server.respondWith('GET', 'https://linkinghub.example.com/select?a=b&c=d', html('Article', '<link type="application/pdf" href="/1.pdf"/>'))
        server.respondWith('GET', 'https://linkinghub.example.com/1.pdf', pdf('article'))
        server.respondWith('GET', 'https://example.com/loop', html('Loop', '<meta http-equiv="refresh" content="0;url=/loop"/>'))
        server.respondWith('GET', 'https://example.com/reload', html('News',
          '<noscript><meta http-equiv="refresh" content="0;url=/nojs"/></noscript>'))

        await Zotero.PaperFetch.updateItems(['https://linkinghub.example.com/1', 'https://example.com/loop', 'https://example.com/reload']
          .map(url => makeItem('28', { title: url, url })))

        expect(attachmentSpy.calledOnce).to.be.true
        expect(attachmentSpy.firstCall.args[0].url).to.equal('https://linkinghub.example.com/1.pdf')
        expect(requestedUrls().filter(url => url.endsWith('/loop')).length).to.equal(6)
        expect(requestedUrls().pop()).to.equal('https://example.com/reload')
      })

      it('treats a doi.org URL as no URL: the open-access search comes before its page', async () => {
        const openAccessStub = stub(Zotero.Attachments, 'addAvailableFile').resolves(articleItem)

        await Zotero.PaperFetch.updateItems([
          makeItem('26', { title: 'doiUrl', DOI: '10.1590/4', url: 'https://doi.org/10.1590/4' }),
          makeItem('27', { title: 'doiUrlOnly', url: 'http://dx.doi.org/10.1590/5' })])

        expect(openAccessStub.calledTwice).to.be.true
        expect(requestedUrls()).to.deep.equal(['https://sci-hub.ru/10.1590/4', 'https://sci-net.xyz/10.1590/4',
          'https://sci-hub.ru/10.1590/5', 'https://sci-net.xyz/10.1590/5'])

        openAccessStub.restore()
      })

      it('looks only at the URL of an item without DOI', async () => {
        const openAccessSpy = spy(Zotero.Attachments, 'addAvailableFile')
        server.respondWith('GET', 'https://example.com/report.pdf', pdf('report'))

        await Zotero.PaperFetch.updateItems([
          makeItem('22', { title: 'report', url: 'https://example.com/report.pdf' }),
          makeItem('23', { title: 'page', url: 'https://example.com/page' }),
        ])

        expect(requestedUrls()).to.deep.equal(['https://example.com/report.pdf', 'https://example.com/page'])
        expect(attachmentSpy.calledOnce).to.be.true
        expect(attachmentSpy.firstCall.args[0].title).to.equal('report')
        expect(openAccessSpy.notCalled).to.be.true
        expect(progressWindowSpy.calledWith('Error')).to.be.true

        openAccessSpy.restore()
      })

      it('opens the robot check of the site in Zotero and resumes with the same URL once it is passed', async () => {
        server.respondWith('GET', 'https://www.scielo.br/j/sant/a/1/', bunnyShield)
        const pages = [String(bunnyShield[2]), '<html><body>Article</body></html>']
        const sendQuery = async (_message: string) => {
          const page = pages.shift()
          if (!pages.length) {
            server.respondWith('GET', 'https://www.scielo.br/j/sant/a/1/', html('Article', articleHead))
            server.respondWith('GET', 'https://www.scielo.br/j/sant/a/1/?format=pdf', pdf('article'))
          }
          return Promise.resolve(page)
        }
        const browser = {
          currentURI: { spec: 'https://www.scielo.br/j/sant/a/1/' },
          browsingContext: { currentWindowGlobal: { getActor: (_name: string) => ({ sendQuery }) } },
        }
        const viewer = { closed: false, close: spy(), document: { querySelector: (_selector: string) => browser } }
        openInViewerStub.returns(viewer as unknown as Window)
        Zotero.VersionHeader = { getPlainFirefoxUA: () => 'Firefox/140.0' }

        await Zotero.PaperFetch.updateItems([articleItem])
        delete Zotero.VersionHeader

        // The window and the requests send the same User-Agent: the cookie of the check may depend on it
        expect(openInViewerStub.calledOnceWith('https://www.scielo.br/j/sant/a/1/', { customUserAgent: 'Firefox/140.0' })).to.be.true
        expect(requestSpy.lastCall.args[2].headers).to.deep.equal({ 'User-Agent': 'Firefox/140.0' })
        expect(viewer.close.calledOnce).to.be.true
        expect(alertStub.notCalled).to.be.true
        expect(requestedUrls()).to.deep.equal([
          'https://sci-hub.ru/10.1590/2', 'https://sci-net.xyz/10.1590/2', 'https://www.scielo.br/j/sant/a/1/',
          'https://www.scielo.br/j/sant/a/1/', 'https://www.scielo.br/j/sant/a/1/?format=pdf'])
        expect(attachmentSpy.calledOnce).to.be.true
      })

      it('takes a PDF served in the robot check window as the sign that the check is passed', async () => {
        const url = 'https://www.scielo.br/j/sant/a/1/?lang=pt&format=pdf'
        server.respondWith('GET', url, bunnyShield)
        const browser = {}
        const viewer = { closed: false, close: spy(), document: { querySelector: (_selector: string) => browser } }
        openInViewerStub.returns(viewer as unknown as Window)
        const addSpy = spy(Zotero.MIMETypeHandler, 'addHandlers')
        const removeSpy = spy(Zotero.MIMETypeHandler, 'removeHandlers')
        const channelOf = (embedderElement: unknown) =>
          ({ loadInfo: { targetBrowsingContext: { top: { embedderElement } } } }) as DocumentChannel
        const handled: boolean[] = []
        const delayStub = stub(Zotero.Promise, 'delay').callsFake(async () => {
          const { onContent } = addSpy.firstCall.args[1] as MIMETypeHandlers
          // A PDF loaded elsewhere is left alone
          handled.push(onContent(new Blob([]), url, 'application/pdf', channelOf({})))
          expect(viewer.close.notCalled).to.be.true
          server.respondWith('GET', url, pdf('article'))
          handled.push(onContent(new Blob([]), url, 'application/pdf', channelOf(browser)))
          return Promise.resolve()
        })

        await Zotero.PaperFetch.updateItems([pdfItem])

        expect(handled).to.deep.equal([false, true])
        expect(viewer.close.calledOnce).to.be.true
        expect(attachmentSpy.calledOnce).to.be.true
        expect(removeSpy.calledOnceWith('application/pdf', addSpy.firstCall.args[1])).to.be.true

        delayStub.restore()
        addSpy.restore()
        removeSpy.restore()
      })

      it('opens the robot check of a site once per run and goes on with the other items when it is not passed', async () => {
        server.respondWith('GET', 'https://www.scielo.br/j/sant/a/1/', bunnyShield)
        openInViewerStub.returns({ closed: true } as unknown as Window)

        await Zotero.PaperFetch.updateItems([articleItem, articleItem, regularItem1])
        expect(openInViewerStub.calledOnce).to.be.true
        expect(alertStub.notCalled).to.be.true
        expect(attachmentSpy.calledOnce).to.be.true
        expect(attachmentSpy.firstCall.args[0].title).to.equal('regularItemTitle1')

        // The next run asks again
        await Zotero.PaperFetch.updateItems([articleItem])
        expect(openInViewerStub.calledTwice).to.be.true
      })

      it('ends the runs and closes the robot check window when the plugin is shut down', async () => {
        server.respondWith('GET', 'https://www.scielo.br/j/sant/a/1/', bunnyShield)
        const openAccessSpy = spy(Zotero.Attachments, 'addAvailableFile')
        for (const item of [articleItem, captchaItem]) {
          const plugin = new PaperFetch()
          const viewer = { closed: false, close: () => { viewer.closed = true } }
          openInViewerStub.resetHistory()
          openInViewerStub.returns(viewer as unknown as Window)
          alertStub.resetHistory()
          const delayStub = stub(Zotero.Promise, 'delay').callsFake(async () => Promise.resolve(plugin.shutdown()))

          await Promise.all([plugin.updateItems([item, regularItem1]), plugin.updateItems([regularItem1])])

          expect(viewer.closed).to.be.true
          expect(openInViewerStub.calledOnce).to.be.true
          // Only the one which announces Sci-Hub's check
          expect(alertStub.callCount).to.equal(item === captchaItem ? 1 : 0)
          delayStub.restore()
        }
        expect(attachmentSpy.notCalled).to.be.true
        expect(openAccessSpy.notCalled).to.be.true
        expect(progressWindowSpy.calledWith('Error')).to.be.false

        openAccessSpy.restore()
      })

      it('looks for an open-access copy when the site of the URL fails', async () => {
        const openAccessStub = stub(Zotero.Attachments, 'addAvailableFile').resolves(articleItem)
        server.respondWith('GET', 'https://www.scielo.br/j/sant/a/1/', [500, {}, 'Internal error'])
        server.respondWith('GET', 'https://down.example.com/', xhr => { xhr.error() })

        await Zotero.PaperFetch.updateItems([
          articleItem, makeItem('24', { title: 'down', DOI: '10.1590/3', url: 'https://down.example.com/' })])

        expect(openAccessStub.calledTwice).to.be.true
        expect(progressWindowSpy.calledWith('Error')).to.be.false

        openAccessStub.restore()
      })
    })
  })
})
