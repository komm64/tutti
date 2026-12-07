import type {
  ImageAttachment,
  PlatformId,
  PostResultMessage,
} from '../messages';
import { getAdapter } from '../adapters/registry';
import type { Settings } from '../storage';
import { t } from '../utils/i18n';
import { splitTextForPlatform } from '../utils/platform-text';

export interface PostPreflightInput {
  platforms: readonly PlatformId[];
  text: string;
  images?: ImageAttachment[];
  autoPost: boolean;
  settings: Pick<Settings, 'mastodonInstance' | 'misskeyInstance'>;
}

export interface PostPreflightDependencies {
  hasOriginPermission?: (origin: string) => Promise<boolean>;
}

export interface PostPreflightResult {
  runnablePlatforms: PlatformId[];
  blockedResults: PostResultMessage[];
}

const DEFAULT_MASTODON_ORIGIN = 'https://mastodon.social';
const DEFAULT_MISSKEY_ORIGIN = 'https://misskey.io';

function normalizeOrigin(url: string | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim().replace(/\/$/, '');
  return trimmed.startsWith('https://') ? trimmed : null;
}

async function defaultHasOriginPermission(origin: string): Promise<boolean> {
  if (typeof browser === 'undefined' || !browser.permissions?.contains) {
    return true;
  }
  try {
    return await browser.permissions.contains({ origins: [`${origin}/*`] });
  } catch {
    return true;
  }
}

/**
 * Runs zero-side-effect preflight checks across all selected platforms before
 * opening any tabs, creating posting windows, or running video conversion.
 */
export async function runPostPreflight(
  input: PostPreflightInput,
  dependencies: PostPreflightDependencies = {},
): Promise<PostPreflightResult> {
  const { platforms, text, images, autoPost, settings } = input;
  const hasOriginPermission =
    dependencies.hasOriginPermission ?? defaultHasOriginPermission;
  const mode = autoPost ? 'post' : 'preview';
  const hasVideo = Boolean(images?.some((m) => m.type.startsWith('video/')));
  const hasImages = Boolean(images?.some((m) => !m.type.startsWith('video/')));

  const runnablePlatforms: PlatformId[] = [];
  const blockedResults: PostResultMessage[] = [];

  for (const platform of platforms) {
    const adapter = getAdapter(platform);
    if (!adapter) {
      blockedResults.push({
        type: 'POST_RESULT',
        platform,
        success: false,
        flow: {
          mode,
          submitReached: false,
          lastCompletedStep: 'preflight',
          failedStep: 'preflight:adapter',
        },
        error: t('runtimeUnsupportedPlatform'),
      });
      continue;
    }

    const supportsVideo =
      adapter.kinds.includes('shortVideo') || adapter.kinds.includes('longVideo');
    if (hasVideo && !supportsVideo) {
      blockedResults.push({
        type: 'POST_RESULT',
        platform,
        success: false,
        userAction: 'fix-media',
        flow: {
          mode,
          submitReached: false,
          lastCompletedStep: 'preflight',
          failedStep: 'preflight:media-compatibility',
        },
        error: t('constraintVideoUnsupported'),
      });
      continue;
    }

    if (!hasVideo && !hasImages && !adapter.kinds.includes('text')) {
      blockedResults.push({
        type: 'POST_RESULT',
        platform,
        success: false,
        userAction: 'fix-media',
        flow: {
          mode,
          submitReached: false,
          lastCompletedStep: 'preflight',
          failedStep: 'preflight:media-required',
        },
        error: supportsVideo && !adapter.kinds.includes('image')
          ? t('constraintVideoRequired')
          : t('constraintImageRequired'),
      });
      continue;
    }

    const chunks = splitTextForPlatform(platform, text, adapter.charLimit);
    if (chunks.length > 1 && !adapter.kinds.includes('text')) {
      blockedResults.push({
        type: 'POST_RESULT',
        platform,
        success: false,
        userAction: 'fix-media',
        flow: {
          mode,
          submitReached: false,
          lastCompletedStep: 'preflight',
          failedStep: 'preflight:text-length',
        },
        error: t('constraintTextTooLong', String(adapter.charLimit)),
      });
      continue;
    }

    if (platform === 'mastodon' || platform === 'misskey') {
      const customOrigin = normalizeOrigin(
        platform === 'mastodon'
          ? settings.mastodonInstance
          : settings.misskeyInstance,
      );
      const defaultOrigin =
        platform === 'mastodon'
          ? DEFAULT_MASTODON_ORIGIN
          : DEFAULT_MISSKEY_ORIGIN;
      if (customOrigin && customOrigin !== defaultOrigin) {
        const permitted = await hasOriginPermission(customOrigin);
        if (!permitted) {
          blockedResults.push({
            type: 'POST_RESULT',
            platform,
            success: false,
            flow: {
              mode,
              submitReached: false,
              lastCompletedStep: 'preflight',
              failedStep: 'preflight:host-permission',
            },
            error: t('apiHostPermissionDenied'),
          });
          continue;
        }
      }
    }

    runnablePlatforms.push(platform);
  }

  return { runnablePlatforms, blockedResults };
}
