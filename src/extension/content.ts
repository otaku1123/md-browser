// Renders a file:// Markdown document in place. Loaded by content-loader.js.
import css from '../style.css?inline';
import { renderMarkdown } from '../core/render';
import { loadHighlightLanguages } from '../core/highlight';
import { printToc } from '../core/print-settings';
import { renderDiagrams } from '../core/diagrams';
import { renderMath } from '../core/math';
import { onThemeChange } from '../core/theme';
import { applyThemeImages, watchThemeImages } from '../core/theme-images';
import { addCopyButtons } from '../core/code-copy';
import { addHeadingLinks } from '../core/heading-link';
import { enableImageZoom, prepareImageZoom } from '../core/image-zoom';
import { applyMediaSizes, loadMediaDoc, prepareMediaSizes, showMediaSizes } from '../core/media-sizes';
import { mountSkipLink } from '../core/skip-link';
import { onReturn } from '../core/on-return';
import { createToc } from '../core/toc';
import { mountTocPanel } from '../core/toc-panel';
import { mountSourceView } from '../core/source-view';
import { mountFontSettings } from '../core/font-settings';
import { applyFolderCss, folderCssStore, folderCssUrls } from '../core/folder-css';
import { mountEditorLink } from '../core/editor-link';
import { createFilesToggle, mountFilesSidebar } from '../core/files-sidebar';
import { createBreadcrumb, type Breadcrumb } from '../core/breadcrumb';
import { createFileTree } from '../file-tree';
import { mountQuickSwitcher } from '../core/quick-switcher';
import { mountSearchPanel, type SearchPanel } from '../core/search-panel';
import { createSearchCorpus, type SearchCorpus } from '../core/search-corpus';
import { parseQuery, type SearchHit } from '../core/search';
import { clearSearchHighlight, highlightSearch, jumpHash, jumpToLine, parseJumpHash } from '../core/search-jump';
import { fileCorpusSource } from './file-corpus';
import { noteRecentDoc, recentDocs } from '../core/recent-docs';
import { loadFavorites, saveFavorites, toggleFavorite } from '../core/favorites-store';
import { faviconError, faviconUpdated, initFavicon } from '../core/favicon';
import { lang, t } from '../i18n';
import { sha256Hex } from './read-self';
import { type AssetKind, assetKind, isAssetPath } from './read-asset';
import { onPlantUmlSettingsChange, setPlantUmlFileReader } from '../core/plantuml';
import { folderOf, relativePath } from './dir-listing';
import {
  MSG_LIST_SIBLINGS,
  MSG_READ_ASSET,
  MSG_READ_SELF,
  MSG_SET_HIDDEN_DIR,
  type ListSiblingsResponse,
  type ReadAssetMessage,
  type ReadAssetResponse,
  type ReadSelfMessage,
  type ReadSelfResponse,
  type SetHiddenDirMessage,
  type SetHiddenDirResponse,
} from './messages';

const POLL_MS = 1000;
/** Background tabs still poll, less often, so the tab icon can flag changes. */
const HIDDEN_POLL_EVERY = 5;
/** Consecutive failed polls before reporting: editors and sync tools briefly replace files. */
const FAIL_LIMIT = 3;

/** Chrome shows text files as <body><pre>…</pre></body>; anything else is not ours to touch. */
function readPlainTextSource(): string | null {
  if (!/^text\/(plain|markdown|x-markdown)$/.test(document.contentType)) return null;
  const pre = document.body?.querySelector(':scope > pre');
  return pre ? (pre.textContent ?? '') : null;
}

/** Reads the current file again via the service worker (the page itself is blocked by CORS). */
async function fetchSource(known?: string): Promise<{ text: string; hash: string } | 'unchanged'> {
  const msg: ReadSelfMessage = { type: MSG_READ_SELF, known };
  const res: ReadSelfResponse | undefined = await chrome.runtime.sendMessage(msg);
  if (!res) throw new Error('no response from background');
  if (!res.ok) throw new Error(res.error);
  return res.unchanged ? 'unchanged' : { text: res.text, hash: res.hash };
}

function fileName(): string {
  return decodeURIComponent(location.pathname.split('/').pop() ?? 'document.md');
}

/** The tab's root folder URL: this file's folder until the listing says otherwise (showSiblings). */
let rootHref = folderOf(location.href);

/**
 * Reads a file this document refers to, through the service worker: only below the tab's root,
 * by the root-relative path the background checks, and only of the kind asked for. An image
 * comes back as a data: URL, a text file as text, each with the hash of the file; passing that
 * hash as `known` next time lets an unchanged file skip the transfer. Rejects with the reason.
 */
async function requestBelowRoot(url: string, kind: AssetKind, known?: string): Promise<{ data: string; hash: string } | 'unchanged'> {
  if (!url.startsWith(rootHref)) throw new Error(t('localReadOutside'));
  const path = relativePath(rootHref, url);
  if (!isAssetPath(path) || assetKind(path) !== kind) throw new Error(t('localReadKind'));
  const msg: ReadAssetMessage = { type: MSG_READ_ASSET, path, known };
  const res: ReadAssetResponse | undefined = await chrome.runtime.sendMessage(msg);
  if (!res) throw new Error('no response from background');
  if (!res.ok) throw new Error(res.error);
  return res.unchanged ? 'unchanged' : { data: res.data, hash: res.hash };
}

/** The file's content, read once (no hash to compare against). */
async function readBelowRoot(url: string, kind: AssetKind): Promise<string> {
  const res = await requestBelowRoot(url, kind);
  if (res === 'unchanged') throw new Error('unchanged'); // cannot happen without `known`
  return res.data;
}

/** The HTML export embeds the images it can get this way; for the others the URL stays. */
const readLocalAsset = (url: string) => readBelowRoot(url, 'image').catch(() => null);

/**
 * The folder's .md-browser.css (folder-css.ts), when the reader switched it on: looked for in
 * this file's folder, then at the tab's root; the nearest one is applied, none removes the
 * stylesheet. The last one read is kept so that looking again (the setting toggled, the folder
 * listed again) sends its hash and skips the transfer while the file is unchanged.
 */
let folderCss: { url: string; hash: string; css: string } | null = null;
let folderCssSeq = 0;
async function updateFolderCss(enabled: boolean): Promise<void> {
  const mine = ++folderCssSeq;
  let css: string | null = null;
  if (enabled) {
    for (const url of folderCssUrls(folderOf(location.href), rootHref)) {
      try {
        const res = await requestBelowRoot(url, 'text', folderCss?.url === url ? folderCss.hash : undefined);
        if (res !== 'unchanged') folderCss = { url, hash: res.hash, css: res.data };
        css = folderCss?.css ?? null;
        break;
      } catch {
        // Not there (or unreadable): try the next place.
      }
    }
  }
  if (mine !== folderCssSeq) return; // a later evaluation decides
  applyFolderCss(css);
}

/** Full-text search over the tab's root, once its files are listed (showSiblings). */
let searchCorpus: SearchCorpus | null = null;
let searchTruncated = false;
/** This document's root-relative path, as the listing names it. */
let currentPath: string | null = null;
let openHit: (path: string, hit: SearchHit, query: string) => void = () => {};
/** A breadcrumb folder was clicked: show it in the sidebar (set once the files are listed). */
let revealDir: (dir: string) => void = () => {};
/** A search hit this page was opened for (search-jump.ts); read before the hash is removed. */
const pendingJump = parseJumpHash(location.hash);
/** The search terms highlighted on the page, and the line jumped to (kept across re-renders). */
let searchTerms: string[] = pendingJump ? parseQuery(pendingJump.query) : [];
let jumpLine: number | null = pendingJump?.line ?? null;

async function listSiblings(): Promise<ListSiblingsResponse | undefined> {
  try {
    return await chrome.runtime.sendMessage({ type: MSG_LIST_SIBLINGS });
  } catch {
    return undefined; // no listing (e.g. file access off): the page works without the sidebar
  }
}

/**
 * Lists the Markdown files in this file's folder and below, then offers them in the sidebar.
 * Lists again when the user comes back to the tab, so added or removed files show up (#109).
 */
async function showSiblings(
  filesEl: HTMLElement,
  filesToggle: HTMLButtonElement,
  search: SearchPanel,
  contentEl: HTMLElement,
  breadcrumb: Breadcrumb,
): Promise<void> {
  const res = await listSiblings();
  if (!res?.ok) return;
  // The root may be a parent of this file's folder (opened from the sidebar): one "../" per level.
  const rootUrl = new URL('../'.repeat(res.current.split('/').length - 1) || './', location.href);
  rootHref = rootUrl.href;
  const rootName = decodeURIComponent(rootUrl.pathname.split('/').filter(Boolean).pop() ?? '') || null;
  // Starred documents, remembered for the tab's root like the hidden folders (but read here: the
  // listing doesn't depend on them, so the background is not involved).
  let favorites = await loadFavorites(rootUrl.href);

  let busy = Promise.resolve();
  /** The background saves the change for the tab's root, then the folder is listed again. */
  const setHidden = (path: string, hidden: boolean) => {
    busy = busy.then(async () => {
      const msg: SetHiddenDirMessage = { type: MSG_SET_HIDDEN_DIR, path, hidden };
      const done: SetHiddenDirResponse | undefined = await chrome.runtime.sendMessage(msg).catch(() => undefined);
      if (!done?.ok) return;
      const next = await listSiblings();
      if (next?.ok) show(next);
    });
  };

  // Paths are relative to the root; encode each segment so names like "a#b.md" survive.
  const openPath = (path: string) => {
    location.href = new URL(path.split('/').map(encodeURIComponent).join('/'), rootUrl).href;
  };
  const tree = createFileTree(filesEl, openPath, {
    onHide: (dir) => setHidden(dir, true),
    onUnhide: (dir) => setHidden(dir, false),
    onToggleFavorite: (path) => {
      favorites = toggleFavorite(favorites, path);
      show(listed);
      void saveFavorites(rootUrl.href, favorites);
    },
  });
  const sidebar = mountFilesSidebar(filesToggle, filesEl);

  type Listing = Extract<ListSiblingsResponse, { ok: true }>;
  const key = (list: Listing) => JSON.stringify([list.paths, list.hidden, list.truncated]);
  let shown = '';
  /** The latest listing, for the quick switcher. */
  let listed: Listing = res;

  function show(list: Listing): void {
    listed = list;
    shown = key(list);
    searchTruncated = list.truncated;
    currentPath = list.current;
    tree.render(list.paths, list.hidden, favorites);
    if (list.truncated) {
      const note = document.createElement('p');
      note.className = 'files-note';
      note.textContent = t('filesTruncated');
      filesEl.append(note);
    }
    tree.setActive(list.current); // not listed (e.g. below the depth limit or hidden): nothing is marked
    // Hidden folders keep the sidebar, so they can always be shown again.
    const available = list.paths.length >= 2 || list.hidden.length > 0;
    sidebar.setAvailable(available);
    breadcrumb.set(rootName, list.current, available);
  }
  revealDir = (dir) => {
    sidebar.open();
    tree.reveal(dir);
  };

  show(res);
  noteRecentDoc(rootUrl.href, res.current);
  // A hit in this file: jump now. In another: that page jumps, and reopens the search, from its hash.
  openHit = (path, hit, query) => {
    if (path === listed.current) {
      searchTerms = parseQuery(query);
      jumpLine = hit.line;
      jumpToLine(contentEl, hit.line, searchTerms);
    } else location.href = new URL(path.split('/').map(encodeURIComponent).join('/'), rootUrl).href + jumpHash(hit.line, query);
  };
  searchCorpus = createSearchCorpus(fileCorpusSource(() => listed.paths));
  search.setAvailable(true);
  if (pendingJump) {
    search.setQuery(pendingJump.query);
    search.open(false); // the reader's place is the hit, not the field
  }
  mountQuickSwitcher({
    paths: () => listed.paths,
    current: () => listed.current,
    recent: () => recentDocs(rootUrl.href),
    favorites: () => favorites,
    onOpen: openPath,
  });
  onReturn(() => {
    busy = busy.then(async () => {
      const next = await listSiblings();
      if (next?.ok && key(next) !== shown) show(next);
    });
  });
}

function buildShell(): {
  content: HTMLElement;
  tocEl: HTMLElement;
  filesEl: HTMLElement;
  filesToggle: HTMLButtonElement;
  status: HTMLElement;
  breadcrumb: Breadcrumb;
} {
  const style = document.createElement('style');
  style.textContent = css;
  const viewport = document.createElement('meta');
  viewport.name = 'viewport';
  viewport.content = 'width=device-width, initial-scale=1.0';
  document.head.append(viewport, style);
  document.documentElement.lang = lang;

  const header = document.createElement('header');
  header.className = 'toolbar';
  // Same structure as index.html, so the viewer's sidebar styles apply; hidden until files are listed.
  const filesEl = document.createElement('nav');
  filesEl.className = 'files';
  filesEl.id = 'mdb-files';
  filesEl.setAttribute('aria-label', t('files'));
  filesEl.hidden = true;
  const filesToggle = createFilesToggle(filesEl);
  // The file name alone until the folder is listed; then its path from the root (showSiblings).
  const breadcrumb = createBreadcrumb((dir) => revealDir(dir));
  breadcrumb.set(null, fileName(), false);
  const status = document.createElement('span');
  status.className = 'status';
  status.setAttribute('role', 'status');
  header.append(filesToggle, breadcrumb.el, status);
  mountFontSettings(header, {
    // `content` is created just below; the export runs on a click, long after.
    exportTarget: () => ({ root: content, name: fileName(), title: document.title, readLocal: readLocalAsset }),
    editor: true,
    folderCss: true,
  });

  const layout = document.createElement('div');
  layout.className = 'layout';
  const tocEl = document.createElement('nav');
  tocEl.className = 'toc';
  tocEl.setAttribute('aria-label', t('toc'));
  const content = document.createElement('main');
  content.className = 'content markdown-body';
  layout.append(filesEl, tocEl, content);

  document.body.replaceChildren(header, layout);
  mountTocPanel(header, tocEl);
  mountSkipLink(header);
  document.body.removeAttribute('style');
  return { content, tocEl, filesEl, filesToggle, status, breadcrumb };
}

async function main(): Promise<void> {
  const initial = readPlainTextSource();
  if (initial === null) return;
  // The jump is ours, not an anchor: taken out of the URL so a reload or a copied link stays plain.
  if (pendingJump) history.replaceState(null, '', location.pathname + location.search);

  const { content, tocEl, filesEl, filesToggle, status, breadcrumb } = buildShell();
  initFavicon();
  // PlantUML's "!include file.puml": the files below the tab's root, through the service worker.
  setPlantUmlFileReader((url) => readBelowRoot(url, 'text'));
  const toc = createToc(tocEl);
  toc.setDoc(location.pathname); // one document per file:// page
  const sourceView = mountSourceView(document.querySelector<HTMLElement>('.toolbar')!, content, tocEl, () => toc.update());
  mountEditorLink(document.querySelector<HTMLElement>('.toolbar')!, content);
  let current = initial;
  let seq = 0;

  /** The status text of a render that failed, until one succeeds (null: the last one worked). */
  let renderError: string | null = null;

  async function render(src: string, keepScroll: boolean): Promise<void> {
    const mine = ++seq;
    let staging: HTMLTemplateElement;
    let items: ReturnType<typeof renderMarkdown>['toc'];
    let mediaDoc: Awaited<ReturnType<typeof loadMediaDoc>>;
    try {
      await loadHighlightLanguages(src);
      const out = renderMarkdown(src);
      items = out.toc;
      // <template> content is inert: nothing loads until it is attached.
      staging = document.createElement('template');
      staging.innerHTML = out.html;
      staging.content.prepend(printToc(items));
      prepareMediaSizes(staging.content);
      // Per-item sizes are remembered by the file's URL (without the heading in the hash).
      const media = loadMediaDoc(location.href.split('#')[0]);
      // Relative images/links resolve natively against the file:// URL.
      applyThemeImages(staging.content);
      await renderDiagrams(staging.content);
      await renderMath(staging.content);
      addCopyButtons(staging.content);
      prepareImageZoom(staging.content);
      addHeadingLinks(staging.content, true);
      mediaDoc = await media;
    } catch (err) {
      // E.g. a lazy chunk (KaTeX, a highlight language) that failed to load: the page keeps what it
      // showed, and the next change to the file tries again (the loaders don't keep a failed load).
      if (mine === seq) {
        renderError = t('renderFailed', { path: fileName(), error: err instanceof Error ? err.message : String(err) });
        status.textContent = renderError;
        status.classList.add('error');
        faviconError(true);
      }
      return;
    }
    if (mine !== seq) return;
    renderError = null;
    const y = window.scrollY;
    content.replaceChildren(staging.content);
    // The theme may have changed while these were drawn off screen, where onThemeChange could not reach them: draw again
    // whatever is not in the shown theme (a no-op otherwise).
    void renderDiagrams(content).then(() => applyMediaSizes(content));
    // Likewise the theme-specific images (#gh-…-mode-only, <picture>), which only the shown theme's version should show.
    applyThemeImages(content);
    showMediaSizes(content, mediaDoc);
    sourceView.setSource(src);
    toc.render(items);
    if (keepScroll) window.scrollTo(0, y);
    else if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
    // The first render after a search hit scrolls to it; later ones (auto-reload) only renew the highlights.
    if (!keepScroll && jumpLine !== null) jumpToLine(content, jumpLine, searchTerms);
    else highlightSearch(content, searchTerms, jumpLine ?? undefined);
    toc.update();
    const h1 = items.find((i) => i.level === 1)?.text;
    // File name first: narrow tabs only show the start of the title.
    document.title = h1 ? `${fileName()} - ${h1}` : fileName();
  }

  await render(current, false);
  // Diagrams carry their theme's colours, so redraw them when the theme changes.
  onThemeChange(() => void renderDiagrams(content).then(() => applyMediaSizes(content)));
  // A changed library host: the PlantUML diagrams that failed for want of a library can draw now.
  onPlantUmlSettingsChange(() => void renderDiagrams(content, { retryFailed: true }).then(() => applyMediaSizes(content)));
  watchThemeImages(content);
  enableImageZoom(content);
  const search = mountSearchPanel(document.querySelector<HTMLElement>('.toolbar')!, {
    corpus: () => searchCorpus,
    current: () => (currentPath !== null ? { path: currentPath, text: current } : null),
    truncated: () => searchTruncated,
    onOpen: (path, hit, query) => openHit(path, hit, query),
    onClose: () => {
      searchTerms = [];
      jumpLine = null;
      clearSearchHighlight();
    },
  });
  // The folder's CSS waits for the listing: it names the root, the second place to look.
  const folderCssSettings = folderCssStore();
  folderCssSettings.onChange((s) => void updateFolderCss(s.enabled));
  void showSiblings(filesEl, filesToggle, search, content, breadcrumb)
    .then(() => folderCssSettings.load())
    .then((s) => updateFolderCss(s.enabled));

  // Probe once; if the browser refuses, show why instead of silently not reloading.
  // Its hash is what the polls compare against (kept here, as the service worker keeps no state).
  // Sending the hash of the text shown now lets an unchanged file skip the transfer even then, which
  // matters above Chrome's 64MiB message limit (it matches when the file is UTF-8 without a BOM).
  let hash: string;
  try {
    const shown = await sha256Hex(new TextEncoder().encode(current)).catch(() => undefined);
    const probe = await fetchSource(shown);
    if (probe === 'unchanged') hash = shown!;
    else {
      hash = probe.hash;
      if (probe.text !== current) {
        current = probe.text;
        await render(current, true);
      }
    }
  } catch (err) {
    status.textContent = t('autoReloadOff', { error: err instanceof Error ? err.message : String(err) });
    status.classList.add('error');
    faviconError(true);
    return;
  }
  if (renderError === null) status.textContent = t('autoReloadOn');
  // The search reads this file through the service worker too; the version it has skips that.
  const noteShown = () => currentPath !== null && searchCorpus?.put(currentPath, current, hash);
  noteShown();

  let busy = false;
  let hiddenTicks = 0;
  let failures = 0;
  window.setInterval(async () => {
    if (busy) return;
    if (document.hidden && ++hiddenTicks % HIDDEN_POLL_EVERY !== 0) return;
    busy = true;
    try {
      const next = await fetchSource(hash);
      if (next !== 'unchanged') {
        current = next.text;
        hash = next.hash;
        noteShown();
        await render(next.text, true);
        if (renderError === null) {
          status.textContent = `${t('autoReloadOn')} · ${t('updatedAt', { time: new Date().toLocaleTimeString() })}`;
          status.classList.remove('error');
          faviconUpdated();
        }
      } else if (failures >= FAIL_LIMIT) {
        // Readable again: back to the normal status, or to the render error still standing.
        status.textContent = renderError ?? t('autoReloadOn');
        status.classList.toggle('error', renderError !== null);
      }
      failures = 0;
      if (renderError === null) faviconError(false);
    } catch {
      if (++failures < FAIL_LIMIT) return;
      status.textContent = t('fileUnreadable');
      status.classList.add('error');
      faviconError(true);
    } finally {
      busy = false;
    }
  }, POLL_MS);
}

void main();
