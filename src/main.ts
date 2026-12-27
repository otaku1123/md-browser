import './style.css';
import { applyI18n, lang, t } from './i18n';
import { mountFontSettings } from './core/font-settings';
import { renderMarkdown } from './core/render';
import { loadHighlightLanguages } from './core/highlight';
import { printToc } from './core/print-settings';
import { createToc } from './core/toc';
import { mountTocPanel } from './core/toc-panel';
import { mountSourceView } from './core/source-view';
import { createFileTree } from './file-tree';
import { mountFilesSidebar } from './core/files-sidebar';
import { createBreadcrumb } from './core/breadcrumb';
import { renderDiagrams } from './core/diagrams';
import { onPlantUmlSettingsChange } from './core/plantuml';
import { renderMath } from './core/math';
import { onThemeChange } from './core/theme';
import { addCopyButtons } from './core/code-copy';
import { addHeadingLinks } from './core/heading-link';
import { enableImageZoom, prepareImageZoom } from './core/image-zoom';
import { applyMediaSizes, loadMediaDoc, prepareMediaSizes, showMediaSizes } from './core/media-sizes';
import { mountSkipLink } from './core/skip-link';
import { mountQuickSwitcher } from './core/quick-switcher';
import { mountSearchPanel } from './core/search-panel';
import { createSearchCorpus, type SearchCorpus } from './core/search-corpus';
import { parseQuery, type SearchHit } from './core/search';
import { clearSearchHighlight, highlightSearch, jumpToLine } from './core/search-jump';
import { noteRecentDoc, recentDocs } from './core/recent-docs';
import { onReturn } from './core/on-return';
import { mountDocHistory } from './core/doc-history';
import { faviconError, faviconUpdated, initFavicon } from './core/favicon';
import { scanLimitStore } from './core/scan-limit';
import { addHiddenDir, removeHiddenDir } from './core/hidden-dirs';
import { loadHiddenDirs, saveHiddenDirs } from './core/hidden-dirs-store';
import { loadFavorites, saveFavorites, toggleFavorite } from './core/favorites-store';
import { findAnchor, isRelativeRef, refFragment, resolvePath, resolveImages, type AssetResolver } from './core/assets';
import { applyThemeImages, watchThemeImages } from './core/theme-images';
import { createHtmlFrame, prepareHtml, type AssetLoader, type HtmlFrame } from './core/html-frame';
import {
  corpusSource,
  fromDirectoryHandle,
  fromFileHandle,
  fromFiles,
  isDocName,
  isHtmlName,
  type DocEntry,
  type Workspace,
} from './workspace';
import { clearRecent, loadRecent, removeRecent, saveRecent, skipResume, type Recent, type RecentEntry, type RecentHandle } from './recent';

const POLL_MS = 1000;
/** Background tabs still poll, less often, so the tab icon can flag changes. */
const HIDDEN_POLL_EVERY = 5;
/** Consecutive failed polls before reporting: editors and sync tools briefly replace files. */
const FAIL_LIMIT = 3;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const contentEl = $<HTMLElement>('mdb-content');
const tocEl = $<HTMLElement>('mdb-toc');
const statusEl = $<HTMLElement>('mdb-status');
const filesEl = $<HTMLElement>('mdb-files');
const filesToggle = $<HTMLButtonElement>('mdb-toggle-files');
const overlay = $<HTMLElement>('mdb-drop-overlay');
const toc = createToc(tocEl);
/** Opens a document of the workspace by path (sidebar, quick switcher). */
function openPath(path: string): void {
  const doc = ws?.docs.find((d) => d.path === path);
  if (doc && doc !== currentDoc) void showDoc(doc, { keepScroll: false });
}

/** Key for the documents opened recently in this tab: the folder name, like the hidden folders. */
const recentRoot = (w: Workspace) => w.folder ?? '';

// Back / forward (#198): an entry of another folder (opened earlier in this tab) is left alone.
const docHistory = mountDocHistory((entry, scrollY) => {
  const doc = ws && recentRoot(ws) === entry.root ? ws.docs.find((d) => d.path === entry.path) : undefined;
  if (doc && doc.path !== currentDoc?.path) void showDoc(doc, { keepScroll: false, fromHistory: true, scrollY });
}, () => (htmlFrame ? htmlScrollY : window.scrollY));

const fileTree = createFileTree(filesEl, openPath, {
  onHide: (dir) => queueSetHidden(dir, true),
  onUnhide: (dir) => queueSetHidden(dir, false),
  onToggleFavorite: (path) => void setFavorite(path),
});
// "folder/ › docs › guide.md" after the brand; a folder crumb shows that folder in the sidebar.
const breadcrumb = createBreadcrumb((dir) => {
  filesSidebar.open();
  fileTree.reveal(dir);
});
document.querySelector('.brand')!.after(breadcrumb.el);

let ws: Workspace | null = null;
/** The open folder's texts for full-text search; new per opened folder, follows `ws` on a rescan. */
let corpus: SearchCorpus | null = null;
/** The search terms highlighted on the page while the search panel is open, and the line jumped to. */
let searchTerms: string[] = [];
let jumpLine: number | null = null;
let currentDoc: DocEntry | null = null;
let lastStamp = '';
/** The shown document's source, for the search panel's "this file" scope. */
let lastText = '';
let renderSeq = 0;
let releaseAssets: () => void = () => {};
/** The frame of the HTML document shown (null for Markdown), and where it was scrolled to. */
let htmlFrame: HtmlFrame | null = null;
let htmlScrollY = 0;
let pollTimer: number | undefined;
/** Handle behind the open workspace, kept so a reload can reopen it (null: can't be kept). */
let recentHandle: RecentHandle | null = null;
let polling = false;
let hiddenTicks = 0;
let pollFailures = 0;

// ---- rendering ------------------------------------------------------------

/**
 * `fromHistory`: shown by going back / forward, so no new history entry; `scrollY`: where it was left;
 * `anchor`: the "#fragment" of the link followed, scrolled to once the document is shown.
 */
async function showDoc(doc: DocEntry, opts: { keepScroll: boolean; line?: number; fromHistory?: boolean; scrollY?: number; anchor?: string }): Promise<void> {
  if (!ws) return;
  const seq = ++renderSeq;
  const workspace = ws;
  let content;
  try {
    content = await workspace.read(doc);
  } catch (err) {
    setStatus(t('loadFailed', { path: doc.path, error: errMsg(err) }), 'error');
    faviconError(true);
    return;
  }

  const assets = workspace.assetResolver(doc);
  const isHtml = isHtmlName(doc.path);
  let staging: HTMLTemplateElement;
  let tocItems: ReturnType<typeof renderMarkdown>['toc'] = [];
  let mediaDoc: Awaited<ReturnType<typeof loadMediaDoc>> | null = null;
  let frame: HtmlFrame | null = null;
  try {
    if (isHtml) {
      // Its own look and scripts, in the sandboxed frame: none of the Markdown processing applies.
      const html = await prepareHtml(content.text, htmlAssetLoader(assets.resolve), {
        scrollY: opts.keepScroll && doc === currentDoc ? htmlScrollY : (opts.scrollY ?? 0),
        fragment: opts.anchor,
      });
      staging = document.createElement('template');
      if (seq === renderSeq) {
        const shown: HtmlFrame = createHtmlFrame(html, doc.path, {
          onOpen: (href) => openRelative(href),
          onScroll: (y) => {
            if (htmlFrame === shown) htmlScrollY = y;
          },
        });
        frame = shown;
        staging.content.append(shown.el);
      }
    } else {
      await loadHighlightLanguages(content.text);
      const rendered = renderMarkdown(content.text);
      tocItems = rendered.toc;
      // Build off-DOM first so images and diagrams swap in without flicker.
      // <template> content is inert, so images don't start loading unresolved relative URLs.
      staging = document.createElement('template');
      staging.innerHTML = rendered.html;
      staging.content.prepend(printToc(tocItems));
      // Before the refs are resolved: per-item sizes are keyed by the image refs as written.
      prepareMediaSizes(staging.content);
      // Folder name + path, like the hidden folders: browsers give no absolute path.
      const media = loadMediaDoc(workspace.folder !== undefined ? `${workspace.folder}/${doc.path}` : doc.path);
      applyThemeImages(staging.content); // reads the "#gh-…-mode-only" markers before the refs change
      await resolveImages(staging.content, assets.resolve);
      await renderDiagrams(staging.content);
      await renderMath(staging.content);
      addCopyButtons(staging.content);
      prepareImageZoom(staging.content);
      addHeadingLinks(staging.content, false);
      mediaDoc = await media;
    }
  } catch (err) {
    // E.g. a lazy chunk (KaTeX, a highlight language) that failed to load. The page keeps what it
    // showed; the next change to the file, or opening the document again, tries again (the
    // loaders don't keep a failed load). Not counted as an unreadable file by poll().
    assets.release();
    if (seq === renderSeq) {
      if (doc === currentDoc) lastStamp = content.stamp;
      setStatus(t('renderFailed', { path: doc.path, error: errMsg(err) }), 'error');
      faviconError(true);
    }
    return;
  }
  if (seq !== renderSeq) {
    frame?.dispose();
    assets.release();
    return; // a newer render started meanwhile
  }

  const scrollY = window.scrollY;
  // Where the document left was scrolled to, for its history entry: inside its frame for HTML.
  const leftScrollY = htmlFrame ? htmlScrollY : scrollY;
  contentEl.replaceChildren(staging.content);
  // The theme may have changed while these were drawn off screen, where onThemeChange could not reach them: draw again
  // whatever is not in the shown theme (a no-op otherwise).
  void renderDiagrams(contentEl).then(() => applyMediaSizes(contentEl));
  // Likewise the theme-specific images (#gh-…-mode-only, <picture>), which only the shown theme's version should show.
  applyThemeImages(contentEl);
  contentEl.classList.toggle('html-doc', isHtml);
  htmlFrame?.dispose();
  htmlFrame = frame;
  if (doc !== currentDoc) htmlScrollY = isHtml ? (opts.scrollY ?? 0) : 0;
  if (mediaDoc) showMediaSizes(contentEl, mediaDoc);
  // The inlined assets are copies (data: URLs): the resolver's URLs can go right away.
  if (isHtml) assets.release();
  releaseAssets();
  releaseAssets = isHtml ? () => {} : assets.release;
  if (currentDoc !== doc) {
    toc.reset();
    toc.setDoc(`${recentRoot(workspace)}/${doc.path}`);
    sourceView.reset();
    jumpLine = null;
    if (recentHandle) void saveRecent({ handle: recentHandle, docPath: doc.path });
    noteRecentDoc(recentRoot(workspace), doc.path);
    if (!opts.fromHistory) docHistory.show({ root: recentRoot(workspace), path: doc.path }, leftScrollY);
  }
  currentDoc = doc;
  lastStamp = content.stamp;
  lastText = content.text;
  if (!isHtml) corpus?.put(doc.path, content.text, content.stamp);
  sourceView.setSource(content.text);
  toc.render(tocItems);
  window.scrollTo(0, opts.keepScroll ? scrollY : (opts.scrollY ?? 0));
  if (opts.anchor) findAnchor(contentEl, opts.anchor)?.scrollIntoView();
  // A search hit: scroll to its line once; the highlights are ranges, so a re-render renews them.
  if (opts.line !== undefined) {
    jumpLine = opts.line;
    jumpToLine(contentEl, opts.line, searchTerms);
  } else highlightSearch(contentEl, searchTerms, jumpLine ?? undefined);
  fileTree.setActive(doc.path);
  showBreadcrumb(workspace, doc);
  toc.update();
  // File name first: narrow tabs only show the start of the title.
  const slash = doc.path.lastIndexOf('/');
  const dir = slash < 0 ? '' : ` - ${doc.path.slice(0, slash)}`;
  document.title = `${doc.path.slice(slash + 1)}${dir} - MD Browser`;
  faviconError(false);
  pollFailures = 0;
  setStatus(
    // Warning first: the status line is cut off at the end when it doesn't fit.
    (workspace.truncatedAt ? `${t('scanTruncated', { max: workspace.truncatedAt.toLocaleString() })} · ` : '') +
      `${doc.path} · ${t(workspace.watchable ? 'autoReloadOn' : 'autoReloadUnsupported')} · ${t('updatedAt', { time: new Date().toLocaleTimeString() })}`,
  );
}

// ---- workspace / watching -------------------------------------------------

async function openWorkspace(next: Workspace, opts: { handle?: RecentHandle; docPath?: string } = {}): Promise<void> {
  if (next.docs.length === 0) {
    setStatus(t('noMarkdown', { label: next.label }), 'error');
    return;
  }
  ws = next;
  // The open document belongs to the previous folder: until one of this folder is shown, there is
  // nothing to watch (a failed first render would otherwise leave poll() on the old document).
  currentDoc = null;
  corpus = createSearchCorpus({
    paths: () => (ws ? corpusSource(ws).paths() : []),
    read: (path, known) => (ws ? corpusSource(ws).read(path, known) : Promise.reject(new Error('no folder'))),
  });
  searchPanel.setAvailable(true);
  recentHandle = opts.handle ?? null;
  // The history stays, but a reload must not bring back an older item over one that can't be remembered.
  if (!recentHandle) void skipResume();
  // The list lives in the welcome screen, which is gone once a document has been shown.
  const recentEl = document.getElementById('mdb-recent');
  if (recentEl) recentEl.hidden = true;
  // Starred documents are remembered by the folder's name, like the hidden folders.
  favorites = next.folder !== undefined ? await loadFavorites(next.folder) : [];
  if (ws !== next) return; // another folder was opened meanwhile
  renderFileTree();
  await showDoc(startDoc(next, opts.docPath), { keepScroll: false });
  startPolling();
}

function startDoc(next: Workspace, docPath?: string): DocEntry {
  return (
    next.docs.find((d) => d.path === docPath) ??
    next.docs.find((d) => /^(readme|index)\.md$/i.test(d.path)) ??
    next.docs[0]
  );
}

// ---- file sidebar ----------------------------------------------------------

const filesSidebar = mountFilesSidebar(filesToggle, filesEl);

/** The open folder's starred documents (favorites-store.ts); none for a single file or dropped files. */
let favorites: string[] = [];

function renderFileTree(): void {
  // null: this workspace can't hide folders (single file, plain dropped files), so no hide buttons;
  // the same workspaces have no folder name to remember favorites under.
  fileTree.render(ws?.docs.map((d) => d.path) ?? [], ws?.rescan ? (ws.hiddenDirs ?? []) : null, ws?.folder !== undefined ? favorites : null);
  updateSidebar();
}

/** Stars a document, or removes its star: the sidebar shows it at once, the choice is saved. */
async function setFavorite(path: string): Promise<void> {
  const current = ws;
  if (!current || current.folder === undefined) return;
  favorites = toggleFavorite(favorites, path);
  renderFileTree();
  await saveFavorites(current.folder, favorites);
}

/** The sidebar is offered when there is more than one document, or hidden folders to show again. */
function sidebarAvailable(w: Workspace | null): boolean {
  return (w?.docs.length ?? 0) > 1 || (w?.hiddenDirs?.length ?? 0) > 0;
}

function updateSidebar(): void {
  filesSidebar.setAvailable(sidebarAvailable(ws));
}

/** The label first (a single file is its own label: shown once), then the document's path. */
function showBreadcrumb(w: Workspace, doc: DocEntry): void {
  breadcrumb.set(w.label === doc.path ? null : w.label, doc.path, sidebarAvailable(w));
}

let hiddenQueue = Promise.resolve();

/** One change at a time, so quick clicks each build on the previous list. */
function queueSetHidden(dir: string, hide: boolean): void {
  hiddenQueue = hiddenQueue.then(() => setHidden(dir, hide));
}

/** Hides (or shows again) a folder: lists the workspace again without it and remembers the choice. */
async function setHidden(dir: string, hide: boolean): Promise<void> {
  const current = ws;
  if (!current?.rescan || current.folder === undefined) return;
  const old = current.hiddenDirs ?? [];
  const hidden = hide ? addHiddenDir(old, dir) : removeHiddenDir(old, dir);
  setStatus(t('scanning', { name: current.folder }));
  try {
    const next = await current.rescan(hidden);
    if (ws !== current) return; // another folder was opened meanwhile
    if (next.docs.length === 0) {
      setStatus(t('hideLeavesNothing', { name: dir }), 'error');
      return;
    }
    await saveHiddenDirs(current.folder, hidden);
    ws = next;
    renderFileTree();
    // Stay on the open document (same scroll, source view, recent entry) while it is still listed.
    const same = currentDoc && next.docs.find((d) => d.path === currentDoc!.path);
    if (same) currentDoc = same;
    await showDoc(same || startDoc(next), { keepScroll: !!same });
  } catch (err) {
    setStatus(errMsg(err), 'error');
  }
}

/**
 * Lists the open folder again (#109), so files added or removed outside show up in the sidebar.
 * Queued with folder hiding, so neither replaces the other's list. Snapshots of dropped files can't change.
 */
function queueRefreshFileList(): void {
  hiddenQueue = hiddenQueue.then(refreshFileList);
}

async function refreshFileList(): Promise<void> {
  const current = ws;
  if (!current?.watchable || !current.rescan) return;
  try {
    const next = await current.rescan(current.hiddenDirs ?? []);
    const paths = (w: Workspace) => w.docs.map((d) => d.path).join('\n');
    if (ws !== current || next.docs.length === 0 || paths(next) === paths(current)) return;
    ws = next;
    if (currentDoc) currentDoc = next.docs.find((d) => d.path === currentDoc!.path) ?? currentDoc;
    renderFileTree();
    if (currentDoc) {
      fileTree.setActive(currentDoc.path);
      showBreadcrumb(next, currentDoc);
    }
  } catch {
    // The folder is unreadable for now (permission, sync tool): keep the list; polling reports errors.
  }
}

function startPolling(): void {
  window.clearInterval(pollTimer);
  if (!ws?.watchable) return;
  pollTimer = window.setInterval(poll, POLL_MS);
}

async function poll(): Promise<void> {
  if (polling || !ws || !currentDoc) return;
  if (document.hidden && ++hiddenTicks % HIDDEN_POLL_EVERY !== 0) return;
  polling = true;
  try {
    const stamp = await ws.stat(currentDoc);
    if (stamp !== lastStamp) {
      await showDoc(currentDoc, { keepScroll: true });
      faviconUpdated();
    } else if (pollFailures >= FAIL_LIMIT) {
      // Back unchanged after a reported error: re-render to restore the normal status.
      await showDoc(currentDoc, { keepScroll: true });
    }
    pollFailures = 0;
  } catch (err) {
    if (++pollFailures < FAIL_LIMIT) return;
    setStatus(t('fileGone', { path: currentDoc.path, error: errMsg(err) }), 'error');
    faviconError(true);
  } finally {
    polling = false;
  }
}

// ---- opening files --------------------------------------------------------

/** Scans a folder with the limit from the settings panel, leaving out the folders hidden in it. */
async function scanFolder(dir: FileSystemDirectoryHandle): Promise<Workspace> {
  const [limit, hidden] = await Promise.all([scanLimitStore().load(), loadHiddenDirs(dir.name)]);
  return fromDirectoryHandle(dir, limit, hidden);
}

/** fromFiles(), with the folders hidden in a picked folder left out. */
async function filesWorkspace(files: File[]): Promise<Workspace> {
  const all = fromFiles(files);
  const hidden = all.folder !== undefined ? await loadHiddenDirs(all.folder) : [];
  return hidden.length && all.rescan ? all.rescan(hidden) : all;
}

const DOC_ACCEPT = { 'text/markdown': ['.md', '.markdown', '.mdown', '.mkd'], 'text/html': ['.html', '.htm'] };

async function pickFile(): Promise<void> {
  if (window.showOpenFilePicker) {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: 'Markdown / HTML', accept: DOC_ACCEPT }],
      });
      await openWorkspace(fromFileHandle(handle), { handle });
    } catch (err) {
      if (!isAbort(err)) setStatus(errMsg(err), 'error');
    }
    return;
  }
  const files = await pickWithInput(false);
  if (files.length) await openWorkspace(await filesWorkspace(files));
}

async function pickDirectory(): Promise<void> {
  if (window.showDirectoryPicker) {
    try {
      const dir = await window.showDirectoryPicker({ mode: 'read' });
      setStatus(t('scanning', { name: dir.name }));
      await openWorkspace(await scanFolder(dir), { handle: dir });
    } catch (err) {
      if (!isAbort(err)) setStatus(errMsg(err), 'error');
    }
    return;
  }
  const files = await pickWithInput(true);
  if (files.length) await openWorkspace(await filesWorkspace(files));
}

/** Fallback for browsers without the File System Access API (no auto-reload). */
function pickWithInput(directory: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    if (directory) input.webkitdirectory = true;
    else input.accept = '.md,.markdown,.mdown,.mkd,text/markdown,.html,.htm,text/html';
    input.addEventListener('change', () => resolve(Array.from(input.files ?? [])));
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}

async function handleDrop(e: DragEvent): Promise<void> {
  const items = Array.from(e.dataTransfer?.items ?? []).filter((i) => i.kind === 'file');
  const files = Array.from(e.dataTransfer?.files ?? []);
  // getAsFileSystemHandle must be called synchronously inside the drop event.
  const handlePromises =
    'getAsFileSystemHandle' in DataTransferItem.prototype
      ? items.map((i) => (i as DataTransferItem & { getAsFileSystemHandle(): Promise<FileSystemHandle | null> }).getAsFileSystemHandle())
      : [];

  const settled: (FileSystemHandle | null | undefined)[] = await Promise.all(handlePromises).catch(() => []);
  const handles = settled.filter((h): h is FileSystemHandle => h != null);
  const dir = handles.find((h): h is FileSystemDirectoryHandle => h.kind === 'directory');
  if (dir) {
    setStatus(t('scanning', { name: dir.name }));
    await openWorkspace(await scanFolder(dir), { handle: dir });
    return;
  }
  const mdHandle = handles.find(
    (h): h is FileSystemFileHandle => h.kind === 'file' && isDocName(h.name),
  );
  if (mdHandle) {
    await openWorkspace(fromFileHandle(mdHandle), { handle: mdHandle });
    return;
  }
  if (files.length) await openWorkspace(await filesWorkspace(files));
}

/** Scans the open folder again (after the scan limit changed), staying on the current document. */
async function rescanFolder(): Promise<void> {
  if (recentHandle?.kind !== 'directory') return; // a single file or dropped files: nothing to scan
  const dir = recentHandle;
  setStatus(t('scanning', { name: dir.name }));
  try {
    await openWorkspace(await scanFolder(dir), { handle: dir, docPath: currentDoc?.path });
  } catch (err) {
    setStatus(errMsg(err), 'error');
  }
}

// ---- reopening after a reload ------------------------------------------------

function recentName(handle: { kind: string; name: string }): string {
  return handle.kind === 'directory' ? `${handle.name}/` : handle.name;
}

async function reopen({ handle, docPath }: Recent): Promise<void> {
  if (ws) return; // the user opened something else meanwhile
  try {
    if (handle.kind === 'directory') {
      setStatus(t('scanning', { name: handle.name }));
      await openWorkspace(await scanFolder(handle), { handle, docPath });
    } else {
      await openWorkspace(fromFileHandle(handle), { handle, docPath });
    }
  } catch (err) {
    setStatus(t('reopenFailed', { name: recentName(handle), error: errMsg(err) }), 'error');
    await removeRecent(handle);
  }
}

/**
 * Reopens the most recent file / folder when the last open could be remembered. Chrome often keeps
 * the read permission across a reload; otherwise asking again needs a click, so the list is offered.
 */
async function restoreRecent(): Promise<void> {
  const { entries, resume } = await loadRecent();
  if (!entries.length || ws) return;
  if (resume) {
    const state = await entries[0].handle.queryPermission({ mode: 'read' }).catch(() => 'denied' as const);
    if (state === 'granted') return reopen(entries[0]);
  }
  renderRecent(entries);
}

async function refreshRecent(): Promise<void> {
  renderRecent((await loadRecent()).entries);
}

function formatWhen(time: number): string {
  if (!time) return '';
  const minutes = Math.round((Date.now() - time) / 60000);
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
  if (minutes < 60) return rtf.format(-Math.max(minutes, 0), 'minute');
  if (minutes < 60 * 24) return rtf.format(-Math.round(minutes / 60), 'hour');
  if (minutes < 60 * 24 * 7) return rtf.format(-Math.round(minutes / (60 * 24)), 'day');
  return new Date(time).toLocaleDateString(lang);
}

/**
 * Clicking is a user gesture, so the read permission can be asked for here. A refused or dismissed
 * prompt keeps the entry (the user may try again); only a failed open (e.g. file gone) removes it.
 */
async function openRecent(entry: RecentEntry): Promise<void> {
  const answer = await entry.handle.requestPermission({ mode: 'read' }).catch(() => 'denied' as const);
  if (answer === 'granted') await reopen(entry);
  else setStatus(t('recentDenied', { name: recentName(entry) }), 'error');
  if (!ws) await refreshRecent();
}

function renderRecent(entries: RecentEntry[]): void {
  const el = $<HTMLElement>('mdb-recent');
  if (ws || entries.length === 0) {
    el.hidden = true;
    return;
  }
  const head = document.createElement('div');
  head.className = 'recent-head';
  const title = document.createElement('h2');
  title.textContent = t('recent');
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'recent-clear';
  clear.textContent = t('recentClear');
  clear.onclick = async () => {
    await clearRecent();
    await refreshRecent();
  };
  head.append(title, clear);

  const list = document.createElement('ul');
  for (const entry of entries) {
    const item = document.createElement('li');
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'recent-open';
    const parts: [string, string][] = [
      ['recent-icon', entry.kind === 'directory' ? '📁' : '📄'],
      ['recent-name', recentName(entry)],
      ['recent-doc', entry.docPath ?? ''],
      ['recent-when', formatWhen(entry.openedAt)],
    ];
    for (const [cls, text] of parts) {
      if (!text) continue;
      const span = document.createElement('span');
      span.className = cls;
      span.textContent = text;
      if (cls === 'recent-icon') span.setAttribute('aria-hidden', 'true');
      open.append(span);
    }
    open.onclick = () => void openRecent(entry);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'recent-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', t('recentRemove', { name: recentName(entry) }));
    remove.title = remove.getAttribute('aria-label') ?? '';
    remove.onclick = async () => {
      await removeRecent(entry.handle);
      await refreshRecent();
    };
    item.append(open, remove);
    list.append(item);
  }
  el.replaceChildren(head, list);
  el.hidden = false;
}

// ---- helpers ---------------------------------------------------------------

function setStatus(text: string, kind: 'info' | 'error' = 'info'): void {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', kind === 'error');
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

// ---- event wiring ------------------------------------------------------------

applyI18n();
initFavicon();
// The develop branch is deployed to /dev/; mark it so it isn't mistaken for production.
if (import.meta.env.VITE_DEPLOY_ENV === 'dev') {
  document.title = `${document.title} (dev)`;
  // Set by the Pages workflow for the dev build only; absent locally.
  const sha: string = import.meta.env.VITE_COMMIT_SHA ?? '';
  const repo: string = import.meta.env.VITE_REPO_URL ?? '';
  const hasSha = /^[0-9a-f]{40}$/.test(sha);
  const badge = document.createElement(hasSha && repo ? 'a' : 'span');
  badge.className = 'env-badge';
  badge.textContent = hasSha ? `DEV · ${sha.slice(0, 7)}` : 'DEV';
  if (badge instanceof HTMLAnchorElement) {
    badge.href = `${repo}/commit/${sha}`;
    badge.target = '_blank';
    badge.rel = 'noopener noreferrer';
    badge.title = sha;
  }
  document.querySelector('.brand')?.after(badge);
}
mountFontSettings(document.querySelector<HTMLElement>('.toolbar')!, {
  onScanLimitChange: () => void rescanFolder(),
  exportTarget: () => {
    // An HTML document is already one file: nothing to export.
    if (!currentDoc || isHtmlName(currentDoc.path)) return null;
    const name = currentDoc.path.slice(currentDoc.path.lastIndexOf('/') + 1);
    return { root: contentEl, name, title: contentEl.querySelector('h1')?.textContent?.trim() || name };
  },
});
mountTocPanel(document.querySelector<HTMLElement>('.toolbar')!, tocEl);
/** A search hit: the document is opened (or kept) at that line with the query's matches highlighted. */
function openHit(path: string, hit: SearchHit, query: string): void {
  const doc = ws?.docs.find((d) => d.path === path);
  if (!doc) return;
  searchTerms = parseQuery(query);
  if (doc === currentDoc) {
    jumpLine = hit.line;
    jumpToLine(contentEl, hit.line, searchTerms);
  } else void showDoc(doc, { keepScroll: false, line: hit.line });
}

const searchPanel = mountSearchPanel(document.querySelector<HTMLElement>('.toolbar')!, {
  corpus: () => corpus,
  current: () => (currentDoc && !isHtmlName(currentDoc.path) ? { path: currentDoc.path, text: lastText } : null),
  truncated: () => !!ws?.truncatedAt,
  onOpen: openHit,
  onClose: () => {
    searchTerms = [];
    jumpLine = null;
    clearSearchHighlight();
  },
});
mountSkipLink(document.querySelector<HTMLElement>('.toolbar')!);
mountQuickSwitcher({
  paths: () => ws?.docs.map((d) => d.path) ?? [],
  current: () => currentDoc?.path ?? null,
  recent: () => (ws ? recentDocs(recentRoot(ws)) : []),
  favorites: () => (ws?.folder !== undefined ? favorites : []),
  onOpen: openPath,
});
const sourceView = mountSourceView(document.querySelector<HTMLElement>('.toolbar')!, contentEl, tocEl, () => toc.update());
// Diagrams carry their theme's colours, so redraw them when the theme changes.
onThemeChange(() => void renderDiagrams(contentEl).then(() => applyMediaSizes(contentEl)));
// A changed library host: the PlantUML diagrams that failed for want of a library can draw now.
onPlantUmlSettingsChange(() => void renderDiagrams(contentEl, { retryFailed: true }).then(() => applyMediaSizes(contentEl)));
watchThemeImages(contentEl);
enableImageZoom(contentEl);
if (location.protocol === 'chrome-extension:') {
  void import('./extension/setup-banner').then((m) => m.mountSetupBanner($('mdb-setup-banner-slot')));
}

$('mdb-open-file').addEventListener('click', pickFile);
$('mdb-open-dir').addEventListener('click', pickDirectory);

void restoreRecent();

/** A relative link in the open document (Markdown, or an HTML document's frame): another document of the folder. */
function openRelative(href: string): void {
  if (!ws || !currentDoc) return;
  const path = resolvePath(currentDoc.path, href);
  const doc = path ? ws.docs.find((d) => d.path === path) : undefined;
  if (doc) {
    void showDoc(doc, { keepScroll: false, anchor: refFragment(href) });
  } else {
    setStatus(t('linkNotFound', { href }), 'error');
  }
}

/** Reads the files an HTML document refers to through the resolver's (blob:) URLs, for inlining. */
function htmlAssetLoader(resolve: AssetResolver | null): AssetLoader | null {
  if (!resolve) return null;
  return async (ref) => {
    const url = await resolve(ref);
    return url ? (await fetch(url)).blob() : null;
  };
}

contentEl.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[href]');
  if (!a) return;
  const href = a.getAttribute('href')!;
  if (href.startsWith('#')) return; // in-page anchor: default behaviour
  if (!isRelativeRef(href)) {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    return;
  }
  e.preventDefault();
  openRelative(href);
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void poll();
});
onReturn(queueRefreshFileList);

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!e.dataTransfer?.types.includes('Files')) return;
  dragDepth++;
  overlay.hidden = false;
});
window.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    overlay.hidden = true;
  }
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  overlay.hidden = true;
  void handleDrop(e);
});
