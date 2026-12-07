import type {
  ImageAttachment,
  PlatformId,
  PostResultMessage,
} from '../messages';
import { sleep } from './dom';
import { executePostFlow, type PostFlowOptions } from './post-flow';
import {
  waitForMediaProof,
  type WaitForMediaProofOptions,
} from './composer-media-proof';
import {
  markPostStepCompleted,
  markPostStepFailed,
  markPostStepStarted,
} from './post-submission-state';

export interface ComposerRunInput {
  text: string;
  images?: ImageAttachment[];
  dryRun?: boolean;
  expectedUser?: string;
}

export type ComposerSettlement =
  | { status: 'confirmed'; url?: string }
  | { status: 'settled'; url?: string }
  | { status: 'rejected'; error: string }
  | { status: 'uncertain'; error: string; url?: string };

export interface ComposerPollSettlementOptions {
  timeoutMs: number;
  intervalMs?: number;
  /** Returns a captured post URL / receipt if available. */
  findReceipt?: () => Promise<string | undefined> | string | undefined;
  /** Returns true when the composer surface has closed / settled cleanly. */
  isSettled?: () => boolean;
  /** Returns a platform rejection/error message if the post was rejected. */
  findRejection?: () => string | null;
  /** Error message returned when timeout expires without confirmation. */
  timeoutErrorMessage: string;
}

export interface ComposerDriver<TContext> {
  platform: PlatformId;
  /** Open composer surface, resolve selectors, snapshot pre-submit state. */
  prepare: (input: ComposerRunInput) => Promise<TContext>;
  /** Optional pre-compose account verification hook. */
  verifyAccount?: (ctx: TContext, input: ComposerRunInput) => Promise<void>;
  /**
   * Standard declarative path: return PostFlowOptions and let ComposerEngine
   * enforce media proof + submit flow automatically.
   */
  buildPostFlowOptions?: (
    ctx: TContext,
    input: ComposerRunInput,
  ) => PostFlowOptions;
  /**
   * Escape hatch for multi-step or custom inline-thread composers.
   * When provided, `buildPostFlowOptions` is ignored.
   */
  customCompose?: (ctx: TContext, input: ComposerRunInput) => Promise<void>;
  /**
   * MediaProof contract enforced automatically before submit whenever images
   * or video are attached.
   */
  mediaProof?: (
    ctx: TContext,
    input: ComposerRunInput,
  ) => WaitForMediaProofOptions | null;
  /** Post-submit settlement & receipt capture (real post only). */
  settle?: (
    ctx: TContext,
    input: ComposerRunInput,
  ) => Promise<ComposerSettlement>;
}

/**
 * Shared polling helper for post-submit settlement:
 * - Immediately fails with `rejected` if platform displays a rejection error.
 * - Immediately succeeds with `confirmed` when a post receipt URL is found.
 * - Succeeds with `settled` once `isSettled()` becomes true (optionally with receipt).
 * - Returns `uncertain` on timeout so callers never silently report success.
 */
export async function pollComposerSettlement(
  options: ComposerPollSettlementOptions,
): Promise<ComposerSettlement> {
  const {
    timeoutMs,
    intervalMs = 350,
    findReceipt,
    isSettled,
    findRejection,
    timeoutErrorMessage,
  } = options;
  const deadline = Date.now() + Math.max(0, timeoutMs);

  while (true) {
    const rejection = findRejection?.();
    if (rejection) {
      return { status: 'rejected', error: rejection };
    }
    const receipt = await findReceipt?.();
    if (receipt) {
      return { status: 'confirmed', url: receipt };
    }
    if (isSettled?.()) {
      const lateReceipt = await findReceipt?.();
      return lateReceipt
        ? { status: 'confirmed', url: lateReceipt }
        : { status: 'settled' };
    }
    if (Date.now() >= deadline) {
      return { status: 'uncertain', error: timeoutErrorMessage };
    }
    await sleep(intervalMs);
  }
}

/**
 * Unified 5-stage DOM composer state machine:
 *   1. prepare
 *   2. verify-account
 *   3. compose (text + media + automatic MediaProof invariant + submit/preview)
 *   4. settle (real post only: receipt / close / rejection / uncertain)
 */
export async function runComposerEngine<TContext>(
  driver: ComposerDriver<TContext>,
  input: ComposerRunInput,
  dependencies: {
    executeFlow?: typeof executePostFlow;
  } = {},
): Promise<PostResultMessage> {
  const executeFlow = dependencies.executeFlow ?? executePostFlow;
  const hasMedia = Boolean(input.images?.length);

  markPostStepStarted('prepare-composer');
  let ctx: TContext;
  try {
    ctx = await driver.prepare(input);
    markPostStepCompleted('prepare-composer');
  } catch (error) {
    markPostStepFailed('prepare-composer');
    throw error;
  }

  if (driver.verifyAccount) {
    markPostStepStarted('verify-account');
    try {
      await driver.verifyAccount(ctx, input);
      markPostStepCompleted('verify-account');
    } catch (error) {
      markPostStepFailed('verify-account');
      throw error;
    }
  }

  if (driver.customCompose) {
    await driver.customCompose(ctx, input);
  } else if (driver.buildPostFlowOptions) {
    const baseOptions = driver.buildPostFlowOptions(ctx, input);
    const proofSpec = hasMedia ? (driver.mediaProof?.(ctx, input) ?? null) : null;
    const originalBeforeSubmit = baseOptions.beforeSubmit;
    const wrappedBeforeSubmit =
      proofSpec || originalBeforeSubmit
        ? async () => {
            if (proofSpec) {
              await waitForMediaProof(proofSpec);
            }
            if (originalBeforeSubmit) {
              await originalBeforeSubmit();
            }
          }
        : undefined;

    await executeFlow({
      ...baseOptions,
      beforeSubmit: wrappedBeforeSubmit,
    });
  } else {
    throw new Error(
      `ComposerDriver(${driver.platform}) must provide buildPostFlowOptions or customCompose`,
    );
  }

  if (input.dryRun) {
    return {
      type: 'POST_RESULT',
      platform: driver.platform,
      success: true,
      preview: true,
    };
  }

  if (!driver.settle) {
    return {
      type: 'POST_RESULT',
      platform: driver.platform,
      success: true,
    };
  }

  markPostStepStarted('settle-post');
  const settlement = await driver.settle(ctx, input);
  if (settlement.status === 'confirmed') {
    markPostStepCompleted('settle-post');
    return {
      type: 'POST_RESULT',
      platform: driver.platform,
      success: true,
      confirmed: true,
      ...(settlement.url ? { url: settlement.url } : {}),
    };
  }
  if (settlement.status === 'settled') {
    markPostStepCompleted('settle-post');
    return {
      type: 'POST_RESULT',
      platform: driver.platform,
      success: true,
      confirmed: false,
      ...(settlement.url ? { url: settlement.url } : {}),
    };
  }
  if (settlement.status === 'rejected') {
    markPostStepFailed('settle-post');
    return {
      type: 'POST_RESULT',
      platform: driver.platform,
      success: false,
      flow: {
        mode: 'post',
        submitReached: true,
        lastCompletedStep: 'click-submit',
        failedStep: 'confirm-post',
      },
      error: settlement.error,
    };
  }
  markPostStepFailed('settle-post');
  return {
    type: 'POST_RESULT',
    platform: driver.platform,
    success: false,
    uncertain: true,
    userAction: 'check-post-before-retry',
    flow: {
      mode: 'post',
      submitReached: true,
      lastCompletedStep: 'click-submit',
      failedStep: 'confirm-post',
    },
    error: settlement.error,
    ...(settlement.url ? { url: settlement.url } : {}),
  };
}
