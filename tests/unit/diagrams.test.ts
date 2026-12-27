import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mermaidRender, plantUmlRender } = vi.hoisted(() => ({
  mermaidRender: vi.fn(async (id: string, src: string) => {
    if (src.includes('BROKEN')) throw new Error('parse error');
    const theme = src.includes('"theme": "dark"') ? 'dark' : 'light';
    return { svg: `<svg id="${id}" data-theme="${theme}"><style>#${id} .a{}</style></svg>` };
  }),
  plantUmlRender: vi.fn(async (_src: string, dark: boolean) => `<svg data-dark="${dark}"></svg>`),
}));

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), render: mermaidRender } }));
vi.mock('../../src/core/plantuml', () => ({ renderPlantUml: plantUmlRender }));

// A fresh module per test, so the markup cache starts empty.
async function load() {
  return (await import('../../src/core/diagrams')).renderDiagrams;
}

/** A fresh DOM like render.ts makes, as on every file save. */
function doc(...diagrams: [kind: 'mermaid' | 'plantuml', source: string][]): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = diagrams
    .map(([kind, src]) => `<div class="diagram diagram-${kind}"><pre class="diagram-source">${src}</pre></div>`)
    .join('');
  return root;
}

const nodes = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>('.diagram'));

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {} }));
  vi.resetModules();
  mermaidRender.mockClear();
  plantUmlRender.mockClear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.theme;
});

describe('renderDiagrams markup cache', () => {
  it('reuses the markup for a fresh copy of the same document', async () => {
    const renderDiagrams = await load();
    const first = doc(['mermaid', 'graph LR\n  A --> B'], ['plantuml', '@startuml\nA -> B\n@enduml']);
    await renderDiagrams(first);
    expect(mermaidRender).toHaveBeenCalledTimes(1);
    expect(plantUmlRender).toHaveBeenCalledTimes(1);

    const second = doc(['mermaid', 'graph LR\n  A --> B'], ['plantuml', '@startuml\nA -> B\n@enduml']);
    await renderDiagrams(second);
    expect(mermaidRender).toHaveBeenCalledTimes(1);
    expect(plantUmlRender).toHaveBeenCalledTimes(1);
    expect(second.innerHTML).toBe(first.innerHTML);
    for (const node of nodes(second)) {
      expect(node.tabIndex).toBe(0);
      expect(node.getAttribute('role')).toBe('button');
      expect(node.getAttribute('aria-label')).toBeTruthy();
      expect(node.classList.contains('diagram-error')).toBe(false);
    }
  });

  it('redraws only the diagram whose source changed', async () => {
    const renderDiagrams = await load();
    await renderDiagrams(doc(['mermaid', 'graph LR\n  A --> B'], ['mermaid', 'graph LR\n  C --> D']));
    expect(mermaidRender).toHaveBeenCalledTimes(2);

    mermaidRender.mockClear();
    await renderDiagrams(doc(['mermaid', 'graph LR\n  A --> B'], ['mermaid', 'graph LR\n  C --> E']));
    expect(mermaidRender).toHaveBeenCalledTimes(1);
    expect(mermaidRender.mock.calls[0][1]).toContain('C --> E');
  });

  it('never gives two identical diagrams in one document the same svg id', async () => {
    const renderDiagrams = await load();
    const src = 'graph LR\n  A --> B';
    const first = doc(['mermaid', src], ['mermaid', src]);
    await renderDiagrams(first);
    expect(mermaidRender).toHaveBeenCalledTimes(2);

    // Again: the first copy comes from the cache, the second is drawn fresh.
    const second = doc(['mermaid', src], ['mermaid', src]);
    await renderDiagrams(second);
    expect(mermaidRender).toHaveBeenCalledTimes(3);
    for (const root of [first, second]) {
      const ids = Array.from(root.querySelectorAll('svg'), (svg) => svg.id);
      expect(new Set(ids).size).toBe(2);
    }
  });

  it('keys by theme: dark draws screen + print copies, switching back hits the cache', async () => {
    const renderDiagrams = await load();
    const src = 'graph LR\n  A --> B';
    await renderDiagrams(doc(['mermaid', src]));
    expect(mermaidRender).toHaveBeenCalledTimes(1);

    document.documentElement.dataset.theme = 'dark';
    const dark = doc(['mermaid', src]);
    await renderDiagrams(dark);
    expect(mermaidRender).toHaveBeenCalledTimes(3); // dark screen + light print copy
    expect(dark.querySelector('.diagram-screen svg')!.getAttribute('data-theme')).toBe('dark');
    expect(dark.querySelector('.diagram-print svg')!.getAttribute('data-theme')).toBe('light');

    // Theme change on the live DOM redraws it, from the cache.
    document.documentElement.dataset.theme = 'light';
    await renderDiagrams(dark);
    expect(mermaidRender).toHaveBeenCalledTimes(3);
    expect(dark.querySelector('.diagram-screen')).toBeNull();
    expect(dark.querySelector('svg')!.getAttribute('data-theme')).toBe('light');

    document.documentElement.dataset.theme = 'dark';
    await renderDiagrams(doc(['mermaid', src]));
    expect(mermaidRender).toHaveBeenCalledTimes(3);
  });

  it('does not cache failures', async () => {
    const renderDiagrams = await load();
    const first = doc(['mermaid', 'BROKEN']);
    await renderDiagrams(first);
    const second = doc(['mermaid', 'BROKEN']);
    await renderDiagrams(second);
    expect(mermaidRender).toHaveBeenCalledTimes(2);
    for (const root of [first, second]) {
      const node = nodes(root)[0];
      expect(node.classList.contains('diagram-error')).toBe(true);
      expect(node.querySelector('.diagram-error-message')!.textContent).toContain('parse error');
      expect(node.hasAttribute('role')).toBe(false);
    }
  });
});

describe('Mermaid svg names', () => {
  it('names unnamed role="img" svgs, keeps an accTitle name, and keeps names in cached copies', async () => {
    const original = mermaidRender.getMockImplementation()!;
    mermaidRender.mockImplementation(async (id: string, src: string) => ({
      svg: src.includes('accTitle')
        ? `<svg id="${id}" role="img" aria-labelledby="${id}-title"><title id="${id}-title">Flow</title></svg>`
        : `<svg id="${id}" role="img"></svg>`,
    }));
    plantUmlRender.mockImplementationOnce(async () => '<svg role="img"></svg>');
    try {
      const renderDiagrams = await load();
      document.documentElement.dataset.theme = 'dark';
      const sources: [kind: 'mermaid' | 'plantuml', source: string][] = [
        ['mermaid', 'graph LR\n  A --> B'],
        ['mermaid', 'graph LR\n  accTitle: Flow\n  A --> B'],
        ['plantuml', '@startuml\nA -> B\n@enduml'],
      ];
      const first = doc(...sources);
      await renderDiagrams(first);
      const second = doc(...sources); // served from the markup cache
      await renderDiagrams(second);
      expect(mermaidRender).toHaveBeenCalledTimes(4); // 2 diagrams x (dark screen + light print)
      for (const root of [first, second]) {
        const [plain, titled, plantuml] = nodes(root);
        // Both the on-screen (dark) copy and the print (light) copy.
        const plainSvgs = plain.querySelectorAll('svg');
        expect(plainSvgs).toHaveLength(2);
        for (const svg of plainSvgs) expect(svg.getAttribute('aria-label')).toBe('Mermaid diagram');
        for (const svg of titled.querySelectorAll('svg')) {
          expect(svg.hasAttribute('aria-label')).toBe(false);
          expect(svg.getAttribute('aria-labelledby')).toMatch(/-title$/);
        }
        expect(plantuml.querySelector('svg')!.hasAttribute('aria-label')).toBe(false);
      }
    } finally {
      mermaidRender.mockImplementation(original);
    }
  });
});

describe('svgForExport', () => {
  const exportFn = async () => (await import('../../src/core/diagrams')).svgForExport;

  it('returns the on-screen svg without drawing again, dimmed in the dark theme', async () => {
    const original = mermaidRender.getMockImplementation()!;
    mermaidRender.mockImplementation(async (id: string) => ({
      svg: `<svg id="${id}" aria-roledescription="sequence"><rect class="rect" fill-opacity="1"></rect></svg>`,
    }));
    try {
      const renderDiagrams = await load();
      const svgForExport = await exportFn();
      document.documentElement.dataset.theme = 'dark';
      const root = doc(['mermaid', 'sequenceDiagram\n  A->>B: hi']);
      await renderDiagrams(root);
      const calls = mermaidRender.mock.calls.length;
      const screen = root.querySelector<SVGSVGElement>('.diagram-screen svg')!;
      const out = svgForExport(nodes(root)[0]);
      expect(out).toBe(screen);
      expect(mermaidRender).toHaveBeenCalledTimes(calls);
      expect(out.querySelector('rect.rect')!.getAttribute('fill-opacity')).toBe('0.25');
      expect(root.querySelector('.diagram-print rect.rect')!.getAttribute('fill-opacity')).toBe('1');
    } finally {
      mermaidRender.mockImplementation(original);
    }
  });

  it('uses the plain svg in the light theme, and refuses a foreignObject or an undrawn diagram', async () => {
    const original = mermaidRender.getMockImplementation()!;
    mermaidRender.mockImplementation(async (id: string, src: string) => {
      if (src.includes('BROKEN')) throw new Error('parse error');
      return {
        svg: src.includes('HTMLLABEL') ? `<svg id="${id}"><foreignObject></foreignObject></svg>` : `<svg id="${id}"></svg>`,
      };
    });
    try {
      const renderDiagrams = await load();
      const svgForExport = await exportFn();
      const root = doc(['mermaid', 'graph LR\n  A --> B'], ['mermaid', 'graph LR\n  HTMLLABEL'], ['mermaid', 'BROKEN']);
      await renderDiagrams(root);
      const [ok, html, broken] = nodes(root);
      expect(svgForExport(ok)).toBe(ok.querySelector('svg'));
      expect(() => svgForExport(html)).toThrow('HTML labels');
      expect(() => svgForExport(broken)).toThrow('not rendered');
      expect(() => svgForExport(document.createElement('div'))).toThrow('not rendered');
    } finally {
      mermaidRender.mockImplementation(original);
    }
  });
});

describe('diagramBackground', () => {
  const page = (colour: string) => (document.body.style.backgroundColor = colour);
  afterEach(() => document.body.removeAttribute('style'));

  it('is the page colour of the theme the shown svg was drawn in, even when the page has moved on', async () => {
    const { renderDiagrams, diagramBackground } = await import('../../src/core/diagrams');
    const root = doc(['mermaid', 'graph LR\n  A --> B']);
    const [node] = nodes(root);
    page('rgb(255, 255, 255)');
    await renderDiagrams(root);
    expect(diagramBackground(node)).toBe('rgb(255, 255, 255)');

    // Dark: the page turns at once, the svg only when the redraw lands.
    document.documentElement.dataset.theme = 'dark';
    page('rgb(13, 17, 23)');
    const redraw = renderDiagrams(root);
    expect(diagramBackground(node)).toBe('rgb(255, 255, 255)');
    await redraw;
    expect(diagramBackground(node)).toBe('rgb(13, 17, 23)');

    // Back to light while the dark one is current: a redraw is under way, the dark svg shown keeps dark.
    document.documentElement.dataset.theme = 'light';
    page('rgb(255, 255, 255)');
    expect(diagramBackground(node)).toBe('rgb(13, 17, 23)');
  });

  it('is the colour from when the draw started, when the theme changes while the draw is awaited', async () => {
    let finish: (v: { svg: string }) => void = () => {};
    mermaidRender.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const { renderDiagrams, diagramBackground } = await import('../../src/core/diagrams');
    const root = doc(['mermaid', 'graph LR\n  A --> B']);
    const [node] = nodes(root);
    page('rgb(255, 255, 255)');
    const drawing = renderDiagrams(root);
    await vi.waitFor(() => expect(mermaidRender).toHaveBeenCalledTimes(1));

    // The page turns dark while the light svg is still being drawn.
    document.documentElement.dataset.theme = 'dark';
    page('rgb(13, 17, 23)');
    finish({ svg: '<svg id="x"></svg>' });
    await drawing;
    expect(diagramBackground(node)).toBe('rgb(255, 255, 255)');
  });
});

describe('diagramBackground after a failed redraw', () => {
  afterEach(() => document.body.removeAttribute('style'));

  it('has no background once the diagram shows an error instead of an svg', async () => {
    const { renderDiagrams, diagramBackground } = await import('../../src/core/diagrams');
    const root = doc(['mermaid', 'graph LR\n  A --> B']);
    const [node] = nodes(root);
    document.body.style.backgroundColor = 'rgb(255, 255, 255)';
    await renderDiagrams(root);
    expect(diagramBackground(node)).toBe('rgb(255, 255, 255)');

    // The redraw in the new theme fails (the dark draw is the first Mermaid call).
    mermaidRender.mockImplementationOnce(async () => {
      throw new Error('boom');
    });
    document.documentElement.dataset.theme = 'dark';
    document.body.style.backgroundColor = 'rgb(13, 17, 23)';
    await renderDiagrams(root);
    expect(node.classList.contains('diagram-error')).toBe(true);
    expect(node.querySelector('svg')).toBeNull();
    expect(diagramBackground(node)).toBeUndefined();
  });
});

describe('a stale draw does not overwrite a newer redraw of the same diagram (#245)', () => {
  afterEach(() => document.body.removeAttribute('style'));

  /** Starts a light draw that stays pending, then switches to dark and lets that redraw finish first. */
  async function lightDrawOvertakenByDark() {
    const pending: { finish: (v: { svg: string }) => void; fail: (e: Error) => void } = { finish: () => {}, fail: () => {} };
    mermaidRender.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          pending.finish = resolve;
          pending.fail = reject;
        }),
    );
    const { renderDiagrams, diagramBackground } = await import('../../src/core/diagrams');
    const root = doc(['mermaid', 'graph LR\n  A --> B']);
    const [node] = nodes(root);
    document.body.style.backgroundColor = 'rgb(255, 255, 255)';
    const stale = renderDiagrams(root);
    await vi.waitFor(() => expect(mermaidRender).toHaveBeenCalledTimes(1));

    document.documentElement.dataset.theme = 'dark';
    document.body.style.backgroundColor = 'rgb(13, 17, 23)';
    await renderDiagrams(root); // the redraw for the new theme lands first
    expect(node.querySelector('.diagram-screen svg')?.getAttribute('data-theme')).toBe('dark');
    return { pending, stale, node, diagramBackground };
  }

  it('drops a late svg from the old theme', async () => {
    const { pending, stale, node, diagramBackground } = await lightDrawOvertakenByDark();
    pending.finish({ svg: '<svg id="late" data-theme="light"></svg>' });
    await stale;
    expect(node.querySelector('#late')).toBeNull();
    expect(node.querySelector('.diagram-screen svg')?.getAttribute('data-theme')).toBe('dark');
    expect(diagramBackground(node)).toBe('rgb(13, 17, 23)');
  });

  it('drops a late failure from the old theme', async () => {
    const { pending, stale, node, diagramBackground } = await lightDrawOvertakenByDark();
    pending.fail(new Error('late boom'));
    await stale;
    expect(node.classList.contains('diagram-error')).toBe(false);
    expect(node.querySelector('.diagram-screen svg')?.getAttribute('data-theme')).toBe('dark');
    expect(diagramBackground(node)).toBe('rgb(13, 17, 23)');
  });
});

describe('an overtaken call leaves a diagram a newer call drew alone (#247)', () => {
  afterEach(() => document.body.removeAttribute('style'));

  it('does not draw the second diagram again after the theme changed during the first', async () => {
    let finish: (v: { svg: string }) => void = () => {};
    mermaidRender.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const { renderDiagrams } = await import('../../src/core/diagrams');
    const root = doc(['mermaid', 'graph LR\n  A --> B'], ['mermaid', 'graph LR\n  C --> D']);
    const [first, second] = nodes(root);
    document.body.style.backgroundColor = 'rgb(255, 255, 255)';
    const stale = renderDiagrams(root);
    await vi.waitFor(() => expect(mermaidRender).toHaveBeenCalledTimes(1));

    document.documentElement.dataset.theme = 'dark';
    document.body.style.backgroundColor = 'rgb(13, 17, 23)';
    await renderDiagrams(root); // both diagrams, dark
    const shown = second.querySelector('.diagram-screen svg');
    expect(shown?.getAttribute('data-theme')).toBe('dark');
    const calls = mermaidRender.mock.calls.length;

    finish({ svg: '<svg id="late" data-theme="light"></svg>' });
    await stale;
    // Not redrawn: the same svg element stays, and Mermaid was not asked again.
    expect(second.querySelector('.diagram-screen svg')).toBe(shown);
    expect(mermaidRender).toHaveBeenCalledTimes(calls);
    expect(first.querySelector('#late')).toBeNull();
  });

  it('still draws a failed diagram again when retryFailed is given', async () => {
    const { renderDiagrams } = await import('../../src/core/diagrams');
    const root = doc(['mermaid', 'graph LR\n  A --> BROKEN']);
    const [node] = nodes(root);
    await renderDiagrams(root);
    expect(node.classList.contains('diagram-error')).toBe(true);
    const calls = mermaidRender.mock.calls.length;

    await renderDiagrams(root); // same theme, no retry: left alone
    expect(mermaidRender).toHaveBeenCalledTimes(calls);
    await renderDiagrams(root, { retryFailed: true });
    expect(mermaidRender.mock.calls.length).toBeGreaterThan(calls);
  });
});
