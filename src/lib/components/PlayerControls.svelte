<script lang="ts">
  import type { Snippet } from 'svelte';
  import { formatTime } from '$lib/utils/formatTime';
  import type { SubtitleTrack } from '$lib/types';
  import type { SubtitleGroup } from '$lib/composables/useSubtitleSelection.svelte';
  import type { ParsedAudioTrack } from '$lib/utils/audioTrack';
  import AudioMenu from './AudioMenu.svelte';
  import SubtitleMenu from './SubtitleMenu.svelte';
  import IconButton from './ui/IconButton.svelte';

  /**
   * The player's control bar, shared by both playback backends.
   *
   * Presentational on purpose: it holds no `<video>` element and sends no IPC.
   * It reports what the user pressed and each host maps that to its own
   * backend - the DOM element on macOS, in-process libmpv on Linux and Windows.
   *
   * The track callbacks are index-based because the existing selection
   * composables are: `useAudioTrackSelection.selectAudioTrack(el, index)` and
   * `useSubtitleSelection.selectTrack(index)`. Neither can serve the native
   * path, which has no element, so this component reports *which row was
   * clicked* and stays ignorant of both.
   */
  let {
    currentTime,
    duration,
    paused,
    volume,
    visible,
    subtitles = [],
    torrentSubsGrouped = [],
    externalSubsGrouped = [],
    activeSubtitleIndex,
    failedTrackIndexes = [],
    expandedGroups = {},
    subtitleError = '',
    showSubtitleMenu = false,
    subtitleScale = 100,
    audioTracks = [],
    activeAudioIndex,
    showAudioMenu = false,
    showEpisodePanel = false,
    onplaypause,
    onseek,
    onvolume,
    onmute,
    onselectaudio,
    onselectsubtitle,
    ontogglesubtitlemenu,
    ontoggleaudiomenu,
    ontogglegroup,
    ontoggleepisodes,
    episodePanel,
    onsubtitlescale,
    onclose,
    title = '',
    episodeLabel = '',
    episodeName = '',
    onfullscreen
  } = $props<{
    currentTime: number;
    duration: number;
    paused: boolean;
    volume: number;
    visible: boolean;
    subtitles?: SubtitleTrack[];
    torrentSubsGrouped?: SubtitleGroup[];
    externalSubsGrouped?: SubtitleGroup[];
    activeSubtitleIndex: number;
    failedTrackIndexes?: number[];
    expandedGroups?: Record<string, boolean>;
    subtitleError?: string;
    showSubtitleMenu?: boolean;
    subtitleScale?: number;
    audioTracks?: ParsedAudioTrack[];
    activeAudioIndex: number;
    showAudioMenu?: boolean;
    showEpisodePanel?: boolean;
    onplaypause: () => void;
    onseek: (seconds: number) => void;
    onvolume: (value: number) => void;
    onmute: () => void;
    onselectaudio: (index: number) => void;
    onselectsubtitle: (index: number) => void;
    ontogglesubtitlemenu?: () => void;
    ontoggleaudiomenu?: () => void;
    ontogglegroup?: (groupKey: string, label: string) => void;
    /** Only series pass this; it is what puts the episode list button on the bar. */
    ontoggleepisodes?: () => void;
    /** The episode panel, rendered anchored above the episode list button. */
    episodePanel?: Snippet;
    onsubtitlescale?: (percent: number) => void;
    onclose?: () => void;
    /** What is playing; shown right after the close button. */
    title?: string;
    /** Season and episode of a series, shown under the title. */
    episodeLabel?: string;
    episodeName?: string;
    onfullscreen?: () => void;
  }>();

  let cleanupSeekDrag: (() => void) | undefined;

  $effect(() => () => cleanupSeekDrag?.());

  function seekFromPointer(bar: HTMLElement, clientX: number) {
    // Without a length there is no position to compute: `fraction * 0` is 0,
    // so every click on the bar would jump the film back to the start.
    if (!duration) return;
    const rect = bar.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    onseek(fraction * duration);
  }
</script>

{#if onclose || title}
  <div
    class="pointer-events-none absolute top-10 right-6 left-6 z-50 flex items-center transition-opacity duration-300 {visible
      ? 'opacity-100'
      : 'opacity-0'}"
  >
    {#if onclose}
      <button
        onclick={onclose}
        class="hover:text-primary text-main pointer-events-auto shrink-0 cursor-pointer p-2 transition-colors duration-300"
        aria-label="Fechar"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="26"
          height="26"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="[filter:drop-shadow(0_1px_2px_rgba(0,0,0,0.8))]"
        >
          <path d="m15 18-6-6 6-6" />
        </svg>
      </button>
    {/if}
    {#if title}
      <div class="min-w-0 [text-shadow:0_1px_3px_rgba(0,0,0,0.8)]">
        <p data-testid="player-title" class="font-cyber text-main truncate text-xl font-bold">
          {title}
        </p>
        {#if episodeLabel}
          <p data-testid="player-episode" class="truncate text-base font-semibold">
            <span class="font-cyber text-green">{episodeLabel}</span>{#if episodeName}<span
                class="text-main/80">{` · ${episodeName}`}</span
              >{/if}
          </p>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<!-- Custom Controls Bar -->
<div
  class="from-backdrop absolute right-0 bottom-0 left-0 bg-gradient-to-t to-transparent p-4 transition-opacity duration-300 {visible
    ? 'opacity-100'
    : 'pointer-events-none opacity-0'}"
>
  <div
    class="group mb-3 flex w-full cursor-pointer items-center rounded-sm py-2"
    onclick={(e) => seekFromPointer(e.currentTarget, e.clientX)}
    onkeydown={(e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        onplaypause();
      }
    }}
    onmousedown={(e) => {
      cleanupSeekDrag?.();
      const bar = e.currentTarget;
      const onMove = (ev: MouseEvent) => seekFromPointer(bar, ev.clientX);
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        cleanupSeekDrag = undefined;
      };
      cleanupSeekDrag = onUp;
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    }}
    role="slider"
    aria-label="Buscar posição"
    aria-valuemin={0}
    aria-valuemax={duration || 100}
    aria-valuenow={currentTime}
    aria-valuetext={formatTime(currentTime)}
    tabindex={0}
  >
    <div class="bg-main/25 relative h-1 w-full rounded-full transition-all group-hover:h-2">
      <div
        class="bg-primary absolute top-0 left-0 h-full rounded-full"
        style="width: {duration ? (currentTime / duration) * 100 : 0}%"
      ></div>
      <div
        class="bg-primary shadow-glow-primary-sm absolute top-1/2 h-3 w-3 -translate-y-1/2 rounded-full opacity-0 transition-opacity group-hover:h-4 group-hover:w-4 group-hover:opacity-100"
        style="left: {duration ? (currentTime / duration) * 100 : 0}%"
      ></div>
    </div>
  </div>

  <div class="text-main flex items-center justify-between font-mono">
    <div class="flex items-center gap-4">
      <button
        onclick={onplaypause}
        aria-label={paused ? 'Reproduzir' : 'Pausar'}
        class="hover:text-primary cursor-pointer rounded-sm transition-colors"
      >
        {#if paused}
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="currentColor"
            stroke="none"><polygon points="5 3 19 12 5 21 5 3" /></svg
          >
        {:else}
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="currentColor"
            stroke="none"
            ><rect x="6" y="4" width="4" height="16" /><rect
              x="14"
              y="4"
              width="4"
              height="16"
            /></svg
          >
        {/if}
      </button>
      <span class="text-sm font-bold tracking-wider"
        >{formatTime(currentTime)} / {formatTime(duration)}</span
      >

      <div class="group relative ml-4 flex items-center gap-2">
        <button
          onclick={onmute}
          aria-label="Ativar/desativar mudo"
          class="hover:text-primary cursor-pointer rounded-sm p-2 transition-colors"
        >
          {#if volume > 0}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              ><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><path
                d="M15.54 8.46a5 5 0 0 1 0 7.07"
              /><path d="M19.07 4.93a10 10 0 0 1 0 14.14" /></svg
            >
          {:else}
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              ><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" /><line
                x1="23"
                y1="9"
                x2="17"
                y2="15"
              /><line x1="17" y1="9" x2="23" y2="15" /></svg
            >
          {/if}
        </button>
        <div
          class="flex w-0 items-center overflow-hidden transition-all duration-300 group-focus-within:w-20 group-focus-within:px-2 group-hover:w-20 group-hover:px-2"
        >
          <input
            type="range"
            min="0"
            max="1"
            step="0.05"
            value={volume}
            oninput={(e) => onvolume(Number(e.currentTarget.value))}
            aria-label="Volume"
            class="accent-primary w-full cursor-pointer rounded-sm"
          />
        </div>
      </div>
    </div>

    <div class="relative flex items-center gap-4">
      <AudioMenu
        {audioTracks}
        {activeAudioIndex}
        {showAudioMenu}
        ontoggle={ontoggleaudiomenu}
        onselect={(index) => {
          onselectaudio(index);
          ontoggleaudiomenu?.();
        }}
      />

      <SubtitleMenu
        {subtitles}
        {torrentSubsGrouped}
        {externalSubsGrouped}
        activeIndex={activeSubtitleIndex}
        {failedTrackIndexes}
        {expandedGroups}
        {subtitleError}
        showMenu={showSubtitleMenu}
        scale={subtitleScale}
        onscale={(percent) => onsubtitlescale?.(percent)}
        ontoggle={ontogglesubtitlemenu}
        onselect={(index) => {
          onselectsubtitle(index);
          ontogglesubtitlemenu?.();
        }}
        {ontogglegroup}
      />

      {#if ontoggleepisodes}
        <div class="relative">
          <IconButton
            data-menu-element
            data-episodes-trigger
            icon="list"
            label="Lista de episódios"
            size="sm"
            surface="player"
            aria-haspopup="dialog"
            aria-expanded={showEpisodePanel}
            onclick={ontoggleepisodes}
          />
          {@render episodePanel?.()}
        </div>
      {/if}

      {#if onfullscreen}
        <button
          onclick={onfullscreen}
          aria-label="Tela cheia"
          class="hover:text-primary ml-2 cursor-pointer rounded-sm p-2 transition-colors"
        >
          <svg
            xmlns="http://www.w3.org/2000/svg"
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            ><path d="M8 3H5a2 2 0 0 0-2 2v3" /><path d="M21 8V5a2 2 0 0 0-2-2h-3" /><path
              d="M3 16v3a2 2 0 0 0 2 2h3"
            /><path d="M16 21h3a2 2 0 0 0 2-2v-3" /></svg
          >
        </button>
      {/if}
    </div>
  </div>
</div>
