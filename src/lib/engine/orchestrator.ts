import { logger } from '$lib/logger';
import {
  startEngine,
  waitForEngine,
  waitForTorrentLive,
  addTorrent,
  getWantedFileIndices,
  getStreamUrl,
  getTorrentSubtitles,
  updateOnlyFiles,
  getLoadedTorrentInfoHashes,
  forgetTorrent,
  deleteTorrent,
  getTorrentStats
} from '$lib/engine/torrent';
import {
  fileDownloadedBytes,
  sumFileProgress,
  totalDownloadedBytes
} from '$lib/engine/torrentStats';
import { playbackMode } from '$lib/engine/platform';
import {
  getCacheManifest,
  upsertCacheEntry,
  evictForSpace,
  clearCache,
  parseInfoHashFromMagnet,
  type CacheEntry
} from '$lib/engine/cache';
import { getExternalSubtitles } from '$lib/api/subtitles';
import type { SubtitleTrack } from '$lib/types';
import { settingsStore } from '$lib/stores/settings.svelte';
import type { LoadingStage } from '$lib/utils/loadingStage';

export interface StreamDetails {
  infoHash: string;
  fileIdx: number;
  totalBytes: number;
  videoSrc: string;
  subtitles: SubtitleTrack[];
  isCacheable: boolean;
  cacheEntry?: CacheEntry;
}

export type FinishedStream = Pick<StreamDetails, 'infoHash' | 'isCacheable' | 'cacheEntry'> & {
  fileIdx?: number;
};

// Subtitle blob URLs of the latest prepared stream, revoked when the next one is prepared.
let activeBlobUrls: string[] = [];

// The finalize of the stream that just ended, while it still runs. Nothing awaits
// it (the close button calls stop() fire-and-forget), and playing the same title
// again re-adds the same info hash, so a late forget would drop the new torrent.
let pendingFinalize: Promise<void> = Promise.resolve();

// The stream being prepared or played, whose files must survive a cache clear.
let streamingInfoHash: string | null = null;

function revokeBlobUrls(urls: string[]): void {
  for (const url of urls) {
    if (!url.startsWith('blob:')) continue;
    try {
      URL.revokeObjectURL(url);
    } catch (error) {
      logger.warn('Failed to revoke subtitle blob URL:', error);
    }
  }
}

// Only one torrent should be loaded in rqbit at a time; a crash can leave
// stragglers. Ones the manifest tracks are forgotten (files stay cached), the
// rest (e.g. an oversized leftover) are deleted.
async function reconcileLoadedTorrents(manifestInfoHashes: string[]): Promise<void> {
  const known = new Set(manifestInfoHashes);
  const loaded = await getLoadedTorrentInfoHashes();
  await Promise.all(
    loaded.map((infoHash) =>
      known.has(infoHash) ? forgetTorrent(infoHash) : deleteTorrent(infoHash)
    )
  );
}

export interface PrepareStreamOptions {
  magnet: string;
  onStage: (stage: LoadingStage) => void;
  mediaId?: string;
  season?: number;
  episode?: number;
  preferredFileIdx?: number;
  // Aborted when the player closes or a newer stream replaces this one.
  signal?: AbortSignal;
}

// A preparation that fails or is cancelled after its add would otherwise leave
// the torrent downloading with nobody watching. Files of a title already in the cache
// stay on disk (forget); anything else is deleted.
async function removeAbandonedTorrent(infoHash: string, keepFiles: boolean): Promise<void> {
  if (keepFiles) {
    await forgetTorrent(infoHash);
  } else {
    await deleteTorrent(infoHash);
  }
}

interface CacheEntryPlan {
  infoHash: string;
  parsedInfoHash: string | null;
  magnet: string;
  mediaId?: string;
  season?: number;
  episode?: number;
  videoPath: string;
  fileIdx: number;
  totalBytes: number;
  fileProgress?: number[];
  existingEntry?: CacheEntry;
}

/** The manifest entry for the video about to play, and how many bytes it still needs. */
function planCacheEntry(plan: CacheEntryPlan): { entry: CacheEntry; neededBytes: number } {
  const { infoHash, parsedInfoHash, totalBytes, fileProgress, existingEntry } = plan;
  const fileName = parsedInfoHash ? `${parsedInfoHash}/${plan.videoPath}` : plan.videoPath;
  const sameFile = existingEntry?.fileName === fileName;
  const fileBytes = fileProgress?.[plan.fileIdx] ?? (sameFile ? existingEntry.downloadedBytes : 0);
  const onDisk = fileProgress
    ? sumFileProgress(fileProgress)
    : (existingEntry?.downloadedBytes ?? 0);
  return {
    neededBytes: Math.max(totalBytes - fileBytes, 0),
    entry: {
      infoHash,
      magnet: plan.magnet,
      mediaId: plan.mediaId,
      season: plan.season,
      episode: plan.episode,
      fileName,
      totalBytes,
      downloadedBytes: onDisk,
      complete: fileProgress ? fileBytes >= totalBytes : sameFile && existingEntry.complete,
      lastAccessedAt: Date.now()
    }
  };
}

// Subtitle failures must never block video playback, which does not depend on
// them, so each source is isolated with its own catch and fetched concurrently.
async function fetchSubtitles(
  details: { info_hash: string; files: { name: string; length: number }[] },
  fileIdx: number,
  totalBytes: number,
  media: { mediaId?: string; season?: number; episode?: number }
): Promise<SubtitleTrack[]> {
  const videoFileName = details.files[fileIdx]?.name.split(/[/\\]/).pop();
  const release = videoFileName ? { filename: videoFileName, videoSize: totalBytes } : undefined;
  const { mediaId, season, episode } = media;
  const [torrentSubtitles, externalSubtitles] = await Promise.all([
    getTorrentSubtitles(details.info_hash, details.files, settingsStore.subtitle).catch((error) => {
      logger.warn('Failed to fetch torrent subtitles, continuing without them:', error);
      return [];
    }),
    mediaId
      ? getExternalSubtitles(mediaId, season, episode, settingsStore.subtitle, release).catch(
          (error) => {
            logger.warn('Failed to fetch external subtitles, continuing without them:', error);
            return [];
          }
        )
      : Promise.resolve([])
  ]);
  return [...torrentSubtitles, ...externalSubtitles];
}

export async function prepareStream({
  magnet,
  onStage,
  mediaId,
  season,
  episode,
  preferredFileIdx,
  signal
}: PrepareStreamOptions): Promise<StreamDetails> {
  onStage('searching');
  await startEngine();
  await waitForEngine();
  signal?.throwIfAborted();

  await pendingFinalize;
  signal?.throwIfAborted();
  const manifest = await getCacheManifest();
  await reconcileLoadedTorrents(manifest.map((e) => e.infoHash));
  signal?.throwIfAborted();

  const parsedInfoHash = parseInfoHashFromMagnet(magnet);
  const existingEntry = manifest.find((e) => e.infoHash === parsedInfoHash);
  streamingInfoHash = parsedInfoHash;

  // Add torrent with a regex filter so rqbit never starts downloading junk
  // files (images, NFO, txt). Only video and subtitle files are selected.
  // Aborting the add also cancels rqbit's lookup, so nothing is left behind.
  const details = await addTorrent(magnet, parsedInfoHash ?? undefined, {
    onlyFilesRegex: '(?i)\\.(mp4|mkv|webm|srt|vtt)$',
    onRetry: () => onStage('searchingSlow'),
    signal
  }).catch((error) => {
    if (streamingInfoHash === parsedInfoHash) streamingInfoHash = null;
    throw error;
  });
  const infoHash = details.info_hash;
  onStage('preparing');
  let cacheEntry: CacheEntry | undefined;

  try {
    await waitForTorrentLive(infoHash, undefined, undefined, signal);
    signal?.throwIfAborted();

    // From the filtered set, pick just the main video + subtitle files and
    // tell rqbit to drop any remaining unwanted video files (e.g. samples).
    const wantedIndices = getWantedFileIndices(details.files, preferredFileIdx);
    const bestFileIdx = wantedIndices[0];

    await updateOnlyFiles(infoHash, wantedIndices).catch((error) => {
      logger.warn('Failed to restrict torrent file selection, continuing anyway:', error);
    });
    signal?.throwIfAborted();

    const totalBytes = details.files[bestFileIdx]?.length ?? 0;

    // rqbit can only ever cache/evict a torrent as a whole (no per-piece
    // deletion), so a video whose total size alone exceeds the limit is
    // simply never written to the manifest — it streams normally and is
    // deleted (not forgotten) by finalizeStream when the stream ends.
    const cacheLimitBytes = settingsStore.cacheLimitBytes;
    const isCacheable = totalBytes > 0 && totalBytes <= cacheLimitBytes;

    if (isCacheable) {
      const fileProgress = (await getTorrentStats(infoHash))?.file_progress;
      const planned = planCacheEntry({
        infoHash,
        parsedInfoHash,
        magnet,
        mediaId,
        season,
        episode,
        videoPath: details.files[bestFileIdx].name,
        fileIdx: bestFileIdx,
        totalBytes,
        fileProgress,
        existingEntry
      });
      await evictForSpace(infoHash, planned.neededBytes, cacheLimitBytes);
      signal?.throwIfAborted();

      cacheEntry = planned.entry;
      await upsertCacheEntry(cacheEntry);
      signal?.throwIfAborted();
    }

    const subtitles = await fetchSubtitles(details, bestFileIdx, totalBytes, {
      mediaId,
      season,
      episode
    });
    if (signal?.aborted) {
      revokeBlobUrls(subtitles.map((s) => s.url));
      signal.throwIfAborted();
    }

    onStage('loading');
    revokeBlobUrls(activeBlobUrls);
    activeBlobUrls = subtitles.map((s) => s.url);
    // mpv demuxes Matroska correctly, so it must get the unpatched stream: the
    // header patch voids every embedded subtitle track, which would leave it
    // with an empty subtitle menu. The <video> element needs the patch.
    const videoSrc = getStreamUrl(details.info_hash, bestFileIdx, {
      raw: playbackMode() === 'native'
    });

    return {
      infoHash,
      fileIdx: bestFileIdx,
      totalBytes,
      videoSrc,
      subtitles,
      isCacheable,
      cacheEntry
    };
  } catch (error) {
    if (streamingInfoHash === parsedInfoHash) streamingInfoHash = null;
    await removeAbandonedTorrent(infoHash, existingEntry !== undefined || cacheEntry !== undefined);
    throw error;
  }
}

// Called when a stream ends (stopped explicitly or on component unmount).
// A cacheable stream is "forgotten" (rqbit drops it from its active session
// but leaves the files on disk) after recording its latest downloaded-bytes
// count in the manifest; a non-cacheable (oversized) stream is deleted
// outright, matching the old clearTorrents() behavior for that one torrent.
export function finalizeStream(finished: FinishedStream): Promise<void> {
  const finalizing = runFinalizeStream(finished);
  // The caller still sees the failure; this copy only orders the next
  // prepareStream after it.
  pendingFinalize = finalizing.catch(() => {});
  return finalizing;
}

async function runFinalizeStream({
  infoHash,
  fileIdx,
  isCacheable,
  cacheEntry
}: FinishedStream): Promise<void> {
  revokeBlobUrls(activeBlobUrls);
  activeBlobUrls = [];
  if (!infoHash) return;
  if (streamingInfoHash === infoHash) streamingInfoHash = null;

  if (!isCacheable) {
    await deleteTorrent(infoHash);
    return;
  }

  if (cacheEntry) {
    try {
      const stats = await getTorrentStats(infoHash);
      const downloadedBytes = totalDownloadedBytes(stats);
      const playedBytes = fileDownloadedBytes(stats, fileIdx);
      if (downloadedBytes !== undefined && playedBytes !== undefined) {
        await upsertCacheEntry({
          ...cacheEntry,
          downloadedBytes,
          complete: playedBytes >= cacheEntry.totalBytes,
          lastAccessedAt: Date.now()
        });
      }
    } catch (error) {
      logger.warn('Failed to update cache entry before finalizing stream:', error);
    }
  }

  await forgetTorrent(infoHash);
}

export async function clearDownloadedVideos(): Promise<void> {
  await pendingFinalize;
  const keep = streamingInfoHash ?? undefined;
  for (const infoHash of await getLoadedTorrentInfoHashes()) {
    if (infoHash === keep) continue;
    await forgetTorrent(infoHash).catch((error) => {
      logger.warn('Failed to release a loaded video before clearing the cache:', error);
    });
  }
  await clearCache(keep);
}
