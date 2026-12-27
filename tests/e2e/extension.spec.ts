import { expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expectAccessible } from './a11y';
import { extensionTest as test } from './fixtures';

const fileUrl = (dir: string, rel: string) => pathToFileURL(path.join(dir, rel)).href;

test('renders a local .md file in place', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'README.md'));
  await expect(page.locator('.markdown-body h1')).toHaveText('MD Browser サンプル');
  await expect(page.locator('.toc a')).toHaveCount(11);
  await expect(page.locator('.diagram-mermaid svg')).toHaveCount(2);
  await expect(page.locator('.diagram-plantuml svg')).toHaveCount(2);
  await expect(page.locator('.markdown-alert')).toHaveCount(5);
  await expect(page.locator('details.front-matter')).not.toHaveAttribute('open');
  await expect(page.locator('details.front-matter code')).toContainText('tags: [markdown, viewer]');
  await expect(page.locator('.markdown-alert-warning .markdown-alert-title')).toHaveText('警告');
  await expect(page.locator('.status')).toHaveText('自動更新 ON');
  // Relative images resolve natively against the file URL.
  await expect(page.locator('img[alt="diagram"]')).toHaveJSProperty('naturalWidth', 240);
});

test('typesets math with KaTeX and its fonts on a file:// page', async ({ context, workdir }) => {
  const page = await context.newPage();
  const problems: string[] = [];
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('requestfailed', (r) => problems.push(`${r.url()} ${r.failure()?.errorText}`));
  await page.goto(fileUrl(workdir, 'README.md'));
  await expect(page.locator('.math-inline .katex')).toHaveCount(1);
  await expect(page.locator('.math-display .katex-display')).toHaveCount(1);
  // The lazily loaded stylesheet applies and its woff2 files actually load.
  await expect(page.locator('.math-display .katex')).toHaveCSS('font-size', /^(?!16px$)/);
  const loaded = await page.evaluate(async () => {
    await document.fonts.ready;
    return Array.from(document.fonts).filter((f) => f.family.startsWith('KaTeX') && f.status === 'loaded').length;
  });
  expect(loaded).toBeGreaterThan(0);
  // The sample deliberately links one missing image.
  expect(problems.filter((p) => !p.includes('not-found.png') && !/ERR_FILE_NOT_FOUND/.test(p))).toEqual([]);
});

test('re-renders when the file is saved', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'README.md'));
  await expect(page.locator('.status')).toHaveText('自動更新 ON');
  await fs.appendFile(path.join(workdir, 'README.md'), '\n## 追加した見出し\n');
  await expect(page.locator('.markdown-body h2', { hasText: '追加した見出し' })).toBeVisible();
  await expect(page.locator('.toc a', { hasText: '追加した見出し' })).toBeVisible();
});

test('follows relative links to other .md files', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'README.md'));
  await page.getByRole('link', { name: '別のMDファイル' }).click();
  await expect(page).toHaveURL(/docs\/other\.md$/);
  await expect(page.locator('.markdown-body h1')).toBeVisible();
});

test('does not execute scripts embedded in Markdown', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'xss.md'));
  await expect(page.locator('.markdown-body h1')).toHaveText('XSS');
  await expect(page.locator('a[href^="javascript:" i]')).toHaveCount(0);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined();
});

test('opens the viewer with setup guidance on install', async ({ context, extensionId }) => {
  const sw = context.serviceWorkers()[0];
  await expect
    .poll(() => sw.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['TAB' as chrome.runtime.ContextType] }).then((cs) => cs.map((c) => c.documentUrl))))
    .toContain(`chrome-extension://${extensionId}/index.html`);

  const viewer = await context.newPage();
  await viewer.goto(`chrome-extension://${extensionId}/index.html`);
  await expect(viewer.locator('.setup-banner.ok')).toBeVisible();
  expect(await viewer.evaluate(() => chrome.action.getBadgeText({}))).toBe('');

  // Simulate a store install, where file URL access starts off.
  await viewer.evaluate(() => {
    chrome.extension.isAllowedFileSchemeAccess = async () => false;
    const opened: string[] = [];
    (window as { __opened?: string[] }).__opened = opened;
    const create = chrome.tabs.create.bind(chrome.tabs);
    chrome.tabs.create = ((opts: chrome.tabs.CreateProperties) => {
      opened.push(opts.url ?? '');
      return create(opts);
    }) as typeof chrome.tabs.create;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(viewer.locator('.setup-banner:not(.ok) button')).toBeVisible();
  await expect.poll(() => viewer.evaluate(() => chrome.action.getBadgeText({}))).toBe('!');
  await viewer.locator('.setup-banner button').click();
  expect(await viewer.evaluate(() => (window as { __opened?: string[] }).__opened)).toEqual([`chrome://extensions/?id=${extensionId}`]);
});

test('shares font settings between file tabs and the viewer', async ({ context, extensionId, workdir }) => {
  const a = await context.newPage();
  await a.goto(fileUrl(workdir, 'README.md'));
  await a.locator('.font-settings-toggle').click();
  await a.locator('.font-settings-row').nth(0).locator('input').fill('Georgia');
  const bodyFont = (p: typeof a) => p.locator('.markdown-body').evaluate((el) => getComputedStyle(el).fontFamily);
  await expect.poll(() => bodyFont(a)).toMatch(/^"?Georgia/);

  const b = await context.newPage();
  await b.goto(fileUrl(workdir, 'docs/other.md'));
  await expect.poll(() => bodyFont(b)).toMatch(/^"?Georgia/);

  const viewer = await context.newPage();
  await viewer.goto(`chrome-extension://${extensionId}/index.html`);
  await expect.poll(() => bodyFont(viewer)).toMatch(/^"?Georgia/);

  await viewer.locator('.font-settings-toggle').click();
  await viewer.getByRole('button', { name: '既定に戻す' }).click();
  await expect.poll(() => bodyFont(a)).not.toMatch(/Georgia/);
});

test('shares the theme between file tabs', async ({ context, workdir }) => {
  const a = await context.newPage();
  await a.goto(fileUrl(workdir, 'README.md'));
  await a.locator('.font-settings-toggle').click();
  await a.getByRole('radio', { name: 'ダーク' }).check();
  await expect(a.locator('html')).toHaveAttribute('data-theme', 'dark');

  const b = await context.newPage();
  await b.goto(fileUrl(workdir, 'docs/other.md'));
  await expect(b.locator('html')).toHaveAttribute('data-theme', 'dark');
  await a.locator('.font-settings-panel').getByRole('radio', { name: 'OS 設定' }).check();
  await expect(b.locator('html')).not.toHaveAttribute('data-theme', /.*/);
});

// #156: GitHub's theme-specific images on a file:// page, where the refs stay relative.
test('shows the images for the current theme on a file:// page', async ({ context, workdir }) => {
  await fs.writeFile(
    path.join(workdir, 'docs/themed.md'),
    [
      '# Themed',
      '![light](../img/diagram.svg#gh-light-mode-only)',
      '![dark](../img/loading.gif#gh-dark-mode-only)',
      '<picture>',
      '<source media="(prefers-color-scheme: dark)" srcset="../img/loading.gif">',
      '<img src="../img/diagram.svg" alt="pic">',
      '</picture>',
    ].join('\n\n'),
  );
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(fileUrl(workdir, 'docs/themed.md'));
  const light = page.locator('img[alt="light"]');
  const dark = page.locator('img[alt="dark"]');
  const pictureSrc = () => page.locator('picture img').evaluate((img) => img.currentSrc.split('/').pop());
  await expect(light).toBeVisible();
  await expect(dark).toBeHidden();
  await expect.poll(pictureSrc).toBe('diagram.svg');

  await page.locator('.font-settings-toggle').click();
  await page.getByRole('radio', { name: 'ダーク' }).check();
  await expect(dark).toBeVisible();
  await expect(light).toBeHidden();
  await expect.poll(pictureSrc).toBe('loading.gif');

  // Still right after a re-render (the file changed).
  await fs.appendFile(path.join(workdir, 'docs/themed.md'), '\n\nMore text.\n');
  await expect(page.locator('.markdown-body p', { hasText: 'More text.' })).toBeVisible();
  await expect(dark).toBeVisible();
  await expect(light).toBeHidden();
  await expect.poll(pictureSrc).toBe('loading.gif');
});

test('remembers the size of one image and one diagram per file across reloads', async ({ context, extensionId, workdir }) => {
  expect(extensionId).toBeTruthy(); // the service worker is up
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(fileUrl(workdir, 'README.md'));
  const img = page.locator('img[alt="diagram"]'); // 240px wide
  const chart = page.locator('.diagram-plantuml').first();
  const frame = (item: typeof img) => item.locator('xpath=ancestor::*[contains(concat(" ", @class, " "), " media-frame ")][1]');
  const width = (item: typeof img) => item.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  await expect.poll(() => width(img)).toBe(240);
  await expect(chart.locator('svg')).toBeVisible();
  const natural = await width(chart.locator('svg'));

  await img.hover();
  await frame(img).getByRole('button', { name: '小さくする' }).click();
  expect(await width(img)).toBe(180);
  await chart.hover();
  await frame(chart).getByRole('button', { name: '大きくする' }).click();
  await expect(frame(chart).getByRole('button', { name: 'サイズを戻す（現在 125%）' })).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expectAccessible(page);

  await page.reload();
  await expect.poll(() => width(img)).toBe(180);
  await expect.poll(async () => Math.abs((await width(chart.locator('svg'))) - natural * 1.25)).toBeLessThanOrEqual(1);
  // Saved locally (not synced), under the file's URL.
  const saved = await context.serviceWorkers()[0].evaluate(() => chrome.storage.local.get('md-browser:media-sizes'));
  expect(Object.keys(saved['md-browser:media-sizes'])).toEqual([fileUrl(workdir, 'README.md')]);

  // Another file (same image) keeps its own size.
  const other = await context.newPage();
  await other.goto(fileUrl(workdir, 'docs/other.md'));
  await expect.poll(() => width(other.locator('img'))).toBe(240);

  await frame(img).getByRole('button', { name: 'サイズを戻す（現在 75%）' }).click();
  expect(await width(img)).toBe(240);
});

test('adds copy buttons to code blocks', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'README.md'));
  await expect(page.locator('.code-block .copy-button')).toHaveCount(1); // ts; diagrams have none
  const button = page.locator('.code-block .copy-button').first();
  await page.locator('.code-block').first().hover();
  await button.click();
  await expect(button).toHaveText('コピーしました');
});

test('marks the tab with the file name first and its own icon', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'README.md'));
  await expect(page).toHaveTitle('README.md - MD Browser サンプル');
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', /^data:image\/svg\+xml,/);
});

test('reports a missing file only after repeated failures, and recovers when it is back', async ({
  context,
  workdir,
}) => {
  const page = await context.newPage();
  const file = path.join(workdir, 'README.md');
  await page.goto(fileUrl(workdir, 'README.md'));
  await expect(page.locator('.status')).toHaveText('自動更新 ON');
  const saved = await fs.readFile(file);
  await fs.rm(file);
  await expect(page.locator('.status')).toHaveClass(/error/);
  await expect(page.locator('link[rel="icon"]')).toHaveAttribute('href', /e5484d/);
  await fs.writeFile(file, saved);
  await expect(page.locator('.status')).toHaveText('自動更新 ON');
  await expect(page.locator('link[rel="icon"]')).not.toHaveAttribute('href', /e5484d/);
});

test('toggles and resizes the TOC on a file tab, shared with other tabs', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'README.md'));
  const toggle = page.getByRole('button', { name: '目次' });
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('separator', { name: '目次の幅を調整' }).focus();
  await page.keyboard.press('End');
  await expect(page.locator('.toc')).toHaveJSProperty('offsetWidth', 480);
  await toggle.click();
  await expect(page.locator('.toc')).toBeHidden();

  // A second tab picks the saved choice up from chrome.storage.sync.
  const other = await context.newPage();
  await other.goto(fileUrl(workdir, 'README.md'));
  await expect(other.getByRole('button', { name: '目次' })).toHaveAttribute('aria-expanded', 'false');
  await expect(other.locator('.toc')).toBeHidden();
});

test('saves a Mermaid diagram as SVG and PNG from the file page (no downloads permission)', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'README.md'));
  await page.locator('.diagram-mermaid').first().click();
  const zoom = page.getByRole('dialog');
  const [svg] = await Promise.all([page.waitForEvent('download'), zoom.getByRole('button', { name: 'SVG で保存' }).click()]);
  expect(svg.suggestedFilename()).toBe('diagram-1.svg');
  const [png] = await Promise.all([page.waitForEvent('download'), zoom.getByRole('button', { name: 'PNG で保存' }).click()]);
  expect(png.suggestedFilename()).toBe('diagram-1.png');
  await expect(zoom.locator('.diagram-save-error')).toBeEmpty();
});

/** Writes { relativePath: text } into a fresh temp folder. */
async function makeFolder(files: Record<string, string | Uint8Array>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mdb-tree-'));
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await fs.writeFile(path.join(dir, rel), text);
  }
  return dir;
}

test('lists Markdown files of the folder and its subfolders in a sidebar', async ({ context }) => {
  const dir = await makeFolder({
    'README.md': '# Top',
    'notes.md': '# Notes',
    'image.txt': 'not markdown',
    'sub dir/deep #1.md': '# Deep',
    'node_modules/pkg/README.md': '# skip',
    '.git/info.md': '# skip',
  });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'README.md'));
    const sidebar = page.locator('.files');
    await expect(sidebar).toBeVisible();
    await expect(sidebar.locator('.file-tree-file')).toHaveText(['deep #1.md', 'notes.md', 'README.md']);
    await expect(sidebar.locator('summary')).toHaveText(['sub dir']);
    await expect(sidebar.locator('[aria-current="page"]')).toHaveAttribute('data-path', 'README.md');

    // Folders start collapsed (#122); the one holding the open document is expanded.
    const subDir = sidebar.locator('details[data-dir="sub dir"]');
    await expect(subDir).toHaveJSProperty('open', false);
    await subDir.locator('summary').click();
    await sidebar.getByRole('button', { name: 'deep #1.md', exact: true }).click();
    await expect(page).toHaveURL(/\/sub%20dir\/deep%20%231\.md$/);
    await expect(page.locator('.markdown-body h1')).toHaveText('Deep');
    // The tab keeps its root: same list, with the subfolder file active.
    await expect(sidebar.locator('.file-tree-file')).toHaveText(['deep #1.md', 'notes.md', 'README.md']);
    await expect(sidebar.locator('[aria-current="page"]')).toHaveAttribute('data-path', 'sub dir/deep #1.md');
    await expect(subDir).toHaveJSProperty('open', true);
    // Links resolve against the root, not the subfolder.
    await sidebar.getByRole('button', { name: 'notes.md', exact: true }).click();
    await expect(page).toHaveURL(/\/notes\.md$/);
    await expect(sidebar.locator('[aria-current="page"]')).toHaveAttribute('data-path', 'notes.md');

    // A file outside the root (here a sibling folder) starts a new root for the tab.
    const elsewhere = await makeFolder({ 'x.md': '# X', 'y.md': '# Y' });
    try {
      await page.goto(fileUrl(elsewhere, 'x.md'));
      await expect(sidebar.locator('.file-tree-file')).toHaveText(['x.md', 'y.md']);
      await expect(sidebar.locator('[aria-current="page"]')).toHaveAttribute('data-path', 'x.md');
    } finally {
      await fs.rm(elsewhere, { recursive: true, force: true });
    }

    // The toggle state is shared with other tabs through chrome.storage.sync.
    await page.goto(fileUrl(dir, 'notes.md'));
    await expect(page.locator('.files [aria-current="page"]')).toHaveAttribute('data-path', 'notes.md');
    await page.getByRole('button', { name: 'ファイル一覧' }).click();
    await expect(page.locator('.files')).toBeHidden();
    const other = await context.newPage();
    await other.goto(fileUrl(dir, 'README.md'));
    await expect(other.getByRole('button', { name: 'ファイル一覧' })).toHaveAttribute('aria-expanded', 'false');
    await expect(other.locator('.files')).toBeHidden();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('switches files with the quick switcher and keeps the recent ones across file pages', async ({ context }) => {
  const dir = await makeFolder({ 'README.md': '# Top', 'notes.md': '# Notes', 'sub dir/deep #1.md': '# Deep' });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'README.md'));
    await expect(page.locator('.files [aria-current="page"]')).toHaveAttribute('data-path', 'README.md');
    const switcher = page.getByRole('dialog', { name: 'ファイルへ移動' });
    await page.keyboard.press('ControlOrMeta+P');
    await expect(switcher.getByRole('combobox')).toBeFocused();
    await expectAccessible(page);
    await page.keyboard.type('deep');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/sub%20dir\/deep%20%231\.md$/);
    await expect(page.locator('.markdown-body h1')).toHaveText('Deep');

    // A new page was loaded: the previous document is still listed first.
    await expect(page.locator('.files [aria-current="page"]')).toHaveAttribute('data-path', 'sub dir/deep #1.md');
    await page.keyboard.press('ControlOrMeta+P');
    await expect(switcher.getByRole('option').first()).toHaveAttribute('data-path', 'README.md');
    await page.keyboard.press('Escape');
    await expect(switcher).toHaveCount(0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// #159: favorites on file:// pages are remembered for the tab's root folder, across file pages.
test('stars documents as favorites per root folder, across file pages', async ({ context }) => {
  const dir = await makeFolder({ 'README.md': '# Top', 'notes.md': '# Notes', 'sub dir/deep #1.md': '# Deep' });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'README.md'));
    const sidebar = page.locator('.files');
    await expect(sidebar.locator('.file-tree-file')).toHaveText(['deep #1.md', 'notes.md', 'README.md']);
    await sidebar.locator('details[data-dir="sub dir"] > summary').click();
    await sidebar.locator('.file-tree').getByRole('button', { name: '「sub dir/deep #1.md」をお気に入りに追加' }).click();
    const section = sidebar.locator('.files-favorites');
    await expect(section.locator('summary')).toHaveText('お気に入り（1）');
    await expect(section.locator('.file-tree-file')).toHaveText(['deep #1.md']);
    await expectAccessible(page);

    // Another file of the same root lists the same favorites; the switcher offers them first.
    await page.goto(fileUrl(dir, 'notes.md'));
    await expect(section.locator('.file-tree-file')).toHaveText(['deep #1.md']);
    await page.keyboard.press('ControlOrMeta+P');
    const switcher = page.getByRole('dialog', { name: 'ファイルへ移動' });
    await expect(switcher.getByRole('option').first()).toHaveAttribute('data-path', 'sub dir/deep #1.md');
    await page.keyboard.press('Escape');

    // Opened from its section: the favorite's row and the tree's row are both marked.
    await section.locator('button[data-path="sub dir/deep #1.md"]').click(); // by name: the star's label has the path too
    await expect(page).toHaveURL(/\/sub%20dir\/deep%20%231\.md$/);
    await expect(sidebar.locator('[aria-current="page"]')).toHaveCount(2);
    await section.getByRole('button', { name: '「sub dir/deep #1.md」をお気に入りから外す' }).click();
    await expect(section).toHaveCount(0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('hides folders from the file sidebar per root folder, and shows them again', async ({ context }) => {
  const dir = await makeFolder({
    'README.md': '# Top',
    'notes.md': '# Notes',
    'src/b.md': '# B',
    'src/gen/a.md': '# A',
    'vendor/v.md': '# skip (default exclusion)',
  });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'README.md'));
    const sidebar = page.locator('.files');
    await expect(sidebar.locator('.file-tree-file')).toHaveText(['a.md', 'b.md', 'notes.md', 'README.md']);

    await sidebar.locator('details[data-dir="src"] > summary').click(); // folders start collapsed; "src/gen" is inside
    await sidebar.getByRole('button', { name: '「src/gen」を一覧から隠す' }).click();
    await expect(sidebar.locator('.file-tree-file')).toHaveText(['b.md', 'notes.md', 'README.md']);
    await expect(sidebar.locator('.files-hidden summary')).toHaveText('非表示のフォルダ（1）');
    await expect(sidebar.locator('[aria-current="page"]')).toHaveAttribute('data-path', 'README.md');

    // Remembered for the root folder: another file of it lists the same.
    await page.goto(fileUrl(dir, 'notes.md'));
    await expect(sidebar.locator('[aria-current="page"]')).toHaveAttribute('data-path', 'notes.md');
    await expect(sidebar.locator('.file-tree-file')).toHaveText(['b.md', 'notes.md', 'README.md']);
    // Hiding the parent replaces the folder below it.
    await sidebar.getByRole('button', { name: '「src」を一覧から隠す' }).click();
    await expect(sidebar.locator('.file-tree-file')).toHaveText(['notes.md', 'README.md']);
    await sidebar.locator('.files-hidden summary').click();
    await expect(sidebar.locator('.files-hidden-name')).toHaveText(['src']);
    await expectAccessible(page);

    await sidebar.getByRole('button', { name: '「src」を一覧に表示' }).click();
    await expect(sidebar.locator('.file-tree-file')).toHaveText(['a.md', 'b.md', 'notes.md', 'README.md']);
    await expect(sidebar.locator('.files-hidden')).toHaveCount(0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('keeps the file sidebar while folders are hidden, even with one file left', async ({ context }) => {
  const dir = await makeFolder({ 'only.md': '# Only', 'sub/x.md': '# X' });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'only.md'));
    const sidebar = page.locator('.files');
    await sidebar.getByRole('button', { name: '「sub」を一覧から隠す' }).click();
    await expect(sidebar.locator('.file-tree-file')).toHaveText(['only.md']);
    await page.reload();
    await expect(sidebar.locator('.files-hidden summary')).toHaveText('非表示のフォルダ（1）');
    await sidebar.locator('.files-hidden summary').click();
    await sidebar.getByRole('button', { name: '「sub」を一覧に表示' }).click();
    await expect(sidebar.locator('.file-tree-file')).toHaveText(['x.md', 'only.md']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('shows no file sidebar for a single Markdown file, until another one is added', async ({ context }) => {
  const dir = await makeFolder({ 'only.md': '# Only', 'other.txt': 'x' });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'only.md'));
    await expect(page.locator('.status')).toHaveText('自動更新 ON');
    // The listing is requested after the first render; give it time to (not) show up.
    await page.waitForTimeout(500);
    await expect(page.locator('.files')).toBeHidden();
    await expect(page.getByRole('button', { name: 'ファイル一覧' })).toBeHidden();
    // #109: a file added later shows up when the user comes back to the tab.
    await fs.writeFile(path.join(dir, 'added.md'), '# Added');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.locator('.files .file-tree-file')).toHaveText(['added.md', 'only.md']);
    await expect(page.locator('.files [aria-current="page"]')).toHaveAttribute('data-path', 'only.md');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('switches a file tab to the Markdown source and follows saves', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'README.md'));
  await expect(page.locator('.status')).toHaveText('自動更新 ON');
  const toggle = page.getByRole('button', { name: 'Markdown ソース' });
  const source = page.locator('.source-view');

  await page.keyboard.press('ControlOrMeta+Shift+M');
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(source.locator('.source-line').first()).toHaveText('---\n');
  await expect(page.locator('.markdown-body')).toBeHidden();
  await expect(page.locator('.toc')).toBeHidden();
  await expect(page.getByRole('button', { name: '目次' })).toBeHidden();

  await page.evaluate(() => window.scrollTo(0, 300));
  await fs.appendFile(path.join(workdir, 'README.md'), '\n## 追加した見出し\n');
  await expect(source.locator('.source-line').last()).toHaveText('## 追加した見出し');
  expect(await page.evaluate(() => window.scrollY)).toBe(300);

  await toggle.click();
  await expect(source).toBeHidden();
  await expect(page.locator('.markdown-body h2', { hasText: '追加した見出し' })).toBeVisible();
  await expect(page.locator('.toc a', { hasText: '追加した見出し' })).toBeVisible();
});

test('does not run scripts shown in the Markdown source', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'xss.md'));
  await page.getByRole('button', { name: 'Markdown ソース' }).click();
  await expect(page.locator('.source-view')).toContainText('<script>window.__xss = 4</script>');
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined();
});

test('passes the axe accessibility checks on a file page and the viewer', async ({ context, workdir, extensionId }) => {
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(fileUrl(workdir, 'README.md'));
  await expect(page.locator('.diagram-mermaid svg')).toHaveCount(2);
  await expectAccessible(page);
  await page.goto(`chrome-extension://${extensionId}/index.html`);
  await expect(page.locator('.toolbar')).toBeVisible();
  await expectAccessible(page);
});

// #127: how long the service worker needs to read a folder's documents for full-text search —
// fetch, SHA-256 and decode of each file, as readSelf does for MSG_READ_FILE. The time is recorded
// in the report to guide the search design; the bound only catches a large regression.
test('reads 500 files through the service worker in reasonable time', async ({ context }) => {
  const body = `# Doc\n\n${'ここは本文です。BLE の再接続シーケンスについて説明します。 '.repeat(30)}\n`; // ~2 KB
  const files: Record<string, string> = {};
  for (let i = 0; i < 500; i++) files[`d${i % 10}/doc-${i}.md`] = body;
  const dir = await makeFolder(files);
  try {
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const urls = Object.keys(files).map((rel) => fileUrl(dir, rel));
    const result = await sw.evaluate(async (urls: string[]) => {
      const start = performance.now();
      let chars = 0;
      const queue = [...urls];
      async function worker(): Promise<void> {
        for (let url = queue.shift(); url; url = queue.shift()) {
          const buf = await (await fetch(url, { cache: 'no-store' })).arrayBuffer();
          await crypto.subtle.digest('SHA-256', buf);
          chars += new TextDecoder().decode(buf).length;
        }
      }
      await Promise.all(Array.from({ length: 8 }, worker)); // search-corpus.ts CONCURRENCY
      return { ms: performance.now() - start, chars };
    }, urls);
    const line = `[perf] service worker: 500 files (${(500 * body.length) / 1000} K chars) fetched, hashed and decoded in ${result.ms.toFixed(0)} ms`;
    console.log(line);
    test.info().annotations.push({ type: 'perf', description: line });
    expect(result.chars).toBe(500 * body.length);
    expect(result.ms).toBeLessThan(15_000);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('searches the text of the files below the root through the service worker', async ({ context }) => {
  const dir = await makeFolder({
    'README.md': '# Top\n\nBLE の再接続について。',
    'docs/a.md': '# A\n\n再接続は 3 秒待つ。\n\n```\n再接続()\n```\n',
    'docs/b.md': '# B\n\nnothing here',
  });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'README.md'));
    await page.getByRole('button', { name: 'フォルダ内を検索' }).click();
    const panel = page.getByRole('search', { name: 'フォルダ内を検索' });
    await panel.getByRole('searchbox').fill('再接続');
    await expect(panel.locator('.search-panel-status')).toHaveText('2 ファイルに 3 件');
    await expect(panel.locator('.search-file-path')).toContainText(['docs/a.md', 'README.md']);
    await expect(panel.locator('.search-hit-code')).toHaveText(['コード']);
    await expectAccessible(page);
    const hit = panel.locator('.search-file[aria-label="docs/a.md"] .search-hit').first();
    await expect(hit).toHaveAttribute('data-line', '3');
    await hit.click();
    // The new page jumps to the line from the hash, then drops it, and shows the search again.
    await expect(page.locator('.markdown-body h1')).toHaveText('A');
    await expect(page).toHaveURL(/\/docs\/a\.md$/);
    await expect(page.locator('.markdown-body [data-line="3"]')).toBeInViewport();
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('searchbox')).toHaveValue('再接続');
    await expect(panel.getByRole('searchbox')).not.toBeFocused();
    await expect(panel.locator('.search-panel-status')).toHaveText('2 ファイルに 3 件');
    // A hit in the file already shown jumps without a page load: line 6 is inside the code block
    // that starts on line 5, whose <code> carries that line.
    const inCode = panel.locator('.search-file[aria-label="docs/a.md"] .search-hit').nth(1);
    await expect(inCode).toHaveAttribute('data-line', '6');
    await inCode.click();
    await expect(page).toHaveURL(/\/docs\/a\.md$/);
    await expect(page.locator('.markdown-body pre [data-line="5"]')).toBeInViewport();
    await expect(panel.locator('.search-panel-status')).toHaveText('2 ファイルに 3 件 · 2 / 3'); // docs/a.md is listed first (more matches)
    // "This file" needs nothing from the service worker.
    await panel.getByRole('button', { name: 'このファイル', exact: true }).click();
    await expect(panel.locator('.search-panel-status')).toHaveText('1 ファイルに 2 件');
    await expect(panel.locator('.search-file-path')).toHaveText(['docs/a.md2']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// #137: the listing's limits (500 files, 4 levels): everything listed is searched, and the panel
// says when the folder has more. The time of the first search, through the service worker, is reported.
test('searches a folder of 500 files below the root, reporting how long the first search takes', async ({ context }) => {
  const para = 'ここは本文です。BLE の接続について説明します。 The quick brown fox jumps over the lazy dog. ';
  const files: Record<string, string> = { 'README.md': '# Big folder\n' };
  for (let i = 0; i < 499; i++) files[`d${i % 10}/s${i % 5}/doc-${i}.md`] = `# Doc ${i}\n\n${para.repeat(25)}\n\n再接続シーケンス ${i}\n`;
  files['a/b/c/d/e/deep.md'] = '# Too deep\n\n再接続シーケンス deep\n'; // 5 levels: beyond the walk, so the listing is cut
  const dir = await makeFolder(files);
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'README.md'));
    await expect(page.locator('.files .file-tree-file')).toHaveCount(500);
    const panel = page.getByRole('search', { name: 'フォルダ内を検索' });
    const started = Date.now();
    await page.keyboard.press('ControlOrMeta+Shift+F');
    await panel.getByRole('searchbox').fill('シーケンス');
    await expect(panel.locator('.search-panel-status')).toHaveText('499 ファイルに 499 件', { timeout: 30_000 });
    const ms = Date.now() - started;
    const line = `[perf] extension: 500 files read through the service worker and searched ${ms} ms after opening the panel`;
    console.log(line);
    test.info().annotations.push({ type: 'perf', description: line });
    expect(ms).toBeLessThan(15_000);
    await expect(panel.locator('.search-panel-note')).toHaveText('一覧が上限に達しているため、一部のファイルは検索対象外です。');
    await expectAccessible(page);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('exports a file:// document as one HTML file, embedding the images below the root', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'README.md'));
  await expect(page.locator('img[alt="diagram"]')).toHaveJSProperty('naturalWidth', 240);
  await expect(page.locator('.diagram-plantuml svg')).toHaveCount(2);
  await page.locator('.font-settings-toggle').click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'HTML として保存' }).click()]);
  expect(download.suggestedFilename()).toBe('README.html');
  const html = await fs.readFile((await download.path())!, 'utf8');
  expect(html).toMatch(/^<!doctype html>\n<html lang="ja" data-theme="light">/);
  expect(html).toContain('<main class="content markdown-body"><details class="front-matter">');
  expect(html).toMatch(/<h1 id="[^"]+">MD Browser サンプル<\/h1>/);
  // The page can't read file:// images itself: the service worker reads the ones below the tab's root.
  const svg = await fs.readFile(path.join(workdir, 'img/diagram.svg'));
  expect(html).toContain(`<img src="data:image/svg+xml;base64,${svg.toString('base64')}"`);
  expect(html).not.toContain(fileUrl(workdir, 'img/diagram.svg'));
  expect(html).not.toContain('class="copy-button"');
  expect(html).not.toContain('data-line=');
  expect(html.match(/<svg/g)?.length ?? 0).toBeGreaterThanOrEqual(4); // 2 Mermaid + 2 PlantUML
});

test('leaves images outside the tab root, and non-image files, as file:// URLs in the export', async ({ context }) => {
  // A 1×1 PNG; the service worker types it by its extension, not by sniffing.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const dir = await makeFolder({
    'out.png': png,
    'sub/doc.md': '# Doc\n\n![in](in.png) ![out](../out.png) ![text](notes.txt)\n',
    'sub/in.png': png,
    'sub/notes.txt': 'not an image',
  });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'sub/doc.md')); // the tab's root is "sub/": "../out.png" is outside it
    await expect(page.locator('img[alt="in"]')).toHaveJSProperty('naturalWidth', 1);
    await page.locator('.font-settings-toggle').click();
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'HTML として保存' }).click()]);
    const html = await fs.readFile((await download.path())!, 'utf8');
    expect(html).toContain(`<img src="data:image/png;base64,${png.toString('base64')}" alt="in"`);
    expect(html).toContain(`<img src="${fileUrl(dir, 'out.png')}" alt="out"`);
    expect(html).toContain(`<img src="${fileUrl(dir, 'sub/notes.txt')}" alt="text"`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('includes local PlantUML files from below the tab root, and refuses the ones outside it', async ({ context }) => {
  const dir = await makeFolder({
    'outside.puml': 'Eve -> Mallory : secret\n',
    'sub/doc.md': [
      '# Doc',
      '',
      '```plantuml',
      '!include ./inc/parts.iuml',
      'Alice -> Bob : hello',
      '```',
      '',
      '```plantuml',
      '!include ../outside.puml',
      '```',
      '',
      '```plantuml',
      '!include notes.txt',
      '```',
      '',
    ].join('\n'),
    // Nested include: resolved next to the including file, not the document.
    'sub/inc/parts.iuml': '!include common.iuml\n',
    'sub/inc/common.iuml': 'skinparam sequenceMessageAlign center\nparticipant "Bob the builder" as Bob\n',
    'sub/notes.txt': 'not a diagram file',
  });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'sub/doc.md')); // the tab's root is "sub/"
    const diagrams = page.locator('.diagram-plantuml');
    await expect(diagrams).toHaveCount(3);
    await expect(diagrams.nth(0).locator('svg')).toContainText('Bob the builder');
    await expect(diagrams.nth(0).locator('svg')).toContainText('hello');
    await expect(diagrams.nth(1)).toHaveClass(/diagram-error/);
    await expect(diagrams.nth(1).locator('.diagram-error-message')).toContainText('1 行目: cannot include ../outside.puml');
    await expect(diagrams.nth(2)).toHaveClass(/diagram-error/);
    await expect(diagrams.nth(2).locator('.diagram-error-message')).toContainText('1 行目: cannot include notes.txt');
    await expectAccessible(page);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('keeps TOC folds across auto-reload and when coming back to the document', async ({ context, workdir }) => {
  const page = await context.newPage();
  await page.goto(fileUrl(workdir, 'README.md'));
  const toc = page.locator('.toc');
  await expect(toc.locator('a')).toHaveCount(11);
  const images = toc.locator('a[data-target]', { hasText: /^画像$/ }).locator('..');
  await expect(images.locator(':scope > .toc-fold')).toHaveAccessibleName('節を折りたたむ');
  await images.locator(':scope > .toc-fold').click();
  await expect(images.locator(':scope > .toc-fold')).toHaveAccessibleName('節を展開');
  await expect(toc.locator('a:visible')).toHaveCount(9);

  await fs.appendFile(path.join(workdir, 'README.md'), '\n## 追加した見出し\n');
  await expect(toc.locator('a', { hasText: '追加した見出し' })).toBeVisible();
  await expect(toc.locator('a:visible')).toHaveCount(10);
  await expect(toc.locator('a', { hasText: '深い見出し' }).first()).toBeHidden();

  await page.getByRole('link', { name: '別のMDファイル' }).click();
  await expect(page).toHaveURL(/docs\/other\.md$/);
  await page.goBack();
  await expect(page.locator('.markdown-body h1')).toHaveText('MD Browser サンプル');
  await expect(toc.locator('a:visible')).toHaveCount(10);
  await expectAccessible(page);
});

test('opens the file in the chosen editor at the line shown, from a toolbar link', async ({ context }) => {
  const paragraphs = Array.from({ length: 80 }, (_, i) => `Paragraph ${i + 1}.\n`);
  const text = ['# Top', '', ...paragraphs, '## Deep', '', ...paragraphs, ''].join('\n'); // long after it too, so it can reach the top
  const deepLine = text.split('\n').indexOf('## Deep') + 1;
  const dir = await makeFolder({ 'my notes.md': text });
  try {
    const page = await context.newPage();
    const url = fileUrl(dir, 'my notes.md');
    await page.goto(url);
    const link = page.locator('.editor-link');
    await expect(link).toBeHidden(); // off by default: it launches another application
    // Leave and re-enter: that is when the href is renewed. By coordinates: hover() would scroll the
    // page to the sticky toolbar's static position.
    const hoverLink = async () => {
      const box = (await link.boundingBox())!;
      await page.mouse.move(0, 0);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    };

    await page.locator('.font-settings-toggle').click();
    const panel = page.locator('.font-settings-panel');
    await panel.getByRole('radio', { name: 'VS Code' }).check();
    await expect(link).toBeVisible();
    await hoverLink();
    await expect(link).toHaveAttribute('href', `vscode://file${new URL(url).pathname}:1`);

    // The line is the block at the top of the view, below the toolbar.
    await page.keyboard.press('Escape'); // close the panel (it is taller than the window and would be scrolled)
    await page.evaluate(() => document.querySelector('h2')!.scrollIntoView({ behavior: 'instant' }));
    await hoverLink();
    await expect(link).toHaveAttribute('href', `vscode://file${new URL(url).pathname}:${deepLine}`);

    // A custom template gets the decoded path; an unusable one hides the link and says why.
    await page.locator('.font-settings-toggle').click();
    await panel.getByRole('radio', { name: 'カスタム' }).check();
    const template = panel.getByRole('textbox', { name: 'URL' });
    await template.fill('zed://file{path}:{line}');
    await template.press('Enter');
    await page.keyboard.press('Escape');
    await page.evaluate(() => document.querySelector('h2')!.scrollIntoView({ behavior: 'instant' })); // the panel actions scrolled the page
    await hoverLink();
    await expect(link).toHaveAttribute('href', `zed://file${path.join(dir, 'my notes.md')}:${deepLine}`);
    await page.locator('.font-settings-toggle').click();
    await template.fill('javascript:alert(1)');
    await template.press('Enter');
    await expect(panel.getByRole('alert')).toHaveText(/スキームが必要/);
    await expect(link).toBeHidden();

    // Another tab shares the choice.
    const other = await context.newPage();
    await other.goto(url);
    await other.locator('.font-settings-toggle').click();
    await expect(other.locator('.font-settings-panel').getByRole('radio', { name: 'カスタム' })).toBeChecked();
    await expect(other.locator('.editor-link')).toBeHidden();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("applies a folder's .md-browser.css only when switched on, the nearest folder first", async ({ context }) => {
  const dir = await makeFolder({
    'README.md': '# Top',
    // The extra "}" must not let the rule after it reach the toolbar (#218).
    '.md-browser.css': 'h1 { color: rgb(255, 0, 0); } } .toolbar { visibility: hidden; }',
    'sub/doc.md': '# Deep',
    'sub/.md-browser.css': 'h1 { color: rgb(0, 0, 255); }',
    'other/doc.md': '# Other',
  });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'README.md'));
    const h1 = page.locator('.markdown-body h1');
    await expect(h1).toHaveText('Top');
    await expect(page.locator('#mdb-files')).toBeVisible(); // listed: the folder CSS has been looked for
    // Off by default: the folder's author wrote that file, not the reader.
    await expect(page.locator('#mdb-folder-css')).toHaveCount(0);
    await expect(h1).not.toHaveCSS('color', 'rgb(255, 0, 0)');

    await page.locator('.font-settings-toggle').click();
    const panel = page.locator('.font-settings-panel');
    const toggle = panel.getByRole('checkbox', { name: 'フォルダの .md-browser.css を適用する' });
    await expect(toggle).not.toBeChecked();
    await toggle.check();
    await expect(h1).toHaveCSS('color', 'rgb(255, 0, 0)');
    await expect(page.locator('header.toolbar')).toBeVisible();
    // Before the reader's own CSS, so that one wins where they clash.
    expect(
      await page.evaluate(() => {
        const folder = document.getElementById('mdb-folder-css')!;
        const custom = document.getElementById('mdb-custom-css')!;
        return folder.compareDocumentPosition(custom) & Node.DOCUMENT_POSITION_FOLLOWING;
      }),
    ).toBeTruthy();
    await page.keyboard.press('Escape');

    // Opened from the sidebar, the root stays: the subfolder's CSS beats the root's.
    await page.locator('#mdb-files details[data-dir="sub"] > summary').click();
    await page.locator('#mdb-files [data-path="sub/doc.md"]').click();
    await expect(h1).toHaveText('Deep');
    await expect(h1).toHaveCSS('color', 'rgb(0, 0, 255)');
    // A folder without one falls back to the root's.
    await page.locator('#mdb-files details[data-dir="other"] > summary').click();
    await page.locator('#mdb-files [data-path="other/doc.md"]').click();
    await expect(h1).toHaveText('Other');
    await expect(h1).toHaveCSS('color', 'rgb(255, 0, 0)');

    // Switched off again: the stylesheet goes, here and in another tab.
    const other = await context.newPage();
    await other.goto(fileUrl(dir, 'README.md'));
    await expect(other.locator('.markdown-body h1')).toHaveCSS('color', 'rgb(255, 0, 0)');
    await page.locator('.font-settings-toggle').click();
    await toggle.uncheck();
    await expect(page.locator('#mdb-folder-css')).toHaveCount(0);
    await expect(h1).not.toHaveCSS('color', 'rgb(255, 0, 0)');
    await expect(other.locator('#mdb-folder-css')).toHaveCount(0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('shows the path from the listed root as a breadcrumb on a file:// page', async ({ context }) => {
  const dir = await makeFolder({ 'README.md': '# Top', 'sub dir/deep #1.md': '# Deep' });
  try {
    const page = await context.newPage();
    await page.goto(fileUrl(dir, 'README.md'));
    const crumbs = page.locator('.breadcrumb li');
    await expect(crumbs).toHaveText([path.basename(dir), 'README.md']); // the tab's root is this file's folder
    // Opened from the sidebar, the root stays: the path is shown from it.
    await page.locator('#mdb-files details[data-dir="sub dir"] > summary').click();
    await page.locator('#mdb-files [data-path="sub dir/deep #1.md"]').click();
    await expect(page.locator('.markdown-body h1')).toHaveText('Deep');
    await expect(crumbs).toHaveText([path.basename(dir), 'sub dir', 'deep #1.md']);
    await page.locator('#mdb-files details[data-dir="sub dir"] > summary').click(); // collapse it
    await page.locator('.toolbar button[aria-controls="mdb-files"]').click(); // the skip link targets it too
    await expect(page.locator('#mdb-files')).toBeHidden();
    const crumb = page.locator('.breadcrumb button[data-dir="sub dir"]');
    await expect(crumb).toHaveAttribute('title', 'ファイル一覧で「sub dir」を表示');
    await crumb.click();
    await expect(page.locator('#mdb-files')).toBeVisible();
    await expect(page.locator('#mdb-files details[data-dir="sub dir"]')).toHaveJSProperty('open', true);
    await expect(page.locator('#mdb-files details[data-dir="sub dir"] > summary')).toBeFocused();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// #224: the viewer shows HTML documents in its sandbox page (manifest "sandbox"), where the
// extension pages' CSP doesn't apply: the document's inline script runs, cut off from the viewer.
// The document's own scripts run (inline, and the folder's, inlined as data: URLs), but not the
// ones it loads from the internet: the sandbox CSP's script-src keeps remote code out of the
// extension (1.15.1). The remote script is served here, so only the CSP can stop it.
test('shows an HTML document in the viewer with its scripts, isolated from the extension', async ({ context, extensionId }) => {
  let remoteRequested = false;
  await context.route('https://cdn.example.test/**', (route) => {
    remoteRequested = true;
    return route.fulfill({
      contentType: 'text/javascript',
      body: "document.getElementById('remote').textContent = 'ran';",
    });
  });
  const viewer = await context.newPage();
  await viewer.addInitScript(() => {
    const files: Record<string, string> = {
      'README.md': '# Top',
      'app.js': "document.getElementById('local').textContent = 'ran';",
      'report.html':
        '<!doctype html><html><head><title>Report</title></head><body><h1>Report</h1><p id="out">not run</p>' +
        '<p id="local">not run</p><p id="remote">not run</p><script>' +
        "var r = 'isolated'; try { chrome.storage.local; parent.document.title; r = 'reached'; } catch (e) {}" +
        "document.getElementById('out').textContent = r;</script>" +
        '<script src="app.js"></script><script src="https://cdn.example.test/lib.js"></script>' +
        '<p id="end">not run</p><script>document.getElementById(\'end\').textContent = \'ran\';</script></body></html>',
    };
    Object.assign(window, {
      showDirectoryPicker: async () => {
        const root = await navigator.storage.getDirectory();
        await root.removeEntry('folder', { recursive: true }).catch(() => {});
        const dir = await root.getDirectoryHandle('folder', { create: true });
        for (const [name, text] of Object.entries(files)) {
          const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
          await w.write(text);
          await w.close();
        }
        return dir;
      },
    });
  });
  await viewer.goto(`chrome-extension://${extensionId}/index.html`);
  await viewer.locator('#mdb-open-dir').click();
  await expect(viewer.locator('.markdown-body h1')).toHaveText('Top');
  await viewer.locator('#mdb-files [data-path="report.html"]').click();
  const frame = viewer.frameLocator('iframe.html-frame');
  await expect(frame.locator('h1')).toHaveText('Report');
  await expect(frame.locator('#out')).toHaveText('isolated');
  await expect(frame.locator('#local')).toHaveText('ran');
  // Scripts run in order: the last one ran, so the remote one before it was tried already.
  await expect(frame.locator('#end')).toHaveText('ran');
  await expect(frame.locator('#remote')).toHaveText('not run');
  expect(remoteRequested).toBe(false);
});

// #247: the first draw of a file page is off screen; a theme change during it found no diagram or
// themed image in the page to redraw. page.route can't hold the extension's chunks back, but the
// CDP Fetch domain sees (and can pause) their requests.
test('redraws diagrams and themed images when the theme changes during the first draw of a file page', async ({ context, workdir }) => {
  await fs.writeFile(
    path.join(workdir, 'docs/race247.md'),
    [
      '# Race',
      '![light](../img/diagram.svg#gh-light-mode-only)',
      '![dark](../img/loading.gif#gh-dark-mode-only)',
      '```mermaid\npie title Pets\n  "Dogs" : 3\n  "Cats" : 2\n```',
    ].join('\n\n'),
  );
  const page = await context.newPage();
  await page.emulateMedia({ colorScheme: 'light' });
  const cdp = await context.newCDPSession(page);
  const held: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  cdp.on('Fetch.requestPaused', async (e) => {
    // The page's own chunks are needed before anything is drawn: only what is requested once the
    // toolbar is up (Mermaid, highlight languages) is held, which is while the first draw runs.
    if ((await page.locator('.font-settings-toggle').count()) > 0) {
      held.push(e.request.url);
      await gate;
    }
    await cdp.send('Fetch.continueRequest', { requestId: e.requestId }).catch(() => {});
  });
  await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'chrome-extension://*/assets/*.js' }] });
  try {
    const loading = page.goto(fileUrl(workdir, 'docs/race247.md'));
    await expect.poll(() => held.length).toBeGreaterThan(0);
    // The OS theme turns dark while the diagram's code is held back.
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect.poll(() => page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(true);
    release();
    await loading;
    await expect(page.locator('.markdown-body h1')).toHaveText('Race');
    await expect(page.locator('img[alt="dark"]')).toBeVisible();
    await expect(page.locator('img[alt="light"]')).toBeHidden();
    // Drawn dark: a screen copy and a print copy.
    await expect(page.locator('.diagram-mermaid .diagram-screen svg')).toHaveCount(1);
  } finally {
    release(); // a failed expectation must not leave the page's requests paused
  }
});
