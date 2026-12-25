import { t } from '../i18n';
import { renderPlantUml } from './plantuml';
import { currentTheme, type Theme } from './theme';

type MermaidApi = typeof import('mermaid').default;

let mermaidPromise: Promise<MermaidApi> | null = null;
let renderSeq = 0;
// Per-diagram directives, so a theme change doesn't touch the global config shared by concurrent renders.
const THEME_DIRECTIVE: Record<Theme, string> = {
  light: '%%{init: {"theme": "default"}}%%\n',
  dark: '%%{init: {"theme": "dark"}}%%\n',
};
// HTML labels (<foreignObject>) taint a canvas, so PNG export draws a copy with SVG text labels.
const NO_HTML_LABELS = '%%{init: {"htmlLabels": false, "flowchart": {"htmlLabels": false}}}%%\n';
const FRONT_MATTER = /^\s*---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;

/** Adds the theme directive; Mermaid wants front matter (`---` … `---`) first, so it goes after that. */
export function withTheme(source: string, theme: Theme, extra = ''): string {
  const fm = FRONT_MATTER.exec(source)?.[0] ?? '';
  return fm + THEME_DIRECTIVE[theme] + extra + source.slice(fm.length);
}

/** Source and theme of every diagram drawn so far, so a theme change can redraw it. */
const drawn = new WeakMap<HTMLElement, { source: string; theme: Theme }>();

/**
 * Finished markup by kind + theme + source. Every save renders the document into a fresh DOM, so
 * `drawn` never hits there; this lets unchanged diagrams skip Mermaid / PlantUML entirely.
 * Bounded (oldest dropped first, Map keeps insertion order) so editing a diagram for a long session
 * doesn't keep every intermediate version alive.
 */
const markupCache = new Map<string, string>();
const MARKUP_CACHE_LIMIT = 200;

function cacheMarkup(key: string, markup: string): void {
  markupCache.delete(key);
  markupCache.set(key, markup);
  while (markupCache.size > MARKUP_CACHE_LIMIT) markupCache.delete(markupCache.keys().next().value!);
}

// mermaid is ~1MB, so load it only when a document actually contains a diagram.
function loadMermaid(): Promise<MermaidApi> {
  mermaidPromise ??= import('mermaid').then(
    ({ default: mermaid }) => {
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
      return mermaid;
    },
    (err: unknown) => {
      // Not kept: the next diagram tries again (e.g. after a network blip).
      mermaidPromise = null;
      throw err;
    },
  );
  return mermaidPromise;
}

const isPlantUml = (node: HTMLElement) => node.classList.contains('diagram-plantuml');

/** How much of a sequence diagram's own box / rect colour shows through in the dark theme. */
export const DARK_BOX_OPACITY = 0.25;

/**
 * Sequence diagrams keep `box` / `rect` colours from the source in every theme, but the dark theme
 * draws messages and labels in light grey: on the usual pastel colours that is unreadable (~1.3:1).
 * Showing a quarter of the colour over the dark page keeps the hue and gives at least ~5.7:1.
 */
export function dimSequenceBoxes(svg: SVGSVGElement): void {
  if (svg.getAttribute('aria-roledescription') !== 'sequence') return;
  for (const rect of svg.querySelectorAll('rect.rect')) rect.setAttribute('fill-opacity', String(DARK_BOX_OPACITY));
}

/**
 * Mermaid 13 draws its svg as role="img", named only when the source has an accTitle. Unnamed
 * ones get a generic name, so the diagram (and the zoom view's copy of it) isn't an unnamed image.
 */
export function nameMermaidSvgs(node: HTMLElement): void {
  for (const svg of node.querySelectorAll('svg[role="img"]')) {
    if (!svg.hasAttribute('aria-label') && !svg.hasAttribute('aria-labelledby')) svg.setAttribute('aria-label', t('mermaidDiagram'));
  }
}

/** SVG markup for one diagram in the given theme. */
async function draw(node: HTMLElement, source: string, theme: Theme, id: string): Promise<string> {
  if (isPlantUml(node)) return renderPlantUml(source, theme === 'dark');
  const mermaid = await loadMermaid();
  return (await mermaid.render(id, withTheme(source, theme))).svg;
}

/**
 * Draws the Mermaid and PlantUML diagrams in root in the theme shown now. Diagrams already drawn
 * in that theme are skipped, so calling it again after a theme change redraws only what changed.
 * Markup from earlier calls is reused for the same source and theme, so re-rendering a saved file
 * only draws the diagrams that were edited.
 */
export async function renderDiagrams(root: ParentNode, opts: { retryFailed?: boolean } = {}): Promise<void> {
  // Drawn for this theme already: left alone, unless it failed and the caller knows something
  // changed (a library host was named) that may let it draw now.
  const nodes = Array.from(root.querySelectorAll<HTMLElement>('.diagram-mermaid, .diagram-plantuml')).filter(
    (node) => drawn.get(node)?.theme !== currentTheme() || (opts.retryFailed === true && node.classList.contains('diagram-error')),
  );
  // Mermaid SVGs carry their id in their own <style> (`#mermaid-12 …`) and marker refs, so two
  // copies of one cached entry in a document would clash: a repeat of a key in this call draws fresh.
  const used = new Set<string>();
  for (const node of nodes) {
    const source = drawn.get(node)?.source ?? node.querySelector('.diagram-source')?.textContent ?? '';
    const theme = currentTheme();
    drawn.set(node, { source, theme });
    const key = `${isPlantUml(node) ? 'plantuml' : 'mermaid'}\0${theme}\0${source}`;
    const cached = used.has(key) ? undefined : markupCache.get(key);
    used.add(key);
    const id = `mermaid-${++renderSeq}`;
    try {
      if (cached !== undefined) {
        node.innerHTML = cached;
        cacheMarkup(key, cached); // mark as recently used
      } else {
        const svg = await draw(node, source, theme, id);
        if (theme === 'dark') {
          // Paper is white: keep a light-theme copy that only the print stylesheet shows.
          const light = await draw(node, source, 'light', `${id}-print`);
          node.innerHTML = `<div class="diagram-screen">${svg}</div><div class="diagram-print">${light}</div>`;
          // On the element, so the zoom view and SVG / PNG export (copies of it) keep it too.
          const screen = node.querySelector<SVGSVGElement>('.diagram-screen svg');
          if (screen) dimSequenceBoxes(screen);
        } else {
          node.innerHTML = svg;
        }
        if (!isPlantUml(node)) nameMermaidSvgs(node);
        // Failures throw before this, so they aren't cached and are retried next time.
        cacheMarkup(key, node.innerHTML);
      }
      node.classList.remove('diagram-error');
      // Click or Enter opens it large (image-zoom.ts).
      node.tabIndex = 0;
      node.setAttribute('role', 'button');
      node.setAttribute('aria-label', t('diagramZoom'));
    } catch (err) {
      // mermaid leaves a stray error element in <body> on failure.
      for (const stray of [id, `${id}-print`]) {
        document.getElementById(stray)?.remove();
        document.getElementById(`d${stray}`)?.remove();
      }
      node.classList.add('diagram-error');
      for (const attr of ['tabindex', 'role', 'aria-label']) node.removeAttribute(attr);
      const msg = document.createElement('div');
      msg.className = 'diagram-error-message';
      const error = err instanceof Error ? err.message : String(err);
      msg.textContent = t(isPlantUml(node) ? 'plantumlFailed' : 'mermaidFailed', { error });
      const pre = document.createElement('pre');
      pre.textContent = source;
      node.replaceChildren(msg, pre);
    }
  }
}

/**
 * Re-renders a drawn diagram in the current theme without HTML labels, for rasterizing to PNG.
 * The on-screen copy keeps its HTML labels. Throws if a <foreignObject> is left anyway.
 */
export async function renderForExport(node: HTMLElement): Promise<SVGSVGElement> {
  const source = drawn.get(node)?.source;
  if (source === undefined) throw new Error('diagram not rendered');
  // PlantUML draws plain SVG text, so the on-screen copy rasterizes as it is.
  if (isPlantUml(node)) {
    const svg = node.querySelector<SVGSVGElement>('.diagram-screen svg, :scope > svg');
    if (!svg) throw new Error('diagram not rendered');
    return svg;
  }
  const mermaid = await loadMermaid();
  const id = `mermaid-export-${++renderSeq}`;
  try {
    const { svg } = await mermaid.render(id, withTheme(source, currentTheme(), NO_HTML_LABELS));
    const out = new DOMParser().parseFromString(svg, 'text/html').querySelector('svg');
    if (!out) throw new Error('no svg');
    if (out.querySelector('foreignObject')) throw new Error('this diagram type uses HTML labels');
    if (currentTheme() === 'dark') dimSequenceBoxes(out);
    return out;
  } finally {
    for (const stray of [id, `d${id}`]) document.getElementById(stray)?.remove();
  }
}
