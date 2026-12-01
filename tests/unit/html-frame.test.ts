import { describe, expect, it } from 'vitest';
import { FRAME_SANDBOX, joinRef, MAX_INLINE_BYTES, prepareHtml, type AssetLoader } from '../../src/core/html-frame';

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
    expect(doc.head.firstElementChild!.textContent).toContain("closest('a[href], area[href]')"); // image maps too
    expect(doc.title).toBe('T');
    expect(doc.body.textContent).toBe('x');
  });

  it('adds no doctype to a document without one', async () => {
    expect((await prepareHtml('<p>x</p>', null)).startsWith('<html>')).toBe(true);
  });

  it('inlines the relative stylesheet, script and images it can read as data: URLs', async () => {
    const out = await prepareHtml(
      '<html><head><link rel="stylesheet" href="style.css" media="screen"><link rel="alternate stylesheet" title="dark" href="style.css">' +
        '<script defer src="app.js"></script></head>' +
        '<body><img src="img/a.png"><img src="missing.png"><img src="https://example.com/x.png"><img srcset="img/a.png 1x, img/a.png 2x">' +
        '<script src="https://cdn.example.com/lib.js"></script></body></html>',
      load,
    );
    const doc = parse(out);
    const [sheet, alternate] = Array.from(doc.querySelectorAll('link'));
    expect(sheet.getAttribute('href')).toMatch(/^data:text\/css;base64,/);
    expect(sheet.getAttribute('media')).toBe('screen');
    expect(alternate.getAttribute('href')).toBe('style.css'); // not applied, so not inlined either
    const scripts = Array.from(doc.querySelectorAll('script')).slice(1); // after the helper
    expect(scripts[0].getAttribute('src')).toMatch(/^data:text\/javascript;base64,/);
    expect(scripts[0].hasAttribute('defer')).toBe(true); // a src keeps the deferred loading
    expect(scripts[1].getAttribute('src')).toBe('https://cdn.example.com/lib.js'); // remote: left to the frame
    const imgs = Array.from(doc.querySelectorAll('img'));
    expect(imgs[0].getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(imgs.slice(1, 3).map((i) => i.getAttribute('src'))).toEqual(['missing.png', 'https://example.com/x.png']);
    expect(imgs[3].getAttribute('srcset')).toMatch(/^data:image\/png;base64,\S+ 1x, data:image\/png;base64,\S+ 2x$/);
  });

  it("inlines a stylesheet's own url()s and @imports, relative to the stylesheet", async () => {
    const files: Record<string, Blob> = {
      'css/main.css': new Blob(['@import "parts/base.css" screen; body { background: url(../img/a.png) } .x { background: url(https://e.com/x.png) }']),
      'css/parts/base.css': new Blob(['h1 { background-image: url("../../img/a.png") }']),
      'img/a.png': new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
    };
    const out = await prepareHtml('<link rel="stylesheet" href="css/main.css"><p style="background: url(img/a.png)">x</p>', async (ref) => files[ref] ?? null);
    const doc = parse(out);
    const main = atob(doc.querySelector('link')!.getAttribute('href')!.split(',')[1]);
    expect(main).toMatch(/^@import url\("data:text\/css;base64,[^"]+"\) screen;/);
    expect(main).toContain('url("data:image/png;base64,AQID")');
    expect(main).toContain('url(https://e.com/x.png)');
    const base = atob(/@import url\("data:text\/css;base64,([^"]+)"/.exec(main)![1]);
    expect(base).toBe('h1 { background-image: url("data:image/png;base64,AQID") }');
    expect(doc.querySelector('p')!.getAttribute('style')).toBe('background: url("data:image/png;base64,AQID")');
  });

  it('drops the integrity of a stylesheet it rewrote, and keeps it on one left as it was', async () => {
    const files: Record<string, Blob> = {
      'a.css': new Blob(['body { background: url(img.png) }']),
      'b.css': new Blob(['body { color: red }']),
      'img.png': new Blob([new Uint8Array([1])], { type: 'image/png' }),
    };
    const out = await prepareHtml(
      '<link rel="stylesheet" href="a.css" integrity="sha256-x"><link rel="stylesheet" href="b.css" integrity="sha256-y">',
      async (ref) => files[ref] ?? null,
    );
    const [a, b] = Array.from(parse(out).querySelectorAll('link'));
    expect(a.hasAttribute('integrity')).toBe(false);
    expect(b.getAttribute('integrity')).toBe('sha256-y');
  });

  it('leaves files over the size limit as refs, and reads a file used twice once', async () => {
    let reads = 0;
    const big = { size: MAX_INLINE_BYTES + 1 } as Blob;
    const out = await prepareHtml('<video src="big.mp4"></video><img src="img/a.png"><img src="img/a.png">', async (ref) => {
      reads++;
      return ref === 'big.mp4' ? big : files[ref];
    });
    const doc = parse(out);
    expect(doc.querySelector('video')!.getAttribute('src')).toBe('big.mp4');
    expect(reads).toBe(2);
  });

  it('keeps the fragment of the ref on the data: URL (SVG views and filters)', async () => {
    const svg = new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/svg+xml' });
    const out = await prepareHtml('<img src="a.svg#detail"><p style="filter: url(a.svg#blur)">x</p>', async (ref) =>
      ref.split('#')[0] === 'a.svg' ? svg : null,
    );
    const doc = parse(out);
    expect(doc.querySelector('img')!.getAttribute('src')).toMatch(/^data:image\/svg\+xml;base64,[^#]+#detail$/);
    expect(doc.querySelector('p')!.getAttribute('style')).toMatch(/url\("data:image\/svg\+xml;base64,[^#"]+#blur"\)/);
  });

  it('trims the spaces around an unquoted CSS url, not inside a quoted one', async () => {
    const png = new Blob([new Uint8Array([1])], { type: 'image/png' });
    const out = await prepareHtml('<p style="background: url( img/a.png )">x</p><i style="background: url(\'b .png\')">y</i>', async (ref) =>
      ref === 'img/a.png' || ref === 'b .png' ? png : null,
    );
    const doc = parse(out);
    expect(doc.querySelector('p')!.getAttribute('style')).toBe('background: url("data:image/png;base64,AQ==")');
    expect(doc.querySelector('i')!.getAttribute('style')).toBe('background: url("data:image/png;base64,AQ==")');
  });

  it('follows quoted @imports with spaces, in both the string and the url() form', async () => {
    const files: Record<string, Blob> = {
      'main.css': new Blob(['@import "theme dark.css"; @import url("parts/base a.css") print;']),
      'theme dark.css': new Blob(['h1 { color: red }']),
      'parts/base a.css': new Blob(['p { background: url(x.png) }']),
      'parts/x.png': new Blob([new Uint8Array([1])], { type: 'image/png' }),
    };
    const out = await prepareHtml('<link rel="stylesheet" href="main.css">', async (ref) => files[ref] ?? null);
    const main = atob(parse(out).querySelector('link')!.getAttribute('href')!.split(',')[1]);
    const imports = Array.from(main.matchAll(/@import url\("data:text\/css;base64,([^"]+)"\)( print)?;/g), (m) => [atob(m[1]), m[2] ?? '']);
    expect(imports).toEqual([
      ['h1 { color: red }', ''],
      ['p { background: url("data:image/png;base64,AQ==") }', ' print'], // the nested asset, relative to the imported file
    ]);
  });

  it('reads quoted CSS urls with parentheses or the other quote in them', async () => {
    const png = new Blob([new Uint8Array([1])], { type: 'image/png' });
    const names = ['img/photo(1).png', "img/it's.png", 'img/say "hi".png'];
    const out = await prepareHtml(
      `<p style='background: url("img/photo(1).png")'>a</p><p style='background: url("img/it&#39;s.png")'>b</p><p style="background: url('img/say &quot;hi&quot;.png')">c</p>`,
      async (ref) => (names.includes(ref) ? png : null),
    );
    for (const p of parse(out).querySelectorAll('p')) expect(p.getAttribute('style')).toBe('background: url("data:image/png;base64,AQ==")');
  });

  it("resolves the document's refs against a relative <base href>, and leaves them to a remote one", async () => {
    const refs: string[] = [];
    const png = new Blob([new Uint8Array([1])], { type: 'image/png' });
    const loader: AssetLoader = async (ref) => (refs.push(ref), png);
    await prepareHtml('<base href="assets/"><img src="logo.png"><link rel="stylesheet" href="css/a.css">', loader);
    expect(refs.sort()).toEqual(['assets/css/a.css', 'assets/logo.png']);
    refs.length = 0;
    const out = await prepareHtml('<base href="https://cdn.example.com/"><img src="logo.png">', loader);
    expect(refs).toEqual([]);
    expect(parse(out).querySelector('img')!.getAttribute('src')).toBe('logo.png');
  });

  it('resolves link hrefs against the <base href> too', async () => {
    const rel = parse(await prepareHtml('<base href="pages/"><a href="next.html#a">n</a><a href="../up.md">u</a><a href="#top">t</a>', null));
    expect(Array.from(rel.querySelectorAll('a'), (a) => a.getAttribute('href'))).toEqual(['pages/next.html#a', 'up.md', '#top']);
    // The relative base has done its work: kept, it would resolve "#top" against the frame page.
    expect(rel.querySelector('base')!.hasAttribute('href')).toBe(false);
    const remote = parse(await prepareHtml('<base href="https://example.com/docs/"><a href="next.html">n</a><a href="#top">t</a>', null));
    expect(Array.from(remote.querySelectorAll('a'), (a) => a.getAttribute('href'))).toEqual([
      'https://example.com/docs/next.html',
      'https://example.com/docs/#top',
    ]);
    // A protocol-relative base is taken as https, for the links and the base itself.
    const proto = parse(await prepareHtml('<base href="//cdn.example.com/docs/"><a href="next.html">n</a>', null));
    expect(proto.querySelector('a')!.getAttribute('href')).toBe('https://cdn.example.com/docs/next.html');
    expect(proto.querySelector('base')!.getAttribute('href')).toBe('https://cdn.example.com/docs/');
    const none = parse(await prepareHtml('<a href="next.html">n</a>', null));
    expect(none.querySelector('a')!.getAttribute('href')).toBe('next.html');
  });

  it('keeps a legacy doctype as written', async () => {
    const out = await prepareHtml('<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN"><p>x</p>', null);
    expect(out.startsWith('<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN">\n')).toBe(true);
  });

  it('scrolls to the fragment of the link that opened it, safely quoted', async () => {
    const helper = (await prepareHtml('<p>x</p>', null, { fragment: 'a</script>b' })).split('</script>')[0];
    expect(helper).toContain('var f = "a\\u003c/script>b";');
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

describe('joinRef', () => {
  it('resolves a url written in a file against that file', () => {
    expect(joinRef('css/a.css', '../img/b.png')).toBe('img/b.png');
    expect(joinRef('css/a.css', './b.png')).toBe('css/b.png');
    expect(joinRef('index.html', '../up.png')).toBe('../up.png');
    expect(joinRef('a.css', '../../x.png')).toBe('../../x.png');
    expect(joinRef('css/a.css', '/img/logo.png')).toBe('/img/logo.png'); // root-relative: the folder's root
    expect(joinRef('css/main.css?v=2026/11', 'image.png')).toBe('css/image.png');
    expect(joinRef('css/main.css#x/y', 'image.png')).toBe('css/image.png');
  });
});
