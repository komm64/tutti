/**
 * Surface real-browser posting matrix.
 *
 * This attaches to the Surface browser session with Tutti loaded, opens the
 * extension popup context, and sends POST_REQUEST messages for the common draft
 * shapes. Default mode is preview: it must not click SNS post buttons, must not
 * return URLs, and must not write post history.
 *
 * Usage:
 *   $env:E2E_CDP = 'http://127.0.0.1:9223'
 *   $env:E2E_EXTENSION_ID = '<loaded-extension-id>' # optional if detectable
 *   node scripts/e2e/surface-posting-matrix.mjs --mode preview
 *
 *   node scripts/e2e/surface-posting-matrix.mjs --mode post --cases image-only,text-image --platforms x,bluesky,threads
 *   node scripts/e2e/surface-posting-matrix.mjs --mode preview --repeat 2
 *   node scripts/e2e/surface-posting-matrix.mjs --mode preview --case-timeout-ms 360000
 *   node scripts/e2e/surface-posting-matrix.mjs --mode post --cases text-video --platforms x --no-video-focus-interruption
 *
 * Both modes are rate-limited per platform by real-post-guard.mjs (daily cap and
 * minimum interval). Pass --allow-post-burst only when the user asked for it.
 *
 * Video cases require ffmpeg and ffprobe on the runner so each upload gets a
 * valid, visually unique fixture instead of repeatedly sending identical bytes.
 */

import { chromium } from 'playwright';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import {
  connectPlaywrightCdp,
  disconnectCdp,
  loadE2eFixture,
  resolveCdpEndpoint,
  resolveExtensionId,
  withTemporaryDirectory,
  withTimeout,
} from './cdp-harness.mjs';
import { createRealPostGuard, readAccountStops } from './real-post-guard.mjs';
import {
  createTimedOutSurfaceSummary,
  createXThreePartDraft,
  findExactPreviewDraftCandidate,
  formatSurfaceMatrixOutcome,
  hasSurfaceVideoPreview,
  normalizePreviewDraftText,
  matchesPreviewThread,
  validateSurfaceResultContract,
} from './surface-posting-matrix-contract.mjs';
import { createMisskeyPreviewUploadTracker } from './misskey-preview-cleanup.mjs';

const execFileAsync = promisify(execFile);

const ALL_PLATFORMS = [
  'x',
  'bluesky',
  'threads',
  'mastodon',
  'tumblr',
  'pixiv',
  'deviantart',
  'instagram',
  'tiktok',
  'youtube',
];

// misskey.io is intentionally outside the default live-account matrix. The
// retained integration can still be probed explicitly with --platforms
// misskey, but automated release runs must not exercise that account.
const OPTIONAL_PLATFORMS = ['misskey'];
const KNOWN_PLATFORMS = [...ALL_PLATFORMS, ...OPTIONAL_PLATFORMS];

const PLATFORM_KINDS = {
  x: ['text', 'image', 'shortVideo', 'longVideo'],
  bluesky: ['text', 'image', 'shortVideo', 'longVideo'],
  threads: ['text', 'image', 'shortVideo', 'longVideo'],
  mastodon: ['text', 'image', 'shortVideo', 'longVideo'],
  misskey: ['text', 'image', 'shortVideo', 'longVideo'],
  tumblr: ['text', 'image', 'shortVideo', 'longVideo'],
  pixiv: ['image'],
  deviantart: ['image'],
  instagram: ['image', 'shortVideo'],
  tiktok: ['shortVideo'],
  youtube: ['shortVideo'],
};

const PREVIEW_DRAFT_READERS = {
  x: {
    pageUrl: /^https:\/\/(?:www\.)?(?:x|twitter)\.com\//,
    selector:
      '[data-testid="tweetTextarea_0"][role="textbox"],' +
      '[data-testid="tweetTextarea_0"][contenteditable="true"]',
  },
  threads: {
    pageUrl: /^https:\/\/(?:www\.)?threads\.(?:com|net)\//,
    selector:
      '[role="dialog"] div[contenteditable="true"][role="textbox"],' +
      '[role="dialog"] div[contenteditable="plaintext-only"],' +
      '[role="alertdialog"] div[contenteditable="true"][role="textbox"],' +
      '[role="alertdialog"] div[contenteditable="plaintext-only"]',
  },
};

// tutti-issues#111: an RTL draft with emoji lines and Arabic hashtags broke
// X's segmented hashtag typing.
const arabicHashtagText = (stamp) => (
  `🔥 ملخص أهم أحداث الـ 24 ساعة ${stamp}\n` +
  '📅 الجمعة 23 أكتوبر 2026\n' +
  '📰 #دوري_روشن #عاجل #فيديو'
);

const CASES = {
  'text-thread-three': {
    requires: ['text'],
    platforms: ['x'],
    text: (stamp) => createXThreePartDraft(stamp).text,
    expectedXChunks: (stamp) => createXThreePartDraft(stamp).chunks,
    media: 'none',
    verifyPostingWindowPlatform: 'x',
    simulateUserBrowsing: true,
  },
  'text-only': {
    requires: ['text'],
    text: (stamp) => `tutti surface matrix text ${stamp}`,
    media: 'none',
    verifyPostingWindowPlatform: 'x',
    simulateUserBrowsing: true,
  },
  'text-emoji': {
    requires: ['text'],
    text: (stamp) => `tutti surface matrix emoji ${stamp} 😀 🎮 🧑‍💻 ❤️‍🔥 日本語`,
    media: 'none',
    verifyPreviewDraftText: true,
    verifyPublishedText: true,
  },
  'text-url': {
    requires: ['text'],
    text: (stamp) => (
      `tutti surface matrix URL card ${stamp}\n\n` +
      'This verifies Tumblr body validation after the editor converts a URL into a link preview card.\n\n' +
      'https://tutti.komm64.com/'
    ),
    media: 'none',
  },
  // tutti-issues#109: Tumblr rejected a body ending with "..." before media attach.
  'text-ellipsis-image': {
    requires: ['image'],
    text: (stamp) => `tutti surface matrix ellipsis ${stamp} ${'mnya '.repeat(12)}mnya...`,
    media: 'image',
  },
  'text-arabic-hashtags': {
    requires: ['text'],
    text: arabicHashtagText,
    media: 'none',
    verifyPreviewDraftText: true,
  },
  'text-arabic-hashtags-video': {
    requires: ['shortVideo'],
    platforms: ['x'],
    text: arabicHashtagText,
    media: 'video',
    postingWindowFocusPolicy: 'foreground-video',
    verifyPreviewDraftText: true,
    requirePreviewVideoAttachment: true,
  },
  'image-only': {
    requires: ['image'],
    text: () => '',
    media: 'image',
  },
  'text-image': {
    requires: ['image'],
    text: (stamp) => `tutti surface matrix image ${stamp} #tutti`,
    media: 'image',
    verifyPostingWindowPlatform: 'x',
    simulateUserBrowsing: true,
  },
  'text-four-images': {
    requires: ['image'],
    // Mirrors tutti-issues#93: one 463-character Threads chunk plus four images.
    text: (stamp) => (
      `tutti surface matrix four images ${stamp} ` +
      'four-image continuation and bounded timeout verification '.repeat(12)
    ).slice(0, 463),
    media: 'four-images',
  },
  // tutti-issues#94/#95: a 1220-character draft with four images split into
  // five Bluesky posts and three Threads posts.
  'long-text-four-images': {
    requires: ['image'],
    text: (stamp) => (
      `tutti surface matrix long four images ${stamp} ` +
      'Long thread continuation with four images to verify every chunk is added and submitted. '.repeat(14)
    ).slice(0, 1220),
    media: 'four-images',
  },
  'hashtags-image': {
    requires: ['image'],
    text: () => '#tutti #test1',
    media: 'image',
  },
  'video-only': {
    requires: ['shortVideo'],
    text: () => '',
    media: 'video',
  },
  'text-video': {
    requires: ['shortVideo'],
    text: (stamp) => `tutti surface matrix video ${stamp}`,
    media: 'video',
    verifyPublishedMedia: true,
    verifyPostingWindowPlatform: 'x',
    postingWindowFocusPolicy: 'foreground-video',
    verifyPreviewDraftText: true,
    requirePreviewVideoAttachment: true,
  },
  // tutti-issues#101: blank lines in an X media draft read back with extra
  // newlines and aborted the post before submission.
  'text-paragraphs-video': {
    requires: ['shortVideo'],
    platforms: ['x'],
    text: (stamp) => (
      `tutti surface matrix paragraphs ${stamp} 📱\n` +
      'Second line (Game Boy, CRT…).\n\n\n' +
      'After two blank lines\nhttps://tutti.komm64.com/'
    ),
    media: 'video',
    postingWindowFocusPolicy: 'foreground-video',
    verifyPreviewDraftText: true,
    requirePreviewVideoAttachment: true,
  },
  'image-video': {
    requires: ['shortVideo'],
    text: (stamp) => `tutti surface matrix mixed media ${stamp}`,
    media: 'mixed',
  },
  'long-text-image': {
    requires: ['image'],
    text: (stamp) => (
      `tutti surface matrix long text ${stamp} ` +
      'This draft is intentionally long enough to exercise platform splitting and immediate follow-up posting. '.repeat(8) +
      '#tutti'
    ),
    media: 'image',
  },
  'long-text-video': {
    requires: ['shortVideo'],
    text: (stamp) => (
      `tutti surface matrix X foreground thread ${stamp} ` +
      'This draft verifies that a multi-chunk X video post starts in a foreground posting window and resumes after one focus interruption. '.repeat(2) +
      '#tutti'
    ),
    media: 'video',
    verifyPublishedMedia: true,
    verifyPostingWindowPlatform: 'x',
    postingWindowFocusPolicy: 'foreground-video',
  },
};

// Drafts the popup greys out for these platforms (too many images, or text
// longer than a media-only post can hold), so they are never sent.
const UNSUPPORTED_CASES = {
  pixiv: ['image-only', 'long-text-four-images'],
  deviantart: ['text-four-images', 'long-text-four-images'],
};

const args = process.argv.slice(2);
const positional = positionalArgs(args, [
  '--mode',
  '--platforms',
  '--cases',
  '--repeat',
  '--case-timeout-ms',
  '--summary-json',
]);
const mode = argValue('--mode') ?? positional[0] ?? 'preview';
if (!['preview', 'post'].includes(mode)) {
  console.error(`[matrix] invalid --mode: ${mode}`);
  process.exit(2);
}
const autoPost = mode === 'post';
const requestedPlatforms = splitArg('--platforms') ?? ALL_PLATFORMS;
const requestedCases = splitArg('--cases') ?? Object.keys(CASES);
const repeat = Number(argValue('--repeat') ?? positional[1] ?? '1');
if (!Number.isInteger(repeat) || repeat < 1) {
  console.error(`[matrix] invalid --repeat: ${argValue('--repeat')}`);
  process.exit(2);
}
const caseTimeoutMs = Number(argValue('--case-timeout-ms') ?? '360000');
if (!Number.isInteger(caseTimeoutMs) || caseTimeoutMs < 10_000) {
  console.error(`[matrix] invalid --case-timeout-ms: ${argValue('--case-timeout-ms')}`);
  process.exit(2);
}
const skipExtensionReload = args.includes('--skip-extension-reload');
const debugBgStateOnTimeout = args.includes('--debug-bg-state-on-timeout');
const simulateVideoFocusInterruption = !args.includes('--no-video-focus-interruption');
const failThreadsProfileBaseline = args.includes('--fail-threads-profile-baseline');
if (failThreadsProfileBaseline && (
  !autoPost || repeat !== 1 || requestedCases.length !== 1 ||
  requestedPlatforms.length !== 1 || requestedPlatforms[0] !== 'threads'
)) {
  throw new Error('--fail-threads-profile-baseline requires one Threads post case with --repeat 1');
}

const cdp = resolveCdpEndpoint({ fallback: 'http://127.0.0.1:9223' });
const imagePath = resolve(process.env.IMAGE_PATH ?? 'scripts/e2e/fixtures/test-image.png');
const videoPath = resolve(process.env.VIDEO_PATH ?? 'scripts/e2e/fixtures/test-video.mp4');
const summaryPath = resolve(argValue('--summary-json') ?? '.tmp/surface-posting-matrix-last.json');

console.log(`[matrix] mode=${mode} repeat=${repeat}`);
console.log(`[matrix] cdp=${cdp}`);
console.log(`[matrix] platforms=${requestedPlatforms.join(',')}`);
console.log(`[matrix] cases=${requestedCases.join(',')}`);
console.log(`[matrix] caseTimeoutMs=${caseTimeoutMs}`);
console.log(`[matrix] summaryJson=${summaryPath}`);
if (debugBgStateOnTimeout) console.log('[matrix] debugBgStateOnTimeout=true');
console.log(`[matrix] simulateVideoFocusInterruption=${simulateVideoFocusInterruption}`);

for (const platform of requestedPlatforms) {
  if (!KNOWN_PLATFORMS.includes(platform)) {
    console.error(`[matrix] unknown platform: ${platform}`);
    process.exit(2);
  }
}
for (const caseName of requestedCases) {
  if (!CASES[caseName]) {
    console.error(`[matrix] unknown case: ${caseName}`);
    process.exit(2);
  }
}

// Refuses the run before connecting unless the owner's approval covers it.
const liveGuard = createRealPostGuard({ kind: autoPost ? 'post' : 'preview' });
const planned = {};
for (const caseName of requestedCases) {
  for (const platform of requestedPlatforms) {
    if (supportsCase(platform, CASES[caseName])) {
      planned[platform] = (planned[platform] ?? 0) + repeat;
    }
  }
}
console.log(
  `[matrix] ledger=${liveGuard.ledgerPath} ` +
  `maxPerDay=${liveGuard.limits.maxPerDay} minIntervalMs=${liveGuard.limits.minIntervalMs}`,
);
await liveGuard.assertBudget(planned);
// Platforms not to touch again in this run.
const stoppedPlatforms = new Set();

const [imageFixture, videoFixture] = await Promise.all([
  readImageFixture(imagePath),
  readVideoFixture(videoPath),
]);

const browser = await connectPlaywrightCdp({ chromium, endpoint: cdp });
const ctx = browser.contexts()[0];
if (!ctx) throw new Error('no browser context');
attachDialogHandlers(ctx);
if (process.env.E2E_TRACE_CONSOLE === '1') attachConsoleHandlers(ctx);
const misskeyPreviewUploadTracker = autoPost
  ? null
  : createMisskeyPreviewUploadTracker(ctx);

const extensionId = await resolveExtensionId(ctx);
if (!skipExtensionReload) {
  await reloadExtension(ctx, extensionId);
  console.log('[matrix] extension reloaded');
}
await wakeServiceWorker(ctx, extensionId);
await closeNonExtensionPages(ctx, extensionId);
console.log(`[matrix] extension=${extensionId}`);

let popup = await openPopupPage(ctx, extensionId);
const version = await popup.evaluate(() => chrome.runtime.getManifest().version);
console.log(`[matrix] extension version=${version}`);
console.log('[matrix] posting implementation=next');

const expectedImplementationPath = () => 'next';

const failures = [];
const summary = [];
const threadsProfileBaseline = { interceptedUrls: [] };
const threadsProfileRoute = /^https:\/\/www\.threads\.com\/@[^/?#]+$/;
if (failThreadsProfileBaseline) {
  // Fail the pre-submit profile snapshot, not navigation or publish requests.
  // Subsequent snapshots would be unsafe evidence without a known baseline.
  await ctx.route(threadsProfileRoute, async (route) => {
    const request = route.request();
    if (request.method() !== 'GET' || request.resourceType() !== 'fetch') {
      return route.continue();
    }
    threadsProfileBaseline.interceptedUrls.push(request.url());
    console.log(`[matrix] Threads profile fetch #${threadsProfileBaseline.interceptedUrls.length}: ${request.url()}`);
    if (threadsProfileBaseline.interceptedUrls.length === 1) {
      return route.fulfill({ status: 503, contentType: 'text/plain', body: 'Simulated profile snapshot failure' });
    }
    return route.continue();
  });
}
const persistSummary = async () => {
  await writeSummary(summaryPath, {
    mode,
    version,
    postingImplementation: 'next',
    platforms: requestedPlatforms,
    cases: requestedCases,
    repeat,
    ...(failThreadsProfileBaseline ? { threadsProfileBaseline } : {}),
    failures,
    summary,
    generatedAt: new Date().toISOString(),
  });
};
const cleanupMisskeyPreviewUploads = async (checkpoint, caseName, platforms) => {
  if (!misskeyPreviewUploadTracker || !platforms.includes('misskey')) return undefined;
  const evidence = await misskeyPreviewUploadTracker.cleanupSince(checkpoint);
  console.log(
    `[matrix] Misskey preview cleanup case=${caseName}: ` +
    `uploaded=${evidence.uploaded} deleted=${evidence.deleted} failures=${evidence.failures.length}`,
  );
  for (const failure of evidence.failures) {
    failures.push(
      `${caseName}/misskey: preview Drive cleanup failed ` +
      `(fileId=${failure.fileId}, error=${failure.error})`,
    );
  }
  return evidence;
};

/** After one failure (missing button, timeout, ...) leave that platform alone. */
const stopUnsafePlatforms = async (caseName, platforms, results) => {
  for (const { platform, reason } of await readAccountStops(ctx.pages())) {
    if (stoppedPlatforms.has(`account:${platform}`)) continue;
    stoppedPlatforms.add(`account:${platform}`);
    stoppedPlatforms.add(platform);
    failures.push(`${caseName}/${platform}: ${reason}; account stopped`);
    await liveGuard.stopAccount(platform, reason);
  }
  for (const platform of platforms) {
    if (results.some((result) => result.platform === platform && result.success)) continue;
    if (stoppedPlatforms.has(platform)) continue;
    stoppedPlatforms.add(platform);
    console.log(`[matrix] ${platform}: failed in ${caseName}, skipped for the rest of this run`);
  }
};

for (const caseName of requestedCases) {
  const caseDef = CASES[caseName];
  const casePlatforms = requestedPlatforms.filter((platform) => supportsCase(platform, caseDef));
  const skipped = requestedPlatforms.filter((platform) => !supportsCase(platform, caseDef));
  if (skipped.length > 0) {
    console.log(`[matrix] ${caseName}: skipped unsupported platforms=${skipped.join(',')}`);
  }
  if (casePlatforms.length === 0) {
    summary.push({
      caseName,
      platforms: [],
      skipped: true,
      reason: 'no supported target platforms in this run',
    });
    await persistSummary();
    continue;
  }

  for (let i = 1; i <= repeat; i += 1) {
    const platforms = casePlatforms.filter((platform) => !stoppedPlatforms.has(platform));
    if (platforms.length < casePlatforms.length) {
      summary.push({
        caseName,
        iteration: i,
        platforms: casePlatforms.filter((platform) => stoppedPlatforms.has(platform)),
        skipped: true,
        reason: 'stopped after an earlier failure',
      });
    }
    if (platforms.length === 0) {
      await persistSummary();
      continue;
    }
    await liveGuard.beforePost(platforms, `matrix:${caseName}#${i}`);
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${caseName}-${i}`;
    const text = caseDef.text(stamp);
    const images = await buildMedia(caseDef.media, imageFixture, videoFixture, stamp);
    popup = await ensurePopupPage(ctx, extensionId, popup);
    await closeNonExtensionPages(ctx, extensionId);
    let beforeHistory;
    try {
      beforeHistory = await readHistory(popup);
    } catch {
      popup = await openPopupPage(ctx, extensionId);
      beforeHistory = await readHistory(popup);
    }
    const startedAt = Date.now();
    const publishedTextEvidence = {};
    const publishedMediaEvidence = {};
    let previewThreadEvidence;
    let postingWindowEvidence;
    let postingWindowProbe;
    let browsingTabId;
    let misskeyPreviewCleanup;
    const misskeyUploadCheckpoint = misskeyPreviewUploadTracker?.checkpoint() ?? 0;
    console.log(`[matrix] run case=${caseName} iteration=${i}/${repeat} platforms=${platforms.join(',')}`);

    let response;
    try {
      const postingWindowPlatform = autoPost &&
        platforms.includes(caseDef.verifyPostingWindowPlatform)
        ? caseDef.verifyPostingWindowPlatform
        : undefined;
      const initialWindowIds = postingWindowPlatform
        ? await readBrowserWindowIds(popup)
        : undefined;
      const initialFocusedWindowId = postingWindowPlatform
        ? await readFocusedBrowserWindowId(popup)
        : undefined;
      let requestSettled = false;
      const requestPromise = sendPostRequest(popup, {
        type: 'POST_REQUEST',
        requestId: crypto.randomUUID(),
        intent: 'new',
        text,
        platforms,
        images,
        autoPost,
      }, caseTimeoutMs).finally(() => {
        requestSettled = true;
      });
      if (postingWindowPlatform) {
        postingWindowProbe = caseDef.postingWindowFocusPolicy === 'foreground-video'
          ? observeForegroundVideoPostingWindow(
              popup,
              initialWindowIds ?? [],
              initialFocusedWindowId,
              postingWindowPlatform,
              () => requestSettled,
              {
                timeoutMs: caseTimeoutMs,
                simulateFocusInterruption: simulateVideoFocusInterruption,
              },
            )
          : observePostingWindow(
              popup,
              initialWindowIds ?? [],
              postingWindowPlatform,
              () => requestSettled,
              {
                simulateUserBrowsing: caseDef.simulateUserBrowsing === true,
                timeoutMs: caseTimeoutMs,
              },
            );
      }
      response = await withTimeout(
        requestPromise,
        caseTimeoutMs,
        `${caseName}/${platforms.join(',')}`,
      );
      postingWindowEvidence = await postingWindowProbe;
      browsingTabId = postingWindowEvidence?.browsingTabId;
      await closeBrowserTab(popup, browsingTabId);
    } catch (err) {
      postingWindowEvidence = await postingWindowProbe?.catch((probeErr) => ({
        ok: false,
        error: probeErr instanceof Error ? probeErr.message : String(probeErr),
      }));
      browsingTabId = postingWindowEvidence?.browsingTabId;
      await closeBrowserTab(popup, browsingTabId);
      const message = err instanceof Error ? err.message : String(err);
      const backgroundState = await withTimeout(
        readBackgroundState(popup),
        10_000,
        `${caseName} background state recovery`,
      )
        .then(compactBackgroundState)
        .catch((stateErr) => ({
          error: stateErr instanceof Error ? stateErr.message : String(stateErr),
        }));
      if (debugBgStateOnTimeout) {
        console.log(`[matrix] bg-state-on-timeout ${caseName}: ${JSON.stringify(backgroundState)}`);
      }
      const recoveredResults = backgroundState?.postingState?.results ?? [];
      await stopUnsafePlatforms(caseName, platforms, recoveredResults);
      for (const result of recoveredResults) {
        failures.push(...validateSurfaceResultContract({
          mode,
          caseName,
          platform: result.platform,
          result,
          expectedImplementationPath: expectedImplementationPath(result.platform),
        }));
      }
      failures.push(`${caseName}: ${message}`);
      const timedOutSummary = createTimedOutSurfaceSummary({
        caseName,
        iteration: i,
        platforms,
        error: message,
        backgroundState,
      });
      misskeyPreviewCleanup = await cleanupMisskeyPreviewUploads(
        misskeyUploadCheckpoint,
        caseName,
        platforms,
      );
      summary.push({
        ...timedOutSummary,
        ...(postingWindowEvidence ? { postingWindowEvidence } : {}),
        ...(misskeyPreviewCleanup ? { misskeyPreviewCleanup } : {}),
      });
      await persistSummary();
      await reloadExtension(ctx, extensionId).catch(() => {});
      await closeNonExtensionPages(ctx, extensionId).catch(() => {});
      popup = await openPopupPage(ctx, extensionId).catch(() => popup);
      continue;
    }
    const results = response?.response?.results ?? [];
    console.log(`[matrix] response case=${caseName}: ${JSON.stringify(results.map(compactResult))}`);

    if (response?.lastError) {
      failures.push(`${caseName}: runtime lastError: ${response.lastError}`);
    }
    if (response?.response?.error) {
      failures.push(`${caseName}: background error: ${response.response.error}`);
    }
    if (!Array.isArray(results)) {
      failures.push(`${caseName}: response did not contain results`);
      await stopUnsafePlatforms(caseName, platforms, []);
      misskeyPreviewCleanup = await cleanupMisskeyPreviewUploads(
        misskeyUploadCheckpoint,
        caseName,
        platforms,
      );
      continue;
    }
    if (postingWindowEvidence && !postingWindowEvidence.ok) {
      failures.push(
        `${caseName}/${caseDef.verifyPostingWindowPlatform}: ` +
        'active visible compose tab was not observed in a new posting window ' +
        `(${postingWindowEvidence.error ?? JSON.stringify(postingWindowEvidence.candidates ?? [])})`,
      );
    }

    await stopUnsafePlatforms(caseName, platforms, results);

    const byPlatform = new Map(results.map((result) => [result.platform, result]));
    for (const platform of platforms) {
      const result = byPlatform.get(platform);
      failures.push(...validateSurfaceResultContract({
        mode,
        caseName,
        platform,
        result,
        expectedImplementationPath: expectedImplementationPath(platform),
      }));
      if (!result?.success) continue;
      if (mode === 'preview') {
        if (platform === 'x' && caseDef.expectedXChunks) {
          previewThreadEvidence = await readXPreviewThread(ctx, caseDef.expectedXChunks(stamp));
          if (!previewThreadEvidence.ok) {
            failures.push(`${caseName}/x: complete three-editor draft did not match (${JSON.stringify(previewThreadEvidence)})`);
          }
        }
        if (caseDef.verifyPreviewDraftText && PREVIEW_DRAFT_READERS[platform]) {
          const draft = await waitForPreviewDraftText(ctx, platform, text, {
            requireVideoAttachment: caseDef.requirePreviewVideoAttachment === true,
          });
          if (!draft.found) {
            failures.push(`${caseName}/${platform}: preview draft editor was not found`);
          } else if (draft.text !== normalizePreviewDraftText(text)) {
            failures.push(
              `${caseName}/${platform}: preview draft text mismatch ` +
              `(expected=${JSON.stringify(text)}, actual=${JSON.stringify(draft.text)}, ` +
              `candidates=${JSON.stringify(draft.candidates)})`,
            );
          }
        }
      } else {
        const expectedUrls = platform === 'tumblr' ? extractHttpUrls(text) : [];
        if (result.url && expectedUrls.length > 0) {
          const urlCheck = await checkPublishedUrlEvidence(result.url, expectedUrls);
          if (!urlCheck.ok) {
            failures.push(`${caseName}/${platform}: published post missing expected URL(s) ${urlCheck.missing.join(', ')} (${urlCheck.error ?? result.url})`);
          }
        }
        if (result.url && caseDef.verifyPublishedText) {
          const textCheck = await checkPublishedTextEvidence(ctx, result.url, text);
          publishedTextEvidence[platform] = textCheck;
          if (!textCheck.ok) {
            failures.push(
              `${caseName}/${platform}: published post text mismatch ` +
              `(expected=${JSON.stringify(text)}, error=${textCheck.error ?? 'exact text not found'}, url=${result.url})`,
            );
          }
        }
        if (result.url && caseDef.verifyPublishedMedia) {
          const mediaUrl = result.mediaUrl ?? result.url;
          const mediaExpectedText = result.mediaUrl
            ? text.slice(0, 120)
            : text;
          const mediaCheck = await checkPublishedMediaEvidence(
            ctx,
            mediaUrl,
            mediaExpectedText,
          );
          publishedMediaEvidence[platform] = mediaCheck;
          if (!mediaCheck.ok) {
            failures.push(
              `${caseName}/${platform}: published video evidence missing ` +
              `(textFound=${mediaCheck.textFound ?? false}, visibleVideoCount=${mediaCheck.visibleVideoCount ?? 0}, ` +
              `error=${mediaCheck.error ?? 'none'}, url=${mediaUrl})`,
            );
          }
        }
      }
    }

    if (mode === 'preview') {
      popup = await ensurePopupPage(ctx, extensionId, popup);
      const afterHistory = await readHistory(popup);
      if (afterHistory.length !== beforeHistory.length) {
        failures.push(`${caseName}: preview changed history (${beforeHistory.length} -> ${afterHistory.length})`);
      }
    } else {
      const entry = await waitForHistoryEntry(popup, { startedAt, platforms });
      if (!entry) {
        failures.push(`${caseName}: post history entry was not written`);
      }
    }

    misskeyPreviewCleanup = await cleanupMisskeyPreviewUploads(
      misskeyUploadCheckpoint,
      caseName,
      platforms,
    );

    summary.push({
      caseName,
      iteration: i,
      platforms,
      results: results.map(compactResult),
      ...(previewThreadEvidence ? { previewThreadEvidence } : {}),
      ...(Object.keys(publishedTextEvidence).length > 0 ? { publishedTextEvidence } : {}),
      ...(Object.keys(publishedMediaEvidence).length > 0 ? { publishedMediaEvidence } : {}),
      ...(postingWindowEvidence ? { postingWindowEvidence } : {}),
      ...(misskeyPreviewCleanup ? { misskeyPreviewCleanup } : {}),
    });
    await persistSummary();
    await closeNonExtensionPages(ctx, extensionId);
  }
}

if (failThreadsProfileBaseline) {
  await ctx.unroute(threadsProfileRoute);
  if (threadsProfileBaseline.interceptedUrls.length !== 1) {
    failures.push(`Threads baseline failure: expected exactly one profile fetch, observed ${threadsProfileBaseline.interceptedUrls.length}`);
  }
}
console.log('\n[matrix] summary');
console.log(JSON.stringify(summary, null, 2));
await persistSummary();

// CDP接続用に起動したSurface Braveで最後のpopupまで閉じると、windowが0枚に
// なってbrowser process自体が終了する。次のmatrixも同じsession/profileで
// 継続できるよう、接続を切る前に通常pageを1枚残す。
const keepalivePage = await ctx.newPage();
await keepalivePage.goto('about:blank', { waitUntil: 'domcontentloaded' });
await popup.close().catch(() => {});
misskeyPreviewUploadTracker?.dispose();
await disconnectCdp(browser, { preserveRemoteBrowser: true });

const outcome = formatSurfaceMatrixOutcome(failures);
for (const line of outcome.stdout) console.log(line);
for (const line of outcome.stderr) console.error(line);
process.exit(outcome.passed ? 0 : outcome.exitCode);

function argValue(name) {
  const idx = args.indexOf(name);
  if (idx < 0) return undefined;
  return args[idx + 1];
}

function positionalArgs(values, optionsWithValues) {
  const optionSet = new Set(optionsWithValues);
  const out = [];
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (optionSet.has(value)) {
      i += 1;
      continue;
    }
    if (value.startsWith('-')) continue;
    out.push(value);
  }
  return out;
}

function splitArg(name) {
  const value = argValue(name);
  if (!value) return undefined;
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

// Use a real inactive tab, not a visibilityState shim. Opening one blank tab in
// the test profile leaves X hidden throughout editing, matching issue #97.
async function readXPreviewThread(ctx, expectedChunks) {
  const candidates = [];
  for (const page of ctx.pages()) {
    if (!PREVIEW_DRAFT_READERS.x.pageUrl.test(page.url())) continue;
    const drafts = await page.evaluate(() => {
      const groups = new Map();
      for (const editor of document.querySelectorAll('[data-testid^="tweetTextarea_"]')) {
        const testId = editor.getAttribute('data-testid');
        if (!/^tweetTextarea_\d+$/.test(testId ?? '')) continue;
        const root = editor.closest('[role="dialog"]') ?? editor.closest('main') ?? document.body;
        if (!groups.has(root)) groups.set(root, []);
        groups.get(root).push({ testId, text: editor.innerText ?? editor.textContent ?? '' });
      }
      return [...groups.values()].map((editors) => editors.sort((a, b) => (
        Number(a.testId.split('_')[1]) - Number(b.testId.split('_')[1])
      )));
    });
    for (const editors of drafts) {
      candidates.push({ url: page.url(), editors });
      if (matchesPreviewThread(editors, expectedChunks)) {
        return { ok: true, url: page.url(), editors };
      }
    }
  }
  return { ok: false, candidates };
}

async function readPreviewDraftText(ctx, platform) {
  const reader = PREVIEW_DRAFT_READERS[platform];
  if (!reader) return { found: false };
  const candidates = [];
  for (const page of ctx.pages()) {
    if (!reader.pageUrl.test(page.url())) continue;
    const drafts = page.locator(reader.selector);
    const count = await drafts.count();
    for (let i = 0; i < count; i += 1) {
      const draft = drafts.nth(i);
      // X Draft.js renders a blank line as an empty block; innerText reports
      // an extra newline for it, so read the blocks when they exist.
      const domText = await draft.evaluate((element) => {
        const blocks = element.querySelectorAll('[data-block="true"]');
        return blocks.length > 0
          ? Array.from(blocks, (block) => block.textContent ?? '').join('\n')
          : element.innerText;
      });
      const lexicalText = await draft.evaluate((element) => {
        let current = element;
        let editor = null;
        while (current) {
          if (current.__lexicalEditor) {
            editor = current.__lexicalEditor;
            break;
          }
          current = current.parentElement;
        }
        if (!editor || typeof editor.getEditorState !== 'function') return '';

        const readText = (value) => {
          if (!value || typeof value !== 'object') return '';
          if (typeof value.text === 'string') return value.text;
          return Array.isArray(value.children)
            ? value.children.map(readText).join('')
            : '';
        };
        const state = editor.getEditorState().toJSON();
        return readText(state.root ?? state);
      }).catch(() => '');
      const hasVideoAttachment = await draft.evaluate((element) => {
        let root = element.closest('[role="dialog"]');
        let current = element.parentElement;
        while (!root && current && current !== document.body) {
          if (current.querySelector(
            '[data-testid="tweetButton"], [data-testid="tweetButtonInline"]',
          )) {
            root = current;
            break;
          }
          current = current.parentElement;
        }
        root ??= element.parentElement ?? element;
        return root.querySelector('video, [data-testid="attachments"]') !== null;
      }).catch(() => false);
      candidates.push({
        text: lexicalText || domText,
        domText,
        lexicalText,
        hasVideoAttachment,
        visible: await draft.isVisible(),
        pageUrl: page.url(),
      });
    }
  }
  if (candidates.length === 0) return { found: false };
  candidates.sort((a, b) => (
    Number(b.hasVideoAttachment) - Number(a.hasVideoAttachment) ||
    Number(b.visible) - Number(a.visible) ||
    b.text.length - a.text.length
  ));
  return {
    found: true,
    text: candidates[0]?.text ?? '',
    url: candidates[0]?.pageUrl,
    candidates,
  };
}

async function waitForPreviewDraftText(
  ctx,
  platform,
  expectedText,
  { requireVideoAttachment = false, timeoutMs = 5000 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let last = { found: false };
  do {
    last = await readPreviewDraftText(ctx, platform);
    const exact = findExactPreviewDraftCandidate(last.candidates ?? [], expectedText, {
      requireVideoAttachment,
    });
    if (exact) {
      return {
        ...last,
        text: normalizePreviewDraftText(exact.text),
        url: exact.pageUrl,
      };
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  } while (Date.now() < deadline);
  return {
    ...last,
    text: normalizePreviewDraftText(last.text),
  };
}

function supportsCase(platform, caseDef) {
  if (caseDef.platforms && !caseDef.platforms.includes(platform)) return false;
  const caseName = Object.entries(CASES).find(([, value]) => value === caseDef)?.[0];
  if (caseName && UNSUPPORTED_CASES[platform]?.includes(caseName)) return false;
  const kinds = PLATFORM_KINDS[platform] ?? [];
  return caseDef.requires.every((kind) => kinds.includes(kind));
}

function attachDialogHandlers(ctx) {
  const attached = new WeakSet();
  const attach = (page) => {
    if (!page || attached.has(page)) return;
    attached.add(page);
    page.on('dialog', async (dialog) => {
      try {
        await dialog.dismiss();
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[matrix] ignored dialog after page detach: ${message}`);
      }
    });
  };
  for (const page of ctx.pages()) attach(page);
  ctx.on('page', attach);
}

function attachConsoleHandlers(ctx) {
  const attached = new WeakSet();
  const attach = (page) => {
    if (!page || attached.has(page)) return;
    attached.add(page);
    page.on('console', (message) => {
      const value = message.text();
      if (!/\[Tutti(?: inject-helper)?\]/.test(value)) return;
      console.log(`[matrix] page-console ${page.url()} ${message.type()}: ${value}`);
    });
  };
  for (const page of ctx.pages()) attach(page);
  ctx.on('page', attach);
}

async function readImageFixture(path) {
  const lower = path.toLowerCase();
  const type = lower.endsWith('.jpg') || lower.endsWith('.jpeg')
    ? 'image/jpeg'
    : lower.endsWith('.gif') ? 'image/gif' : 'image/png';
  const fixture = await loadE2eFixture(basename(path), type, {
    root: dirname(path),
    required: true,
  });
  return { ...fixture, path };
}

async function readVideoFixture(path) {
  const fixture = await loadE2eFixture(basename(path), 'video/mp4', {
    root: dirname(path),
    required: true,
  });
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    path,
  ], {
    timeout: 30_000,
    windowsHide: true,
  });
  const durationS = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(durationS) || durationS <= 0) {
    throw new Error(`ffprobe returned an invalid duration for ${path}: ${stdout.trim()}`);
  }
  return {
    ...fixture,
    data: Buffer.from(fixture.data, 'base64'),
    durationS,
    path,
  };
}

async function buildMedia(kind, imageFixture, videoFixture, stamp) {
  if (kind === 'none') return undefined;
  if (kind === 'image') {
    return [buildImageAttachment(imageFixture, stamp)];
  }
  if (kind === 'four-images') {
    const variants = await createUniqueImageVariants(imageFixture.path, stamp, 4);
    return variants.map((data, index) => buildImageAttachment(
      imageFixture,
      `${stamp}-${index + 1}`,
      data,
    ));
  }
  if (kind === 'video') {
    // X can strand repeated byte-identical test media in processing even when
    // the filename changes. Re-encode a standards-compliant, visibly unique,
    // audio-free MP4 instead of mutating the container with an appended box.
    const data = await createUniqueVideoVariant(videoFixture.path, stamp);
    return [{
      name: uniqueName(videoFixture.name, stamp),
      type: videoFixture.type,
      data: data.toString('base64'),
      bytes: data.byteLength,
      durationS: videoFixture.durationS,
      videoCodec: 'avc',
      videoCodecParameters: 'avc1.64001f',
    }];
  }
  if (kind === 'mixed') {
    const video = await buildMedia('video', imageFixture, videoFixture, stamp);
    return [
      buildImageAttachment(imageFixture, stamp),
      ...video,
    ];
  }
  throw new Error(`unknown media kind: ${kind}`);
}

function buildImageAttachment(imageFixture, stamp, data) {
  const encodedData = data === undefined
    ? imageFixture.data
    : data.toString('base64');
  return {
    name: uniqueName(imageFixture.name, stamp),
    type: imageFixture.type,
    data: encodedData,
    bytes: data?.byteLength ?? imageFixture.bytes,
  };
}

async function createUniqueImageVariants(sourcePath, stamp, count) {
  return await withTemporaryDirectory(async (tempDir) => {
    const variants = [];
    for (let index = 0; index < count; index += 1) {
      const digest = createHash('sha256').update(`${stamp}-${index + 1}`).digest();
      const color = digest.subarray(0, 3).toString('hex');
      const x = 32 + index * 128;
      const y = 32 + index * 96;
      const outputPath = resolve(tempDir, `tutti-surface-variant-${index + 1}.png`);
      await execFileAsync('ffmpeg', [
        '-y',
        '-hide_banner',
        '-loglevel', 'error',
        '-i', sourcePath,
        '-vf', `drawbox=x=${x}:y=${y}:w=96:h=96:color=0x${color}:t=fill`,
        '-frames:v', '1',
        outputPath,
      ], {
        timeout: 30_000,
        windowsHide: true,
      });
      variants.push(await readFile(outputPath));
    }
    return variants;
  }, { prefix: 'tutti-surface-image-' });
}

async function createUniqueVideoVariant(sourcePath, stamp) {
  const digest = createHash('sha256').update(stamp).digest();
  const color = digest.subarray(0, 3).toString('hex');
  const x = 12 + digest[3];
  const y = 12 + digest[4] % 120;
  return await withTemporaryDirectory(async (tempDir) => {
    const outputPath = resolve(tempDir, 'tutti-surface-variant.mp4');
    await execFileAsync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel', 'error',
      '-i', sourcePath,
      '-map', '0:v:0',
      '-vf', `drawbox=x=${x}:y=${y}:w=16:h=16:color=0x${color}:t=fill`,
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-profile:v', 'high',
      '-level:v', '3.1',
      '-pix_fmt', 'yuv420p',
      '-r', '30',
      '-g', '60',
      '-keyint_min', '60',
      '-sc_threshold', '0',
      '-an',
      '-movflags', '+faststart',
      '-metadata', `comment=tutti-surface-${stamp}`,
      outputPath,
    ], {
      timeout: 60_000,
      windowsHide: true,
    });
    return await readFile(outputPath);
  }, { prefix: 'tutti-surface-video-' });
}

function uniqueName(name, stamp) {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return `${name}-${stamp}`;
  return `${name.slice(0, dot)}-${stamp}${name.slice(dot)}`;
}

async function wakeServiceWorker(ctx, extensionId) {
  let sw = ctx.serviceWorkers().find((worker) => worker.url().includes(`chrome-extension://${extensionId}/`));
  if (sw) return sw;
  const page = await ctx.newPage();
  await navigateToPopupWithRetry(page, extensionId);
  for (let i = 0; i < 50; i += 1) {
    sw = ctx.serviceWorkers().find((worker) => worker.url().includes(`chrome-extension://${extensionId}/`));
    if (sw) break;
    await page.waitForTimeout(100);
  }
  await page.close();
  if (!sw) throw new Error('Tutti service worker not found');
  return sw;
}

async function openPopupPage(ctx, extensionId) {
  const page = await ctx.newPage();
  await navigateToPopupWithRetry(page, extensionId);
  await page.waitForTimeout(1000);
  return page;
}

async function navigateToPopupWithRetry(page, extensionId) {
  const url = `chrome-extension://${extensionId}/popup.html`;
  let lastError;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 30_000,
      });
      return;
    } catch (error) {
      lastError = error;
      if (attempt === 5) break;
      await page.waitForTimeout(attempt * 500);
    }
  }
  throw lastError;
}

async function closeNonExtensionPages(ctx, extensionId) {
  const extensionPrefix = `chrome-extension://${extensionId}/`;
  const pages = ctx.pages();
  const hasExtensionPage = pages.some((page) => page.url().startsWith(extensionPrefix));
  let keptFallback = false;
  let closed = 0;
  await Promise.all(pages.map(async (page) => {
    const url = page.url();
    if (url.startsWith(extensionPrefix)) return;
    if (!hasExtensionPage && !keptFallback) {
      keptFallback = true;
      return;
    }
    try {
      await page.close({ runBeforeUnload: false });
      closed += 1;
    } catch {
      // Best-effort cleanup only; a detached tab should not fail the matrix.
    }
  }));
  if (closed > 0) console.log(`[matrix] closed ${closed} non-extension tab(s)`);
}

async function ensurePopupPage(ctx, extensionId, page) {
  if (page && !page.isClosed()) return page;
  return await openPopupPage(ctx, extensionId);
}

async function reloadExtension(ctx, extensionId) {
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`, {
    waitUntil: 'domcontentloaded',
    timeout: 30_000,
  });
  await page.evaluate(() => chrome.runtime.reload()).catch(() => {});
  await page.close().catch(() => {});
  await new Promise((resolveReload) => setTimeout(resolveReload, 1500));
}

async function sendPostRequest(popup, request, timeoutMs) {
  return await popup.evaluate(async ({ payload, requestTimeoutMs }) => {
    const deadline = Date.now() + requestTimeoutMs;
    const sendRuntimeMessage = async (message, responseTimeoutMs = 10_000) => {
      let timer;
      try {
        return await Promise.race([
          new Promise((resolveResponse) => {
            chrome.runtime.sendMessage(message, (response) => {
              resolveResponse({
                response,
                lastError: chrome.runtime.lastError?.message,
              });
            });
          }),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(
                `runtime message timed out after ${responseTimeoutMs}ms`,
              )),
              responseTimeoutMs,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };

    const initial = await sendRuntimeMessage(
      payload,
      Math.min(30_000, requestTimeoutMs),
    );
    if (!initial.response?.accepted || initial.response.requestId !== payload.requestId) {
      return initial;
    }

    while (Date.now() <= deadline) {
      let stateRead;
      try {
        stateRead = await sendRuntimeMessage(
          { type: 'GET_BG_STATE' },
          Math.min(10_000, Math.max(1, deadline - Date.now())),
        );
      } catch {
        if (Date.now() > deadline) break;
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
        continue;
      }
      const postingState = stateRead.response?.postingState;
      if (postingState?.requestId === payload.requestId && postingState.done) {
        return {
          response: { results: postingState.results ?? [] },
          lastError: stateRead.lastError,
        };
      }
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 500));
    }
    throw new Error(
      `POST_REQUEST state timed out after ${requestTimeoutMs}ms ` +
      `for requestId=${payload.requestId}`,
    );
  }, { payload: request, requestTimeoutMs: timeoutMs });
}

async function readHistory(popup) {
  return await popup.evaluate(async () => {
    return (await chrome.storage.local.get('postHistory'))['postHistory'] ?? [];
  });
}

async function readBackgroundState(popup) {
  return await popup.evaluate(async () => {
    return await Promise.race([
      chrome.runtime.sendMessage({ type: 'GET_BG_STATE' }),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error('GET_BG_STATE timed out after 8000ms')),
        8_000,
      )),
    ]);
  });
}

async function readBrowserWindowIds(popup) {
  return await popup.evaluate(async () => {
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    return windows
      .map((window) => window.id)
      .filter((id) => typeof id === 'number');
  });
}

async function readFocusedBrowserWindowId(popup) {
  return await popup.evaluate(async () => {
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    return windows.find((window) => window.focused === true)?.id;
  });
}

async function observeForegroundVideoPostingWindow(
  popup,
  initialWindowIds,
  initialFocusedWindowId,
  platform,
  isRequestSettled,
  { timeoutMs = 360_000, simulateFocusInterruption = true } = {},
) {
  const deadline = Date.now() + timeoutMs;
  const allowedFocusReclaimMs = 1_500;
  let last;
  let postingWindowId;
  let browsingTab;
  let foregroundObservedAt;
  let focusLostAt;
  let focusRestoredAt;
  let focusReclaimExceeded = false;
  let browsingNavigationDone = false;

  do {
    last = await inspectPostingWindow(
      popup,
      initialWindowIds,
      platform,
      browsingTab,
    );
    const candidate = (
      typeof postingWindowId === 'number'
        ? last.candidates.find((item) => (
            item.windowId === postingWindowId && item.tabActive === true
          ))
        : undefined
    ) ?? last.candidates.find((item) => item.newWindow && item.tabActive === true)
      ?? last.candidates.find((item) => item.newWindow)
      ?? last.candidates[0];
    if (candidate && typeof candidate.windowId === 'number') {
      postingWindowId ??= candidate.windowId;
    }

    const mediaState = candidate?.composeState?.mediaState;
    // X always renders a character-count progress ring in the composer. It is
    // not upload evidence and caused the focus probe to switch away before the
    // file input had even received the video. Wait for the actual preview.
    const mediaStarted = hasSurfaceVideoPreview(mediaState);
    if (
      !foregroundObservedAt &&
      candidate?.windowFocused === true &&
      candidate.tabActive === true &&
      candidate.visibilityState === 'visible' &&
      candidate.hidden === false &&
      mediaState?.documentHasFocus === true &&
      mediaStarted
    ) {
      foregroundObservedAt = Date.now();
      if (simulateFocusInterruption) {
        browsingTab = await openBrowsingTab(popup, initialFocusedWindowId);
        focusLostAt = Date.now();
        continue;
      }
    }

    if (
      foregroundObservedAt &&
      !focusRestoredAt &&
      candidate?.windowFocused === false &&
      candidate.tabActive === true &&
      candidate.visibilityState === 'visible' &&
      candidate.hidden === false &&
      last.focusedOriginalWindowId === browsingTab?.windowId &&
      last.browsingTabActive === true
    ) {
      const focusLossDurationMs = Date.now() - focusLostAt;
      if (!browsingNavigationDone && focusLossDurationMs >= allowedFocusReclaimMs) {
        browsingTab = await navigateBrowsingTab(popup, browsingTab);
        browsingNavigationDone = true;
      }
      if (focusLossDurationMs >= allowedFocusReclaimMs && typeof postingWindowId === 'number') {
        focusReclaimExceeded = true;
        // Restore focus for cleanup so a failed reclaim assertion does not
        // leave X suspended until the outer case timeout.
        await focusBrowserWindow(popup, postingWindowId);
      }
    }

    if (
      focusLostAt &&
      !focusRestoredAt &&
      candidate?.windowFocused === true &&
      candidate.tabActive === true &&
      mediaState?.documentHasFocus === true
    ) {
      focusRestoredAt = Date.now();
    }

    if (isRequestSettled()) {
      const focusEvidenceOk = !simulateFocusInterruption ||
        Boolean(focusLostAt && focusRestoredAt && !focusReclaimExceeded);
      return {
        ...last,
        ok: Boolean(foregroundObservedAt && focusEvidenceOk),
        focusPolicy: 'foreground-video',
        focusInterruptionSimulated: simulateFocusInterruption,
        postingWindowId,
        initialFocusedWindowId,
        foregroundObservedAt,
        focusLostAt,
        focusRestoredAt,
        allowedFocusReclaimMs,
        focusReclaimExceeded,
        focusLossDurationMs: focusLostAt
          ? (focusRestoredAt ?? Date.now()) - focusLostAt
          : 0,
        browsingTabId: browsingTab?.tabId,
        browsingWindowId: browsingTab?.windowId,
        mediaState: candidate?.composeState?.mediaState,
      };
    }

    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  } while (Date.now() < deadline);

  return {
    ...last,
    ok: false,
    focusPolicy: 'foreground-video',
    focusInterruptionSimulated: simulateFocusInterruption,
    postingWindowId,
    initialFocusedWindowId,
    foregroundObservedAt,
    focusLostAt,
    focusRestoredAt,
    allowedFocusReclaimMs,
    focusReclaimExceeded,
    focusLossDurationMs: focusLostAt
      ? (focusRestoredAt ?? Date.now()) - focusLostAt
      : 0,
    browsingTabId: browsingTab?.tabId,
    browsingWindowId: browsingTab?.windowId,
    error: `foreground video posting observation timed out after ${timeoutMs}ms`,
  };
}

async function focusBrowserWindow(popup, windowId) {
  await popup.evaluate(async (targetWindowId) => {
    await chrome.windows.update(targetWindowId, { focused: true });
  }, windowId);
}

async function observePostingWindow(
  popup,
  initialWindowIds,
  platform,
  isRequestSettled,
  {
    simulateUserBrowsing = false,
    timeoutMs = 60_000,
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  const browsingStartedAt = Date.now();
  const requiredBrowsingSamples = 12;
  const allowedMediaFocusLeaseMs = 1_500;
  let browsingTab;
  let browsingNavigationDone = false;
  let browsingSamples = 0;
  let mediaFocusLeaseStartedAt;
  let mediaFocusLeaseSamples = 0;
  let maxMediaFocusLeaseMs = 0;
  let invalidBrowsingSample;
  const observedPostingWindowIds = new Set();
  let last = {
    ok: false,
    platform,
    initialWindowIds,
    candidates: [],
  };
  do {
    if (isRequestSettled()) {
      if (!simulateUserBrowsing) return last;
      if (typeof mediaFocusLeaseStartedAt === 'number') {
        maxMediaFocusLeaseMs = Math.max(
          maxMediaFocusLeaseMs,
          Date.now() - mediaFocusLeaseStartedAt,
        );
      }
      return {
        ...last,
        ok: Boolean(
          browsingTab &&
          browsingSamples >= requiredBrowsingSamples &&
          last.originalWindowStillFocused === true &&
          maxMediaFocusLeaseMs <= allowedMediaFocusLeaseMs &&
          !invalidBrowsingSample
        ),
        simulatedUserBrowsing: true,
        browsingTabId: browsingTab?.tabId,
        browsingWindowId: browsingTab?.windowId,
        browsingSamples,
        browsingDurationMs: browsingTab
          ? Date.now() - browsingStartedAt
          : 0,
        allowedMediaFocusLeaseMs,
        mediaFocusLeaseSamples,
        maxMediaFocusLeaseMs,
        observedPostingWindowIds: [...observedPostingWindowIds],
        ...(invalidBrowsingSample ? { invalidBrowsingSample } : {}),
      };
    }

    last = await inspectPostingWindow(
      popup,
      initialWindowIds,
      platform,
      browsingTab,
    );
    for (const tab of last.activePostingTabs ?? []) {
      if (typeof tab.windowId === 'number') observedPostingWindowIds.add(tab.windowId);
    }
    for (const candidate of last.candidates ?? []) {
      if (candidate.newWindow && typeof candidate.windowId === 'number') {
        observedPostingWindowIds.add(candidate.windowId);
      }
    }
    if (!simulateUserBrowsing && last.ok) return last;

    if (simulateUserBrowsing && !browsingTab && last.ok) {
      browsingTab = await openBrowsingTab(
        popup,
        last.focusedOriginalWindowId,
      );
      browsingSamples = 0;
      continue;
    }
    if (simulateUserBrowsing && browsingTab) {
      const postingTabActiveAndVisible = last.activePostingTabs?.some((tab) => (
        tab.tabActive === true &&
        tab.visibilityState === 'visible' &&
        tab.hidden === false
      ));
      const originalWindowFocused =
        last.browsingTabActive === true &&
        last.focusedOriginalWindowId === browsingTab.windowId;
      const mediaFocusLeaseObserved =
        postingTabActiveAndVisible &&
        last.browsingTabActive === true &&
        last.activePostingTabs?.some((tab) => tab.windowFocused === true);
      const ownedPostingTabClosedDuringInspection = [
        ...last.candidates.filter((candidate) => candidate.newWindow),
        ...(last.activePostingTabs ?? []),
      ].some((candidate) => (
        /No tab with id|tab (?:was|is) closed/i.test(candidate.inspectError ?? '')
      ));
      const observedPostingWindowStillPresent = [
        ...(last.activePostingTabs ?? []),
        ...(last.candidates ?? []).filter((candidate) => candidate.newWindow),
      ].some((candidate) => observedPostingWindowIds.has(candidate.windowId));
      if (postingTabActiveAndVisible && originalWindowFocused) {
        if (typeof mediaFocusLeaseStartedAt === 'number') {
          maxMediaFocusLeaseMs = Math.max(
            maxMediaFocusLeaseMs,
            Date.now() - mediaFocusLeaseStartedAt,
          );
          mediaFocusLeaseStartedAt = undefined;
        }
        browsingSamples += 1;
      } else if (mediaFocusLeaseObserved) {
        mediaFocusLeaseStartedAt ??= Date.now();
        mediaFocusLeaseSamples += 1;
        const leaseDurationMs = Date.now() - mediaFocusLeaseStartedAt;
        maxMediaFocusLeaseMs = Math.max(maxMediaFocusLeaseMs, leaseDurationMs);
        if (leaseDurationMs > allowedMediaFocusLeaseMs && !invalidBrowsingSample) {
          invalidBrowsingSample = {
            reason: 'posting-window-focus-lease-exceeded',
            leaseDurationMs,
            originalWindowStillFocused: last.originalWindowStillFocused,
            focusedOriginalWindowId: last.focusedOriginalWindowId,
            browsingTabActive: last.browsingTabActive,
            candidates: last.candidates,
          };
        }
      } else if (
        last.candidates.length > 0 &&
        !ownedPostingTabClosedDuringInspection &&
        (
          observedPostingWindowIds.size === 0 ||
          observedPostingWindowStillPresent
        ) &&
        !invalidBrowsingSample
      ) {
        // A successful request closes its owned posting window before the
        // runtime response necessarily settles. Once that window has been
        // observed, its disappearance is normal cleanup; unexpected user
        // closure is still rejected by the POST_RESULT uncertain contract.
        invalidBrowsingSample = {
          reason: 'browsing-or-posting-tab-lost',
          originalWindowStillFocused: last.originalWindowStillFocused,
          focusedOriginalWindowId: last.focusedOriginalWindowId,
          browsingTabActive: last.browsingTabActive,
          candidates: last.candidates,
        };
      }
      if (
        !browsingNavigationDone &&
        Date.now() - browsingStartedAt >= 1_500
      ) {
        browsingTab = await navigateBrowsingTab(popup, browsingTab);
        browsingNavigationDone = true;
      }
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
  } while (Date.now() < deadline);
  return {
    ...last,
    ok: false,
    simulatedUserBrowsing: simulateUserBrowsing,
    browsingTabId: browsingTab?.tabId,
    browsingWindowId: browsingTab?.windowId,
    browsingSamples,
    allowedMediaFocusLeaseMs,
    mediaFocusLeaseSamples,
    maxMediaFocusLeaseMs,
    observedPostingWindowIds: [...observedPostingWindowIds],
    ...(invalidBrowsingSample ? { invalidBrowsingSample } : {}),
    error: `posting window observation timed out after ${timeoutMs}ms`,
  };
}

async function inspectPostingWindow(
  popup,
  initialWindowIds,
  platform,
  browsingTab,
) {
  return await popup.evaluate(async ({ baseline, targetPlatform, browsing }) => {
    const initial = new Set(baseline);
    const windows = await chrome.windows.getAll({
      populate: true,
      windowTypes: ['normal'],
    });
    const matchesPlatform = (value) => {
      try {
        const url = new URL(value);
        if (targetPlatform === 'x') {
          return ['x.com', 'twitter.com'].includes(url.hostname);
        }
        return false;
      } catch {
        return false;
      }
    };
    const candidates = [];
    for (const window of windows) {
      for (const tab of window.tabs ?? []) {
        const tabUrl = tab.url ?? tab.pendingUrl ?? '';
        if (typeof tab.id !== 'number' || !matchesPlatform(tabUrl)) continue;
        let visibilityState;
        let hidden;
        let inspectError;
        let composeState;
        try {
          const injected = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
           func: () => ({
              visibilityState: document.visibilityState,
              hidden: document.hidden,
              textareas: Array.from(
                document.querySelectorAll('[data-testid^="tweetTextarea_"]'),
              ).filter((element) => (
                /^tweetTextarea_\d+$/.test(element.getAttribute('data-testid') ?? '')
              )).map((element) => ({
                testId: element.getAttribute('data-testid'),
                textLength: (element.textContent ?? '').trim().length,
                contentEditable: element.getAttribute('contenteditable'),
              })),
              postButtons: Array.from(document.querySelectorAll(
                '[data-testid="tweetButton"], [data-testid="tweetButtonInline"]',
              )).map((element) => ({
                testId: element.getAttribute('data-testid'),
                ariaDisabled: element.getAttribute('aria-disabled'),
                disabled: element.disabled === true,
                rect: {
                  width: Math.round(element.getBoundingClientRect().width),
                  height: Math.round(element.getBoundingClientRect().height),
                },
              })),
              mediaState: {
                documentHasFocus: document.hasFocus(),
                videoCount: document.querySelectorAll('video').length,
                attachmentContainerCount: document.querySelectorAll(
                  '[data-testid="attachments"]',
                ).length,
                removeMediaControlCount: document.querySelectorAll(
                  '[aria-label*="Remove media" i], [aria-label*="メディアを削除" i]',
                ).length,
                progress: Array.from(document.querySelectorAll(
                  '[role="progressbar"], progress',
                )).slice(0, 10).map((element) => ({
                  ariaValueNow: element.getAttribute('aria-valuenow'),
                  ariaValueText: element.getAttribute('aria-valuetext'),
                  text: (element.textContent ?? '').trim().slice(0, 120),
                })),
                alerts: Array.from(document.querySelectorAll(
                  '[role="alert"], [aria-live="assertive"]',
                )).slice(0, 10).map((element) => (
                  (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
                )).filter(Boolean),
              },
            }),
          });
          visibilityState = injected[0]?.result?.visibilityState;
          hidden = injected[0]?.result?.hidden;
          composeState = {
            textareas: injected[0]?.result?.textareas,
            postButtons: injected[0]?.result?.postButtons,
            mediaState: injected[0]?.result?.mediaState,
          };
        } catch (err) {
          inspectError = err instanceof Error ? err.message : String(err);
        }
        candidates.push({
          windowId: window.id,
          newWindow: typeof window.id === 'number' && !initial.has(window.id),
          windowFocused: window.focused,
          tabId: tab.id,
          tabActive: tab.active,
          visibilityState,
          hidden,
          inspectError,
          composeState,
          composeRoute: /\/compose\/post(?:[/?#]|$)/.test(tabUrl),
        });
      }
    }
    const activePostingTabs = [];
    for (const window of windows) {
      if (typeof window.id !== 'number' || initial.has(window.id)) continue;
      const tab = (window.tabs ?? []).find((candidate) => (
        typeof candidate.id === 'number' && candidate.active === true
      ));
      if (typeof tab?.id !== 'number') continue;
      let visibilityState;
      let hidden;
      let inspectError;
      try {
        const injected = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => ({
            visibilityState: document.visibilityState,
            hidden: document.hidden,
          }),
        });
        visibilityState = injected[0]?.result?.visibilityState;
        hidden = injected[0]?.result?.hidden;
      } catch (err) {
        inspectError = err instanceof Error ? err.message : String(err);
      }
      activePostingTabs.push({
        windowId: window.id,
        windowFocused: window.focused,
        tabId: tab.id,
        tabActive: tab.active,
        visibilityState,
        hidden,
        inspectError,
        url: tab.url ?? tab.pendingUrl ?? '',
      });
    }
    const focusedOriginalWindow = windows.find((window) => (
      typeof window.id === 'number' &&
      initial.has(window.id) &&
      window.focused === true
    ));
    const browsingChromeTab = typeof browsing?.tabId === 'number'
      ? windows
        .flatMap((window) => window.tabs ?? [])
        .find((tab) => tab.id === browsing.tabId)
      : undefined;
    return {
      ok: candidates.some((candidate) => (
        candidate.newWindow &&
        candidate.windowFocused === false &&
        candidate.tabActive === true &&
        candidate.visibilityState === 'visible' &&
        candidate.hidden === false
      )) && windows.some((window) => (
        typeof window.id === 'number' &&
        initial.has(window.id) &&
        window.focused === true
      )),
      platform: targetPlatform,
      initialWindowIds: baseline,
      originalWindowStillFocused: windows.some((window) => (
        typeof window.id === 'number' &&
        initial.has(window.id) &&
        window.focused === true
      )),
      focusedOriginalWindowId: focusedOriginalWindow?.id,
      browsingTabActive: browsingChromeTab?.active,
      candidates,
      activePostingTabs,
    };
  }, {
    baseline: initialWindowIds,
    targetPlatform: platform,
    browsing: browsingTab,
  });
}

async function openBrowsingTab(popup, windowId) {
  if (typeof windowId !== 'number') {
    throw new Error('focused original window was not found for browsing simulation');
  }
  return await popup.evaluate(async (targetWindowId) => {
    const tab = await chrome.tabs.create({
      windowId: targetWindowId,
      url: 'about:blank#tutti-surface-browsing-1',
      active: true,
    });
    await chrome.windows.update(targetWindowId, { focused: true });
    if (typeof tab.id !== 'number') {
      throw new Error('browsing simulation tab did not receive an id');
    }
    return {
      tabId: tab.id,
      windowId: targetWindowId,
    };
  }, windowId);
}

async function navigateBrowsingTab(popup, browsingTab) {
  return await popup.evaluate(async ({ tabId, windowId }) => {
    // Brave 151 on Surface CHECK-crashes in the browser main thread when
    // chrome.tabs.update performs an about:blank same-document hash change.
    // Replacing the tab exercises continued browsing/focus without that
    // browser bug or an external site such as example.org.
    const replacement = await chrome.tabs.create({
      windowId,
      url: 'about:blank#tutti-surface-browsing-2',
      active: true,
    });
    if (typeof replacement.id !== 'number') {
      throw new Error('replacement browsing tab did not receive an id');
    }
    await chrome.tabs.remove(tabId);
    return {
      tabId: replacement.id,
      windowId,
    };
  }, browsingTab);
}

async function closeBrowserTab(popup, tabId) {
  if (typeof tabId !== 'number') return;
  await popup.evaluate(async (targetTabId) => {
    await chrome.tabs.remove(targetTabId).catch(() => {});
  }, tabId).catch(() => {});
}

function compactBackgroundState(state) {
  const postingState = state?.postingState;
  if (!postingState) {
    return {
      posting: state?.posting,
      postingState: null,
    };
  }
  return {
    posting: state?.posting,
    postingState: {
      platforms: postingState.platforms,
      pending: postingState.pending,
      done: postingState.done,
      results: Array.isArray(postingState.results)
        ? postingState.results.map(compactResult)
        : [],
    },
  };
}

async function waitForHistoryEntry(popup, { startedAt, platforms }) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const history = await readHistory(popup);
    const entry = history.find((item) => {
      if (!item || item.timestamp < startedAt) return false;
      return platforms.every((platform) => item.platforms?.includes(platform));
    });
    if (entry) return entry;
    await popup.waitForTimeout(1000);
  }
  return null;
}

function compactResult(result) {
  return {
    platform: result.platform,
    success: result.success,
    preview: result.preview,
    confirmed: result.confirmed,
    uncertain: result.uncertain,
    implementation: result.implementation,
    userAction: result.userAction,
    flow: result.flow,
    url: result.url,
    mediaUrl: result.mediaUrl,
    error: result.error,
    verify: result.verify,
  };
}

async function writeSummary(path, payload) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(payload, null, 2), 'utf8');
}

function extractHttpUrls(value) {
  const urls = [];
  const seen = new Set();
  for (const match of value.matchAll(/\bhttps?:\/\/[^\s<>"'`]+/gi)) {
    const url = trimUrlPunctuation(match[0] ?? '');
    if (!url) continue;
    const key = normalizeComparableUrl(url);
    if (seen.has(key)) continue;
    seen.add(key);
    urls.push(url);
  }
  return urls;
}

async function checkPublishedUrlEvidence(postUrl, expectedUrls) {
  try {
    const res = await fetch(postUrl, { redirect: 'follow' });
    if (!res.ok) {
      return { ok: false, missing: expectedUrls, error: `HTTP ${res.status}` };
    }
    const html = decodeHtmlEntities(await res.text());
    const urls = extractHttpUrls(html);
    const missing = expectedUrls.filter((url) => !hasUrlEvidence(url, { text: html, urls }));
    return { ok: missing.length === 0, missing };
  } catch (err) {
    return {
      ok: false,
      missing: expectedUrls,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkPublishedTextEvidence(ctx, postUrl, expectedText) {
  const page = await ctx.newPage();
  try {
    await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const deadline = Date.now() + 60_000;
    let bodyText = '';
    while (Date.now() < deadline) {
      bodyText = await page.locator('body').innerText().catch(() => '');
      if (bodyText.includes(expectedText)) {
        return {
          ok: true,
          url: page.url(),
          expectedText,
        };
      }
      await page.waitForTimeout(2_000);
    }
    return {
      ok: false,
      url: page.url(),
      expectedText,
      replacementCharacterFound: bodyText.includes('\uFFFD'),
      error: 'exact text not found within 60 seconds',
    };
  } catch (err) {
    return {
      ok: false,
      url: page.url() || postUrl,
      expectedText,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await page.close().catch(() => {});
  }
}

async function checkPublishedMediaEvidence(ctx, postUrl, expectedText) {
  const page = await ctx.newPage();
  try {
    await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
    const deadline = Date.now() + 60_000;
    let textFound = false;
    let visibleVideoCount = 0;
    while (Date.now() < deadline) {
      const bodyText = await page.locator('body').innerText().catch(() => '');
      textFound = bodyText.includes(expectedText);
      const videos = page.locator('video');
      const count = await videos.count();
      visibleVideoCount = 0;
      for (let i = 0; i < count; i += 1) {
        if (await videos.nth(i).isVisible().catch(() => false)) visibleVideoCount += 1;
      }
      if (textFound && visibleVideoCount > 0) {
        return {
          ok: true,
          url: page.url(),
          expectedText,
          textFound,
          visibleVideoCount,
        };
      }
      await page.waitForTimeout(2_000);
    }
    return {
      ok: false,
      url: page.url(),
      expectedText,
      textFound,
      visibleVideoCount,
      error: 'expected text and visible video were not both found within 60 seconds',
    };
  } catch (err) {
    return {
      ok: false,
      url: page.url() || postUrl,
      expectedText,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await page.close().catch(() => {});
  }
}

function hasUrlEvidence(expectedUrl, found) {
  const expected = trimUrlPunctuation(expectedUrl);
  if (!expected) return true;
  const comparable = normalizeComparableUrl(expected);
  const withoutProtocol = comparable.replace(/^https?:\/\//, '');
  const host = urlHost(expected);
  const path = urlPath(expected);
  const text = (found.text ?? '').toLowerCase();
  if (text.includes(expected.toLowerCase())) return true;
  if (text.includes(withoutProtocol)) return true;
  for (const url of found.urls ?? []) {
    if (normalizeComparableUrl(url) === comparable) return true;
    if (host && urlHost(url) === host) {
      if (!path || path === '/' || urlPath(url).startsWith(path)) return true;
    }
  }
  return false;
}

function normalizeComparableUrl(value) {
  const trimmed = trimUrlPunctuation(value);
  try {
    const parsed = new URL(trimmed);
    parsed.hash = '';
    const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`.toLowerCase();
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/, '');
  }
}

function trimUrlPunctuation(value) {
  return value.trim().replace(/[),.;!?]+$/g, '');
}

function urlHost(value) {
  try {
    return new URL(withUrlProtocol(value)).host.toLowerCase();
  } catch {
    return undefined;
  }
}

function urlPath(value) {
  try {
    return new URL(withUrlProtocol(value)).pathname.replace(/\/+$/, '') || '/';
  } catch {
    return '';
  }
}

function withUrlProtocol(value) {
  const trimmed = trimUrlPunctuation(value);
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function decodeHtmlEntities(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}
