# Universal PiP Subtitles

A userscript that bridges WebVTT/SRT subtitle fetches, hidden HTML5 `TextTrack` objects, and custom DOM subtitle overlays into a native HTML5 `TextTrack` so Zen and Firefox Picture-in-Picture windows display captions.

## Install

Install with a userscript manager such as Violentmonkey or Tampermonkey using the direct raw script link.

[Install pip-subtitles.user.js](https://raw.githubusercontent.com/lunar-photon/pip-subtitles/main/pip-subtitles.user.js)

Updates are configured automatically via `@updateURL` and `@downloadURL`.

## How it works

To prevent duplicate, shifted, or merged subtitles, the script selects a single active source per video using strict priority.

1. Native showing subtitle or caption `TextTrack` (leaves it alone and disables the bridged track).
2. A single hidden subtitle or caption `TextTrack` (mirrors only one track and clears old cues on switches or in-place replacements).
3. Intercepted `fetch` and `XMLHttpRequest` subtitle responses (replaces previous full subtitle files instead of merging, and groups HLS segmented `.vtt` chunks by directory).
4. Custom DOM subtitle overlay fallback when no track or network subtitle is active.

In the main tab, duplicate native `::cue` output from the bridged track is hidden with CSS while the PiP window renders cues natively.

## Filtering and safeguards

- Ignores thumbnail and sprite WebVTT tracks (such as `#xywh=` cues, image paths, `data:image/` URIs, and `metadata` or `chapters` tracks).
- Parses WebVTT and SRT line by line, skipping `NOTE`, `STYLE`, and `REGION` blocks, handling whitespace-only or missing blank lines, and decoding HTML entities.
- Skips binary, media, font, JSON, HTML, failed, and opaque responses before cloning or reading response text.
- Resets state when switching `<video>` elements or `currentSrc`, and avoids falling back to raw fetched cues if you disable a native subtitle track.
- Excludes YouTube, Netflix, Prime Video, Twitch, and Disney+ where native PiP captions already work.

## License

MIT
