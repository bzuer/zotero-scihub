/* eslint-disable @typescript-eslint/no-unused-expressions */
/* eslint-disable @typescript-eslint/no-magic-numbers */

import { expect } from 'chai'
import { spy, stub, FakeXMLHttpRequest, fakeServer } from 'sinon'
// DOMParser is requited to support sinon fake xhr document parser
import { JSDOM } from 'jsdom'
globalThis.DOMParser = new JSDOM().window.DOMParser

import { Zotero, progressWindowSpy } from './zotero.mock'
import { collectionItem, itemWithoutDOI, itemWithPdf, regularItem1, regularItem2, DOIinExtraItem, DOIinUrlItem, captchaItem, unavailableItem } from './zoteroItem.mock'
globalThis.Zotero = Zotero

import { Scihub } from '../content/scihub'
Zotero.Scihub = new Scihub()

describe('Scihub test', () => {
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
      await Zotero.Scihub.updateItems([])
      expect(attachmentSpy.notCalled).to.be.true
    })

    it('skips collection items', async () => {
      await Zotero.Scihub.updateItems([collectionItem])
      expect(attachmentSpy.notCalled).to.be.true
    })

    it('skips items without DOI', async () => {
      await Zotero.Scihub.updateItems([itemWithoutDOI])
      expect(attachmentSpy.notCalled).to.be.true
    })

    it('skips items which already have a PDF attachment', async () => {
      await Zotero.Scihub.updateItems([itemWithPdf])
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

      await Zotero.Scihub.updateItems([regularItem2])

      expect(attachmentSpy.calledOnce).to.be.true
      expect(attachmentSpy.firstCall.args[0].url).to.equal('https://sci-net.xyz/storage/2024/paper.pdf')
    })

    it('attaches PDFs to items it processes', async () => {
      await Zotero.Scihub.updateItems([regularItem1, DOIinExtraItem, DOIinUrlItem])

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
        Zotero.Scihub.updateItems([regularItem1, DOIinExtraItem]),
        Zotero.Scihub.updateItems([DOIinUrlItem]),
      ])

      expect(requestSpy.getCalls().map(call => String(call.args[1]))).to.deep.equal([
        'https://sci-hub.ru/10.1037/a0023781', 'https://example.com/regular_item_1.pdf',
        'https://sci-hub.ru/10.1029/2018JA025877', 'https://example.com/doi_in_extra_item.pdf?param=val#tag',
        'https://sci-hub.ru/10.1080/00224490902775827', 'https://example.com/doi_in_url_item.pdf',
      ])
      expect(progressWindowSpy.calledWith('Sci-Hub: Queued')).to.be.true

      requestSpy.restore()
    })

    it('starts the next batch when the previous one fails', async () => {
      const itemsStub = stub(Zotero.Items, 'get').callThrough()
      itemsStub.onFirstCall().throws(new Error('database is locked'))

      const first = Zotero.Scihub.updateItems([regularItem1])
      const second = Zotero.Scihub.updateItems([DOIinExtraItem])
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

      await Zotero.Scihub.updateItems([DOIinUrlItem])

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

      await Zotero.Scihub.updateItems([regularItem2, regularItem1])

      expect(progressWindowSpy.calledWith('Error')).to.be.true
      expect(openInViewerSpy.notCalled).to.be.true
      expect(attachmentSpy.calledOnce).to.be.true
      expect(attachmentSpy.firstCall.args[0].url).to.equal('https://example.com/regular_item_1.pdf')

      openInViewerSpy.restore()
    })

    it('opens the PDF link and stops execution when it answers with the robot check', async () => {
      const openInViewerSpy = spy(Zotero, 'openInViewer')
      const alertStub = stub(Zotero, 'alert')
      server.respondWith('GET', 'https://sci-hub.ru/10.1119/1.2805241', [
        200, { 'Content-Type': 'application/xml' },
        '<html><body><iframe id="pdf" src="/storage/gated.pdf" /></body></html>',
      ])
      server.respondWith('GET', 'https://sci-hub.ru/storage/gated.pdf', [
        200, { 'Content-Type': 'text/html' },
        '<html><body><div class="question"><div class="ask">Вы робот?</div><div class="answer">Нет</div></div></body></html>',
      ])

      await Zotero.Scihub.updateItems([regularItem2, regularItem1])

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

      await Zotero.Scihub.updateItems([regularItem1, DOIinExtraItem])

      expect(progressWindowSpy.calledWith('Error')).to.be.true
      expect(openInViewerSpy.notCalled).to.be.true
      expect(attachmentSpy.callCount).to.equal(2)

      openInViewerSpy.restore()
    })

    it('unavailable item shows popup and continues execution', async () => {
      // regularItem2 has no PDF available
      await Zotero.Scihub.updateItems([regularItem2, regularItem1])

      expect(progressWindowSpy.calledWith('Error')).to.be.true
      expect(attachmentSpy.calledOnce).to.be.true
    })

    it('unavailable item with rich error message shows popup and continues execution', async () => {
      // unavailableItem has no PDF available, but reports different error
      await Zotero.Scihub.updateItems([unavailableItem, regularItem1])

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

      await Zotero.Scihub.updateItems([regularItem2])

      expect(attachmentSpy.calledOnce).to.be.true
      expect(attachmentSpy.firstCall.args[0].url).to.equal('https://sci-net.xyz/storage/2024/paper.pdf#view=FitH')
      expect(attachmentSpy.firstCall.args[0].filename).to.equal('Renamed - regularItemTitle2.pdf')
    })

    it('attaches an open-access copy when neither Sci-Hub nor Sci-Net have the PDF', async () => {
      const openAccessStub = stub(Zotero.Attachments, 'addAvailableFile').resolves(regularItem2)

      // regularItem2 is on neither site
      await Zotero.Scihub.updateItems([regularItem2])

      expect(openAccessStub.calledOnceWith(regularItem2, { methods: ['oa'] })).to.be.true
      expect(attachmentSpy.notCalled).to.be.true
      expect(progressWindowSpy.calledWith('Error')).to.be.false

      openAccessStub.restore()
    })

    it('captcha redirects user and stops execution', async () => {
      const openInViewerSpy = spy(Zotero, 'openInViewer')
      const alertStub = stub(Zotero, 'alert')

      // captachItem has weird response
      await Zotero.Scihub.updateItems([captchaItem, regularItem1])

      expect(openInViewerSpy.alwaysCalledWith('https://sci-hub.ru/captcha')).to.be.true
      expect(attachmentSpy.notCalled).to.be.true

      openInViewerSpy.restore()
      alertStub.restore()
    })

    it('waits for the robot check to be passed in Zotero and resumes the run', async () => {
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

      await Zotero.Scihub.updateItems([captchaItem, DOIinExtraItem])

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

      await Zotero.Scihub.updateItems([captchaItem, regularItem1])

      expect(alertStub.calledTwice).to.be.true
      expect(openInViewerStub.calledTwice).to.be.true
      expect(attachmentSpy.notCalled).to.be.true

      openInViewerStub.restore()
      alertStub.restore()
    })

    it('stops the run when the robot check is not passed within 10 minutes', async () => {
      const openInViewerStub = stub(Zotero, 'openInViewer').returns({ closed: false } as unknown as Window)
      const alertStub = stub(Zotero, 'alert')
      const delaySpy = spy(Zotero.Promise, 'delay')

      await Zotero.Scihub.updateItems([captchaItem, regularItem1])

      // 10 minutes of 500 ms polls
      expect(delaySpy.callCount).to.equal(1200)
      expect(alertStub.calledTwice).to.be.true
      expect(attachmentSpy.notCalled).to.be.true

      openInViewerStub.restore()
      alertStub.restore()
      delaySpy.restore()
    })
  })
})
