<script lang="ts">
  import type {
    ApiCredentialProviderDescriptor,
  } from '../../../src/options/api-credential-providers';
  import { t } from '../../../src/utils/i18n';

  interface Props {
    provider: ApiCredentialProviderDescriptor;
    primary: string;
    secret: string;
    connected: boolean;
    busy: boolean;
    status: { ok?: boolean; msg: string } | null;
    last: boolean;
    guidedActionLabel?: string;
    guidedPending?: 'miauth' | 'mastodon-code' | null;
    guidedCode?: string;
    onPrimaryChange: (value: string) => void;
    onSecretChange: (value: string) => void;
    onSave: () => void;
    onClear: () => void;
    onGuidedStart?: () => void;
    onGuidedComplete?: () => void;
    onGuidedCancel?: () => void;
    onGuidedCodeChange?: (value: string) => void;
  }

  let {
    provider,
    primary,
    secret,
    connected,
    busy,
    status,
    last,
    guidedActionLabel,
    guidedPending = null,
    guidedCode = '',
    onPrimaryChange,
    onSecretChange,
    onSave,
    onClear,
    onGuidedStart,
    onGuidedComplete,
    onGuidedCancel,
    onGuidedCodeChange,
  }: Props = $props();
</script>

<div class="space-y-2" class:mb-5={!last} class:pb-4={!last} class:border-b={!last} class:border-gray-200={!last}>
  <div class="flex items-center justify-between gap-2">
    <div class="flex items-center gap-2">
      <h3 class="text-sm font-medium">{provider.name}</h3>
      {#if connected}
        <span
          class="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 text-[10px] font-semibold tracking-wide"
          title={t('apiConnectedBadgeTooltip')}
        >{t('apiConnectedBadge')}</span>
      {/if}
    </div>
    <div class="flex items-center gap-3">
      {#if guidedActionLabel && onGuidedStart}
        <button
          type="button"
          onclick={onGuidedStart}
          disabled={busy}
          class="px-2.5 py-1 bg-emerald-600 text-white rounded text-xs font-medium hover:bg-emerald-700 disabled:bg-gray-300"
        >{guidedActionLabel}</button>
      {/if}
      <a
        href={provider.helpUrl(primary)}
        target="_blank"
        rel="noopener"
        class="text-xs text-blue-600 hover:underline"
      >{t(provider.helpLabelKey)}</a>
    </div>
  </div>

  {#if guidedPending === 'miauth'}
    <div class="p-2.5 rounded border border-emerald-300 bg-white space-y-2">
      <p class="text-xs text-gray-700">{t('apiMiAuthWaiting')}</p>
      <div class="flex items-center gap-2">
        <button
          type="button"
          onclick={onGuidedComplete}
          disabled={busy}
          class="px-3 py-1 bg-emerald-600 text-white rounded text-xs font-medium hover:bg-emerald-700 disabled:bg-gray-300"
        >{t('apiMiAuthComplete')}</button>
        <button
          type="button"
          onclick={onGuidedCancel}
          disabled={busy}
          class="px-2.5 py-1 bg-white border border-gray-300 text-gray-600 rounded text-xs hover:bg-gray-50"
        >{t('apiCancelGuided')}</button>
      </div>
    </div>
  {:else if guidedPending === 'mastodon-code'}
    <div class="p-2.5 rounded border border-emerald-300 bg-white space-y-2">
      <p class="text-xs text-gray-700">{t('apiMastodonCodeWaiting')}</p>
      <div class="flex items-center gap-2">
        <input
          type="text"
          value={guidedCode}
          oninput={(event) => onGuidedCodeChange?.((event.currentTarget as HTMLInputElement).value)}
          placeholder={t('apiMastodonCodePlaceholder')}
          class="flex-1 border border-gray-300 rounded px-2.5 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-emerald-400"
        />
        <button
          type="button"
          onclick={onGuidedComplete}
          disabled={busy || !guidedCode.trim()}
          class="px-3 py-1 bg-emerald-600 text-white rounded text-xs font-medium hover:bg-emerald-700 disabled:bg-gray-300"
        >{t('apiMastodonCodeSubmit')}</button>
        <button
          type="button"
          onclick={onGuidedCancel}
          disabled={busy}
          class="px-2.5 py-1 bg-white border border-gray-300 text-gray-600 rounded text-xs hover:bg-gray-50"
        >{t('apiCancelGuided')}</button>
      </div>
    </div>
  {/if}

  <input
    id={`api-${provider.id}-primary`}
    type={provider.primaryInputType}
    value={primary}
    oninput={(event) => onPrimaryChange((event.currentTarget as HTMLInputElement).value)}
    placeholder={provider.primaryPlaceholder}
    class="w-full border border-gray-300 rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
  />
  <input
    id={`api-${provider.id}-secret`}
    type="password"
    value={secret}
    oninput={(event) => onSecretChange((event.currentTarget as HTMLInputElement).value)}
    placeholder={provider.secretPlaceholder}
    class="w-full border border-gray-300 rounded px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-400"
  />
  <div class="flex items-center gap-2">
    <button
      type="button"
      onclick={onSave}
      disabled={busy}
      class="px-3 py-1 bg-blue-600 text-white rounded text-xs font-medium hover:bg-blue-700 disabled:bg-gray-300"
    >{t('apiTestSave')}</button>
    <button
      type="button"
      onclick={onClear}
      class="px-3 py-1 bg-white border border-gray-300 text-gray-700 rounded text-xs hover:bg-gray-50"
    >{t('apiClear')}</button>
    {#if status}
      <span
        class="text-xs"
        class:text-green-600={status.ok === true}
        class:text-red-600={status.ok === false}
      >{status.msg}</span>
    {/if}
  </div>
</div>
