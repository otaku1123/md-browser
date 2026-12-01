// HTML documents from the opened folder (#224), shown as they were made: their own styles and
// scripts, in an iframe sandboxed without allow-same-origin (public/html-frame.html), so nothing in
// them can reach the viewer, its storage or the folder handles. The frame's opaque origin can't
// load the folder's files, so the relative images, stylesheets and scripts are inlined before the
// document is sent. Links to other documents of the folder come back to the viewer by postMessage.
import { isRelativeRef, resolveSrcset } from './assets';

/** Reads a file the document refers to (a ref relative to the document); null when it isn't there. */
export type AssetLoader = (ref: string) => Promise<Blob | null>;

export const FRAME_PAGE = 'html-frame.html';
/** Scripts and popups (links opened in a new tab) work; no same origin, forms or top navigation. */
export const FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';

const MEDIA_SRC = 'img[src], source[src], video[src], audio[src], track[src], input[type="image" i][src]';
/** Larger files are left as refs (they don't load): a data: URL costs a third more again, on every reload. */
export const MAX_INLINE_BYTES = 20 * 1024 * 1024;
/** Nested @import levels followed in a stylesheet. */
const MAX_IMPORT_DEPTH = 4;

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * The ref of `url`, written in the file at `from` (both relative to the document): "css/a.css" and
 * "../img/b.png" give "img/b.png". The query and fragment are kept (the loader ignores them). A
 * root-relative "/img/b.png" stays as it is: the loader reads it from the opened folder's root.
 */
export function joinRef(from: string, url: string): string {
  if (url.startsWith('/')) return url;
  // The folder of `from`: its own query or fragment ("main.css?v=2026/11") is not part of the path.
  const parts = from.split(/[?#]/)[0].split('/').slice(0, -1);
  for (const seg of url.split('/')) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..' && parts.length && parts[parts.length - 1] !== '..') parts.pop();
    else parts.push(seg);
  }
  return parts.join('/');
}

async function replaceAsync(text: string, re: RegExp, fn: (...m: string[]) => Promise<string>): Promise<string> {
  const jobs: Promise<string>[] = [];
  text.replace(re, (...m) => {
    jobs.push(fn(...(m.slice(0, -2) as string[])));
    return '';
  });
  const done = await Promise.all(jobs);
  let i = 0;
  return text.replace(re, () => done[i++]);
}

/** @import url(…) / url("…") / "…" (a quoted path keeps its spaces), then its media list. */
const CSS_IMPORT =
  /@import\s+(?:url\(\s*(?:(["'])((?:(?!\1)[^\\]|\\.)*)\1|([^"'()\s]*))\s*\)|(["'])((?:(?!\4)[^\\]|\\.)*)\4)([^;]*);/gi;
/** url("…") / url('…') (anything but that quote inside, parentheses too) or an unquoted url(…). */
const CSS_URL = /url\(\s*(?:(["'])((?:(?!\1)[^\\]|\\.)*)\1|([^"'()\s]*))\s*\)/gi;

/** A JS string literal that can sit inside a <script> element. */
const scriptLiteral = (value: string) => JSON.stringify(value).replace(/</g, '\\u003c');

/**
 * Runs first in the document: relative links go to the viewer (it opens the folder's documents),
 * other links open in a new tab, and the scroll position is reported so a re-render (auto-reload)
 * can come back to it. A link the document handles itself (preventDefault, in any of its click
 * handlers, also the window ones that run after this one) is left to it: the navigation of a
 * relative link is always stopped (in the frame it would go to the viewer's server), and the link
 * is handed to the viewer once the click has been dispatched, unless the document cancelled it.
 * `fragment` is the "#…" of the link that opened it.
 */
function helperScript(scrollY: number, fragment: string): string {
  return `(function () {
  var post = function (m) { parent.postMessage(m, '*'); };
  var cancel = Event.prototype.preventDefault;
  var byPage = typeof WeakSet === 'function' ? new WeakSet() : null;
  Event.prototype.preventDefault = function () {
    if (byPage) byPage.add(this);
    return cancel.call(this);
  };
  addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href], area[href]') : null;
    if (!a || e.defaultPrevented || e.button !== 0) return;
    var href = a.getAttribute('href');
    if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return;
    if (/^[a-z][a-z0-9+.-]*:|^\\/\\//i.test(href)) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      return;
    }
    cancel.call(e);
    // The page's own handlers (window ones registered after this) see the click as it was: cancelled
    // only if they cancel it themselves, so a router that checks defaultPrevented still takes it.
    var mine = function () { return !!byPage && byPage.has(e); };
    try {
      Object.defineProperty(e, 'defaultPrevented', { configurable: true, get: mine });
      Object.defineProperty(e, 'returnValue', {
        configurable: true,
        get: function () { return !mine(); },
        set: function (v) { if (!v) e.preventDefault(); },
      });
    } catch (err) {}
    setTimeout(function () {
      if (!mine()) post({ type: 'mdb-open', href: href });
    }, 0);
  });
  var timer;
  addEventListener('scroll', function () {
    clearTimeout(timer);
    timer = setTimeout(function () { post({ type: 'mdb-scroll', y: scrollY }); }, 150);
  }, { passive: true });
  var y = ${Math.max(0, Math.round(scrollY))};
  var f = ${scriptLiteral(fragment)};
  addEventListener('load', function () {
    if (y) return scrollTo(0, y);
    if (!f) return;
    var id = f;
    try { id = decodeURIComponent(f); } catch (e) {}
    var el = document.getElementById(id) || document.getElementById(f) || document.getElementsByName(id)[0];
    if (el) el.scrollIntoView();
  });
})();`;
}

function doctypeOf(doc: Document): string {
  const d = doc.doctype;
  if (!d) return '';
  if (d.publicId) return `<!DOCTYPE ${d.name} PUBLIC "${d.publicId}"${d.systemId ? ` "${d.systemId}"` : ''}>\n`;
  if (d.systemId) return `<!DOCTYPE ${d.name} SYSTEM "${d.systemId}">\n`;
  return `<!DOCTYPE ${d.name}>\n`;
}

/**
 * The document as sent to the frame: the helper script first in <head>, and the relative files it
 * uses inlined as data: URLs (images and media, srcset, scripts, stylesheets with their own url()s
 * and @imports). Refs the loader can't find, or files over MAX_INLINE_BYTES, stay as they are (they
 * fail quietly in the frame).
 */
export async function prepareHtml(
  src: string,
  load: AssetLoader | null,
  opts: { scrollY?: number; fragment?: string } = {},
): Promise<string> {
  const doc = new DOMParser().parseFromString(src, 'text/html');
  const blobs = new Map<string, Promise<Blob | null>>();
  const get = (ref: string | null): Promise<Blob | null> => {
    if (!ref || !load || !isRelativeRef(ref)) return Promise.resolve(null);
    let blob = blobs.get(ref);
    if (!blob) {
      blob = load(ref)
        .then((b) => (b && b.size <= MAX_INLINE_BYTES ? b : null))
        .catch(() => null);
      blobs.set(ref, blob);
    }
    return blob;
  };
  const inline = async (ref: string | null, type?: string): Promise<string | null> => {
    const blob = await get(ref);
    if (!blob) return null;
    // The loader reads the file without the fragment; an SVG's "#view" or "#filter" still selects it.
    const hash = ref!.indexOf('#');
    return (await dataUrl(type ? new Blob([blob], { type }) : blob)) + (hash < 0 ? '' : ref!.slice(hash));
  };

  /** Stylesheet text with its relative url()s and @imports inlined; `from` is the file it is in. */
  const css = async (text: string, from: string, depth = 0): Promise<string> => {
    const imported = await replaceAsync(text, CSS_IMPORT, async (whole, _q, urlQuoted, urlBare, _q2, quoted, media) => {
      const url = urlQuoted || urlBare || quoted;
      if (depth >= MAX_IMPORT_DEPTH || !url || !isRelativeRef(url)) return whole;
      const ref = joinRef(from, url);
      const blob = await get(ref);
      if (!blob) return whole;
      const inner = await css(await blob.text(), ref, depth + 1);
      const rest = media.trim();
      return `@import url("${await dataUrl(new Blob([inner], { type: 'text/css' }))}")${rest ? ` ${rest}` : ''};`;
    });
    return replaceAsync(imported, CSS_URL, async (whole, q, quoted, unquoted) => {
      // Spaces around an unquoted url are not part of it (the pattern leaves them out); inside quotes they are.
      const url = q ? quoted : unquoted;
      if (!url || !isRelativeRef(url)) return whole;
      const data = await inline(joinRef(from, url));
      return data ? `url("${data}")` : whole;
    });
  };
  // Refs written in the document resolve against it (any file name will do), or against its
  // <base href> when that is relative. A base elsewhere (https://…) points them away from the folder.
  const baseHref = doc.querySelector('base[href]')?.getAttribute('href') ?? '';
  const SELF = !baseHref
    ? 'index.html'
    : isRelativeRef(baseHref)
      ? joinRef('index.html', baseHref.endsWith('/') ? `${baseHref}index.html` : baseHref)
      : null;
  /** A remote base as an absolute URL; a protocol-relative "//cdn…" one is taken as https. */
  let remoteBase: string | null = null;
  if (SELF === null) {
    try {
      remoteBase = new URL(baseHref.startsWith('//') ? `https:${baseHref}` : baseHref).href;
    } catch {
      /* an unusable base: refs and links stay as written */
    }
  }
  /** A ref written in the document, as the loader takes it (null: not one of the folder's files). */
  const own = (ref: string | null) => (ref && SELF !== null && isRelativeRef(ref) ? joinRef(SELF, ref) : null);

  await Promise.all([
    ...Array.from(doc.querySelectorAll<HTMLElement>(MEDIA_SRC), async (el) => {
      const data = await inline(own(el.getAttribute('src')));
      if (data) el.setAttribute('src', data);
    }),
    ...Array.from(doc.querySelectorAll<HTMLElement>('img[srcset], source[srcset]'), async (el) => {
      const srcset = await resolveSrcset(el.getAttribute('srcset')!, (ref) => inline(own(ref)));
      if (srcset) el.setAttribute('srcset', srcset);
    }),
    ...Array.from(doc.querySelectorAll<HTMLElement>('video[poster]'), async (el) => {
      const data = await inline(own(el.getAttribute('poster')));
      if (data) el.setAttribute('poster', data);
    }),
    ...Array.from(doc.querySelectorAll<HTMLLinkElement>('link[href]'), async (link) => {
      const rel = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
      const ref = own(link.getAttribute('href'));
      if (rel.includes('stylesheet')) {
        // An alternate or disabled stylesheet is not applied: inlining it as <style> would apply it.
        if (rel.includes('alternate') || link.hasAttribute('disabled')) return;
        const blob = await get(ref);
        if (!blob) return;
        const original = await blob.text();
        const text = await css(original, ref!);
        link.setAttribute('href', await dataUrl(new Blob([text], { type: 'text/css' })));
        // Its integrity hash is the original file's: rewritten url()s would fail it and drop the sheet.
        if (text !== original) link.removeAttribute('integrity');
      } else if (rel.includes('icon')) {
        const data = await inline(ref);
        if (data) link.setAttribute('href', data);
      }
    }),
    // A data: src keeps the script's own loading (defer, async, type="module").
    ...Array.from(doc.querySelectorAll<HTMLScriptElement>('script[src]'), async (script) => {
      const data = await inline(own(script.getAttribute('src')), 'text/javascript');
      if (data) script.setAttribute('src', data);
    }),
    ...Array.from(doc.querySelectorAll('style'), async (style) => {
      if (style.textContent && SELF !== null) style.textContent = await css(style.textContent, SELF);
    }),
    ...Array.from(doc.querySelectorAll<HTMLElement>('[style*="url(" i]'), async (el) => {
      if (SELF !== null) el.setAttribute('style', await css(el.getAttribute('style')!, SELF));
    }),
  ]);

  // Links follow the same base: the helper hands their href to the viewer as written, which
  // resolves it against the document; a remote base makes them external links ("#…" ones too: in
  // a tab they would leave the document for the base's page).
  if (baseHref) {
    for (const a of doc.querySelectorAll<HTMLAnchorElement | HTMLAreaElement>('a[href], area[href]')) {
      const href = a.getAttribute('href')!;
      if (SELF !== null) {
        if (isRelativeRef(href)) a.setAttribute('href', joinRef(SELF, href));
      } else if (remoteBase && href && !/^[a-z][a-z0-9+.-]*:/i.test(href)) {
        try {
          a.setAttribute('href', new URL(href, remoteBase).href);
        } catch {
          /* not a URL even there: leave the link as written */
        }
      }
    }
    // In the frame the document's URL is the frame page's, so a kept base would resolve against the
    // viewer's server. A relative one has done its work above: without it "#top" stays in the
    // document. A remote one is kept, absolute, for the refs left to it.
    for (const base of doc.querySelectorAll('base[href]')) {
      if (SELF !== null) base.removeAttribute('href');
      else if (remoteBase) base.setAttribute('href', remoteBase);
    }
  }

  const helper = doc.createElement('script');
  helper.textContent = helperScript(opts.scrollY ?? 0, opts.fragment ?? '');
  doc.head.prepend(helper);
  // The doctype as written: without one the document renders in quirks mode, as in a browser tab.
  return doctypeOf(doc) + doc.documentElement.outerHTML;
}

export interface HtmlFrame {
  el: HTMLIFrameElement;
  /** Stops listening to the frame (call before it is replaced). */
  dispose(): void;
}

/**
 * The iframe for one document. `html` is sent once the frame page says it is ready. Messages are
 * taken only from this frame's window; `onOpen` gets the href of a relative link, `onScroll` the
 * document's scroll position.
 */
export function createHtmlFrame(
  html: string,
  title: string,
  handlers: { onOpen(href: string): void; onScroll(y: number): void },
): HtmlFrame {
  const el = document.createElement('iframe');
  el.className = 'html-frame';
  el.title = title;
  el.setAttribute('sandbox', FRAME_SANDBOX);
  el.src = new URL(FRAME_PAGE, document.baseURI).href;
  const onMessage = (e: MessageEvent) => {
    if (e.source !== el.contentWindow || !e.data || typeof e.data !== 'object') return;
    const data = e.data as { type?: unknown; href?: unknown; y?: unknown };
    if (data.type === 'mdb-frame-ready') el.contentWindow?.postMessage({ type: 'mdb-html', html }, '*');
    else if (data.type === 'mdb-open' && typeof data.href === 'string') handlers.onOpen(data.href);
    else if (data.type === 'mdb-scroll' && typeof data.y === 'number' && Number.isFinite(data.y)) handlers.onScroll(data.y);
  };
  window.addEventListener('message', onMessage);
  return { el, dispose: () => window.removeEventListener('message', onMessage) };
}
