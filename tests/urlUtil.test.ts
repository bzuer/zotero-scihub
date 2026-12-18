/* eslint-disable @typescript-eslint/no-unused-expressions */
import { UrlUtil } from '../content/urlUtil'
import { expect } from 'chai'

describe('UrlUtil test', () => {
  describe('urlToHttps', () => {
    it('converts url string to URL object with https protocol', () => {
      const url = UrlUtil.urlToHttps('http://example.com')
      expect(url.href).to.equal('https://example.com/')
    })

    it('converts to https even if protocol is not set', () => {
      const url = UrlUtil.urlToHttps('//example.com')
      expect(url.href).to.equal('https://example.com/')
    })

    it('keeps https as is', () => {
      const url = UrlUtil.urlToHttps('https://example.com')
      expect(url.href).to.equal('https://example.com/')
    })
  })

  describe('parseWebUrl', () => {
    it('accepts web addresses, relative to a base if any', () => {
      expect(UrlUtil.parseWebUrl(' http://example.com/a ')?.href).to.equal('http://example.com/a')
      expect(UrlUtil.parseWebUrl('../b.pdf', new URL('https://example.com/a/'))?.href).to.equal('https://example.com/b.pdf')
    })

    it('rejects anything else', () => {
      expect(UrlUtil.parseWebUrl('')).to.be.null
      expect(UrlUtil.parseWebUrl('www.example.com')).to.be.null
      expect(UrlUtil.parseWebUrl('file:///etc/hosts')).to.be.null
    })
  })

  describe('extractFileNameFromUrl', () => {
    it('returns the last part of the path', () => {
      const url = new URL('http://example.com/long/ass/path/filename.pdf?param=val#section')
      const filename = UrlUtil.extractFileNameFromUrl(url)
      expect(filename).to.equal('filename.pdf')
    })

    it('is undefined if no filename is present', () => {
      const url = new URL('http://example.com')
      const filename = UrlUtil.extractFileNameFromUrl(url)
      expect(filename).to.be.null
    })
  })
})
