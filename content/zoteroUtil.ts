import type { ZoteroItem, IZotero, DocumentChannel } from '../typings/zotero'
import { UrlUtil } from './urlUtil'

declare const Zotero: IZotero

const PDF_CONTENT_TYPE = 'application/pdf'

export abstract class ZoteroUtil {
  // Attaches an already downloaded PDF to the item, as Zotero.Attachments.importFromURL()
  // would (imported URL attachment, file named by the user's renaming settings), but
  // without its file type check, which rejects the PDFs Sci-Hub serves (see PdfUtil)
  public static async attachPdfToItem(pdf: Uint8Array, pdfUrl: URL, item: ZoteroItem): Promise<void> {
    const title = item.getField('title')
    const filename = ZoteroUtil.getPdfFileName(item, pdfUrl, title)
    const directory = await Zotero.Attachments.createTemporaryStorageDirectory()
    try {
      const file = directory.clone()
      file.append(filename)
      await Zotero.File.putContentsAsync(file, new Blob([pdf]))
      // Moves the directory into the attachment's storage location
      await Zotero.Attachments.createURLAttachmentFromTemporaryStorageDirectory({
        directory: directory.path,
        libraryID: item.libraryID,
        parentItemID: item.id,
        title,
        filename,
        url: pdfUrl.href,
        contentType: PDF_CONTENT_TYPE,
      })
    } catch (error) {
      try {
        if (directory.exists()) directory.remove(true)
      } catch (cleanupError) {
        Zotero.debug(`paper-fetch: cannot remove "${directory.path}": ${cleanupError}`)
      }
      throw error
    }
    Zotero.debug(`paper-fetch: attached "${pdfUrl}" to "${title}" as "${filename}"`)
  }

  private static getPdfFileName(item: ZoteroItem, pdfUrl: URL, title: string): string {
    if (Zotero.Attachments.isRenameAllowedForType(PDF_CONTENT_TYPE, item.libraryID)) {
      return `${Zotero.Attachments.getFileBaseNameFromItem(item, { attachmentTitle: title })}.pdf`
    }
    // Renaming is disabled for PDFs: keep the name from the URL
    let fileName = UrlUtil.extractFileNameFromUrl(pdfUrl) ?? 'file'
    try {
      fileName = decodeURIComponent(fileName)
    } catch {
      // Malformed percent-encoding: keep the name as it is
    }
    return Zotero.File.getValidFileName(/\.pdf$/i.test(fileName) ? fileName : `${fileName}.pdf`)
  }

  // Reading a closed window may throw instead of reporting it closed (dead wrapper)
  public static isWindowClosed(win: Window): boolean {
    try {
      return win.closed
    } catch {
      return true
    }
  }

  // Whether the document comes from a Zotero.openInViewer() window
  public static isLoadedBy(channel: DocumentChannel, viewer: Window): boolean {
    try {
      const browser = channel.loadInfo.targetBrowsingContext?.top.embedderElement
      return !!browser && browser === viewer.document.querySelector('browser')
    } catch {
      return false
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-magic-numbers
  public static showPopup(title: string, body: string, isError = false, timeout = 5): void {
    // Shows user-friendly Zotero popup
    const seconds = 1000
    const pw = new Zotero.ProgressWindow()
    if (isError) {
      pw.changeHeadline('Error', undefined, `Paper Fetch: ${title}`)
    } else {
      pw.changeHeadline(`Paper Fetch: ${title}`)
    }
    pw.addDescription(body)
    pw.show()
    pw.startCloseTimer(timeout * seconds)
  }
}
