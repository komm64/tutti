import { normalizeCredentialUrl } from '../options/api-credential-providers';

export const MASTODON_OAUTH_REDIRECT_URI = 'urn:ietf:wg:oauth:2.0:oob';
export const MASTODON_OAUTH_SCOPES = 'read:accounts write:statuses write:media';
export const MISSKEY_MIAUTH_PERMISSIONS = 'read:account,write:notes,write:drive';

export interface MisskeyMiAuthSession {
  instance: string;
  sessionId: string;
  authUrl: string;
}

export type MisskeyMiAuthCompleteResult =
  | { ok: true; accessToken: string; username?: string }
  | { ok: false; error: string };

export type MastodonOAuthStartResult =
  | {
      ok: true;
      instance: string;
      clientId: string;
      clientSecret: string;
      authUrl: string;
    }
  | { ok: false; error: string };

export type MastodonOAuthExchangeResult =
  | { ok: true; accessToken: string }
  | { ok: false; error: string };

function createSessionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tutti-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function startMisskeyMiAuth(
  rawInstance: string,
  options: { sessionId?: string } = {},
): MisskeyMiAuthSession | null {
  const instance = normalizeCredentialUrl(rawInstance);
  if (!instance) return null;
  const sessionId = (options.sessionId ?? createSessionId()).trim();
  if (!sessionId) return null;
  const params = new URLSearchParams({
    name: 'Tutti',
    permission: MISSKEY_MIAUTH_PERMISSIONS,
  });
  return {
    instance,
    sessionId,
    authUrl: `${instance}/miauth/${encodeURIComponent(sessionId)}?${params.toString()}`,
  };
}

export async function completeMisskeyMiAuth(
  rawInstance: string,
  sessionId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MisskeyMiAuthCompleteResult> {
  const instance = normalizeCredentialUrl(rawInstance);
  const trimmedSessionId = sessionId.trim();
  if (!instance || !trimmedSessionId) {
    return { ok: false, error: 'Invalid Misskey instance or MiAuth session' };
  }
  try {
    const res = await fetchImpl(
      `${instance}/api/miauth/${encodeURIComponent(trimmedSessionId)}/check`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    );
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const data = (await res.json()) as {
      ok?: boolean;
      token?: unknown;
      user?: { username?: unknown };
    };
    if (!data.ok || typeof data.token !== 'string' || !data.token.trim()) {
      return {
        ok: false,
        error: 'Authorization not completed yet. Approve Tutti in the opened tab first.',
      };
    }
    const username =
      typeof data.user?.username === 'string' && data.user.username.trim()
        ? data.user.username.trim()
        : undefined;
    return {
      ok: true,
      accessToken: data.token.trim(),
      username,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function startMastodonOAuth(
  rawInstance: string,
  fetchImpl: typeof fetch = fetch,
): Promise<MastodonOAuthStartResult> {
  const instance = normalizeCredentialUrl(rawInstance);
  if (!instance) {
    return { ok: false, error: 'Invalid Mastodon instance URL' };
  }
  try {
    const res = await fetchImpl(`${instance}/api/v1/apps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Tutti',
        redirect_uris: MASTODON_OAUTH_REDIRECT_URI,
        scopes: MASTODON_OAUTH_SCOPES,
        website: 'https://tutti.komm64.com/',
      }),
    });
    if (!res.ok) {
      return { ok: false, error: `App registration failed (HTTP ${res.status})` };
    }
    const data = (await res.json()) as {
      client_id?: unknown;
      client_secret?: unknown;
    };
    if (
      typeof data.client_id !== 'string' ||
      !data.client_id.trim() ||
      typeof data.client_secret !== 'string' ||
      !data.client_secret.trim()
    ) {
      return { ok: false, error: 'Instance returned incomplete OAuth app credentials' };
    }
    const clientId = data.client_id.trim();
    const clientSecret = data.client_secret.trim();
    const params = new URLSearchParams({
      client_id: clientId,
      scope: MASTODON_OAUTH_SCOPES,
      redirect_uri: MASTODON_OAUTH_REDIRECT_URI,
      response_type: 'code',
    });
    return {
      ok: true,
      instance,
      clientId,
      clientSecret,
      authUrl: `${instance}/oauth/authorize?${params.toString()}`,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function exchangeMastodonOAuthCode(
  params: {
    instance: string;
    clientId: string;
    clientSecret: string;
    code: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<MastodonOAuthExchangeResult> {
  const instance = normalizeCredentialUrl(params.instance);
  const code = params.code.trim();
  if (!instance || !params.clientId.trim() || !params.clientSecret.trim() || !code) {
    return { ok: false, error: 'Authorization code is required' };
  }
  try {
    const res = await fetchImpl(`${instance}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: params.clientId.trim(),
        client_secret: params.clientSecret.trim(),
        redirect_uri: MASTODON_OAUTH_REDIRECT_URI,
        code,
      }),
    });
    if (!res.ok) {
      return { ok: false, error: `Token exchange failed (HTTP ${res.status})` };
    }
    const data = (await res.json()) as { access_token?: unknown };
    if (typeof data.access_token !== 'string' || !data.access_token.trim()) {
      return { ok: false, error: 'Instance did not return an access token' };
    }
    return { ok: true, accessToken: data.access_token.trim() };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
