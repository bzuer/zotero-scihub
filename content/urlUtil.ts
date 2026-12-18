export abstract class UrlUtil {
  public static urlToHttps(url: string): URL {
    // Default to the secure connection for fetching PDFs
    // Handles special case if URL starts with "//"
    const safeUrl = new URL(url.replace(/^\/\//, 'https://'))
    safeUrl.protocol = 'https'
    return safeUrl
  }

  // Parses an address typed or imported into a field. Null unless it is a web address
  public static parseWebUrl(rawUrl: string, baseUrl?: URL): URL | null {
    try {
      const url = new URL(rawUrl.trim(), baseUrl)
      return /^https?:$/.test(url.protocol) ? url : null
    } catch {
      return null
    }
  }

  public static extractFileNameFromUrl(url: URL): string | null {
    // Keeps the last token of the pathname supposing it is filename, eg
    // https://example.com/path/<filename.pdf>?params
    return url.pathname.split('/').pop() || null
  }
}
