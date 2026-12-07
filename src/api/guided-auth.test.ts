import { describe, expect, it, vi } from 'vitest';
import {
  completeMisskeyMiAuth,
  exchangeMastodonOAuthCode,
  MASTODON_OAUTH_REDIRECT_URI,
  MASTODON_OAUTH_SCOPES,
  MISSKEY_MIAUTH_PERMISSIONS,
  startMastodonOAuth,
  startMisskeyMiAuth,
} from './guided-auth';

describe('guided-auth', () => {
  describe('Misskey MiAuth', () => {
    it('builds a normalized MiAuth authorization URL', () => {
      const session = startMisskeyMiAuth('https://misskey.io/', {
        sessionId: 'sess-123',
      });
      expect(session).not.toBeNull();
      expect(session?.instance).toBe('https://misskey.io');
      expect(session?.sessionId).toBe('sess-123');
      const parsed = new URL(session!.authUrl);
      expect(parsed.origin).toBe('https://misskey.io');
      expect(parsed.pathname).toBe('/miauth/sess-123');
      expect(parsed.searchParams.get('name')).toBe('Tutti');
      expect(parsed.searchParams.get('permission')).toBe(MISSKEY_MIAUTH_PERMISSIONS);
    });

    it('rejects non-HTTPS instance URLs', () => {
      expect(startMisskeyMiAuth('http://misskey.io')).toBeNull();
    });

    it('completes MiAuth and returns token and username', async () => {
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          token: 'mk-token-abc',
          user: { username: 'ren_fujimoto' },
        }),
      })) as unknown as typeof fetch;

      const result = await completeMisskeyMiAuth(
        'https://misskey.io/',
        'sess-123',
        fetchMock,
      );
      expect(result).toEqual({
        ok: true,
        accessToken: 'mk-token-abc',
        username: 'ren_fujimoto',
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'https://misskey.io/api/miauth/sess-123/check',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('returns an informative error when MiAuth is not yet approved', async () => {
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: false }),
      })) as unknown as typeof fetch;

      const result = await completeMisskeyMiAuth(
        'https://misskey.io',
        'sess-123',
        fetchMock,
      );
      expect(result.ok).toBe(false);
    });
  });

  describe('Mastodon dynamic OOB OAuth', () => {
    it('registers an OAuth app and returns an OOB authorize URL', async () => {
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          client_id: 'cid-1',
          client_secret: 'csec-2',
        }),
      })) as unknown as typeof fetch;

      const result = await startMastodonOAuth('https://mastodon.social/', fetchMock);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.instance).toBe('https://mastodon.social');
        expect(result.clientId).toBe('cid-1');
        expect(result.clientSecret).toBe('csec-2');
        const url = new URL(result.authUrl);
        expect(url.pathname).toBe('/oauth/authorize');
        expect(url.searchParams.get('client_id')).toBe('cid-1');
        expect(url.searchParams.get('redirect_uri')).toBe(MASTODON_OAUTH_REDIRECT_URI);
        expect(url.searchParams.get('scope')).toBe(MASTODON_OAUTH_SCOPES);
        expect(url.searchParams.get('response_type')).toBe('code');
      }
    });

    it('exchanges an authorization code for an access token', async () => {
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ access_token: 'masto-token-xyz' }),
      })) as unknown as typeof fetch;

      const result = await exchangeMastodonOAuthCode(
        {
          instance: 'https://mastodon.social',
          clientId: 'cid-1',
          clientSecret: 'csec-2',
          code: '  auth-code-99  ',
        },
        fetchMock,
      );
      expect(result).toEqual({ ok: true, accessToken: 'masto-token-xyz' });
      expect(fetchMock).toHaveBeenCalledWith(
        'https://mastodon.social/oauth/token',
        expect.objectContaining({ method: 'POST' }),
      );
    });

    it('rejects empty authorization code without calling fetch', async () => {
      const fetchMock = vi.fn() as unknown as typeof fetch;
      const result = await exchangeMastodonOAuthCode(
        {
          instance: 'https://mastodon.social',
          clientId: 'cid-1',
          clientSecret: 'csec-2',
          code: '   ',
        },
        fetchMock,
      );
      expect(result.ok).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
