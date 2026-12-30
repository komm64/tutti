import type { PlatformAdapter } from '../adapters/types';
import type {
  ImageAttachment,
  PlatformId,
  PostResultMessage,
} from '../messages';
import { t } from '../utils/i18n';
import { log } from '../utils/logger';
import { splitTextForPlatform } from '../utils/platform-text';
import { resolveAdapter } from './adapter-resolver';
import {
  attachVerifyResult,
  createPostConfirmation,
  maybeAutoOpenPostUrl,
} from './post-confirmation';
import {
  buildReplyOverrideUrl,
  continuationNeedsReplyUrl,
  isVerifySupported,
  shouldUseInlineThread,
  tryApiThreadPath,
} from './platform-strategies';
import { prepareMediaForPlatform } from './platform-media';
import {
  buildFinalChunkResult,
  downgradeHardVerifyFailures,
  toPreviewResult,
  unconfirmedPostResult,
} from './post-result-policy';
import {
  createPostingTransport,
  PostFlowError,
  resolveApiPostOutcome,
} from './posting-transport';
import { trackApiSubmission } from './submit-permit';
import type {
  PostExecutionOptions,
  PostingOrchestratorDependencies,
  PostingVisibility,
} from './posting-orchestrator-contract';

const CHUNK_INTERVAL_MS = 2000;

export type PostOrchestratorOptions = PostingOrchestratorDependencies;

/** Decomposed v0.5.50 posting controller. */
export function createNextPostOrchestrator(options: PostOrchestratorOptions) {
  const confirmation = createPostConfirmation({
    appendBackgroundLog: options.appendBackgroundLog,
  });
  const transport = createPostingTransport({
    openedTabs: options.openedTabs,
    confirmation,
  });

  async function postToPlatform(
    platform: PlatformId,
    text: string,
    images?: ImageAttachment[],
    cw?: string,
    visibility?: PostingVisibility,
    autoPost = true,
    postOptions: PostExecutionOptions = {},
  ): Promise<PostResultMessage> {
    const adapter = await resolveAdapter(platform);
    if (!adapter) {
      return {
        type: 'POST_RESULT',
        platform,
        success: false,
        flow: {
          mode: autoPost ? 'post' : 'preview',
          submitReached: false,
          failedStep: 'preflight:adapter',
        },
        error: t('runtimeUnsupportedPlatform'),
      };
    }

    const media = await prepareMediaForPlatform(
      adapter,
      platform,
      images,
      autoPost,
    );
    if (!media.ok) return media.result;
    images = media.images;

    const chunks = splitTextForPlatform(adapter.id, text, adapter.charLimit);
    // A media-only network cannot post a text-only continuation, so refuse
    // before the first part goes out. The popup greys such rows out already.
    if (chunks.length > 1 && !adapter.kinds.includes('text')) {
      return {
        type: 'POST_RESULT',
        platform,
        success: false,
        userAction: 'fix-media',
        flow: {
          mode: autoPost ? 'post' : 'preview',
          submitReached: false,
          failedStep: 'preflight:text-length',
        },
        error: t('constraintTextTooLong', adapter.charLimit),
      };
    }
    if (
      shouldUseInlineThread(
        adapter.id,
        autoPost,
        images,
      )
      && chunks.length > 1
    ) {
      return await postSingleChunkInlineThread(
        adapter,
        chunks,
        images,
        autoPost,
        text,
        postOptions,
      );
    }

    let previousPostUrl: string | undefined;
    let mediaPostUrl: string | undefined;
    // Retrying a platform resends the entire draft, not just the failed chunk.
    // Preserve the last receipt so a partial thread cannot become retryable
    // merely because its continuation failed before reaching submit.
    function chunkFailure(result: PostResultMessage): PostResultMessage {
      if (!autoPost || !previousPostUrl) return result;
      return {
        ...result,
        success: false,
        confirmed: false,
        uncertain: true,
        userAction: 'check-post-before-retry',
        url: result.url ?? previousPostUrl,
        ...(mediaPostUrl ? { mediaUrl: mediaPostUrl } : {}),
        flow: { ...result.flow, mode: 'post', submitReached: true },
      };
    }

    let allConfirmed = true;
    let finalChunkFlow: PostResultMessage['flow'];
    // Issues the posting page itself reported, such as a caption the network
    // dropped. The final result is rebuilt below, so carry them over.
    const pageVerifyIssues: NonNullable<PostResultMessage['verify']>['issues'] = [];
    for (let index = 0; index < chunks.length; index++) {
      if (index > 0) await sleep(CHUNK_INTERVAL_MS);
      const chunkImages = index === 0 ? images : undefined;
      const replyToUrl = index > 0 ? previousPostUrl : undefined;
      if (
        autoPost &&
        index > 0 &&
        continuationNeedsReplyUrl(adapter.id) &&
        !replyToUrl
      ) {
        return unconfirmedPostResult(adapter.id, {
          mode: 'post',
          submitReached: true,
          failedStep: 'capture-url',
          lastCompletedStep: finalChunkFlow?.lastCompletedStep,
        });
      }
      const overrideUrl = buildReplyOverrideUrl(
        adapter.id,
        index,
        previousPostUrl,
      );

      try {
        const result = await transport.postSingleChunkWithRetry(
          adapter,
          chunks[index]!,
          chunkImages,
          undefined,
          overrideUrl,
          cw,
          visibility,
          autoPost,
          replyToUrl,
          postOptions,
        );
        if (!result.success) {
          return chunkFailure({
            ...result,
            error: chunks.length > 1
              ? t(
                  'runtimeChunkContext',
                  index + 1,
                  chunks.length,
                  result.error ?? t('runtimePostUncertain'),
                )
              : result.error,
          });
        }
        if (result.url) previousPostUrl = result.url;
        if (index === 0 && chunkImages?.length && result.url) {
          mediaPostUrl = result.url;
        }
        if (!result.confirmed && !result.url) allConfirmed = false;
        if (result.verify?.issues.length) pageVerifyIssues.push(...result.verify.issues);
        finalChunkFlow = result.flow;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const flow = error instanceof PostFlowError ? error.flow : undefined;
        return chunkFailure({
          type: 'POST_RESULT',
          platform,
          success: false,
          userAction: error instanceof PostFlowError ? error.userAction : undefined,
          flow: {
            mode: autoPost ? 'post' : 'preview',
            submitReached: flow?.submitReached ?? false,
            lastCompletedStep: flow?.lastCompletedStep,
            failedStep: flow?.failedStep ?? 'pre-submit-attempt',
          },
          error: chunks.length > 1
            ? t('runtimeChunkFailed', index + 1, chunks.length, message)
            : message,
        });
      }
    }

    const finalResultBase = buildFinalChunkResult(
      platform,
      autoPost,
      allConfirmed,
      previousPostUrl,
      finalChunkFlow,
    );
    let finalResult = autoPost
      ? finalResultBase
      : toPreviewResult(finalResultBase);
    if (mediaPostUrl) finalResult.mediaUrl = mediaPostUrl;
    if (pageVerifyIssues.length) {
      finalResult.verify = { verified: false, issues: pageVerifyIssues };
    }

    if (autoPost && previousPostUrl && isVerifySupported(platform)) {
      const verifyUrl = mediaPostUrl ?? previousPostUrl;
      const verifyChunks = mediaPostUrl ? [chunks[0]!] : chunks;
      const verifyText = mediaPostUrl ? chunks[0]! : text;
      await attachVerifyResult(
        finalResult,
        platform,
        verifyUrl,
        verifyChunks,
        verifyText,
        images,
      );
    }
    if (autoPost) finalResult = downgradeHardVerifyFailures(finalResult);

    if (autoPost && previousPostUrl) {
      void maybeAutoOpenPostUrl(previousPostUrl, finalResult.verify);
    }
    return finalResult;
  }

  async function postSingleChunkInlineThread(
    adapter: PlatformAdapter,
    chunks: string[],
    images?: ImageAttachment[],
    autoPost = true,
    fullText = chunks.join(''),
    postOptions: PostExecutionOptions = {},
  ): Promise<PostResultMessage> {
    if (autoPost && postOptions.transportPolicy !== 'dom-only') {
      const apiResult = await trackApiSubmission(postOptions.submission, () => tryApiThreadPath(
        adapter.id,
        chunks,
        images,
        postOptions.signal,
      ));
      const apiOutcome = resolveApiPostOutcome(adapter.id, apiResult, {
        mode: 'post',
        submitReached: false,
        lastCompletedStep: 'preflight',
      }, postOptions.transportPolicy === 'api-only');
      if (apiOutcome) {
        let finalOutcome = apiOutcome;
        if (apiOutcome.success && apiOutcome.url) {
          if (isVerifySupported(adapter.id)) {
            await attachVerifyResult(
              apiOutcome,
              adapter.id,
              apiOutcome.url,
              chunks,
              fullText,
              images,
            );
            finalOutcome = downgradeHardVerifyFailures(apiOutcome);
          }
          void maybeAutoOpenPostUrl(apiOutcome.url, finalOutcome.verify);
        }
        return finalOutcome;
      }
    }

    log.info(
      `${adapter.id}: inline thread compose で ` +
      `${chunks.length} chunks を 1 つの compose に並べる`,
    );
    const result = await transport.postSingleChunkWithRetry(
      adapter,
      chunks[0]!,
      images,
      chunks,
      undefined,
      undefined,
      undefined,
      autoPost,
      undefined,
      postOptions,
    );
    return images?.length && result.success && result.url
      ? { ...result, mediaUrl: result.mediaUrl ?? result.url }
      : result;
  }

  return { postToPlatform };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
