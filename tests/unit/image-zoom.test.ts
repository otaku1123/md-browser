import { afterEach, describe, expect, it, vi } from 'vitest';
import { clampScale, FIT, ZOOM_MAX, ZOOM_MIN, zoomAround } from '../../src/core/image-zoom';

describe('zoomAround', () => {
  it('keeps the point under the pointer fixed', () => {
    const center = { x: 500, y: 300 };
    const pointer = { x: 600, y: 350 }; // 100px right and 50px below the center
    const next = zoomAround(FIT, 2, pointer, center);
    expect(next.scale).toBe(2);
    // The content point that was 100px from the center is now 200px from it, so the center moves back by 100.
    expect(next).toMatchObject({ tx: -100, ty: -50 });
    // Zooming back around the same pointer returns to the start.
    expect(zoomAround(next, 1, pointer, center)).toEqual(FIT);
  });

  it('zooms around the center when the pointer is on it', () => {
    const center = { x: 500, y: 300 };
    expect(zoomAround(FIT, 3, center, center)).toEqual({ scale: 3, tx: 0, ty: 0 });
    const panned = { scale: 1, tx: 40, ty: -20 };
    // Pointer on the (translated) center: the translation stays.
    expect(zoomAround(panned, 2, { x: 540, y: 280 }, center)).toEqual({ scale: 2, tx: 40, ty: -20 });
  });

  it('clamps the scale', () => {
    expect(zoomAround(FIT, 100, { x: 0, y: 0 }, { x: 0, y: 0 }).scale).toBe(ZOOM_MAX);
    expect(zoomAround(FIT, 0.001, { x: 0, y: 0 }, { x: 0, y: 0 }).scale).toBe(ZOOM_MIN);
    expect(clampScale(1)).toBe(1);
    expect(clampScale(0)).toBe(ZOOM_MIN);
    expect(clampScale(Infinity)).toBe(ZOOM_MAX);
  });
});

describe('diagram zoom view', () => {
  const savePng = vi.fn(async () => {});
  const saveSvg = vi.fn();
  const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.diagram-actions button'));

  async function setup(svgMarkup: string, drawnBg?: string, pageBg = 'rgb(255, 255, 255)') {
    vi.resetModules();
    vi.doMock('../../src/core/diagrams', async (orig) => ({
      ...(await orig<typeof import('../../src/core/diagrams')>()),
      diagramBackground: () => drawnBg,
    }));
    savePng.mockClear();
    saveSvg.mockClear();
    vi.doMock('../../src/core/diagram-export', () => ({ savePng, saveSvg, diagramFilename: () => 'diagram-1' }));
    const { enableImageZoom } = await import('../../src/core/image-zoom');
    document.body.innerHTML = '';
    document.body.style.backgroundColor = pageBg; // light when opened unless a test says otherwise
    const content = document.createElement('div');
    const node = document.createElement('div');
    node.className = 'diagram diagram-mermaid';
    node.innerHTML = svgMarkup;
    content.append(node);
    document.body.append(content);
    enableImageZoom(content);
    node.click();
    return node;
  }

  afterEach(() => {
    vi.doUnmock('../../src/core/diagram-export');
    vi.doUnmock('../../src/core/diagrams');
    document.body.innerHTML = '';
    document.body.removeAttribute('style');
  });

  it('saves PNG from the svg and background shown when it opened, like Save SVG, after a theme change', async () => {
    const node = await setup('<svg id="light"></svg>');
    expect(buttons()).toHaveLength(2);

    // The theme turns dark: the page colour changes and the document's diagram is drawn again.
    document.body.style.backgroundColor = 'rgb(17, 17, 17)';
    node.innerHTML = '<svg id="dark"></svg>';

    buttons()[1].click();
    await vi.waitFor(() => expect(savePng).toHaveBeenCalled());
    const [svg, bg] = savePng.mock.calls[0] as unknown as [SVGSVGElement, string];
    expect(svg.id).toBe('light'); // not the redrawn dark one
    expect(bg).toBe('rgb(255, 255, 255)'); // not the dark page colour
    buttons()[0].click();
    await vi.waitFor(() => expect(saveSvg).toHaveBeenCalled());
    const [svgSaved, bgSaved] = saveSvg.mock.calls[0] as unknown as [SVGSVGElement, string];
    expect([svgSaved.id, bgSaved]).toEqual(['light', 'rgb(255, 255, 255)']);
  });

  it('keeps the screen background, the svg and both saves on the theme the view opened in', async () => {
    const node = await setup('<svg id="light"></svg>');
    const shown = () => document.querySelector<SVGSVGElement>('.image-zoom svg.diagram-zoom-svg')!;
    expect(shown().style.background).toBe('rgb(255, 255, 255)');

    document.body.style.backgroundColor = 'rgb(17, 17, 17)';
    node.innerHTML = '<svg id="dark"></svg>';

    expect(shown().id).toBe('light');
    expect(shown().style.background).toBe('rgb(255, 255, 255)');
    buttons()[1].click();
    await vi.waitFor(() => expect(savePng).toHaveBeenCalled());
    buttons()[0].click();
    await vi.waitFor(() => expect(saveSvg).toHaveBeenCalled());
    expect((savePng.mock.calls[0] as unknown[])[1]).toBe(shown().style.background);
    expect((saveSvg.mock.calls[0] as unknown[])[1]).toBe(shown().style.background);
  });

  it('opened right after a theme change, before the redraw: the old svg gets its own background, not the new page colour', async () => {
    // The page is already dark; the svg on it was drawn for light and its redraw hasn't landed.
    await setup('<svg id="light"></svg>', 'rgb(255, 255, 255)', 'rgb(17, 17, 17)');
    const shown = document.querySelector<SVGSVGElement>('.image-zoom svg.diagram-zoom-svg')!;
    expect(shown.style.background).toBe('rgb(255, 255, 255)');
  });

  it('shows why Save PNG is refused (HTML labels) when it is clicked, without saving', async () => {
    await setup('<svg><foreignObject></foreignObject></svg>');
    buttons()[1].click();
    await vi.waitFor(() => expect(document.querySelector('.diagram-save-error')!.textContent).toContain('HTML labels'));
    expect(savePng).not.toHaveBeenCalled();
  });
});
