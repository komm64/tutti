import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  accountStopFromPage,
  createRealPostGuard,
  type LiveRunKind,
} from '../scripts/e2e/real-post-guard.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.parse('2026-12-26T00:00:00Z');

describe('live SNS gate', () => {
  let dir: string;
  let clock: number;
  let slept: number[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'live-sns-gate-'));
    clock = START;
    slept = [];
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const makeGuard = (kind: LiveRunKind = 'post') => createRealPostGuard({
    kind,
    ledgerPath: join(dir, 'ledger.json'),
    approvalsPath: join(dir, 'approvals.jsonl'),
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms);
      clock += ms;
    },
    log: () => {},
  });
  const approve = async (...items: Array<Record<string, unknown>>) => {
    await writeFile(join(dir, 'approvals.jsonl'), `not json\n${JSON.stringify({
      ts: new Date(START).toISOString(),
      live_sns: items.map((item) => ({ account: 'test', purpose: 'check', runs: 1, ...item })),
    })}\n`);
  };

  it.each(['post', 'preview', 'open'] as const)('refuses a %s without an approval', async (kind) => {
    await expect(makeGuard(kind).beforePost(['x'])).rejects.toThrow(/live SNS run refused: no recorded approval/);
    await expect(makeGuard(kind).assertBudget({ x: 1 })).rejects.toThrow(/no recorded approval/);
    await expect(readFile(join(dir, 'ledger.json'))).rejects.toThrow();
  });

  it('refuses when kind, platform, account, purpose, runs or age do not match', async () => {
    const refused = async () => expect(makeGuard('preview').beforePost(['x'])).rejects.toThrow(/no recorded approval/);
    for (const item of [
      { kind: 'post', platform: 'x' },
      { kind: 'preview', platform: 'bluesky' },
      { kind: 'preview', platform: 'x', account: '' },
      { kind: 'preview', platform: 'x', purpose: undefined },
      { kind: 'preview', platform: 'x', runs: undefined },
    ]) {
      await approve(item);
      await refused();
    }
    await approve({ kind: 'preview', platform: 'x' });
    clock = START + 24 * HOUR;
    await refused();
    clock = START - 1;
    await refused();
  });

  it('allows exactly the approved number of runs', async () => {
    await approve({ kind: 'preview', platform: 'x', runs: 2 });
    await expect(makeGuard('preview').assertBudget({ x: 3 })).rejects.toThrow(/no recorded approval/);
    await makeGuard('preview').beforePost(['x']);
    await makeGuard('preview').beforePost(['x']);
    expect(slept).toEqual([30 * MIN]);
    await expect(makeGuard('preview').beforePost(['x'])).rejects.toThrow(/no recorded approval/);
  });

  it('caps posts and previews together at three a day, whatever was approved', async () => {
    await approve({ kind: 'preview', platform: 'x', runs: 50 }, { kind: 'post', platform: 'x', runs: 50 });
    await makeGuard('preview').beforePost(['x']);
    await makeGuard('post').beforePost(['x']);
    await makeGuard('preview').beforePost(['x']);
    await expect(makeGuard('post').beforePost(['x'])).rejects.toThrow(/daily cap/);
    await expect(makeGuard('preview').beforePost(['x'])).rejects.toThrow(/daily cap/);
  });

  it('refuses a stopped account and its linked account in spite of an approval', async () => {
    await approve(
      { kind: 'post', platform: 'instagram' },
      { kind: 'post', platform: 'threads' },
      { kind: 'post', platform: 'bluesky' },
    );
    await makeGuard().stopAccount('instagram', 'login form');
    await expect(makeGuard().beforePost(['instagram'])).rejects.toThrow(/account stopped .*login form/);
    await expect(makeGuard().beforePost(['threads'])).rejects.toThrow(/account stopped/);
    await makeGuard().beforePost(['bluesky']);
  });
});

describe('accountStopFromPage', () => {
  it.each([
    ['https://www.instagram.com/accounts/login/', false, 'instagram'],
    ['https://www.instagram.com/', true, 'instagram'],
    ['https://www.instagram.com/challenge/action/', false, 'instagram'],
    ['https://www.threads.com/login?next=x', false, 'threads'],
    ['https://x.com/i/flow/login', false, 'x'],
    ['https://mastodon.social/auth/sign_in', true, 'mastodon'],
    ['https://accounts.google.com/v3/signin/identifier', false, 'youtube'],
  ])('stops on %s', (url, hasPasswordField, platform) => {
    expect(accountStopFromPage({ url, hasPasswordField })?.platform).toBe(platform);
  });

  it.each([
    ['https://www.instagram.com/', false],
    ['https://x.com/compose/post', false],
    ['https://bsky.app/intent/compose?text=login', false],
    ['https://example.com/login', true],
    ['about:blank', false],
  ])('ignores %s', (url, hasPasswordField) => {
    expect(accountStopFromPage({ url, hasPasswordField })).toBeUndefined();
  });
});

describe('every script that touches a live SNS', () => {
  const TOUCHES_BROWSER = /connectOverCDP|puppeteer\.connect|launchPersistentContext|connectPuppeteerCdp|connectPlaywrightCdp|fetchCdpJson|listCdpTargets|waitForCdpTarget|json\/list|json\/version|new WebSocket|chromium\.launch|puppeteer\.launch/;
  const NAMES_SNS = /twitter|\bx\\?\.com|bsky|bluesky|threads|mastodon|misskey|tumblr|pixiv|deviantart|instagram|\big\b|tiktok|youtube|\byt\b|studio/i;
  /** Modules, mock routes, or a fresh profile that opens extension pages only. */
  const OFFLINE = [
    'scripts/e2e/cdp-harness.mjs',
    'scripts/e2e/live-open-gate.mjs',
    'scripts/e2e/mock-browser-smoke.mjs',
    'scripts/e2e/real-post-guard.mjs',
    'scripts/e2e/verify-history-v1-standalone.mjs',
    'scripts/e2e/video-conversion-smoke.mjs',
    'scripts/gen-store-composite.mjs',
    'scripts/gen-store-screenshots.mjs',
    'scripts/verify-i18n-ui.mjs',
  ];
  const live = readdirSync('scripts', { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.mjs'))
    .map((path) => `scripts/${path.replaceAll('\\', '/')}`)
    .filter((path) => {
      const source = readFileSync(path, 'utf8');
      return !OFFLINE.includes(path) && TOUCHES_BROWSER.test(source) && NAMES_SNS.test(source);
    })
    .sort();

  /** Runs the script with an empty home; connections and child processes are blocked. */
  const run = (path: string, home: string) => new Promise<string>((done) => {
    const args = path.endsWith('surface-x-hidden-thread.mjs') ? ['--summary-json', 'unused.json'] : [];
    const child = spawn(process.execPath, [
      '--import', pathToFileURL(resolve('tests/fixtures/block-network.mjs')).href, path, ...args,
    ], {
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: home,
        HOME: home, USERPROFILE: home, LOCALAPPDATA: home,
      },
      timeout: 30_000,
    });
    let output = '';
    child.stdout.on('data', (data) => { output += data; });
    child.stderr.on('data', (data) => { output += data; });
    child.on('close', (code) => done(`exit ${code}\n${output}`));
  });

  it('refuses to start without an approval, before it connects to anything', async () => {
    expect(live.length).toBeGreaterThan(150);
    const home = await mkdtemp(join(tmpdir(), 'live-sns-home-'));
    const queue = [...live];
    const problems: string[] = [];
    await Promise.all(Array.from({ length: 6 }, async () => {
      for (let path = queue.shift(); path; path = queue.shift()) {
        const output = await run(path, home);
        const refused = /live SNS run refused: no recorded approval/.test(output);
        if (!refused || /^exit 0/.test(output) || /OUTSIDE TOUCHED/.test(output)) {
          problems.push(`${path}: ${output.slice(0, 300)}`);
        }
      }
    }));
    await rm(home, { recursive: true, force: true });
    console.log(`refusal checked for ${live.length} scripts`);
    expect(problems).toEqual([]);
  }, 180_000);
});
