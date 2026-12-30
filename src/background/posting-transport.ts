import { PageLoadTimeoutError } from './page-load-timeout-error';
import type { PlatformAdapter } from '../adapters/types';
import type { ApiPostResult } from '../api/types';
import type {
  ImageAttachment,
  PlatformId,
  PostFlowTrace,
  PostResultMessage,
  PostToPlatformMessage,
} from '../messages';
import { getLastSeenUsers } from '../storage';
import { classifyAccountStop, isAccountStopAction } from '../utils/account-stop';
import { accountStopFailure } from '../utils/account-stop-result';
import { t } from '../utils/i18n';
import { log } from '../utils/logger';
import { sendPostMessageWhenReady } from './content-dispatch';
import { PREVIOUS_POST_RUNNING_STEP } from '../messages/posting';
import {
  buildDomPostAttempts,
  type DomPostAttempt,
  resolvePreSubmitLoadOptions,
  shouldOpenActive,
  shouldRetryPostAttempt,
  shouldReuseExistingTabForAttempt,
} from './dom-attempt-policy';
import { maybeResizeImagesForPlatform } from './media-preprocess';
import type { OpenedTabRegistry } from './opened-tab-registry';
import {
  isAmbiguousPostDispatchError,
  type PostConfirmation,
} from './post-confirmation';
import { waitForYouTubeStudioDispatchReady } from './post-url-youtube-studio';
import {
  canUseApiWithReplyUrl,
  resolveComposeUrlForMedia,
  tryApiPath,
} from './platform-strategies';
import {
  toPreviewResult,
  unconfirmedPostResult,
  withFlow,
} from './post-result-policy';
import { ruleOutSubmission, trackApiSubmission, watchSubmitPermit } from './submit-permit';
import { accountStopForUrl, readTabAccountStop } from './tab-account-stop';
import { closeTabSafely, openOrFocusTab } from './tab-management';
import type {
  PostExecutionOptions,
  PostingVisibility,
} from './posting-orchestrator-contract';

export type Visibility = PostingVisibility;
export type PostToPlatformOptions = PostExecutionOptions;

export interface PostingTransportOptions {
  openedTabs: Pick<OpenedTabRegistry, 'record' | 'forget'>;
  confirmation: Pick<
    PostConfirmation,
    | 'ensurePostUrl'
    | 'recoverFromAmbiguousDispatchFailure'
  >;
}

export class PostFlowError extends Error {
  constructor(
    message: string,
    readonly flow?: PostFlowTrace,
    readonly userAction?: PostResultMessage['userAction'],
  ) {
    super(message);
    this.name = 'PostFlowError';
  }
}

export function createPostingTransport(options: PostingTransportOptions) {
  async function postSingleChunkWithRetry(
    adapter: PlatformAdapter,
    text: string,
    rawImages?: ImageAttachment[],
    textChunks?: string[],
    overrideUrl?: string,
    cw?: string,
    visibility?: Visibility,
    autoPost = true,
    replyToUrl?: string,
    postOptions: PostToPlatformOptions = {},
  ): Promise<PostResultMessage> {
    const attempts = buildDomPostAttempts(
      adapter,
      autoPost,
      postOptions.forceForeground === true,
      postOptions.forceBackground === true,
    );
    let lastError: unknown;
    for (let index = 0; index < attempts.length; index += 1) {
      const attempt = attempts[index]!;
      if (attempt.delayBeforeMs) await sleep(attempt.delayBeforeMs);
      postOptions.signal?.throwIfAborted();
      try {
        return await postSingleChunk(
          adapter,
          text,
          rawImages,
          textChunks,
          overrideUrl,
          cw,
          visibility,
          autoPost,
          attempt,
          replyToUrl,
          postOptions,
        );
      } catch (error) {
        lastError = error;
        const flow = error instanceof PostFlowError ? error.flow : undefined;
        if (!shouldRetryPostAttempt(autoPost, flow)) {
          const message = error instanceof Error ? error.message : String(error);
          log.warn(
            `${adapter.id}: post action may have started during "${attempt.label}"; ` +
            'stopping automatic retries',
          );
          return {
            type: 'POST_RESULT',
            platform: adapter.id,
            success: false,
            uncertain: true,
            userAction: 'check-post-before-retry',
            flow: {
              mode: 'post',
              ...flow,
              submitReached: true,
              failedStep: flow?.failedStep ?? 'post-dispatch',
            },
            error: message,
          };
        }
        // A page-load timeout happens before the content script receives the
        // media, so a fresh composer cannot duplicate an upload. The same holds
        // when the page refused the run because an earlier post still runs in it,
        // or when the page never showed a composer (tutti-issues#154).
        const mediaNotHandedOver = error instanceof PageLoadTimeoutError ||
          flow?.failedStep === PREVIOUS_POST_RUNNING_STEP ||
          composerNeverAppeared(flow);
        if (rawImages?.length && !mediaNotHandedOver) {
          log.warn(
            `${adapter.id}: media attempt "${attempt.label}" failed ` +
            'before submit; refusing an automatic re-upload in a fresh composer',
          );
          throw error;
        }
        if (index >= attempts.length - 1) throw error;
        const next = attempts[index + 1]!;
        log.warn(
          `${adapter.id}: pre-submit attempt "${attempt.label}" failed before the post action; ` +
          `retrying with "${next.label}": ` +
          `${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(String(lastError ?? t('runtimeUnknownError')));
  }

  async function postSingleChunk(
    adapter: PlatformAdapter,
    text: string,
    rawImages?: ImageAttachment[],
    textChunks?: string[],
    overrideUrl?: string,
    cw?: string,
    visibility?: Visibility,
    autoPost = true,
    attempt: DomPostAttempt = { label: 'default' },
    replyToUrl?: string,
    postOptions: PostToPlatformOptions = {},
  ): Promise<PostResultMessage> {
    const images = rawImages
      ? await maybeResizeImagesForPlatform(adapter, rawImages)
      : undefined;
    const baseFlow: Partial<PostFlowTrace> = {
      mode: autoPost ? 'post' : 'preview',
      attempt: attempt.label,
      submitReached: false,
      lastCompletedStep: 'preflight',
    };

    if (
      autoPost &&
      (!overrideUrl || canUseApiWithReplyUrl(adapter.id, replyToUrl)) &&
      !textChunks &&
      !attempt.skipApi &&
      postOptions.transportPolicy !== 'dom-only'
    ) {
      const apiResult = await trackApiSubmission(postOptions.submission, () => tryApiPath(
        adapter.id,
        text,
        images,
        cw,
        visibility,
        replyToUrl,
        postOptions.signal,
      ));
      const apiOutcome = resolveApiPostOutcome(
        adapter.id,
        apiResult,
        baseFlow,
        postOptions.transportPolicy === 'api-only',
      );
      if (apiOutcome) {
        if (apiOutcome.success) {
          log.info(`${adapter.id} via API ✓ ${apiOutcome.url ?? ''}`);
        } else if (apiOutcome.uncertain) {
          const detail = apiResult === 'no-credentials'
            ? t('runtimeUnknownError')
            : apiResult.error ?? t('runtimeUnknownError');
          log.warn(`${adapter.id} via API: post result uncertain - ${detail}`);
        } else {
          log.warn(
            `${adapter.id} via API failed; keeping this request on the selected API transport: ` +
            `${apiOutcome.error ?? t('runtimeUnknownError')}`,
          );
        }
        return apiOutcome;
      }
    }

    if (postOptions.transportPolicy === 'api-only') {
      return apiTransportUnavailableResult(adapter.id, baseFlow);
    }

    const dryRun = !autoPost;
    ruleOutSubmission(postOptions.submission);
    const forceForeground = postOptions.forceForeground === true;
    const forceBackground = postOptions.forceBackground === true;
    if (forceForeground && forceBackground) {
      throw new Error('Conflicting post tab activation policy');
    }
    const active = !forceBackground && (
      forceForeground || attempt.forceActive === true ||
      shouldOpenActive(adapter, dryRun, textChunks, autoPost)
    );
    const reuseExistingTab = shouldReuseExistingTabForAttempt(
      adapter,
      autoPost,
      attempt,
      forceForeground,
    );
    const openOptions = resolvePreSubmitLoadOptions(adapter);
    postOptions.signal?.throwIfAborted();
    const { tab, wasCreated } = await openOrFocusTab(
      overrideUrl ?? getComposeUrlForMedia(adapter, text, images),
      adapter.matchUrl,
      active,
      {
        ...openOptions,
        loadRetries: Math.max(
          openOptions?.loadRetries ?? 0,
          attempt.loadRetries ?? 0,
        ),
        reuseExistingTab,
        targetWindowId: postOptions.postWindowId,
        focusWindow: typeof postOptions.postWindowId !== 'number',
        restoreFocusWindowId: postOptions.postWindowFocusReturnId,
      },
    );
    if (typeof tab.id !== 'number') {
      throw new Error(t('runtimeSnsTabOpenFailed'));
    }
    const createdAttemptTabId = wasCreated ? tab.id : undefined;
    const registeredTabId = !dryRun ? createdAttemptTabId : undefined;
    if (typeof registeredTabId === 'number') {
      options.openedTabs.record(adapter.id, registeredTabId);
    }
    let response: PostResultMessage | undefined;

    try {
      let currentTab = await browser.tabs.get(tab.id).catch(() => tab);
      let tabUrlBefore = currentTab.url ?? currentTab.pendingUrl;
      const initialStop = accountStopForUrl(tabUrlBefore);
      if (initialStop) {
        return withFlow({
          type: 'POST_RESULT',
          platform: adapter.id,
          success: false,
          ...initialStop,
        }, {
          ...baseFlow,
          tabUrlBefore,
          failedStep: 'verify-login',
        });
      }

      if (adapter.id === 'youtube') {
        await waitForYouTubeStudioDispatchReady(tab.id);
        currentTab = await browser.tabs.get(tab.id).catch(() => currentTab);
        tabUrlBefore = currentTab.url ?? currentTab.pendingUrl;
      }

      const lastSeenUsers = await getLastSeenUsers();
      const expectedUser = lastSeenUsers[adapter.id] ?? undefined;
      const message: PostToPlatformMessage = {
        type: 'POST_TO_PLATFORM',
        platform: adapter.id,
        text,
        textChunks,
        images,
        dryRun,
        deadlineAt: postOptions.deadlineAt,
        expectedUser,
        cw,
        visibility,
      };

      const dispatchStartedAt = Date.now();
      const stopWatching = watchSubmitPermit(tab.id, postOptions);
      try {
        response = await sendPostMessageWhenReady(tab.id, message, postOptions.signal);
      } catch (error) {
        const recovered = await options.confirmation
          .recoverFromAmbiguousDispatchFailure(
            error,
            adapter.id,
            tab.id,
            text,
            expectedUser,
            dryRun,
            dispatchStartedAt,
          );
        if (recovered) {
          return withFlow(recovered, { ...baseFlow, tabUrlBefore });
        }
        if (dryRun && isAmbiguousPostDispatchError(error)) {
          // The tab reloaded or navigated while preparing the preview, so
          // Chrome dropped the reply (tutti-issues#113). Nothing was posted;
          // show an actionable message instead of Chrome's internal one.
          log.warn(
            `${adapter.id}: preview reply was lost: ` +
            `${error instanceof Error ? error.message : String(error)}`,
          );
          throw new PostFlowError(t('runtimeSnsPageNoResponse'), {
            ...baseFlow,
            tabUrlBefore,
            submitReached: false,
            failedStep: 'dispatch-reply-lost',
          });
        }
        throw error;
      } finally {
        stopWatching();
      }

      if (!response) {
        throw new Error(t('runtimeSnsPageNoResponse'));
      }
      response = withFlow(response, { ...baseFlow, tabUrlBefore });
      if (!response.success) {
        if (response.uncertain) {
          // The page could not confirm the submit, but the post may well exist
          // (tutti-issues#124). Looking it up is read-only, so a match settles
          // it without any risk of a duplicate.
          const found = await options.confirmation.ensurePostUrl(
            response,
            adapter.id,
            tab.id,
            text,
            expectedUser,
          );
          if (!found.url) return found;
          return {
            ...found,
            success: true,
            confirmed: true,
            uncertain: undefined,
            userAction: undefined,
            error: undefined,
          };
        }
        // Returned, not thrown: a throw would open a fresh composer and retry.
        if (
          isAccountStopAction(response.userAction) &&
          response.flow?.submitReached !== true
        ) return response;
        throw new PostFlowError(
          response.error ?? t('runtimePostFailed'),
          response.flow,
          response.userAction,
        );
      }
      if (dryRun) return toPreviewResult(response);

      const withUrl = await options.confirmation.ensurePostUrl(
        response,
        adapter.id,
        tab.id,
        text,
        expectedUser,
      );
      if (withUrl.url) return { ...withUrl, confirmed: true };
      return unconfirmedPostResult(adapter.id, {
        ...withUrl.flow,
        tabUrlBefore,
        failedStep: withUrl.flow?.failedStep ?? 'capture-url',
        submitReached: withUrl.flow?.submitReached ?? true,
      });
    } catch (error) {
      const failedFlow = error instanceof PostFlowError ? error.flow : undefined;
      const stop = !response?.success && failedFlow?.submitReached !== true
        ? await readTabAccountStop(tab.id, adapter.id)
        : undefined;
      if (stop) {
        return withFlow({
          type: 'POST_RESULT',
          platform: adapter.id,
          success: false,
          ...stop,
        }, { ...baseFlow, failedStep: 'verify-login', ...failedFlow });
      }
      const preserveFailedMediaCompose =
        autoPost &&
        rawImages?.length &&
        !composerNeverAppeared(failedFlow);
      if (
        typeof createdAttemptTabId === 'number' &&
        response?.flow?.submitReached !== true &&
        !preserveFailedMediaCompose
      ) {
        // Keep only the successful preview composer. A failed preview retry is
        // still our freshly-created tab; leaving it open can make X process
        // the same video in several tabs at once and strand later attempts.
        await closeOwnedAttemptTab(adapter.id, createdAttemptTabId, attempt.label);
      }
      throw error;
    }
  }

  async function closeOwnedAttemptTab(
    platform: PlatformId,
    tabId: number,
    attemptLabel: string,
  ): Promise<void> {
    log.info(
      `${platform}: closing failed pre-submit attempt tab ` +
      `(${attemptLabel}, tabId=${tabId}) before retry`,
    );
    options.openedTabs.forget(platform, tabId);
    await closeTabSafely(tabId);
  }

  return { postSingleChunkWithRetry };
}

/**
 * The shared post flow looks for the composer before it touches any media.
 * Bluesky and Threads attach media in steps of their own before that flow;
 * those steps ("prepare-composer") must stay out of this list.
 * The login step is only recorded when an account name is remembered.
 */
function composerNeverAppeared(flow?: PostFlowTrace): boolean {
  return flow?.failedStep === 'verify-compose' &&
    [undefined, 'preflight', 'verify-login'].includes(flow.lastCompletedStep);
}

export function resolveApiPostOutcome(
  platform: PlatformId,
  apiResult: ApiPostResult | 'no-credentials',
  baseFlow: Partial<PostFlowTrace> = {},
  requireApi = false,
): PostResultMessage | null {
  if (apiResult === 'no-credentials') {
    return requireApi
      ? apiTransportUnavailableResult(platform, baseFlow)
      : null;
  }
  const flow = {
    ...baseFlow,
    attempt: 'api',
  };
  if (apiResult.success && apiResult.postUrl) {
    return withFlow({
      type: 'POST_RESULT',
      platform,
      success: true,
      confirmed: true,
      url: apiResult.postUrl,
    }, {
      ...flow,
      submitReached: true,
      lastCompletedStep: 'api-create-post',
    });
  }
  if (apiResult.success || apiResult.uncertain) {
    return unconfirmedPostResult(platform, {
      ...flow,
      submitReached: true,
      lastCompletedStep: 'api-create-post',
      failedStep: 'capture-url',
    });
  }
  const error = apiResult.error ?? t('runtimeUnknownError');
  const stop = classifyAccountStop({ error });
  return withFlow({
    type: 'POST_RESULT',
    platform,
    success: false,
    error,
    ...(stop && accountStopFailure(stop, error)),
  }, {
    ...flow,
    submitReached: false,
    failedStep: 'api-post',
  });
}

function apiTransportUnavailableResult(
  platform: PlatformId,
  baseFlow: Partial<PostFlowTrace>,
): PostResultMessage {
  return withFlow({
    type: 'POST_RESULT',
    platform,
    success: false,
    error:
      'Saved API credentials became unavailable before posting. ' +
      'No DOM fallback was attempted.',
  }, {
    ...baseFlow,
    attempt: 'api',
    submitReached: false,
    failedStep: 'preflight:api-credentials',
  });
}

export function getComposeUrlForMedia(
  adapter: PlatformAdapter,
  text: string,
  images?: readonly ImageAttachment[],
): string {
  return resolveComposeUrlForMedia(
    adapter.id,
    adapter.getComposeUrl(text),
    images,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
