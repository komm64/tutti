# Project Ground Rules

These rules apply to all Tutti maintenance and release work.

## Start-of-Work Gate

Before making project changes or release decisions, always check:

```powershell
git status --short --branch
node scripts/cws/status.mjs
```

## CWS Monitoring

After submitting a new Chrome Web Store version, Codex must keep the active
conversation open and check CWS status every 30 minutes. Do not treat a
background watcher process as satisfying this rule.

```powershell
node scripts/cws/status.mjs
```

Report each check result to the user. Continue until the submitted version is
published, or until the user explicitly stops the monitor. When asked for CWS
status during monitoring, run `node scripts/cws/status.mjs` before answering.

## High-Risk Test Stability

Normal CI runs the deterministic test suite once. For high-risk refactors, run
the opt-in stability gate locally without multiplying every CI job:

```powershell
npm run test:stability -- 5
```

An optional Vitest file/directory filter can follow the repeat count. Each run
writes a JSON report under `.tmp/test-stability/`. On failure,
`.tmp/test-stability/last-failure.json` records the failing iteration, report
path, and full failed test names.

## Live SNS Accounts

No automated run on a real SNS account. Previews that stop before the post
button count too. Test on offline mock pages and with unit tests.

A live run needs the owner's recorded OK first, naming the account, the number
of runs and the purpose. `scripts/e2e/real-post-guard.mjs` enforces this: without
a matching entry every live script stops before it connects to a browser. The
entry is a line in the owner's `approvals.jsonl`, valid for 24 hours:

```json
{"ts":"<ISO time>","live_sns":[{"kind":"preview","platform":"bluesky","account":"<which test account>","runs":1,"purpose":"<why>"}]}
```

`kind` is `post`, `preview`, or `open` for a script that only opens pages (then
`platform` is the script name). Never write such an entry yourself. Even with an
approval, posts and previews together are capped at three per SNS in 24 hours,
30 minutes apart. After a failure the matrix leaves that SNS alone. A login form
or checkpoint page stops the account and its linked account until a person has
checked it. Never repeat a live run to investigate a failure.

Do not schedule jobs that touch a real SNS account.

Never put post URLs or handles of real accounts in public text (PRs, issues,
comments, commits, files). Write "verified, URL kept privately".

## Posting Change Commit Gate

For any change that touches posting, media attach, platform capabilities, URL
capture, history recording, tab reuse, or preview/autopost behavior, do not
commit until both gates below are satisfied on the exact code to be committed:

```powershell
npm run verify:commit
```

and mock-page coverage of the affected SNS and draft shapes:

```powershell
node scripts/e2e/mock-browser-smoke.mjs
```

Cover, where supported by the SNS: text only, image only, text + image, video
only, text + video, image + video input normalized to video-only, long text +
image, and an immediate repeated run.

A preview must be `success=true`, `preview=true`, have no post URL, add no post
history, and carry a flow trace with `submitReached=false`. If the owner approves
a live preview or post, `surface-posting-matrix.mjs` checks the same; a post must
also return `confirmed=true`, `flow.submitReached=true` and a captured post URL.

Tutti currently does not support simultaneous image + video output from the
popup. If a user supplies mixed image/video files, the popup normalizes that
draft to video-only. Keep that behavior covered by unit tests unless the product
intentionally changes to true mixed-media posting.

## Release Unit Rule (tutti-issues#81)

One update ships exactly one of:

- a patch release that fixes one user-facing problem, or
- a refactor release that reorganizes one internal responsibility with no behavior change.

Do not mix: bug fix + broad refactor, selector update + posting-flow change,
posting-behavior changes on several SNS, UI work + background/inject-helper work,
or an unverified refactor + CWS release.

For posting/media/URL-capture changes, ask the owner before CWS upload for one
approved live post of the changed platform/case on the same build, or for an
explicit exception, and keep the
summary JSON (version, platforms, cases, mode, result summary, generatedAt).
Large refactors follow the strangler pattern: characterization test first,
move one platform or responsibility at a time, Surface-check, then continue.
