<script lang="ts">
  import type { ImageAttachment, PlatformId, PostRequestMessage } from '../../src/messages';
  import { clearPostHistory, getPostHistory, getSettings, removeHistoryEntry, RESPONSIBLE_USE_ACK_VERSION, type HistoryEntry } from '../../src/storage';
  import { failedHistoryTargets, needsHistoryReview, submitHistoryRepost } from '../../src/popup/history-repost';
  import { packAttachmentForTransfer, releaseAttachmentTransfers } from '../../src/utils/attachment';
  import { arrayBufferToBase64 } from '../../src/utils/base64';
  import { formatRelTime } from '../../src/utils/formatters';
  import { getMedia } from '../../src/utils/history-media';
  import { t } from '../../src/utils/i18n';
  import { createPostRequestId } from '../../src/utils/post-request-id';

  interface TimelineMedia {
    name: string;
    type: string;
    url: string;
    blob: Blob;
  }

  let history = $state<HistoryEntry[]>([]);
  let mediaByEntry = $state<Record<string, TimelineMedia[]>>({});
  let search = $state('');
  let filter = $state<'all' | 'failed' | 'success'>('all');
  let copied = $state<string | null>(null);
  let busy = $state(false);
  let objectUrls: string[] = [];
  let loadGeneration = 0;

  async function load(): Promise<void> {
    const generation = ++loadGeneration;
    const nextHistory = await getPostHistory();
    const nextMedia = Object.fromEntries(
      await Promise.all(nextHistory.map(async (entry) => {
        const blobs = await Promise.all((entry.mediaRefs ?? []).map((ref) => getMedia(ref).catch(() => null)));
        return [entry.id, blobs.flatMap((blob, index) => {
          if (!blob) return [];
          const url = URL.createObjectURL(blob);
          return [{ name: `tutti-history-${entry.id}-${index}`, type: blob.type, url, blob }];
        })] as const;
      })),
    );
    if (generation !== loadGeneration) {
      for (const media of Object.values(nextMedia).flat()) URL.revokeObjectURL(media.url);
      return;
    }
    for (const url of objectUrls) URL.revokeObjectURL(url);
    objectUrls = Object.values(nextMedia).flat().map((media) => media.url);
    history = nextHistory;
    mediaByEntry = nextMedia;
  }

  void load();

  // storage.local の postHistory が他 context で更新されたら追随
  $effect(() => {
    const listener = (changes: Record<string, unknown>, area: string): void => {
      if (area === 'local' && changes['postHistory']) void load();
    };
    chrome.storage.onChanged.addListener(listener as Parameters<typeof chrome.storage.onChanged.addListener>[0]);
    return () => {
      chrome.storage.onChanged.removeListener(listener as Parameters<typeof chrome.storage.onChanged.removeListener>[0]);
      for (const url of objectUrls) URL.revokeObjectURL(url);
    };
  });

  const filtered = $derived(history.filter((e) => {
    if (filter === 'failed' && !Object.values(e.results).some((r) => r && !r.success && !r.uncertain)) return false;
    if (filter === 'success' && Object.values(e.results).some((r) => r && !r.success)) return false;
    const q = search.trim().toLowerCase();
    if (q && !(e.text ?? e.textPreview).toLowerCase().includes(q)) return false;
    return true;
  }));

  function fmtFullTime(ts: number): string {
    const d = new Date(ts);
    const pad = (n: number): string => n.toString().padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  async function handleDelete(id: string): Promise<void> {
    if (!confirm(t('historyDeleteConfirm'))) return;
    await removeHistoryEntry(id);
    await load();
  }

  async function handleClearAll(): Promise<void> {
    if (!confirm(t('historyClearAllConfirm'))) return;
    await clearPostHistory();
    await load();
  }

  async function handleCopy(text: string, id: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      copied = id;
      setTimeout(() => { if (copied === id) copied = null; }, 1500);
    } catch (e) {
      console.error('clipboard failed', e);
    }
  }

  async function handleExport(): Promise<void> {
    const data = JSON.stringify(history, null, 2);
    const blob = new Blob([data], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tutti-history-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  /**
   * 履歴 entry から再投稿。 「failed のみ」 と 「全 SNS」 の 2 つ。
   * POST_REQUEST を bg に送るだけで完結 (popup を経由しない)。
   */
  async function handleRepost(entry: HistoryEntry, mode: 'failed' | 'all'): Promise<void> {
    if (busy) return;
    const targets: PlatformId[] = mode === 'failed' ? failedHistoryTargets(entry.results) : [...entry.platforms];
    if (targets.length === 0) return;
    const media = mediaByEntry[entry.id] ?? [];
    if (entry.hasMedia && (!media.length || media.length !== entry.mediaRefs?.length)) return;
    busy = true;
    const images: ImageAttachment[] = [];
    let dispatched = false;
    try {
      const settings = await getSettings();
      const review = needsHistoryReview(entry, targets);
      const autoPost = settings.autoPost && !review &&
        settings.responsibleUseAcceptedVersion >= RESPONSIBLE_USE_ACK_VERSION;
      const prompt = autoPost
        ? t('historyRepostConfirm', targets.length)
        : t('autoPostStateOff');
      if (!confirm([prompt, targets.join(', '), review ? t('historyReviewRequired') : '']
        .filter(Boolean).join('\n'))) return;

      for (const item of media) {
        images.push(await packAttachmentForTransfer({
          name: item.name, type: item.type, data: arrayBufferToBase64(await item.blob.arrayBuffer()),
        }));
      }
      const req: PostRequestMessage = {
        type: 'POST_REQUEST',
        requestId: createPostRequestId(),
        intent: 'history-repost',
        sourceHistoryEntryId: entry.id,
        text: entry.text ?? entry.textPreview,
        platforms: targets,
        autoPost,
        images: images.length > 0 ? images : undefined,
      };
      const message = await submitHistoryRepost(req, async (payload) => {
        const reply = await chrome.runtime.sendMessage(payload);
        if (payload === req) dispatched = true;
        return reply;
      });
      alert(message);
      await load();
    } catch {
      alert(t('progressUncertain'));
    } finally {
      if (!dispatched) await releaseAttachmentTransfers(images).catch(() => {});
      busy = false;
    }
  }
</script>

<svelte:head>
  <title>Tutti — History</title>
</svelte:head>

<div class="min-h-screen bg-gray-50 text-gray-900">
  <div class="max-w-3xl mx-auto p-6">
    <header class="flex items-center justify-between mb-4">
      <div>
        <!-- v0.5.12〜 brand mark を home link 化 (タイトル H1 とは別、 上に小さく) -->
        <a
          href="https://tutti.komm64.com/"
          target="_blank"
          rel="noopener noreferrer"
          class="text-xs text-gray-400 hover:text-blue-600 transition-colors"
          title={t('appBrandLinkTooltip')}
        >{t('appName')} ↗</a>
        <h1 class="text-xl font-bold">{t('historyTitle')}</h1>
        <p class="text-xs text-gray-500 mt-0.5">{filtered.length} / {history.length} {t('historyEntriesUnit')}</p>
      </div>
      <div class="flex gap-2">
        <button
          onclick={handleExport}
          disabled={history.length === 0}
          class="px-3 py-1.5 text-xs font-medium border border-gray-300 rounded hover:bg-gray-100 disabled:opacity-40"
        >{t('historyExport')}</button>
      </div>
    </header>

    <div class="mb-4 flex gap-2">
      <input
        type="text"
        bind:value={search}
        placeholder={t('historySearchPlaceholder')}
        class="flex-1 border border-gray-300 rounded px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-400"
      />
      <select
        bind:value={filter}
        class="border border-gray-300 rounded px-2 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-blue-400"
      >
        <option value="all">{t('historyFilterAll')}</option>
        <option value="failed">{t('historyFilterFailed')}</option>
        <option value="success">{t('historyFilterSuccess')}</option>
      </select>
    </div>

    {#if history.length === 0}
      <p class="text-sm text-gray-500 text-center py-10">{t('historyEmpty')}</p>
    {:else if filtered.length === 0}
      <p class="text-sm text-gray-500 text-center py-10">{t('historyNoMatch')}</p>
    {:else}
      <ul class="space-y-3">
        {#each filtered as entry (entry.id)}
          {@const hasFailures = Object.values(entry.results).some((r) => r && !r.success && !r.uncertain)}
          {@const hasUncertain = Object.values(entry.results).some((r) => r?.uncertain)}
          {@const successCount = Object.values(entry.results).filter((r) => r?.success).length}
          {@const totalCount = entry.platforms.length}
          {@const fullText = entry.text ?? entry.textPreview}
          {@const mediaCount = (mediaByEntry[entry.id] ?? []).length}
          {@const canRepost = !entry.hasMedia || (mediaCount > 0 && mediaCount === entry.mediaRefs?.length)}
          <li class="bg-white border border-gray-200 rounded-lg p-4 shadow-sm">
            <div class="flex items-center gap-3 mb-2 text-xs text-gray-500">
              <span class="font-medium {hasFailures ? 'text-red-700' : hasUncertain ? 'text-amber-700' : 'text-green-700'}">
                {successCount}/{totalCount} {hasFailures ? t('historyStatusPartial') : hasUncertain ? t('historyStatusUncertain') : t('historyStatusSuccess')}
              </span>
              {#if entry.hasMedia}
                <span title={t('historyHasMedia')}>📎</span>
              {/if}
              <span class="ml-auto" title={fmtFullTime(entry.timestamp)}>{formatRelTime(entry.timestamp)}</span>
            </div>

            <p class="text-sm text-gray-800 mb-3 break-words whitespace-pre-wrap">{fullText}</p>

            {#if (mediaByEntry[entry.id] ?? []).length > 0}
              <div class="grid grid-cols-2 gap-2 mb-3">
                {#each mediaByEntry[entry.id] ?? [] as media}
                  {#if media.type.startsWith('video/')}
                    <!-- svelte-ignore a11y_media_has_caption History renders user-authored uploads; Tutti has no caption track to attach. -->
                    <video src={media.url} controls preload="metadata" class="w-full max-h-96 rounded bg-black"></video>
                  {:else}
                    <img src={media.url} alt="" loading="lazy" class="w-full max-h-96 object-contain rounded bg-gray-100" />
                  {/if}
                {/each}
              </div>
            {/if}

            <ul class="space-y-1 mb-3">
              {#each entry.platforms as pid}
                {@const r = entry.results[pid]}
                <li class="flex items-start gap-2 text-xs">
                  {#if r?.success}
                    <span class="shrink-0 w-5 text-green-600 font-bold">✓</span>
                    <span class="shrink-0 w-20 font-medium text-gray-700">{pid}</span>
                    {#if r.url}
                      <a
                        href={r.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        class="text-blue-600 hover:text-blue-800 hover:underline truncate"
                        title={r.url}
                      >{r.url.replace(/^https?:\/\//, '')} ↗</a>
                    {:else}
                      <span class="text-gray-400 italic">{t('historyUrlNotCaptured')}</span>
                    {/if}
                  {:else if r?.uncertain}
                    <span class="shrink-0 w-5 text-amber-600 font-bold">?</span>
                    <span class="shrink-0 w-20 font-medium text-gray-700">{pid}</span>
                    <span class="text-amber-700 break-words flex-1 min-w-0">{r.error ?? t('progressUncertain')}</span>
                  {:else if r}
                    <span class="shrink-0 w-5 text-red-600 font-bold">✗</span>
                    <span class="shrink-0 w-20 font-medium text-gray-700">{pid}</span>
                    <span class="text-red-700 break-words flex-1 min-w-0">{r.error ?? t('failedShort')}</span>
                  {:else}
                    <span class="shrink-0 w-5 text-gray-400">?</span>
                    <span class="shrink-0 w-20 font-medium text-gray-500">{pid}</span>
                    <span class="text-gray-400 italic">{t('historyNotAttempted')}</span>
                  {/if}
                </li>
              {/each}
            </ul>

            <div class="flex flex-wrap items-center gap-2 pt-2 border-t border-gray-100">
              <button
                onclick={() => handleCopy(fullText, entry.id)}
                class="px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-100 rounded"
              >📋 {copied === entry.id ? t('historyCopied') : t('historyCopy')}</button>
              {#if hasFailures}
                <button
                  onclick={() => handleRepost(entry, 'failed')}
                  disabled={busy || !canRepost}
                  class="px-2.5 py-1 text-xs text-red-700 hover:bg-red-50 rounded disabled:opacity-40"
                >🔁 {t('historyRetryFailed')}</button>
              {/if}
              <button
                onclick={() => handleRepost(entry, 'all')}
                disabled={busy || !canRepost}
                class="px-2.5 py-1 text-xs text-blue-700 hover:bg-blue-50 rounded disabled:opacity-40"
              >🔁 {t('historyRepostAll')}</button>
              <button
                onclick={() => handleDelete(entry.id)}
                class="ml-auto px-2.5 py-1 text-xs text-gray-500 hover:bg-red-50 hover:text-red-700 rounded"
              >🗑 {t('historyDelete')}</button>
            </div>
          </li>
        {/each}
      </ul>
    {/if}
  </div>
</div>
