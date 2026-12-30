/**
 * Gate for every script that touches a live SNS.
 *
 * Rule (owner, 2026-12-26): no automated run on a real SNS account, previews
 * that stop before the post button included. Test on offline mock pages. A live
 * run needs the owner's recorded OK first, naming account, runs and purpose.
 *
 * Automated bursts got the X test account locked and Misskey flagged on
 * 2026-11-19. On 2026-12-26 the Instagram test account was suspended the same
 * day it got about 130 automated previews (cause unknown).
 *
 * So a request is refused unless ALL of these hold:
 *   - approvals.jsonl has an entry younger than 24h with a matching `live_sns`
 *     item (see findApproval) that still has runs left
 *   - the account, or an account linked to it, is not stopped
 *   - fewer than MAX_RUNS_PER_DAY requests in the last 24h; two requests are at
 *     least MIN_INTERVAL_MS apart (the guard waits). Previews count like posts.
 *
 * There is no flag or environment variable that skips the gate.
 *
 * Scripts that post or preview call guardRealPostRequest / guardLivePreview (or
 * createRealPostGuard) before they connect. Scripts that only open or read SNS
 * pages import live-open-gate.mjs first. tests/real-post-guard.test.ts runs each
 * of them without an approval and expects the refusal.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const MAX_RUNS_PER_DAY = 3;
export const MIN_INTERVAL_MS = 30 * 60_000;

const DAY_MS = 24 * 60 * 60_000;
const LEDGER_KEEP_MS = 7 * DAY_MS;
/** Meta suspends the linked account as well. */
const LINKED_ACCOUNTS = [['instagram', 'threads']];

export const DEFAULT_LIMITS = Object.freeze({
  maxPerDay: MAX_RUNS_PER_DAY,
  minIntervalMs: MIN_INTERVAL_MS,
});

export function defaultLedgerPath(env = process.env) {
  const base = env.LOCALAPPDATA ?? join(homedir(), '.local', 'state');
  return join(base, 'tutti-e2e', 'real-post-ledger.json');
}

export function defaultApprovalsPath() {
  return join(homedir(), '.codex', 'portfolio', 'state', 'approvals.jsonl');
}

/** Requests for `platform` inside the rolling 24h window ending at `now`. */
export function runsInLastDay(ledger, platform, now) {
  return ledger.filter((entry) => (
    entry.platform === platform && entry.kind !== 'stop' && now - entry.at < DAY_MS
  ));
}

/** Platforms whose planned request count would exceed the daily cap. */
export function findBudgetViolations(ledger, planned, now, limits = DEFAULT_LIMITS) {
  const violations = [];
  for (const [platform, count] of Object.entries(planned)) {
    if (count <= 0) continue;
    const used = runsInLastDay(ledger, platform, now).length;
    if (used + count > limits.maxPerDay) {
      violations.push({ platform, used, planned: count, max: limits.maxPerDay });
    }
  }
  return violations;
}

/** Earliest time a new request to `platform` is allowed (<= now means now). */
export function nextAllowedAt(ledger, platform, now, limits = DEFAULT_LIMITS) {
  const recent = runsInLastDay(ledger, platform, now);
  if (recent.length === 0) return now;
  return Math.max(...recent.map((entry) => entry.at)) + limits.minIntervalMs;
}

/** Stop entries that apply to `platforms`, directly or through a linked account. */
export function findAccountStops(ledger, platforms) {
  const affected = new Set(platforms.flatMap(
    (platform) => LINKED_ACCOUNTS.find((group) => group.includes(platform)) ?? [platform],
  ));
  return ledger.filter((entry) => entry.kind === 'stop' && affected.has(entry.platform));
}

/**
 * The approval entry that covers `count` more requests, else undefined.
 *
 * Entry: { ts, live_sns: [{ kind, platform, account, runs, purpose }] } with
 * kind 'post' | 'preview', or kind 'open' and platform = the script name.
 */
export function findApproval(approvals, ledger, { kind, platform, count = 1 }, now) {
  return approvals.find((entry) => {
    const age = now - Date.parse(entry?.ts);
    if (!(age >= 0 && age < DAY_MS) || !Array.isArray(entry.live_sns)) return false;
    return entry.live_sns.some((item) => {
      if (item?.kind !== kind || item.platform !== platform) return false;
      if (!item.account || !item.purpose || !Number.isInteger(item.runs)) return false;
      const used = ledger.filter((run) => (
        run.approval === entry.ts && run.kind === kind && run.platform === platform
      )).length;
      return used + count <= item.runs;
    });
  });
}

const PLATFORM_HOSTS = {
  x: ['x.com', 'twitter.com'],
  bluesky: ['bsky.app'],
  threads: ['threads.com', 'threads.net'],
  mastodon: ['mastodon.social'],
  misskey: ['misskey.io'],
  tumblr: ['tumblr.com'],
  pixiv: ['pixiv.net'],
  deviantart: ['deviantart.com'],
  instagram: ['instagram.com'],
  tiktok: ['tiktok.com'],
  youtube: ['youtube.com', 'accounts.google.com'],
};
const ACCOUNT_STOP_PATH_RE =
  /\/(log-?in|sign[-_]?in|checkpoint|challenge|captcha|suspended|disabled|locked)(\/|$)/i;

/** The platform and reason when an open page shows a login or checkpoint, else undefined. */
export function accountStopFromPage({ url, hasPasswordField }) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const platform = Object.keys(PLATFORM_HOSTS).find((name) => PLATFORM_HOSTS[name].some(
    (host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`),
  ));
  if (!platform) return undefined;
  if (ACCOUNT_STOP_PATH_RE.test(parsed.pathname)) {
    return { platform, reason: 'login or checkpoint page' };
  }
  return hasPasswordField ? { platform, reason: 'login form' } : undefined;
}

/** Reads the open Playwright pages; never navigates or clicks. */
export async function readAccountStops(pages) {
  const stops = await Promise.all(pages.map(async (page) => accountStopFromPage({
    url: page.url(),
    hasPasswordField: await page.locator('input[type="password"]:visible').count()
      .then((count) => count > 0)
      .catch(() => false),
  })));
  return stops.filter(Boolean);
}

export function createRealPostGuard({
  kind = 'post',
  ledgerPath = defaultLedgerPath(),
  approvalsPath = defaultApprovalsPath(),
  limits = DEFAULT_LIMITS,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = (message) => console.log(`[live-sns-gate] ${message}`),
} = {}) {
  const readOrEmpty = async (path) => {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return '';
      throw new Error(`cannot read ${path}: ${error.message}`);
    }
  };

  const readLedger = async () => {
    const text = await readOrEmpty(ledgerPath);
    const parsed = text ? JSON.parse(text) : [];
    if (!Array.isArray(parsed)) throw new Error(`ledger is not a list: ${ledgerPath}`);
    return parsed.filter((entry) => entry && typeof entry.at === 'number');
  };

  const readApprovals = async () => (await readOrEmpty(approvalsPath)).split('\n').flatMap((line) => {
    try {
      return line.trim() ? [JSON.parse(line)] : [];
    } catch {
      return [];
    }
  });

  const writeLedger = async (ledger) => {
    const cutoff = now() - LEDGER_KEEP_MS;
    const kept = ledger.filter((entry) => entry.kind === 'stop' || entry.at >= cutoff);
    await mkdir(dirname(ledgerPath), { recursive: true });
    const tmp = `${ledgerPath}.tmp`;
    await writeFile(tmp, `${JSON.stringify(kept, null, 2)}\n`);
    await rename(tmp, ledgerPath);
  };

  /** Throws unless every planned request may run; returns the approval per platform. */
  const check = async (ledger, planned) => {
    const refuse = (reason) => {
      throw new Error(`live SNS run refused: ${reason}`);
    };
    const platforms = Object.keys(planned).filter((platform) => planned[platform] > 0);
    const stops = findAccountStops(ledger, platforms);
    if (stops.length > 0) {
      refuse(
        `account stopped (${stops.map((stop) => `${stop.platform}: ${stop.label}`).join('; ')}). ` +
        `Do not retry. A person must check the account, then remove the "stop" entry from ${ledgerPath}`,
      );
    }
    const approvals = await readApprovals();
    const granted = Object.fromEntries(platforms.map((platform) => [
      platform,
      findApproval(approvals, ledger, { kind, platform, count: planned[platform] }, now()),
    ]));
    const missing = platforms.filter((platform) => !granted[platform]);
    if (missing.length > 0) {
      refuse(
        `no recorded approval for ${missing.map((p) => `${kind} x${planned[p]} on ${p}`).join(', ')}. ` +
        'Use the offline mock pages, or ask the owner first (docs/project-ground-rules.md)',
      );
    }
    const violations = findBudgetViolations(ledger, planned, now(), limits);
    if (violations.length > 0) {
      refuse(`daily cap exceeded (${violations.map(
        (v) => `${v.platform}: ${v.used} in the last 24h + ${v.planned} planned > ${v.max}`,
      ).join('; ')})`);
    }
    return granted;
  };

  return {
    ledgerPath,
    limits,

    /** Fail fast, before opening anything, unless the whole run is allowed. */
    async assertBudget(planned) {
      await check(await readLedger(), planned);
    },

    /**
     * Wait until every platform may run, then record one request each.
     * Call immediately before sending the request.
     */
    async beforePost(platforms, label = '') {
      const planned = Object.fromEntries(platforms.map((platform) => [platform, 1]));
      let ledger = await readLedger();
      let granted = await check(ledger, planned);
      const waitMs = Math.max(...platforms.map((p) => nextAllowedAt(ledger, p, now(), limits))) - now();
      if (waitMs > 0) {
        log(`waiting ${Math.ceil(waitMs / 60_000)} min before ${kind} ${label} to ${platforms.join(',')}`);
        await sleep(waitMs);
        ledger = await readLedger();
        granted = await check(ledger, planned);
      }
      const at = now();
      await writeLedger([...ledger, ...platforms.map((platform) => (
        { platform, at, label, kind, approval: granted[platform].ts }
      ))]);
    },

    /** Refuse this platform in every later run until the entry is removed by hand. */
    async stopAccount(platform, reason) {
      log(`STOP ${platform}: ${reason}`);
      await writeLedger([...await readLedger(), { platform, at: now(), label: reason, kind: 'stop' }]);
    },
  };
}

/** One-shot helper for scripts that send a single real-post request. */
export async function guardRealPostRequest(platforms, label) {
  await createRealPostGuard({ kind: 'post' }).beforePost(platforms, label);
}

/** One-shot helper for scripts that send a single preview to live SNS pages. */
export async function guardLivePreview(platforms, label) {
  await createRealPostGuard({ kind: 'preview' }).beforePost(platforms, label);
}

/** Call before connecting when the request itself is sent later in the script. */
export async function assertLiveRunApproved(kind, planned) {
  await createRealPostGuard({ kind }).assertBudget(planned);
}
