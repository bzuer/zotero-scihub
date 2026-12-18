export abstract class RobotCheck {
  // Whether the page is Sci-Hub's own "are you a robot?" page
  public static isScihubCheck(doc: Document | null | undefined): boolean {
    // sci-hub.ru serves an ALTCHA "are you a robot?" page (a "question" with a
    // single "answer" button) before giving the PDF. The article page also embeds
    // an altcha-widget (in its "report a problem" form), so the widget alone is not a sign
    return !!doc?.querySelector('.question .answer')
  }

  // Whether the page is the one an anti-bot service serves in place of a publisher's page.
  // A browser window passes it, by itself or after a click, and gets a cookie for the site.
  // Do not look into <noscript>: the page read from a window has it escaped
  public static isSiteCheck(doc: Document | null | undefined): boolean {
    if (!doc) return false
    // These services add scripts to ordinary pages too: look for what only the check has.
    // Bunny Shield (www.scielo.br): ordinary pages load /.bunny-shield/bd/bunnyprint.js
    if (doc.querySelector('script[src*="/.bunny-shield/assets/shield-challenge"]')) return true
    // Cloudflare: ordinary pages load /cdn-cgi/challenge-platform/ scripts
    return Array.from(doc.querySelectorAll('script:not([src])')).some(script => script.textContent?.includes('_cf_chl_opt'))
  }
}
