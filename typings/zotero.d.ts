interface IZoteroPane {
  canEdit: () => boolean
  displayCannotEditLibraryMessage: () => void
  getSelectedCollection: (asID: boolean) => ZoteroCollection | null
  // Zotero 10+: several collections can be selected at once
  getSelectedCollections?: (asID: boolean) => ZoteroCollection[]
  getSelectedItems: () => [ZoteroItem]
}

interface ZoteroCollection {
  getChildItems: (asIDs: boolean, includeDeleted: boolean) => [ZoteroItem]
}

interface ZoteroObserver {
  notify: (event: string, type: string, ids: [number], extraData: Record<string, any>) => Promise<void>
}

interface ZoteroItem {
  id: string
  libraryID: string
  getField: (field: string, unformatted?: boolean, includeBaseMapped?: boolean) => string
  isRegularItem: () => boolean
  // ids of the child attachments (regular items only)
  getAttachments: (includeTrashed?: boolean) => number[]
  isPDFAttachment: () => boolean
}

interface ZoteroLibrary {
  libraryID: number
  editable: boolean
}

// Subset of nsIFile
interface ZoteroLocalFile {
  path: string
  clone: () => ZoteroLocalFile
  append: (name: string) => void
  exists: () => boolean
  remove: (recursive: boolean) => void
}

// The <browser> of a Zotero.openInViewer() window (subset)
interface ViewerBrowser extends Element {
  currentURI?: { spec: string }
  browsingContext?: {
    currentWindowGlobal?: {
      // Zotero's PageData actor (Zotero 7+) answers 'documentHTML' with the serialized page
      getActor: (name: string) => { sendQuery: (message: string, data?: Record<string, any>) => Promise<unknown> }
    } | null
  } | null
}

// Subset of the nsIChannel of a page load
interface DocumentChannel {
  loadInfo: { targetBrowsingContext?: { top: { embedderElement: Element | null } } | null }
}

interface MIMETypeHandlers {
  // Returns whether the document was dealt with; Gecko opens or saves it otherwise
  onContent: (blob: Blob, url: string | null, contentType: string, channel: DocumentChannel) => boolean
}

interface ProgressWindow {
  changeHeadline: (headline: string, icon?: string, postText?: string) => void
  addDescription: (body: string) => void
  startCloseTimer: (millis: number) => void
  show: () => void
}

interface IZotero {
  PaperFetch: import('../content/paperFetch').PaperFetch

  initializationPromise: Promise<void>
  debug: (msg: string) => void
  alert: (window: Window | null, title: string, msg: string) => void
  getMainWindow: () => Window | null
  getMainWindows: () => (Window & Record<string, any>)[]
  getActiveZoteroPane: () => IZoteroPane | null
  logError: (err: Error | string) => void
  launchURL: (url: string) => void
  openInViewer: (uri: string, options?: Record<string, any>) => Window | null

  // The User-Agent Zotero 10 sends to sites whose robot check rejects "Zotero/[version]"
  VersionHeader?: {
    getPlainFirefoxUA?: () => string
  }

  Promise: {
    delay: (ms: number) => Promise<void>
  }

  Notifier: {
    registerObserver: (observer: ZoteroObserver, types: string[], id: string, priority?: number) => string
    unregisterObserver: (id: string) => void
  }

  Prefs: {
    get: (pref: string) => string | number | boolean
    set: (pref: string, value: string | number | boolean) => any
    // Whether the user changed the preference from its default
    prefHasUserValue: (pref: string) => boolean
  }

  Items: {
    get: (ids: number[]) => ZoteroItem[]
    getAsync: {
      (ids: number[]): Promise<ZoteroItem[]>
      (id: number): Promise<ZoteroItem>
    }
    getAll: (libraryID: number, onlyTopLevel?: boolean, includeDeleted?: boolean) => Promise<ZoteroItem[]>
  }

  HTTP: {
    request: (method: string, url: string, options?: {
      body?: string,
      responseType?: XMLHttpRequestResponseType,
      noCache?: boolean,
      successCodes?: number[] | false,
      headers?: Record<string, string>,
      // milliseconds for the whole request, 30000 by default
      timeout?: number,
    }) => Promise<XMLHttpRequest>
  }

  // Intercepts the pages loaded in Zotero's windows by content type
  MIMETypeHandler: {
    addHandlers: (type: string, handlers: MIMETypeHandlers, ignoreContentDisposition?: boolean) => void
    removeHandlers: (type: string, handlers: MIMETypeHandlers) => void
  }

  File: {
    putContentsAsync: (path: ZoteroLocalFile | string, data: string | Blob) => Promise<void>
    getValidFileName: (fileName: string) => string
  }

  Attachments: {
    // A directory under Zotero's storage directory, for createURLAttachmentFromTemporaryStorageDirectory()
    createTemporaryStorageDirectory: () => Promise<ZoteroLocalFile>
    // Creates an imported URL attachment and moves the directory into its storage location
    createURLAttachmentFromTemporaryStorageDirectory: (options: {
      directory: string
      libraryID?: ZoteroItem['libraryID']
      parentItemID?: ZoteroItem['id']
      title?: string
      filename: string
      url: string
      contentType: string
    }) => Promise<ZoteroItem>
    // Whether the user's file renaming settings apply to new attachments of this type
    isRenameAllowedForType: (contentType: string, libraryID?: ZoteroItem['libraryID']) => boolean
    // File name (without extension) built from the user's renaming template
    getFileBaseNameFromItem: (item: ZoteroItem, options?: { attachmentTitle?: string }) => string
    // Zotero's "Find Full Text": resolves an open-access PDF and attaches it, false if none
    addAvailableFile: (item: ZoteroItem, options?: { methods?: string[] }) => Promise<ZoteroItem | false>
  }

  Libraries: {
    getAll: () => ZoteroLibrary[]
  }

  PreferencePanes: {
    register: (options: { pluginID: string, src: string, label?: string, image?: string, scripts?: string[] }) => Promise<string>
    unregister: (id: string) => void
  }

  ProgressWindow: {
    new(): ProgressWindow
  }
}

export { ZoteroItem, ZoteroObserver, IZotero, IZoteroPane, ProgressWindow, ZoteroLocalFile, ViewerBrowser, DocumentChannel, MIMETypeHandlers }
