import { describe, expect, it, vi } from 'vitest';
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

describe('diagram zoom view, theme change while open', () => {
  it('saves PNG from the svg and background shown when it opened, like Save SVG', async () => {
    vi.resetModules();
    const savePng = vi.fn(async () => {});
    const saveSvg = vi.fn();
    vi.doMock('../../src/core/diagram-export', () => ({ savePng, saveSvg, diagramFilename: () => 'diagram-1' }));
    const { enableImageZoom } = await import('../../src/core/image-zoom');
    document.body.innerHTML = '';
    document.body.style.backgroundColor = 'rgb(255, 255, 255)'; // light when opened
    const content = document.createElement('div');
    const node = document.createElement('div');
    node.className = 'diagram diagram-mermaid';
    node.innerHTML = '<svg id="light"></svg>';
    content.append(node);
    document.body.append(content);
    enableImageZoom(content);
    node.click();
    const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('.diagram-actions button'));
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
    vi.doUnmock('../../src/core/diagram-export');
  });
});
