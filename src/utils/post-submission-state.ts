import type {
  PostFlowStep,
  PostFlowTrace,
  PostStageTiming,
} from '../messages';
import { t } from './i18n';

let submissionStarted = false;
let submissionStartedAt: number | undefined;
let postDeadlineAt = Infinity;
let requestPermit: (() => Promise<boolean>) | undefined;
let permitGranted = true;
let currentStep: PostFlowStep | undefined;
let currentStepStartedAt: number | undefined;
let lastCompletedStep: PostFlowStep | undefined;
let failedStep: PostFlowStep | undefined;
let flowStartedAt = 0;
let stageTimings: PostStageTiming[] = [];

const MAX_STAGE_TIMINGS = 64;

/** `requestSubmitPermit` asks the background whether this post may still go out. */
export function resetPostSubmissionState(
  deadlineAt = Infinity,
  requestSubmitPermit?: () => Promise<boolean>,
): void {
  postDeadlineAt = deadlineAt;
  requestPermit = requestSubmitPermit;
  permitGranted = !requestSubmitPermit;
  submissionStarted = false;
  submissionStartedAt = undefined;
  currentStep = undefined;
  currentStepStartedAt = undefined;
  lastCompletedStep = undefined;
  failedStep = undefined;
  flowStartedAt = Date.now();
  stageTimings = [];
}

/** Infinity when the running post has no deadline. */
export function getPostDeadlineAt(): number {
  return postDeadlineAt;
}

export function getRemainingPostTimeMs(): number {
  return Math.max(0, postDeadlineAt - Date.now());
}

/**
 * After the deadline the background has already told the user to check the SNS,
 * so a late click could create a second post (tutti-issues#159).
 */
export function assertPostDeadlineNotPassed(): void {
  if (Date.now() >= postDeadlineAt) throw new Error(t('runtimeSnsPageNoResponse'));
}

/** Call before `markPostSubmissionStarted`; throws when the post must not go out. */
export async function acquireSubmitPermit(): Promise<void> {
  assertPostDeadlineNotPassed();
  if (permitGranted) return;
  permitGranted = await requestPermit?.() === true;
  if (!permitGranted) throw new Error(t('runtimeSnsPageNoResponse'));
}

/** Call immediately before the final click; throws once the deadline has passed. */
export function markPostSubmissionStarted(startedAt = Date.now()): void {
  assertPostDeadlineNotPassed();
  if (!permitGranted) throw new Error('acquireSubmitPermit() must run before the final click');
  submissionStarted = true;
  submissionStartedAt = startedAt;
  markPostStepCompleted('click-submit');
}

export function hasPostSubmissionStarted(): boolean {
  return submissionStarted;
}

export function getPostSubmissionStartedAt(): number | undefined {
  return submissionStartedAt;
}

export interface PostProgressSnapshot {
  /** Active step, or the last completed one between steps. */
  step?: PostFlowStep;
  /** When `step` started; undefined for a completed step. */
  stepStartedAt?: number;
  flowStartedAt: number;
  submitted: boolean;
}

export function getPostProgressSnapshot(): PostProgressSnapshot {
  return {
    step: currentStep ?? lastCompletedStep,
    stepStartedAt: currentStep ? currentStepStartedAt : undefined,
    flowStartedAt,
    submitted: submissionStarted,
  };
}

export function markPostStepStarted(step: PostFlowStep): void {
  if (currentStep && currentStepStartedAt !== undefined) {
    recordStageTiming(currentStep, currentStepStartedAt, 'failed');
  }
  currentStep = step;
  currentStepStartedAt = Date.now();
}

export function markPostStepCompleted(step: PostFlowStep): void {
  if (currentStep === step && currentStepStartedAt !== undefined) {
    recordStageTiming(step, currentStepStartedAt, 'completed');
  }
  lastCompletedStep = step;
  if (currentStep === step) {
    currentStep = undefined;
    currentStepStartedAt = undefined;
  }
}

export function markPostStepFailed(step?: PostFlowStep): void {
  const resolvedStep = step ?? currentStep ?? failedStep;
  failedStep = resolvedStep;
  if (
    resolvedStep &&
    currentStep === resolvedStep &&
    currentStepStartedAt !== undefined
  ) {
    recordStageTiming(resolvedStep, currentStepStartedAt, 'failed');
    currentStep = undefined;
    currentStepStartedAt = undefined;
  }
}

/** Measure a nested operation without replacing the active posting step. */
export async function measurePostStage<T>(
  step: PostFlowStep,
  operation: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  try {
    const result = await operation();
    recordStageTiming(step, startedAt, 'completed');
    return result;
  } catch (error) {
    recordStageTiming(step, startedAt, 'failed');
    failedStep ??= step;
    throw error;
  }
}

export function getPostSubmissionTrace(overrides: Partial<PostFlowTrace> = {}): PostFlowTrace {
  const now = Date.now();
  const pendingTiming = currentStep && currentStepStartedAt !== undefined
    ? [{
        step: currentStep,
        durationMs: normalizeDuration(now - currentStepStartedAt),
        outcome: 'failed' as const,
      }]
    : [];
  return {
    submitReached: submissionStarted,
    submissionStartedAt,
    lastCompletedStep,
    failedStep: failedStep ?? currentStep,
    totalDurationMs: normalizeDuration(now - flowStartedAt),
    stageTimings: [...stageTimings, ...pendingTiming],
    ...overrides,
  };
}

function recordStageTiming(
  step: PostFlowStep,
  startedAt: number,
  outcome: PostStageTiming['outcome'],
): void {
  if (stageTimings.length >= MAX_STAGE_TIMINGS) return;
  stageTimings.push({
    step,
    durationMs: normalizeDuration(Date.now() - startedAt),
    outcome,
  });
}

function normalizeDuration(durationMs: number): number {
  return Math.max(0, Math.round(durationMs));
}
