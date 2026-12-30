/**
 * Posting requests, per-platform dispatch/results, and posting verification.
 */

import type { PlatformId } from '../types/platform';
import type { ImageAttachment } from './media';

export type UserActionCategory =
  | 'sign-in'
  | 'check-account'
  | 'complete-captcha'
  | 'complete-confirmation'
  | 'activate-tab'
  | 'check-post-before-retry'
  | 'fix-media'
  | 'wait'
  | 'account-restricted'
  | 'report-ui-change';

export type PostFlowStep = string;

/** The page refused a new run because an earlier real post still runs in it. */
export const PREVIOUS_POST_RUNNING_STEP: PostFlowStep = 'previous-post-running';

export interface PostStageTiming {
  step: PostFlowStep;
  durationMs: number;
  outcome?: 'completed' | 'failed';
}

export interface PostFlowTrace {
  mode?: 'preview' | 'post';
  attempt?: string;
  lastCompletedStep?: PostFlowStep;
  failedStep?: PostFlowStep;
  submitReached: boolean;
  submissionStartedAt?: number;
  tabUrlBefore?: string;
  tabUrlAfter?: string;
  urlCaptureTrace?: string[];
  /** ローカル診断用。投稿内容・URL・account情報を含めない。 */
  totalDurationMs?: number;
  stageTimings?: PostStageTiming[];
}

export type PostRequestIntent = 'new' | 'retry' | 'history-repost';
export type SubmissionGuardDecision = 'allow' | 'blocked' | 'indeterminate';
export type SubmissionGuardReason =
  | 'in-flight'
  | 'recent-new-success'
  | 'recent-success'
  | 'recent-uncertain'
  | 'fingerprint-unavailable'
  | 'history-unavailable';

export interface SubmissionGuardTrace {
  decision: SubmissionGuardDecision;
  reason?: SubmissionGuardReason;
  requestId: string;
}

export interface PostImplementationDiagnostics {
  revision: number;
  path: 'next';
}

export interface PostRequestMessage {
  type: 'POST_REQUEST';
  requestId: string;
  intent: PostRequestIntent;
  sourceHistoryEntryId?: string;
  text: string;
  platforms: PlatformId[];
  images?: ImageAttachment[];
  autoPost?: boolean;
  cw?: string;
  visibility?: 'public' | 'unlisted' | 'private' | 'direct';
  trimVideoToSeconds?: number;
}

export interface PostToPlatformMessage {
  type: 'POST_TO_PLATFORM';
  platform: PlatformId;
  text: string;
  textChunks?: string[];
  images?: ImageAttachment[];
  dryRun?: boolean;
  /** Epoch ms after which the page must not click anything for this request. */
  deadlineAt?: number;
  expectedUser?: string;
  cw?: string;
  visibility?: 'public' | 'unlisted' | 'private' | 'direct';
}

export interface PostResultMessage {
  type: 'POST_RESULT';
  platform: PlatformId;
  success: boolean;
  preview?: boolean;
  confirmed?: boolean;
  uncertain?: boolean;
  implementation?: PostImplementationDiagnostics;
  submissionGuard?: SubmissionGuardTrace;
  userAction?: UserActionCategory;
  flow?: PostFlowTrace;
  error?: string;
  url?: string;
  /** URL of the chunk that owns the attachment when a thread ends elsewhere. */
  mediaUrl?: string;
  verify?: {
    verified: boolean;
    issues: { kind: string; message: string; severity: 'warn' | 'error' }[];
  };
}

export interface PlatformProgressMessage {
  type: 'PLATFORM_PROGRESS';
  result: PostResultMessage;
}

export interface ClearPostingStateMessage {
  type: 'CLEAR_POSTING_STATE';
}

export interface PostingMediaFocusMessage {
  type: 'POSTING_MEDIA_FOCUS';
  phase: 'acquire' | 'release';
}

/** A page asks this right before the final click of a real post. */
export interface PostSubmitPermitMessage {
  type: 'POST_SUBMIT_PERMIT';
}

export interface VerifyPostDomMessage {
  type: 'VERIFY_POST_DOM';
}

export interface VerifyPostDomResult {
  type: 'VERIFY_POST_DOM_RESULT';
  ogDescription: string;
  ogImage: string;
  hasImage?: boolean;
  hasVideo?: boolean;
  bodyExcerpt: string;
}

export type PostingMessage =
  | PostRequestMessage
  | PostToPlatformMessage
  | PostResultMessage
  | PlatformProgressMessage
  | ClearPostingStateMessage
  | PostingMediaFocusMessage
  | PostSubmitPermitMessage
  | VerifyPostDomMessage
  | VerifyPostDomResult;
