import { describe, expect, it, vi } from 'vitest';
import {
  pollComposerSettlement,
  runComposerEngine,
  type ComposerDriver,
} from './composer-engine';
import type { PostFlowOptions } from './post-flow';

describe('composer-engine', () => {
  it('enforces prepare -> verifyAccount -> mediaProof -> submit -> settle in order', async () => {
    const order: string[] = [];
    const executeFlow = vi.fn(async (opts: PostFlowOptions) => {
      order.push('executeFlow:start');
      await opts.beforeSubmit?.();
      order.push('executeFlow:submit');
    });

    const driver: ComposerDriver<{ scope: string }> = {
      platform: 'threads',
      prepare: async () => {
        order.push('prepare');
        return { scope: 'dialog' };
      },
      verifyAccount: async () => {
        order.push('verifyAccount');
      },
      buildPostFlowOptions: (_ctx, input) => ({
        prefillsViaUrl: false,
        textareaSelector: '[role="textbox"]',
        postButtonTexts: ['Post'],
        text: input.text,
        images: input.images,
        dryRun: input.dryRun,
        beforeSubmit: async () => {
          order.push('driver:beforeSubmit');
        },
      }),
      mediaProof: () => ({
        timeoutMs: 1000,
        intervalMs: 5,
        hasPreview: () => {
          order.push('mediaProof:check');
          return true;
        },
      }),
      settle: async () => {
        order.push('settle');
        return {
          status: 'confirmed',
          url: 'https://www.threads.com/@user/post/abc123',
        };
      },
    };

    const result = await runComposerEngine(
      driver,
      {
        text: 'hello',
        images: [{ name: 'a.mp4', type: 'video/mp4', data: 'AA==' }],
        dryRun: false,
      },
      { executeFlow },
    );

    expect(order).toEqual([
      'prepare',
      'verifyAccount',
      'executeFlow:start',
      'mediaProof:check',
      'driver:beforeSubmit',
      'executeFlow:submit',
      'settle',
    ]);
    expect(result).toEqual({
      type: 'POST_RESULT',
      platform: 'threads',
      success: true,
      confirmed: true,
      url: 'https://www.threads.com/@user/post/abc123',
    });
  });

  it('aborts before submit if mediaProof detects a platform rejection', async () => {
    const settle = vi.fn();
    const executeFlow = vi.fn(async (opts: PostFlowOptions) => {
      await opts.beforeSubmit?.();
    });

    const driver: ComposerDriver<null> = {
      platform: 'bluesky',
      prepare: async () => null,
      buildPostFlowOptions: (_ctx, input) => ({
        prefillsViaUrl: true,
        postButtonTexts: ['Post'],
        text: input.text,
        images: input.images,
      }),
      mediaProof: () => ({
        timeoutMs: 500,
        intervalMs: 5,
        hasPreview: () => false,
        findRejection: () => 'Video format not supported',
      }),
      settle,
    };

    await expect(runComposerEngine(
      driver,
      {
        text: 'hello',
        images: [{ name: 'bad.mp4', type: 'video/mp4', data: 'AA==' }],
      },
      { executeFlow },
    )).rejects.toThrow('Video format not supported');
    expect(settle).not.toHaveBeenCalled();
  });

  it('skips settle in dryRun mode and returns preview=true', async () => {
    const settle = vi.fn();
    const executeFlow = vi.fn(async () => {});
    const driver: ComposerDriver<null> = {
      platform: 'threads',
      prepare: async () => null,
      buildPostFlowOptions: (_ctx, input) => ({
        prefillsViaUrl: false,
        textareaSelector: '[role="textbox"]',
        postButtonTexts: ['Post'],
        text: input.text,
        dryRun: true,
      }),
      settle,
    };

    const result = await runComposerEngine(
      driver,
      { text: 'preview text', dryRun: true },
      { executeFlow },
    );
    expect(result).toEqual({
      type: 'POST_RESULT',
      platform: 'threads',
      success: true,
      preview: true,
    });
    expect(settle).not.toHaveBeenCalled();
  });

  it('maps settlement outcomes (rejected / uncertain) cleanly', async () => {
    const executeFlow = vi.fn(async () => {});
    const makeDriver = (
      outcome: Awaited<ReturnType<NonNullable<ComposerDriver<null>['settle']>>>,
    ): ComposerDriver<null> => ({
      platform: 'threads',
      prepare: async () => null,
      buildPostFlowOptions: () => ({
        prefillsViaUrl: false,
        textareaSelector: '[role="textbox"]',
        postButtonTexts: ['Post'],
        text: 'hi',
      }),
      settle: async () => outcome,
    });

    const rejected = await runComposerEngine(
      makeDriver({ status: 'rejected', error: 'Rate limit exceeded' }),
      { text: 'hi' },
      { executeFlow },
    );
    expect(rejected).toMatchObject({
      type: 'POST_RESULT',
      platform: 'threads',
      success: false,
      error: 'Rate limit exceeded',
      flow: {
        mode: 'post',
        submitReached: true,
        failedStep: 'confirm-post',
      },
    });

    const uncertain = await runComposerEngine(
      makeDriver({ status: 'uncertain', error: 'Timed out waiting for post' }),
      { text: 'hi' },
      { executeFlow },
    );
    expect(uncertain).toMatchObject({
      type: 'POST_RESULT',
      platform: 'threads',
      success: false,
      uncertain: true,
      userAction: 'check-post-before-retry',
      error: 'Timed out waiting for post',
    });
  });

  it('pollComposerSettlement resolves confirmed on receipt, settled on close, or uncertain on timeout', async () => {
    let calls = 0;
    const confirmed = await pollComposerSettlement({
      timeoutMs: 500,
      intervalMs: 5,
      findReceipt: () => (++calls >= 2 ? 'https://example.com/post/1' : undefined),
      isSettled: () => false,
      timeoutErrorMessage: 'timeout',
    });
    expect(confirmed).toEqual({
      status: 'confirmed',
      url: 'https://example.com/post/1',
    });

    const settled = await pollComposerSettlement({
      timeoutMs: 500,
      intervalMs: 5,
      isSettled: () => true,
      timeoutErrorMessage: 'timeout',
    });
    expect(settled).toEqual({ status: 'settled' });

    const timedOut = await pollComposerSettlement({
      timeoutMs: 25,
      intervalMs: 10,
      isSettled: () => false,
      timeoutErrorMessage: 'Could not confirm',
    });
    expect(timedOut).toEqual({ status: 'uncertain', error: 'Could not confirm' });
  });
});
