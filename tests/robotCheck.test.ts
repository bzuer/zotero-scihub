/* eslint-disable @typescript-eslint/no-unused-expressions */
import { RobotCheck } from '../content/robotCheck'
import { expect } from 'chai'
import { JSDOM } from 'jsdom'

const parse = (html: string) => new JSDOM(html).window.document as Document

describe('RobotCheck test', () => {
  describe('isScihubCheck', () => {
    it('recognizes the question page and not the article page, which embeds the same widget', () => {
      expect(RobotCheck.isScihubCheck(parse('<div class="question"><div class="answer">Нет</div></div><altcha-widget></altcha-widget>'))).to.be.true
      expect(RobotCheck.isScihubCheck(parse('<object type="application/pdf"></object><altcha-widget></altcha-widget>'))).to.be.false
      expect(RobotCheck.isScihubCheck(null)).to.be.false
    })
  })

  describe('isSiteCheck', () => {
    it('recognizes the Bunny Shield page (www.scielo.br) and not an ordinary page behind it', () => {
      expect(RobotCheck.isSiteCheck(parse('<head><title>Establishing a secure connection ...</title>' +
        '<script src="/.bunny-shield/assets/shield-challenge.js"></script></head>'))).to.be.true
      expect(RobotCheck.isSiteCheck(parse('<title>Article</title>' +
        '<script src="/.bunny-shield/bd/bunnyprint.js" id="bunnyprint" async></script>'))).to.be.false
    })

    it('recognizes the Cloudflare page and not an ordinary page served by Cloudflare', () => {
      expect(RobotCheck.isSiteCheck(parse('<title>Just a moment...</title>' +
        '<script>(function(){window._cf_chl_opt = {cvId: "3"};}());</script>'))).to.be.true
      expect(RobotCheck.isSiteCheck(parse('<title>Article</title>' +
        '<script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script><script>var a = 1</script>'))).to.be.false
    })

    it('does not take a FAQ for Sci-Hub\'s question', () => {
      expect(RobotCheck.isSiteCheck(parse('<div class="question"><div class="answer">42</div></div>'))).to.be.false
      expect(RobotCheck.isSiteCheck(null)).to.be.false
    })
  })
})
