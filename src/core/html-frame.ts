// HTML documents from the opened folder (#224), shown as they were made: their own styles and
// scripts, in an iframe sandboxed without allow-same-origin (public/html-frame.html), so nothing in
// them can reach the viewer, its storage or the folder handles. The frame's opaque origin can't
// load the folder's files, so the relative images, stylesheets and scripts are inlined before the
// document is sent. Links to other documents of the folder come back to the viewer by postMessage.
import { isRelativeRef } from './assets';

/** Reads a file the document refers to (a ref relative to the document); null when it isn't there. */
export type AssetLoader = (ref: string) => Promise<Blob | null>;

export const FRAME_PAGE = 'html-frame.html';
/** Scripts and popups (links opened in a new tab) work; no same origin, forms or top navigation. */
export const FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';

const MEDIA_SRC = 'img[src], source[src], video[src], audio[src], input[type="image" i][src]';

function dataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * Runs first in the document: relative links go to the viewer (it opens the folder's documents),
 * other links open in a new tab, and the scroll position is reported so a re-render (auto-reload)
 * can come back to it. A link the document handles itself (preventDefault) is left to it.
 */
function helperScript(scrollY: number): string {
  return `(function () {
  var post = function (m) { parent.postMessage(m, '*'); };
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || e.defaultPrevented || e.button !== 0) return;
    var href = a.getAttribute('href');
    if (!href || href.charAt(0) === '#' || /^javascript:/i.test(href)) return;
    if (/^[a-z][a-z0-9+.-]*:|^\\/\\//i.test(href)) {
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      return;
    }
    e.preventDefault();
    post({ type: 'mdb-open', href: href });
  });
  var timer;
  addEventListener('scroll', function () {
    clearTimeout(timer);
    timer = setTimeout(function () { post({ type: 'mdb-scroll', y: scrollY }); }, 150);
  }, { passive: true });
  var y = ${Math.max(0, Math.round(scrollY))};
  if (y) addEventListener('load', function () { scrollTo(0, y); });
})();`;
}

/**
 * The document as sent to the frame: the helper script first in <head>, and the relative images,
 * stylesheets and scripts inlined (data: URLs, <style>, inline <script>). Refs the loader can't find
 * stay as they are (they fail quietly in the frame).
 */
export async function prepareHtml(src: string, load: AssetLoader | null, opts: { scrollY?: number } = {}): Promise<string> {
  const doc = new DOMParser().parseFromString(src, 'text/html');
  const get = async (ref: string | null) => (ref && load && isRelativeRef(ref) ? load(ref).catch(() => null) : null);

  await Promise.all([
    ...Array.from(doc.querySelectorAll<HTMLElement>(MEDIA_SRC), async (el) => {
      const blob = await get(el.getAttribute('src'));
      if (blob) el.setAttribute('src', await dataUrl(blob));
    }),
    ...Array.from(doc.querySelectorAll<HTMLElement>('video[poster]'), async (el) => {
      const blob = await get(el.getAttribute('poster'));
      if (blob) el.setAttribute('poster', await dataUrl(blob));
    }),
    ...Array.from(doc.querySelectorAll<HTMLLinkElement>('link[href]'), async (link) => {
      const rel = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
      const blob = await get(link.getAttribute('href'));
      if (!blob) return;
      if (rel.includes('stylesheet')) {
        const style = doc.createElement('style');
        const media = link.getAttribute('media');
        if (media) style.setAttribute('media', media);
        // Raw text: "</style" inside it would end the element when the document is parsed again.
        style.textContent = (await blob.text()).replace(/<\/style/gi, '<\\/style');
        link.replaceWith(style);
      } else if (rel.includes('icon')) {
        link.setAttribute('href', await dataUrl(blob));
      }
    }),
    ...Array.from(doc.querySelectorAll<HTMLScriptElement>('script[src]'), async (script) => {
      const blob = await get(script.getAttribute('src'));
      if (!blob) return;
      script.removeAttribute('src');
      script.textContent = (await blob.text()).replace(/<\/script/gi, '<\\/script');
    }),
  ]);

  const helper = doc.createElement('script');
  helper.textContent = helperScript(opts.scrollY ?? 0);
  doc.head.prepend(helper);
  // Keeps standards mode: without a doctype the document would render in quirks mode.
  const doctype = doc.doctype ? `<!DOCTYPE ${doc.doctype.name}>\n` : '';
  return doctype + doc.documentElement.outerHTML;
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
