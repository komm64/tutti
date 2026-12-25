import { pollComposerSettlement, type ComposerSettlement } from './composer-engine';

export interface TumblrPostSettlementOptions {
  timeoutMs: number;
  intervalMs?: number;
  isComposerOpen: () => boolean;
  /** URL captured from the post API response. */
  findReceipt: () => string | undefined;
  /** Slower profile lookup, tried once when no receipt was captured. */
  findFallbackUrl: () => Promise<string | undefined>;
  /** Called once when the first wait ends, unless a receipt arrived with the composer still open. */
  onComposerObserved?: (closed: boolean) => void;
  uncertainErrorMessage: string;
}

/**
 * Confirms only with a post URL. A closed composer without a URL is `settled`
 * (the background keeps looking); one that stayed open is `uncertain`.
 */
export async function settleTumblrPost(
  options: TumblrPostSettlementOptions,
): Promise<ComposerSettlement> {
  const settlement = await pollComposerSettlement({
    timeoutMs: options.timeoutMs,
    intervalMs: options.intervalMs ?? 300,
    findReceipt: options.findReceipt,
    isSettled: () => !options.isComposerOpen(),
    timeoutErrorMessage: options.uncertainErrorMessage,
  });
  if (settlement.status === 'confirmed') {
    if (!options.isComposerOpen()) options.onComposerObserved?.(true);
    return settlement;
  }

  options.onComposerObserved?.(settlement.status === 'settled');
  const url = await options.findFallbackUrl();
  return url ? { status: 'confirmed', url } : settlement;
}
