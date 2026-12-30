/**
 * Local, deterministic browser smoke for Tutti's most fragile posting boundary.
 *
 * This launches a fresh Chromium profile with the built MV3 extension loaded,
 * sends every connection of that browser to a local mock server (Playwright
 * routing misses tabs that the extension opens), then exercises:
 *   1. X popup/background/content thread preview via chrome.runtime.sendMessage,
 *      and a single post whose hashtag character lands twice on the first try
 *   2. Options API credential editor rendering
 *   3. X popup UI preview submission
 *   4. Mastodon executePostFlow preview
 *   5. Mastodon Post button that becomes ready before / after the post deadline
 *   6. Instagram executeMultiStepFlow wizard preview
 *   7. Mastodon real-post flow on a page that is replaced while loading
 *   8. Mastodon image-only post when the first page never shows its composer
 *
 * It does not log in to or post to any real SNS. On failure, artifacts are
 * written under .tmp/e2e-smoke-*.
 */

import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:https';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..');
const extensionDir = resolve(repoRoot, '.output', 'chrome-mv3');
const artifactRoot = resolve(repoRoot, '.tmp');
const fixtureRoot = resolve(repoRoot, 'scripts', 'e2e', 'fixtures');
const mockMastodonHtml = await readFile(resolve(fixtureRoot, 'mock-mastodon-compose.html'), 'utf8');
const mockInstagramHtml = await readFile(resolve(fixtureRoot, 'mock-instagram-wizard.html'), 'utf8');
const fixtureImageData =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const MASTODON_IMAGE_COMPOSER = `<!doctype html><title>Mock Mastodon Compose</title>
  <form class="compose-form">
    <textarea class="autosuggest-textarea__textarea"></textarea>
    <input type="file" multiple><div id="previews"></div>
    <button class="button" type="submit" disabled>Publish</button>
  </form>
  <script>
    const form = document.querySelector('form');
    form.querySelector('input').addEventListener('change', (event) => {
      const image = document.createElement('img');
      image.src = URL.createObjectURL(event.target.files[0]);
      document.querySelector('#previews').append(image);
      form.querySelector('button').disabled = false;
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      fetch('/api/v1/statuses', { method: 'POST', body: '{}' });
    });
  </script>`;
const REPLACED_PAGE_TEXT = 'tutti mock replaced page';
const mockMastodonPosts = [];
let replacedPageLoads = 0;
/** Number of image-only composer pages served; null while that case is not running. */
let emptyComposerLoads = null;
const OFFLINE_MARKER = 'tutti mock server: no such page';

const selectedPlatforms = {
  x: true,
  bluesky: false,
  threads: false,
  mastodon: false,
  misskey: false,
  tumblr: false,
  pixiv: false,
  deviantart: false,
  instagram: false,
  tiktok: false,
  youtube: false,
};

if (!existsSync(extensionDir)) {
  console.error(`[mock-smoke] missing extension output: ${extensionDir}`);
  console.error('[mock-smoke] Run `npm run build` first.');
  process.exit(2);
}

await mkdir(artifactRoot, { recursive: true });
const userDataDir = await mkdtemp(join(tmpdir(), 'tutti-mock-smoke-profile-'));
const artifactDir = await mkdtemp(join(artifactRoot, 'e2e-smoke-'));

let context;
let mockServer;
let popupPage;
const failures = [];

try {
  mockServer = await startMockServer();
  context = await launchExtensionContext(userDataDir, mockServer.address().port);
  context.setDefaultTimeout(30_000);
  await assertBrowserIsOffline(context);

  const extensionId = await detectExtensionId(context);
  console.log(`[mock-smoke] extension id=${extensionId}`);
  popupPage = await openExtensionPage(context, extensionId, 'history.html');
  await resetExtensionStorage(popupPage);
  await ensureMockXComposePage(context);

  await runRuntimePreviewSmoke(context, popupPage);
  await runXDoubledCharacterSmoke(context);
  await runOptionsCredentialEditorSmoke(context, extensionId);
  await runPopupPreviewSmoke(context, extensionId);
  await runMastodonSimplePreviewSmoke(context, popupPage);
  await runMastodonDeadlineSmoke(context, popupPage);
  await runInstagramWizardPreviewSmoke(context, popupPage);
  // Last: a real-post run adds a history entry, which the previews must not.
  await runMastodonSinglePostSmoke(context, popupPage);
  await runMastodonMissingComposerSmoke(context, popupPage);

  console.log('[mock-smoke] PASS');
} catch (error) {
  failures.push(error instanceof Error ? error.stack ?? error.message : String(error));
  await dumpArtifacts(context, popupPage, artifactDir, failures).catch((dumpError) => {
    console.error('[mock-smoke] artifact dump failed:', dumpError);
  });
  console.error(`[mock-smoke] FAIL. Artifacts: ${artifactDir}`);
  throw error;
} finally {
  await context?.close().catch(() => {});
  mockServer?.close();
  mockServer?.closeAllConnections();
  await rm(userDataDir, { recursive: true, force: true });
  if (failures.length === 0) {
    await rm(artifactDir, { recursive: true, force: true });
  }
}

async function launchExtensionContext(profileDir, mockPort) {
  console.log(`[mock-smoke] launching Chromium profile=${profileDir}`);
  return await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: { width: 1280, height: 900 },
    args: [
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      `--host-resolver-rules=MAP * 127.0.0.1:${mockPort}`,
      '--ignore-certificate-errors',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });
}

/** Answers for every host. Only the mocked SNS hosts get a page; the rest get 404. */
async function startMockServer() {
  const pages = {
    'x.com': mockXComposeHtml(),
    'twitter.com': mockXComposeHtml(),
    'mastodon.social': mockMastodonHtml,
    'www.instagram.com': mockInstagramHtml,
    'instagram.com': mockInstagramHtml,
  };
  const server = createServer(await createThrowawayCertificate(), (request, response) => {
    if (request.headers.host === 'mastodon.social' && serveReplacedMastodonPage(request, response)) return;
    const body = pages[request.headers.host];
    response.writeHead(body ? 200 : 404, { 'content-type': 'text/html' });
    response.end(body ?? OFFLINE_MARKER);
  });
  await new Promise((done, fail) => server.once('error', fail).listen(0, '127.0.0.1', done));
  return server;
}

async function createThrowawayCertificate() {
  const dir = await mkdtemp(join(tmpdir(), 'tutti-mock-cert-'));
  const gitOpenssl = 'C:/Program Files/Git/usr/bin/openssl.exe';
  try {
    execFileSync(existsSync(gitOpenssl) ? gitOpenssl : 'openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=mock.invalid',
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    ], { stdio: 'pipe' });
    return { key: await readFile(join(dir, 'key.pem')), cert: await readFile(join(dir, 'cert.pem')) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A .invalid name never resolves, so an answer proves the mapping is active. */
async function assertBrowserIsOffline(ctx) {
  const page = await ctx.newPage();
  await page.goto('https://offline-check.invalid/', { waitUntil: 'domcontentloaded' });
  assert((await page.content()).includes(OFFLINE_MARKER), 'browser is not limited to the mock server');
  await page.close();
}

async function detectExtensionId(ctx) {
  for (let i = 0; i < 300; i += 1) {
    for (const worker of ctx.serviceWorkers()) {
      const match = worker.url().match(/^chrome-extension:\/\/([a-z]+)\//);
      if (match?.[1]) return match[1];
    }
    await sleep(200);
  }
  throw new Error('extension service worker not detected');
}

async function openExtensionPage(ctx, extensionId, path) {
  const page = await ctx.newPage();
  page.on('console', (message) => {
    const text = message.text();
    if (/tutti|mock-smoke|error|warn/i.test(text)) {
      console.log(`[browser:${message.type()}] ${text}`);
    }
  });
  await page.goto(`chrome-extension://${extensionId}/${path}`, { waitUntil: 'domcontentloaded' });
  return page;
}

async function resetExtensionStorage(page) {
  await page.evaluate(async ({ selectedPlatforms, seedHistory }) => {
    await chrome.storage.local.clear();
    await chrome.storage.sync.clear();
    if (chrome.storage.session) await chrome.storage.session.clear();
    await chrome.storage.sync.set({
      settings: {
        autoPost: false,
        autoOpenPostUrl: 'never',
        selectorOverrideUrl: '',
        displayMode: 'popup',
        logLevel: 'INFO',
        uiLanguage: 'en',
      },
    });
    await chrome.storage.local.set({
      selectedPlatforms,
      lastSeenUsers: { x: '@mockuser' },
      postHistory: [seedHistory],
    });
  }, { selectedPlatforms, seedHistory: seedHistoryEntry() });
}

async function runRuntimePreviewSmoke(ctx, page) {
  console.log('[mock-smoke] runtime preview smoke');
  const text = twoChunkText('runtime');
  const response = await requestPreview(page, 'x', text);
  const result = response?.results?.[0];
  assert(result?.success === true, `runtime preview did not succeed: ${JSON.stringify(response)}`);
  assert(result.preview === true, `runtime preview result missing preview=true: ${JSON.stringify(result)}`);
  assert(!result.url, `runtime preview result carried a URL: ${JSON.stringify(result)}`);
  await assertXThreadDraft(ctx, text, 'runtime preview');

  const history = await getPostHistory(page);
  assert(history.length === 1 && history[0]?.id === 'seed-history', `preview changed history: ${JSON.stringify(history)}`);

  const bgState = await getBackgroundState(page);
  assert(bgState?.posting === false, `background still posting: ${JSON.stringify(bgState)}`);
  assert(bgState?.postingState?.done === true, `background posting state not done: ${JSON.stringify(bgState)}`);
  assert(bgState.postingState.results[0]?.preview === true, `background retained non-preview result: ${JSON.stringify(bgState)}`);

  await page.evaluate(() => chrome.runtime.sendMessage({ type: 'CLEAR_POSTING_STATE' }));
}

/** tutti-issues#153: one doubled "#" must be repaired, not end the post. */
async function runXDoubledCharacterSmoke(ctx) {
  console.log('[mock-smoke] X doubled character smoke');
  const page = await ctx.newPage();
  await page.goto('https://x.com/compose/post?doubled', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    let doubled = false;
    document.addEventListener('input', (event) => {
      if (doubled || event.data !== '#') return;
      doubled = true;
      // Chrome refuses an execCommand inside another one, so wait for this one to end.
      setTimeout(() => document.execCommand('insertText', false, '#'));
    }, true);
    const seen = [];
    new MutationObserver(() => seen.push(window.__tuttiMockXState().chunks.join('')))
      .observe(document.body, { childList: true, characterData: true, subtree: true });
    window.__tuttiWasDoubled = () => seen.some((value) => value.includes('##'));
  });
  const text = `Try it yourself. #mock ${Date.now()}`;
  await popupPage.evaluate(async ({ url, text }) => {
    const tab = (await chrome.tabs.query({})).find((candidate) => candidate.url === url);
    void chrome.tabs.sendMessage(tab.id, {
      type: 'POST_TO_PLATFORM', platform: 'x', text, dryRun: false, deadlineAt: Date.now() + 60_000,
    }).catch(() => {});
  }, { url: page.url(), text });
  // The mock never confirms the post, so look at the click instead of the result.
  await page.waitForFunction(() => window.__tuttiMockXState().submitClicks > 0, null, { timeout: 60_000 })
    .catch(() => {});
  await sleep(1_000);
  const state = await page.evaluate(() => ({ ...window.__tuttiMockXState(), doubled: window.__tuttiWasDoubled() }));
  assert(
    state.doubled && state.submitClicks === 1 && state.chunks.join('') === text,
    `doubled character was not repaired and posted once: ${JSON.stringify(state)}`,
  );
  await page.close();
}

async function runOptionsCredentialEditorSmoke(ctx, extensionId) {
  console.log('[mock-smoke] Options API credential editor smoke');
  const page = await openExtensionPage(ctx, extensionId, 'options.html');
  const providerIds = ['bluesky', 'mastodon', 'misskey'];
  for (const provider of providerIds) {
    await page.locator(`#api-${provider}-primary`).waitFor();
    await page.locator(`#api-${provider}-secret`).waitFor();
  }
  assert(
    await page.locator('button', { hasText: 'Test & Save' }).count() === providerIds.length,
    'Options did not render one shared credential editor per provider',
  );
  assert(
    await page.locator('#api-mastodon-primary').inputValue() === 'https://mastodon.social',
    'Options did not preserve the Mastodon default instance',
  );
  assert(
    await page.locator('#api-misskey-primary').inputValue() === 'https://misskey.io',
    'Options did not preserve the Misskey default instance',
  );
  await page.close();
}

async function runPopupPreviewSmoke(ctx, extensionId) {
  console.log('[mock-smoke] popup UI preview smoke');
  await ensureMockXComposePage(ctx);
  const page = await openExtensionPage(ctx, extensionId, 'popup.html');
  await page.waitForSelector('textarea');
  await acceptResponsibleUseIfShown(page);
  await waitForSelectedPlatforms(page, ['X']);

  const text = twoChunkText('popup');
  await page.locator('textarea').fill(text);
  await page.locator('button[title="Ctrl/Cmd + Enter"]').click();

  const doneState = await waitForBackgroundDone(page);
  const result = doneState.postingState.results[0];
  assert(result?.success === true, `popup preview did not succeed: ${JSON.stringify(doneState)}`);
  assert(result.preview === true, `popup preview result missing preview=true: ${JSON.stringify(result)}`);
  assert(!result.url, `popup preview result carried a URL: ${JSON.stringify(result)}`);
  await assertXThreadDraft(ctx, text, 'popup preview');

  const textareaValue = await page.locator('textarea').inputValue();
  assert(textareaValue === text, 'popup preview cleared the visible draft text');
  await page.waitForTimeout(500);
  const draft = await page.evaluate(() => chrome.storage.session.get('draft'));
  assert(draft?.draft?.text === text, `popup preview did not retain session draft: ${JSON.stringify(draft)}`);

  const history = await getPostHistory(page);
  assert(history.length === 1 && history[0]?.id === 'seed-history', `popup preview changed history: ${JSON.stringify(history)}`);
}

async function runMastodonSimplePreviewSmoke(ctx, extensionPage) {
  console.log('[mock-smoke] Mastodon simple-flow preview smoke');
  const text = `tutti mock mastodon simple ${Date.now()}`;
  const page = await ensureMockMastodonComposePage(ctx, text);
  const response = await requestPreview(extensionPage, 'mastodon', text);
  const result = response?.results?.[0];
  assertPreviewResult(result, 'mastodon');
  assert(
    result.flow?.lastCompletedStep === 'wait-submit',
    `Mastodon simple flow did not reach submit control: ${JSON.stringify(result)}`,
  );

  const state = await page.evaluate(() => window.__tuttiMockMastodonState);
  assert(state?.text === text, `Mastodon text was not injected: ${JSON.stringify(state)}`);
  assert(state?.submitClicks === 0, `Mastodon preview clicked submit: ${JSON.stringify(state)}`);
  await assertSeedHistoryUnchanged(extensionPage, 'Mastodon preview');
}

/** The mock Post button wakes up after 3 s; only a run whose deadline is later may click it. */
async function runMastodonDeadlineSmoke(ctx, extensionPage) {
  console.log('[mock-smoke] Mastodon post deadline smoke');
  const start = async (label, budgetMs) => {
    const text = `tutti mock deadline ${label} ${Date.now()}`;
    const page = await ensureMockMastodonComposePage(ctx, text);
    await page.evaluate(() => {
      const button = document.querySelector('button[type="submit"]');
      button.disabled = true;
      setTimeout(() => { button.disabled = false; }, 3_000);
    });
    await extensionPage.evaluate(async ({ url, text, budgetMs }) => {
      const tab = (await chrome.tabs.query({})).find((candidate) => candidate.url === url);
      void chrome.tabs.sendMessage(tab.id, {
        type: 'POST_TO_PLATFORM',
        platform: 'mastodon',
        text,
        dryRun: false,
        deadlineAt: Date.now() + budgetMs,
      }).catch(() => {});
    }, { url: page.url(), text, budgetMs });
    return { page, text };
  };
  const late = await start('late', 2_000);
  const inTime = await start('in-time', 60_000);
  // The late run started first, so it had its chance once the other one clicked.
  await inTime.page.waitForFunction(() => window.__tuttiMockMastodonState.submitClicks > 0, null, { timeout: 20_000 });
  await sleep(3_000);
  for (const [run, clicks] of [[late, 0], [inTime, 1]]) {
    const state = await run.page.evaluate(() => window.__tuttiMockMastodonState);
    assert(
      state.text === run.text && state.submitClicks === clicks,
      `expected ${clicks} Post click(s) for "${run.text}": ${JSON.stringify(state)}`,
    );
    await run.page.close();
  }
}

/**
 * The page reloads itself right after loading and the second copy arrives
 * slowly. The background then finds no receiver and injects the page script,
 * and the manifest's own copy starts too. One post request must send one post.
 */
async function runMastodonSinglePostSmoke(ctx, extensionPage) {
  console.log('[mock-smoke] Mastodon single post smoke');
  const injected = [];
  const onConsole = (message) => {
    if (message.text().includes('content scripts injected')) injected.push(message.text());
  };
  const worker = ctx.serviceWorkers()[0];
  worker.on('console', onConsole);
  await extensionPage.evaluate((message) => chrome.runtime.sendMessage(message), {
    type: 'POST_REQUEST',
    requestId: crypto.randomUUID(),
    intent: 'new',
    text: REPLACED_PAGE_TEXT,
    platforms: ['mastodon'],
    autoPost: true,
  });
  const giveUpAt = Date.now() + 30_000;
  while (mockMastodonPosts.length === 0 && Date.now() < giveUpAt) await sleep(200);
  await sleep(4_000);
  worker.off('console', onConsole);
  assert(mockMastodonPosts.length === 1, `expected one Mastodon post, got ${mockMastodonPosts.length}`);
  assert(
    injected.length > 0 && replacedPageLoads === 1,
    `one post, but the double script load was not reproduced: injected=${injected.length} tabs=${replacedPageLoads}`,
  );
  const { postingState } = await waitForBackgroundDone(extensionPage);
  assert(postingState.results?.[0]?.success, `Mastodon post failed: ${JSON.stringify(postingState.results)}`);
}

/** tutti-issues#154: the first page stays empty, so the image post needs a second page. */
async function runMastodonMissingComposerSmoke(ctx, extensionPage) {
  console.log('[mock-smoke] Mastodon missing composer smoke');
  const postsBefore = mockMastodonPosts.length;
  const requestId = crypto.randomUUID();
  emptyComposerLoads = 0;
  await extensionPage.evaluate((message) => chrome.runtime.sendMessage(message), {
    type: 'POST_REQUEST',
    requestId,
    intent: 'new',
    text: '',
    images: [{ name: 'test-image.png', type: 'image/png', data: fixtureImageData }],
    platforms: ['mastodon'],
    autoPost: true,
  });
  const giveUpAt = Date.now() + 110_000;
  let state;
  do {
    await sleep(500);
    state = await getBackgroundState(extensionPage, requestId);
  } while (mockMastodonPosts.length === postsBefore && !state?.postingState?.done && Date.now() < giveUpAt);
  await sleep(2_000);
  const pages = emptyComposerLoads;
  emptyComposerLoads = null;
  assert(
    mockMastodonPosts.length === postsBefore + 1 && pages === 2,
    `expected 1 post from the second page: posts=${mockMastodonPosts.length - postsBefore} ` +
    `pages=${pages} ${JSON.stringify(state?.postingState?.results)}`,
  );
}

function serveReplacedMastodonPage(request, response) {
  const url = new URL(request.url, 'https://mastodon.social');
  if (emptyComposerLoads !== null && request.method === 'GET' && url.pathname === '/share') {
    emptyComposerLoads += 1;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end(emptyComposerLoads === 1
      ? '<!doctype html><title>Mock Mastodon Compose</title><div id="mastodon-compose"></div>'
      : MASTODON_IMAGE_COMPOSER);
    return true;
  }
  if (request.method === 'POST' && url.pathname === '/api/v1/statuses') {
    mockMastodonPosts.push(Date.now());
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      id: '1001',
      url: 'https://mastodon.social/@mock/1001',
      content: `<p>${REPLACED_PAGE_TEXT}</p>`,
      created_at: new Date().toISOString(),
    }));
    return true;
  }
  if (url.searchParams.get('text') !== REPLACED_PAGE_TEXT) return false;
  const replaced = url.searchParams.has('replaced');
  if (!replaced) replacedPageLoads += 1;
  // Slow enough that the background is already waiting for this first load.
  setTimeout(() => sendReplacedMastodonPage(response, replaced), replaced ? 0 : 500);
  return true;
}

function sendReplacedMastodonPage(response, replaced) {
  response.writeHead(200, { 'content-type': 'text/html' });
  response.write(`<!doctype html><title>Mock Mastodon Compose</title><script>
    if (${!replaced}) addEventListener('load', () => setTimeout(() => location.replace(location.href + '&replaced=1'), 20));
  </script>`);
  setTimeout(() => response.end(`
    <textarea class="autosuggest-textarea__textarea"></textarea>
    <button class="button" type="submit">Publish</button>
    <script>document.querySelector('button').addEventListener('click', () => {
      fetch('/api/v1/statuses', {
        method: 'POST',
        body: JSON.stringify({ status: document.querySelector('textarea').value }),
      });
    });</script>`), replaced ? 1_500 : 0);
}

async function ensureMockMastodonComposePage(ctx, text) {
  const url = `https://mastodon.social/share?text=${encodeURIComponent(text)}`;
  const existing = ctx.pages().find((page) => page.url() === url);
  const page = existing ?? await ctx.newPage();
  if (!existing) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  }
  const title = await page.title().catch(() => '');
  assert(
    title === 'Mock Mastodon Compose',
    `mock Mastodon route did not load, title="${title}", url=${page.url()}`,
  );
  await page.waitForSelector('textarea.autosuggest-textarea__textarea');
  return page;
}

async function runInstagramWizardPreviewSmoke(ctx, extensionPage) {
  console.log('[mock-smoke] Instagram wizard preview smoke');
  const text = `tutti mock instagram wizard ${Date.now()}`;
  const page = await ensureMockInstagramPage(ctx);
  await page.evaluate(() => {
    setTimeout(() => document.dispatchEvent(new Event('mock-render-sidebar')), 2500);
  });
  const response = await withTimeout(
    extensionPage.evaluate(async ({ text, imageData }) => {
      const tabs = await chrome.tabs.query({ url: ['https://www.instagram.com/*'] });
      const tab = tabs.find((candidate) => candidate.title === 'Mock Instagram Wizard');
      if (typeof tab?.id !== 'number') throw new Error('mock Instagram tab not found');
      return await chrome.tabs.sendMessage(tab.id, {
        type: 'POST_TO_PLATFORM',
        platform: 'instagram',
        text,
        images: [{
          name: 'test-image.png',
          type: 'image/png',
          data: imageData,
        }],
        dryRun: true,
      });
    }, { text, imageData: fixtureImageData }),
    60_000,
    'Instagram wizard POST_TO_PLATFORM timed out',
  );

  const result = response;
  assertContentPreviewResult(result, 'instagram');
  assert(
    result.flow?.lastCompletedStep === 'wait-submit',
    `Instagram wizard did not reach Share: ${JSON.stringify(result)}`,
  );

  const state = await page.evaluate(() => window.__tuttiMockInstagramState);
  assert(state?.fileCount === 1, `Instagram image was not injected: ${JSON.stringify(state)}`);
  assert(state?.caption === text, `Instagram caption was not injected: ${JSON.stringify(state)}`);
  assert(
    JSON.stringify(state?.transitions) === JSON.stringify([
      'create',
      'file-selected',
      'crop-original-open',
      'crop-original',
      'crop-next',
      'edit-next',
      'caption-input',
    ]),
    `Instagram wizard transitions changed: ${JSON.stringify(state)}`,
  );
  assert(state?.shareClicks === 0, `Instagram preview clicked Share: ${JSON.stringify(state)}`);
  const shareOutline = await page.locator('#share').evaluate((element) => element.style.outline);
  assert(/dashed/.test(shareOutline), `Instagram Share was not highlighted: ${shareOutline}`);
  await assertSeedHistoryUnchanged(extensionPage, 'Instagram preview');
}

async function ensureMockInstagramPage(ctx) {
  const url = 'https://www.instagram.com/';
  const existing = ctx.pages().find((page) => page.url() === url);
  const page = existing ?? await ctx.newPage();
  if (!existing) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
  }
  const title = await page.title().catch(() => '');
  assert(
    title === 'Mock Instagram Wizard',
    `mock Instagram route did not load, title="${title}", url=${page.url()}`,
  );
  return page;
}

function assertPreviewResult(result, platform) {
  assert(result?.platform === platform, `${platform} result missing: ${JSON.stringify(result)}`);
  assert(result.success === true, `${platform} preview did not succeed: ${JSON.stringify(result)}`);
  assert(result.preview === true, `${platform} preview missing preview=true: ${JSON.stringify(result)}`);
  assertPreviewFlow(result, platform);
}

function assertContentPreviewResult(result, platform) {
  assert(result?.platform === platform, `${platform} result missing: ${JSON.stringify(result)}`);
  assert(result.success === true, `${platform} preview did not succeed: ${JSON.stringify(result)}`);
  assertPreviewFlow(result, platform);
}

function assertPreviewFlow(result, platform) {
  assert(result.flow?.mode === 'preview', `${platform} preview flow mode missing: ${JSON.stringify(result)}`);
  assert(result.flow?.submitReached === false, `${platform} preview reached submit: ${JSON.stringify(result)}`);
  assert(!result.url, `${platform} preview carried a URL: ${JSON.stringify(result)}`);
}

async function assertSeedHistoryUnchanged(page, label) {
  const history = await getPostHistory(page);
  assert(
    history.length === 1 && history[0]?.id === 'seed-history',
    `${label} changed history: ${JSON.stringify(history)}`,
  );
}

async function waitForSelectedPlatforms(page, expectedNames) {
  await page.waitForFunction((expected) => {
    const checkedNames = Array.from(document.querySelectorAll('label'))
      .map((label) => {
        const input = label.querySelector('input[type="checkbox"]');
        const name = label.querySelector('.font-medium')?.textContent?.trim();
        return input?.checked && name ? name : null;
      })
      .filter(Boolean);
    return JSON.stringify(checkedNames) === JSON.stringify(expected);
  }, expectedNames);
}

async function acceptResponsibleUseIfShown(page) {
  const accept = page.getByRole('button', { name: /I understand|理解しました/ });
  if (await accept.count()) {
    await accept.first().click();
    await page.waitForFunction(() => {
      const settings = chrome.storage.sync.get('settings');
      return settings.then((stored) => (stored.settings?.responsibleUseAcceptedVersion ?? 0) >= 2);
    });
  }
}

async function ensureMockXComposePage(ctx) {
  const existing = ctx.pages().find((page) => page.url() === 'https://x.com/compose/post');
  const page = existing ?? await ctx.newPage();
  if (!existing) {
    await page.goto('https://x.com/compose/post', { waitUntil: 'domcontentloaded' });
  }
  const title = await page.title().catch(() => '');
  assert(title === 'Mock X Compose', `mock X route did not load, title="${title}", url=${page.url()}`);
  await page.waitForSelector('[data-testid="tweetTextarea_0"]');
  return page;
}

/** The mock composer must hold the whole text as a numbered two-post thread, not submitted. */
async function assertXThreadDraft(ctx, text, label) {
  const states = [];
  for (const page of ctx.pages()) {
    if (new URL(page.url()).hostname !== 'x.com') continue;
    states.push(await page.evaluate(() => window.__tuttiMockXState()));
  }
  assert(states.every((state) => state.submitClicks === 0), `${label} clicked Post: ${JSON.stringify(states)}`);
  const compact = (value) => value.replace(/\s+/g, '');
  const filled = states.some(({ chunks }) => chunks.length === 2 &&
    chunks.every((chunk, index) => chunk.startsWith(`(${index + 1}/2) `)) &&
    compact(chunks.map((chunk) => chunk.slice('(1/2) '.length)).join('')) === compact(text));
  assert(filled, `${label} did not fill the X thread: ${JSON.stringify(states)}`);
}

async function requestPreview(page, platform, text) {
  const requestId = crypto.randomUUID();
  const response = await withTimeout(
    page.evaluate((message) => chrome.runtime.sendMessage(message), {
      type: 'POST_REQUEST',
      requestId,
      intent: 'new',
      text,
      platforms: [platform],
      autoPost: false,
    }),
    45_000,
    `${platform} POST_REQUEST timed out`,
  );
  if (!response?.accepted) return response; // synchronous or rejected request
  assert(response.requestId === requestId, `${platform} preview acknowledgement ID mismatch`);
  const state = await waitForBackgroundDone(page, requestId);
  return state.postingState;
}

async function waitForBackgroundDone(page, requestId) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 45_000) {
    const state = await getBackgroundState(page, requestId);
    if (state?.posting === false && state?.postingState?.done === true &&
        (!requestId || state.postingState.requestId === requestId)) return state;
    await sleep(250);
  }
  throw new Error(`background did not finish: ${JSON.stringify(await getBackgroundState(page))}`);
}

async function getBackgroundState(page, requestId) {
  return await page.evaluate((id) => chrome.runtime.sendMessage({ type: 'GET_BG_STATE', requestId: id }), requestId);
}

async function getPostHistory(page) {
  const stored = await page.evaluate(() => chrome.storage.local.get('postHistory'));
  return stored.postHistory ?? [];
}

async function dumpArtifacts(ctx, page, dir, errors) {
  await mkdir(dir, { recursive: true });
  const pages = ctx?.pages?.() ?? [];
  const pageInfo = [];
  for (let i = 0; i < pages.length; i += 1) {
    const target = pages[i];
    if (target.isClosed()) continue;
    pageInfo.push({
      index: i,
      url: target.url(),
      title: await target.title().catch(() => ''),
    });
    await target.screenshot({ path: join(dir, `page-${i}.png`), fullPage: true }).catch(() => {});
  }
  const state = page && !page.isClosed()
    ? {
        history: await getPostHistory(page).catch((e) => ({ error: String(e) })),
        bgState: await getBackgroundState(page).catch((e) => ({ error: String(e) })),
      }
    : {};
  await writeFile(join(dir, 'state.json'), JSON.stringify({ errors, pages: pageInfo, state }, null, 2), 'utf8');
}

function seedHistoryEntry() {
  return {
    version: 1,
    id: 'seed-history',
    textPreview: 'seed',
    text: 'seed',
    platforms: ['x'],
    results: { x: { success: true, confirmed: true, url: 'https://x.com/mockuser/status/1' } },
    hasMedia: false,
    timestamp: Date.now() - 60_000,
  };
}

function twoChunkText(label) {
  const prefix = `tutti mock ${label} ${Date.now()} `;
  return (prefix + '0123456789 '.repeat(40)).slice(0, 360);
}

/**
 * Follows the parts of X's composer that x.content.ts relies on: intent text
 * is prefilled, pasted text lands in Draft.js blocks after a short delay, and
 * every thread item has its own Add button, which inserts after that item.
 */
function mockXComposeHtml() {
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Mock X Compose</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 32px; }
    [role="dialog"] { width: 640px; border: 1px solid #ddd; padding: 16px; border-radius: 8px; }
    [contenteditable="true"] { min-height: 72px; border: 1px solid #aaa; padding: 8px; margin: 8px 0; white-space: pre-wrap; }
    button { min-width: 96px; min-height: 36px; margin-right: 8px; }
  </style>
</head>
<body>
  <header>
    <nav role="navigation">
      <a aria-label="Profile" role="link" href="/mockuser">Profile</a>
    </nav>
    <button data-testid="SideNav_AccountSwitcher_Button">
      <span data-testid="UserAvatar-Container-mockuser"></span>
    </button>
  </header>
  <main>
    <section role="dialog" aria-label="Compose post">
      <div id="items"></div>
      <input data-testid="fileInput" type="file" multiple style="display:none">
      <button data-testid="tweetButton" type="button" disabled>Post</button>
    </section>
  </main>
  <script>
    const items = document.querySelector('#items');
    const postButton = document.querySelector('[data-testid="tweetButton"]');
    const editors = () => Array.from(items.querySelectorAll('[role="textbox"]'));
    let submitClicks = 0;

    function readText(editor) {
      const blocks = Array.from(editor.querySelectorAll('[data-block="true"]'));
      return blocks.length ? blocks.map((block) => block.textContent).join('\\n') : editor.textContent;
    }
    function render(editor, text) {
      editor.replaceChildren(...text.split('\\n').map((line) => {
        const block = document.createElement('div');
        block.dataset.block = 'true';
        block.textContent = line;
        return block;
      }));
      refresh();
    }
    function refresh() {
      editors().forEach((editor, index) => editor.setAttribute('data-testid', 'tweetTextarea_' + index));
      postButton.disabled = editors().some((editor) => !readText(editor).trim());
    }
    function addItem(previous) {
      const item = document.createElement('section');
      item.innerHTML =
        '<div role="textbox" contenteditable="true" aria-label="Post text"></div>' +
        '<button data-testid="addButton" aria-label="Add post" type="button">+</button>';
      const [editor, addButton] = item.children;
      editor.addEventListener('paste', (event) => {
        event.preventDefault();
        const pasted = event.clipboardData.getData('text/plain');
        setTimeout(() => render(editor, readText(editor) + pasted), 50);
      });
      editor.addEventListener('input', refresh);
      addButton.addEventListener('click', () => addItem(item));
      addButton.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        addItem(item);
      });
      if (previous) previous.after(item);
      else items.append(item);
      refresh();
      editor.focus();
      return editor;
    }

    const first = addItem();
    const prefill = new URLSearchParams(location.search).get('text');
    if (prefill) render(first, prefill);
    postButton.addEventListener('click', () => { submitClicks += 1; });
    window.__tuttiMockXState = () => ({ chunks: editors().map(readText), submitClicks });
  </script>
</body>
</html>`;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function withTimeout(promise, timeoutMs, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
