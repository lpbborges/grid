import type { Chapter, PlaybackRequest, PlayerBackend } from '$lib/types';
import { useAudioTrackSelection } from './useAudioTrackSelection.svelte';
import { useSubtitleSelection } from './useSubtitleSelection.svelte';
import { settingsStore } from '$lib/stores/settings.svelte';
import { describeMediaError } from '$lib/engine/codecSupport';
import { logger } from '$lib/logger';

export function isDomBackend(backend: PlayerBackend): backend is ReturnType<typeof useDomBackend> {
  return 'src' in backend;
}

export function useDomBackend(getVideoElement: () => HTMLVideoElement | null) {
  let request = $state<PlaybackRequest | undefined>(undefined);
  let currentTime = $state(0);
  let duration = $state(0);
  let paused = $state(true);
  let volume = $state(1);
  let hasStarted = $state(false);
  let stalled = $state(false);
  let error = $state('');
  let resumeApplied = false;
  let waitingTimeout: number | undefined;

  let controlsVisible = true;
  let menusOpen = false;
  let cardVisible = false;

  const audioSelection = useAudioTrackSelection();
  const subtitleSelection = useSubtitleSelection({
    getVideoElement,
    getSubtitles: () => request?.subtitles ?? [],
    getControlsVisible: () => controlsVisible,
    getAudioMenuOpen: () => menusOpen,
    getCardVisible: () => cardVisible
  });

  async function start(next: PlaybackRequest): Promise<boolean> {
    window.clearTimeout(waitingTimeout);
    error = '';
    hasStarted = false;
    stalled = false;
    resumeApplied = false;
    currentTime = 0;
    duration = 0;
    subtitleSelection.reset();
    request = next;
    return true;
  }

  async function stop() {
    window.clearTimeout(waitingTimeout);
    const el = getVideoElement();
    if (el) el.pause();
    request = undefined;
    error = '';
    hasStarted = false;
    stalled = false;
    currentTime = 0;
    duration = 0;
    subtitleSelection.reset();
    subtitleSelection.disposeTrackListListener();
  }

  function handleEnded() {
    request?.onfinished?.();
  }

  function handleLoadedMetadata() {
    const el = getVideoElement();
    if (!el) return;
    if (!resumeApplied && request?.startSeconds && request.startSeconds > 0) {
      el.currentTime = request.startSeconds;
      resumeApplied = true;
    }
    audioSelection.handleLoadedMetadata(el, settingsStore.audio, request?.originalLanguage);
    subtitleSelection.applyDefaultSubtitle();
  }

  function handleTimeUpdate() {
    const el = getVideoElement();
    if (!el) return;
    currentTime = el.currentTime;
    duration = el.duration;

    if (stalled && !el.paused) {
      handlePlaying();
    }
  }

  function handlePlaying() {
    window.clearTimeout(waitingTimeout);
    stalled = false;
    hasStarted = true;
    error = '';
  }

  function handleWaiting() {
    window.clearTimeout(waitingTimeout);
    waitingTimeout = window.setTimeout(() => {
      stalled = true;
    }, 250);
  }

  function handleError() {
    const el = getVideoElement();
    const mediaError = el?.error;
    error = mediaError
      ? describeMediaError(mediaError.code)
      : 'Não foi possível reproduzir este vídeo.';
    stalled = false;
    logger.error('Video playback error:', {
      code: mediaError?.code,
      message: mediaError?.message
    });
  }

  function handleVolumeChange() {
    const el = getVideoElement();
    if (!el) return;
    volume = el.volume;
  }

  function handlePauseChange() {
    const el = getVideoElement();
    if (!el) return;
    paused = el.paused;
  }

  function handleTrackError(index: number) {
    subtitleSelection.handleTrackError(index);
  }

  $effect(() => {
    const subs = request?.subtitles ?? [];
    if (
      subs.length === 0 ||
      subtitleSelection.subtitleAutoApplied ||
      settingsStore.subtitle === 'none'
    ) {
      return;
    }
    subtitleSelection.applyDefaultSubtitle();
    if (subtitleSelection.subtitleAutoApplied) return;

    const interval = window.setInterval(() => {
      subtitleSelection.applyDefaultSubtitle();
      if (subtitleSelection.subtitleAutoApplied) window.clearInterval(interval);
    }, 200);
    const giveUpAfter = window.setTimeout(() => window.clearInterval(interval), 10000);

    return () => {
      window.clearInterval(interval);
      window.clearTimeout(giveUpAfter);
    };
  });

  $effect(() => {
    void request?.subtitles;
    subtitleSelection.resetTrackErrorState();
  });

  $effect(() => () => {
    window.clearTimeout(waitingTimeout);
  });

  return {
    get src() {
      return request?.url ?? '';
    },
    get subtitles() {
      return request?.subtitles ?? [];
    },
    get currentTime() {
      return currentTime;
    },
    get duration() {
      return duration;
    },
    get paused() {
      return paused;
    },
    get volume() {
      return volume;
    },
    get hasStarted() {
      return hasStarted;
    },
    get buffering() {
      return hasStarted && stalled && !error;
    },
    get error() {
      return error;
    },

    get activeSubtitleIndex() {
      return subtitleSelection.activeIndex;
    },
    get failedSubtitleIndexes() {
      return subtitleSelection.failedTrackIndexes;
    },
    get subtitleError() {
      return subtitleSelection.subtitleError;
    },
    get chapters(): Chapter[] {
      return [];
    },

    get audioTracks() {
      return audioSelection.audioTracks;
    },
    get activeAudioIndex() {
      return audioSelection.activeAudioIndex;
    },

    start,
    stop,
    seek: (seconds: number) => {
      const el = getVideoElement();
      if (el) el.currentTime = seconds;
      currentTime = seconds;
    },
    setVolume: (value: number) => {
      const el = getVideoElement();
      if (el) el.volume = value;
    },
    togglePlay: () => {
      const el = getVideoElement();
      if (!el) return;
      if (el.paused) {
        el.play().catch((err: unknown) => {
          logger.warn('Playback play() failed:', err);
        });
      } else {
        el.pause();
      }
    },
    toggleFullscreen: () => {
      if (!document.fullscreenElement) {
        const el = getVideoElement();
        const container =
          el?.parentElement?.closest('[data-testid="video-player-container"]') ||
          document.documentElement;
        container.requestFullscreen().catch((err: Error) => {
          logger.error(`Error attempting to enable full-screen mode: ${err.message}`);
        });
      } else {
        document.exitFullscreen().catch((err: Error) => {
          logger.error(`Error attempting to exit full-screen mode: ${err.message}`);
        });
      }
    },
    exitFullscreen: () => {
      if (document.fullscreenElement) {
        document.exitFullscreen().catch((err: Error) => {
          logger.error(`Error attempting to exit full-screen mode: ${err.message}`);
        });
      }
    },
    selectAudio: (index: number) => audioSelection.selectAudioTrack(getVideoElement(), index),
    selectSubtitle: (index: number) => subtitleSelection.selectTrack(index),
    syncOverlayLayout: (
      nextControlsVisible: boolean,
      nextMenusOpen: boolean,
      nextCardVisible: boolean
    ) => {
      controlsVisible = nextControlsVisible;
      menusOpen = nextMenusOpen;
      cardVisible = nextCardVisible;
      subtitleSelection.applyCueLayout();
    },

    setSubtitleScale: (percent: number) => {
      document.documentElement.style.setProperty('--subtitle-scale', String(percent / 100));
    },

    handleLoadedMetadata,
    handleTimeUpdate,
    handlePlaying,
    handleWaiting,
    handleError,
    handleEnded,
    handleVolumeChange,
    handlePauseChange,
    handleTrackError
  };
}
