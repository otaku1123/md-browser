import { describe, expect, it } from 'vitest';
import { FRAME_SANDBOX, prepareHtml, type AssetLoader } from '../../src/core/html-frame';

const files: Record<string, Blob> = {
  'style.css': new Blob(['h1 { color: red; } /* </style> */'], { type: 'text/css' }),
  'app.js': new Blob(["console.log('</script>');"], { type: 'text/javascript' }),
  'img/a.png': new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
};
const load: AssetLoader = async (ref) => files[ref] ?? null;
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html');

describe('prepareHtml', () => {
  it('puts the helper script first in <head> and keeps the doctype', async () => {
    const out = await prepareHtml('<!doctype html><html><head><title>T</title></head><body><p>x</p></body></html>', null);
    expect(out.startsWith('<!DOCTYPE html>\n<html>')).toBe(true);
    const doc = parse(out);
    expect(doc.head.firstElementChild!.tagName).toBe('SCRIPT');
    expect(doc.head.firstElementChild!.textContent).toContain("type: 'mdb-open'");
    expect(doc.title).toBe('T');
    expect(doc.body.textContent).toBe('x');
  });

  it('adds no doctype to a document without one', async () => {
    expect((await prepareHtml('<p>x</p>', null)).startsWith('<html>')).toBe(true);
  });

  it('inlines the relative stylesheet, script and images it can read', async () => {
    const out = await prepareHtml(
      '<html><head><link rel="stylesheet" href="style.css" media="screen"><script src="app.js"></script></head>' +
        '<body><img src="img/a.png"><img src="missing.png"><img src="https://example.com/x.png"><script src="https://cdn.example.com/lib.js"></script></body></html>',
      load,
    );
    const doc = parse(out);
    expect(doc.querySelector('link')).toBeNull();
    const style = doc.querySelector('style')!;
    expect(style.getAttribute('media')).toBe('screen');
    expect(style.textContent).toContain('h1 { color: red; }');
    // The element can't be closed early by its own text.
    expect(style.textContent).not.toMatch(/<\/style/i);
    const scripts = Array.from(doc.querySelectorAll('script')).slice(1); // after the helper
    expect(scripts[0].hasAttribute('src')).toBe(false);
    expect(scripts[0].textContent).toBe("console.log('<\\/script>');");
    expect(scripts[1].getAttribute('src')).toBe('https://cdn.example.com/lib.js'); // remote: left to the frame
    const imgs = Array.from(doc.querySelectorAll('img'), (i) => i.getAttribute('src'));
    expect(imgs[0]).toMatch(/^data:image\/png;base64,/);
    expect(imgs.slice(1)).toEqual(['missing.png', 'https://example.com/x.png']);
  });

  it('restores the scroll position it was given', async () => {
    const helper = (y: number) => prepareHtml('<p>x</p>', null, { scrollY: y }).then((h) => parse(h).head.firstElementChild!.textContent!);
    expect(await helper(320.6)).toContain('var y = 321;');
    expect(await helper(-5)).toContain('var y = 0;');
  });
});

describe('FRAME_SANDBOX', () => {
  it('runs scripts but never in the viewer origin, and cannot navigate the viewer', () => {
    const tokens = FRAME_SANDBOX.split(' ');
    expect(tokens).toContain('allow-scripts');
    expect(tokens).not.toContain('allow-same-origin');
    expect(tokens.some((t) => t.startsWith('allow-top-navigation'))).toBe(false);
  });
});
