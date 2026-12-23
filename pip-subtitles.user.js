// ==UserScript==
// @name         Universal PiP Subtitles (TextTrack Bridge)
// @namespace    https://github.com/lunar-photon/pip-subtitles
// @version      1.1.1
// @description  Bridges .vtt/.srt subtitle fetches, hidden TextTracks, and custom DOM subtitle overlays into HTML5 video TextTracks so Zen/Firefox PiP renders them.
// @homepageURL  https://github.com/lunar-photon/pip-subtitles
// @updateURL    https://raw.githubusercontent.com/lunar-photon/pip-subtitles/main/pip-subtitles.user.js
// @downloadURL  https://raw.githubusercontent.com/lunar-photon/pip-subtitles/main/pip-subtitles.user.js
// @match        *://*/*
// @exclude      *://*.youtube.com/*
// @exclude      *://youtube.com/*
// @exclude      *://*.youtu.be/*
// @exclude      *://*.netflix.com/*
// @exclude      *://*.primevideo.com/*
// @exclude      *://*.twitch.tv/*
// @exclude      *://*.disneyplus.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
    "use strict";

    if (window.__pipSubBridgeLoaded) return;
    window.__pipSubBridgeLoaded = true;

    const CueCtor = window.VTTCue || window.TextTrackCue;
    if (!CueCtor) return;

    let currentVideo = null;
    let currentSrc = "";
    let activeTrack = null;
    let activeSourceKey = "";
    let sawNativeTrack = false;
    let mirroredTrack = null;
    let mirroredCueCount = 0;
    let mirroredFirstSig = "";
    let mirroredAnchorIndex = -1;
    let mirroredAnchorSig = "";
    let lastDomText = "";
    let domObserver = null;
    let domTimer = null;
    let bootTimer = null;
    const seenCueKeys = new Set();

    // Captured fetch/XHR subtitles (kept separate per source so tracks never merge)
    let latestFullEntry = null;
    let fullFetchSeq = 0;
    const segmentGroups = new Map();
    let latestSegmentDir = "";
    let latestFetchKind = "";

    // Hide duplicate native ::cue in the main tab (Zen PiP window uses its own cue renderer)
    const style = document.createElement("style");
    style.textContent = "video.__pip-sub-bridged::cue { color: transparent !important; background: transparent !important; text-shadow: none !important; }";
    (document.head || document.documentElement).appendChild(style);

    const IMAGE_CUE_LINE_RE = /^[^\s]+\.(jpe?g|png|webp|gif|avif|bmp|svg)(\?[^\s]*)?(#[^\s]*)?$/i;
    const XYWH_RE = /#xywh=\d+,\d+,\d+,\d+/i;
    const CUE_TIME_RE = /^(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*-->\s*(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}(\s|$)/;
    const HAS_CUE_TIME_RE = /(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}\s*-->\s*(\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3}/;
    const SKIP_EXT_RE = /\.(m3u8|ts|m4s|mp4|webm|mkv|avi|mp3|aac|m4a|flac|wav|ogg|jpe?g|png|webp|gif|avif|svg|ico|woff2?|ttf|otf|js|css|json)(?:$|[?#])/i;
    const SKIP_CT_RE = /^(image|video|audio|font)\/|application\/(octet-stream|json|javascript)|text\/(html|css|javascript)/i;
    const HTML_ENTITIES = {
        "&amp;": "&",
        "&lt;": "<",
        "&gt;": ">",
        "&quot;": "\"",
        "&#39;": "'",
        "&apos;": "'",
        "&nbsp;": " "
    };

    function decodeEntities(text) {
        return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/gi, (m, code) => {
            const lower = m.toLowerCase();
            if (lower in HTML_ENTITIES) return HTML_ENTITIES[lower];
            if (code[0] === "#") {
                const cp = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
                if (!Number.isNaN(cp) && cp >= 0 && cp <= 0x10ffff) {
                    try {
                        return String.fromCodePoint(cp);
                    } catch (_) {}
                }
            }
            return m;
        });
    }

    function shouldSkipNetworkResponse(url, ct) {
        if (SKIP_CT_RE.test(ct)) return true;
        if (SKIP_EXT_RE.test(url)) return true;
        return false;
    }

    function findMainVideo() {
        const videos = document.querySelectorAll("video");
        if (videos.length <= 1) return videos[0] || null;
        let best = videos[0];
        let bestScore = -1;
        for (const v of videos) {
            const rect = v.getBoundingClientRect();
            const area = rect.width >= 100 && rect.height >= 60 ? rect.width * rect.height : 0;
            const readyBonus = v.readyState > 0 ? 1 : 0;
            const playBonus = !v.paused ? 2 : 0;
            const score = area * 4 + playBonus + readyBonus;
            if (score > bestScore) {
                bestScore = score;
                best = v;
            }
        }
        return best;
    }

    function isThumbnailCueText(text) {
        if (!text) return false;
        if (XYWH_RE.test(text)) return true;
        const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
        return lines.length > 0 && lines.every(l => IMAGE_CUE_LINE_RE.test(l) || /^data:image\//i.test(l));
    }

    function isSubtitleTrack(t) {
        return t && t !== activeTrack && (t.kind === "subtitles" || t.kind === "captions");
    }

    function cueSig(c) {
        return `${c.startTime.toFixed(2)}|${c.endTime.toFixed(2)}|${c.text}`;
    }

    function parseTimestamp(ts) {
        const clean = ts.trim().replace(",", ".");
        const parts = clean.split(":").map(Number);
        if (parts.some(Number.isNaN)) return NaN;
        if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
        if (parts.length === 2) return parts[0] * 60 + parts[1];
        return NaN;
    }

    function parseSubtitles(raw) {
        const cues = [];
        const lines = raw
            .replace(/^\uFEFF/, "")
            .replace(/\r\n/g, "\n")
            .replace(/\r/g, "\n")
            .split("\n");

        let i = 0;
        let skipBlock = false;
        let current = null;

        function flushCue() {
            if (!current) return;
            const text = decodeEntities(current.lines.join("\n").replace(/<[^>]+>/g, "")).trim();
            if (!Number.isNaN(current.start) && !Number.isNaN(current.end) && current.end > current.start && text && !isThumbnailCueText(text)) {
                cues.push({ start: current.start, end: current.end, text });
            }
            current = null;
        }

        while (i < lines.length) {
            const line = lines[i].trimEnd();
            const trimmed = line.trim();
            i++;

            if (!trimmed) {
                flushCue();
                skipBlock = false;
                continue;
            }
            if (skipBlock) continue;

            if (!current && /^(NOTE|STYLE|REGION)(\s|$)/.test(trimmed)) {
                skipBlock = true;
                continue;
            }

            if (CUE_TIME_RE.test(trimmed)) {
                // Drop a trailing SRT numeric cue ID if the previous cue lacked a blank line
                if (current && current.lines.length > 0 && /^\d+$/.test(current.lines[current.lines.length - 1].trim())) {
                    current.lines.pop();
                }
                flushCue();
                const [startStr, endPart] = trimmed.split("-->");
                const start = parseTimestamp(startStr);
                const end = parseTimestamp((endPart || "").trim().split(/\s+/)[0]);
                if (!Number.isNaN(start) && !Number.isNaN(end) && end > start) {
                    current = { start, end, lines: [] };
                }
                continue;
            }

            if (current) {
                current.lines.push(line);
            }
        }
        flushCue();
        return cues;
    }

    function hasNativeShowingTrack(video) {
        for (const t of video.textTracks) {
            if (isSubtitleTrack(t) && t.mode === "showing" && t.cues && t.cues.length > 0) {
                return true;
            }
        }
        return false;
    }

    function getBestHiddenTrack(video) {
        const candidates = [];
        for (let i = 0; i < video.textTracks.length; i++) {
            const t = video.textTracks[i];
            if (!isSubtitleTrack(t) || t.mode !== "hidden" || !t.cues || !t.cues.length) continue;
            let hasRealCue = false;
            for (const c of t.cues) {
                if (!isThumbnailCueText(c.text)) {
                    hasRealCue = true;
                    break;
                }
            }
            if (hasRealCue) candidates.push({ track: t, index: i });
        }
        if (!candidates.length) return null;
        const existing = candidates.find(c => c.track === mirroredTrack);
        if (existing) return existing;
        const navLang = (navigator.language || "en").slice(0, 2).toLowerCase();
        const langMatch = candidates.find(c => (c.track.language || "").toLowerCase().startsWith(navLang));
        if (langMatch) return langMatch;
        const enMatch = candidates.find(c => (c.track.language || "").toLowerCase().startsWith("en"));
        return enMatch || candidates[0];
    }

    function ensureTrack(video) {
        if (activeTrack && Array.from(video.textTracks).includes(activeTrack)) {
            if (activeTrack.mode !== "showing") activeTrack.mode = "showing";
            video.classList.add("__pip-sub-bridged");
            return activeTrack;
        }
        activeTrack = video.addTextTrack("subtitles", "PiP Subtitles", "en");
        activeTrack.mode = "showing";
        video.classList.add("__pip-sub-bridged");
        seenCueKeys.clear();
        activeSourceKey = "";
        return activeTrack;
    }

    function clearTrack(track) {
        if (!track || !track.cues) return;
        while (track.cues.length > 0) {
            track.removeCue(track.cues[0]);
        }
        seenCueKeys.clear();
    }

    function disableBridgedTrack(video) {
        if (activeTrack) {
            clearTrack(activeTrack);
            activeTrack.mode = "disabled";
        }
        if (video) video.classList.remove("__pip-sub-bridged");
        activeSourceKey = "";
        mirroredTrack = null;
        mirroredCueCount = 0;
        mirroredFirstSig = "";
        mirroredAnchorIndex = -1;
        mirroredAnchorSig = "";
        lastDomText = "";
    }

    function resetForNewVideo(video) {
        const sameVideo = video === currentVideo;
        disableBridgedTrack(currentVideo);
        currentVideo = video;
        currentSrc = video ? (video.currentSrc || "") : "";
        sawNativeTrack = false;
        if (!sameVideo) activeTrack = null;
        latestFullEntry = null;
        segmentGroups.clear();
        latestSegmentDir = "";
        latestFetchKind = "";
        if (domObserver) {
            domObserver.disconnect();
            domObserver = null;
        }
        if (domTimer) {
            clearTimeout(domTimer);
            domTimer = null;
        }
    }

    function mirrorSingleHiddenTrack(video, candidate) {
        const t = candidate.track;
        const sourceKey = `hidden:${candidate.index}`;
        const firstSig = cueSig(t.cues[0]);
        const anchorChanged = (
            mirroredAnchorIndex >= 0 &&
            mirroredAnchorIndex < t.cues.length &&
            cueSig(t.cues[mirroredAnchorIndex]) !== mirroredAnchorSig
        );
        const track = ensureTrack(video);
        const changed = (
            activeSourceKey !== sourceKey ||
            mirroredTrack !== t ||
            t.cues.length < mirroredCueCount ||
            firstSig !== mirroredFirstSig ||
            anchorChanged
        );
        if (changed) {
            clearTrack(track);
            activeSourceKey = sourceKey;
            mirroredTrack = t;
            mirroredCueCount = 0;
            mirroredFirstSig = firstSig;
            mirroredAnchorIndex = -1;
            mirroredAnchorSig = "";
        }
        for (const c of t.cues) {
            if (isThumbnailCueText(c.text)) continue;
            const key = cueSig(c);
            if (seenCueKeys.has(key)) continue;
            seenCueKeys.add(key);
            try {
                track.addCue(new CueCtor(c.startTime, c.endTime, c.text));
            } catch (_) {}
        }
        mirroredCueCount = t.cues.length;
        mirroredFirstSig = firstSig;
        mirroredAnchorIndex = t.cues.length - 1;
        mirroredAnchorSig = cueSig(t.cues[mirroredAnchorIndex]);
    }

    function applyFetchCues(video) {
        let sourceKey = "";
        let cuesList = [];
        if (latestFetchKind === "full" && latestFullEntry) {
            sourceKey = `fetch-full:${latestFullEntry.seq}:${latestFullEntry.url}`;
            cuesList = [latestFullEntry.cues];
        } else if (latestFetchKind === "segment" && latestSegmentDir && segmentGroups.has(latestSegmentDir)) {
            sourceKey = `fetch-seg:${latestSegmentDir}`;
            cuesList = Array.from(segmentGroups.get(latestSegmentDir).values());
        } else if (latestFullEntry) {
            sourceKey = `fetch-full:${latestFullEntry.seq}:${latestFullEntry.url}`;
            cuesList = [latestFullEntry.cues];
        } else if (latestSegmentDir && segmentGroups.has(latestSegmentDir)) {
            sourceKey = `fetch-seg:${latestSegmentDir}`;
            cuesList = Array.from(segmentGroups.get(latestSegmentDir).values());
        } else {
            return false;
        }

        const track = ensureTrack(video);
        if (activeSourceKey !== sourceKey) {
            clearTrack(track);
            activeSourceKey = sourceKey;
            mirroredTrack = null;
            mirroredCueCount = 0;
            mirroredFirstSig = "";
            mirroredAnchorIndex = -1;
            mirroredAnchorSig = "";
        }
        for (const cues of cuesList) {
            for (const c of cues) {
                const key = `${c.start.toFixed(2)}|${c.end.toFixed(2)}|${c.text}`;
                if (seenCueKeys.has(key)) continue;
                seenCueKeys.add(key);
                try {
                    track.addCue(new CueCtor(c.start, c.end, c.text));
                } catch (_) {}
            }
        }
        return true;
    }

    function hasFetchCues() {
        return Boolean(latestFullEntry || (latestSegmentDir && segmentGroups.has(latestSegmentDir)));
    }

    function getDirKey(url) {
        try {
            const u = new URL(url, location.href);
            return u.origin + u.pathname.replace(/\/[^/]*$/, "/");
        } catch (_) {
            return String(url || "").split("?")[0].replace(/\/[^/]*$/, "/");
        }
    }

    function isSegmentSubtitle(raw, cues) {
        if (!cues.length) return false;
        let minStart = cues[0].start;
        let maxEnd = cues[0].end;
        for (let i = 1; i < cues.length; i++) {
            if (cues[i].start < minStart) minStart = cues[i].start;
            if (cues[i].end > maxEnd) maxEnd = cues[i].end;
        }
        const span = maxEnd - minStart;
        if (/X-TIMESTAMP-MAP\s*=/i.test(raw) && (cues.length < 20 || span <= 300)) return true;
        if (cues.length < 10 && span <= 120) return true;
        return false;
    }

    function looksLikeSubtitleResponse(url, ct, txt) {
        if (!txt || XYWH_RE.test(txt)) return false;
        const trimmed = txt.replace(/^\uFEFF/, "").trimStart();
        if (/^WEBVTT(?:$|\s)/.test(trimmed)) return true;
        if (/\.(vtt|srt)|sub|caption/i.test(url) || /text\/vtt|x-subrip|text\/plain/i.test(ct)) {
            return txt.length < 2_000_000 && HAS_CUE_TIME_RE.test(txt);
        }
        return false;
    }

    function handleCapturedText(url, txt) {
        const cues = parseSubtitles(txt);
        if (!cues.length) return;
        const keyUrl = String(url || "");
        if (isSegmentSubtitle(txt, cues)) {
            const dirKey = getDirKey(keyUrl);
            let group = segmentGroups.get(dirKey);
            if (!group) {
                group = new Map();
                segmentGroups.set(dirKey, group);
                if (segmentGroups.size > 10) {
                    const oldest = segmentGroups.keys().next().value;
                    segmentGroups.delete(oldest);
                }
            }
            group.set(keyUrl, cues);
            if (group.size > 200) {
                const oldest = group.keys().next().value;
                group.delete(oldest);
            }
            latestSegmentDir = dirKey;
            latestFetchKind = "segment";
        } else {
            latestFullEntry = { seq: ++fullFetchSeq, url: keyUrl, cues };
            latestFetchKind = "full";
        }
        const v = findMainVideo();
        if (v) syncVideo(v);
    }

    // 1. Intercept fetch() for .vtt / .srt / proxied subtitle files
    const origFetch = window.fetch;
    window.fetch = async function (...args) {
        const res = await origFetch.apply(this, args);
        try {
            if (!res || !res.ok || res.status === 204 || res.type === "opaque" || res.bodyUsed) return res;
            const url = typeof args[0] === "string" ? args[0] : (args[0]?.url || "");
            const ct = res.headers?.get("content-type") || "";
            if (!shouldSkipNetworkResponse(url, ct)) {
                res.clone().text().then(txt => {
                    if (looksLikeSubtitleResponse(url, ct, txt)) {
                        handleCapturedText(url, txt);
                    }
                }).catch(() => {});
            }
        } catch (_) {}
        return res;
    };

    // 2. Intercept XMLHttpRequest for .vtt / .srt / proxied subtitle files
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this.__pipSubUrl = String(url || "");
        return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (...args) {
        this.addEventListener("load", function () {
            try {
                if (this.status < 200 || this.status >= 300 || this.status === 204) return;
                if (this.responseType && this.responseType !== "text") return;
                const url = this.__pipSubUrl || "";
                const ct = this.getResponseHeader("content-type") || "";
                if (shouldSkipNetworkResponse(url, ct)) return;
                const txt = typeof this.responseText === "string" ? this.responseText : "";
                if (looksLikeSubtitleResponse(url, ct, txt)) {
                    handleCapturedText(url, txt);
                }
            } catch (_) {}
        });
        return origSend.apply(this, args);
    };

    // 3. Fallback: mirror custom DOM subtitle overlays into a live synthetic cue
    const SUB_SELECTORS = [
        ".jw-captions",
        ".art-subtitle",
        ".vjs-text-track-display",
        ".plyr__captions",
        "[class*='subtitle' i]",
        "[class*='caption' i]"
    ].join(",");

    const IGNORE_ANCESTORS = "[class*='control' i], [class*='toolbar' i], [class*='progress' i], [class*='seek' i], [class*='timeline' i], [class*='time' i], [class*='tooltip' i], [class*='preview' i], [role='menu'], [role='menuitem'], [role='listbox'], [role='option'], button, nav, header, footer";
    const TIMESTAMP_RE = /^\s*\d{1,2}:\d{2}(:\d{2})?(\s*\/\s*\d{1,2}:\d{2}(:\d{2})?)?\s*$/;

    function syncFromDom() {
        const video = currentVideo;
        if (!video || sawNativeTrack || hasNativeShowingTrack(video) || getBestHiddenTrack(video) || hasFetchCues()) return;
        const nodes = document.querySelectorAll(SUB_SELECTORS);
        let text = "";
        for (const el of nodes) {
            if (el.closest("video") || el.closest(IGNORE_ANCESTORS) || el.offsetParent === null) continue;
            const t = (el.innerText || "").trim();
            if (t && t.length < 300 && !TIMESTAMP_RE.test(t) && !isThumbnailCueText(t)) {
                text = t;
                break;
            }
        }
        if (activeSourceKey === "dom" && text === lastDomText) return;
        lastDomText = text;
        if (!text) {
            if (activeSourceKey === "dom") disableBridgedTrack(video);
            return;
        }
        const track = ensureTrack(video);
        activeSourceKey = "dom";
        clearTrack(track);
        const now = video.currentTime || 0;
        try {
            track.addCue(new CueCtor(now, now + 6, text));
        } catch (_) {}
    }

    function syncVideo(video) {
        if (!video) return;
        const nextSrc = video.currentSrc || "";
        if (!currentVideo) {
            currentVideo = video;
            currentSrc = nextSrc;
        } else if (video !== currentVideo || (currentSrc && nextSrc && nextSrc !== currentSrc)) {
            resetForNewVideo(video);
        } else if (!currentSrc && nextSrc) {
            currentSrc = nextSrc;
        }

        if (hasNativeShowingTrack(video)) {
            sawNativeTrack = true;
            disableBridgedTrack(video);
            return;
        }
        const hiddenCandidate = getBestHiddenTrack(video);
        if (hiddenCandidate) {
            sawNativeTrack = true;
            mirrorSingleHiddenTrack(video, hiddenCandidate);
            return;
        }
        if (sawNativeTrack) {
            disableBridgedTrack(video);
            return;
        }
        if (applyFetchCues(video)) {
            return;
        }
        syncFromDom();
    }

    function scheduleDomSync() {
        if (domTimer) return;
        domTimer = setTimeout(() => {
            domTimer = null;
            syncFromDom();
        }, 100);
    }

    function attach() {
        const video = findMainVideo();
        if (!video) return;
        syncVideo(video);
        if (!domObserver && document.body) {
            domObserver = new MutationObserver(scheduleDomSync);
            domObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
        }
    }

    function scheduleAttach() {
        if (bootTimer) return;
        bootTimer = setTimeout(() => {
            bootTimer = null;
            attach();
        }, 250);
    }

    const bootObserver = new MutationObserver(scheduleAttach);
    bootObserver.observe(document.documentElement, { childList: true, subtree: true });
    setInterval(attach, 1000);
    if (document.readyState !== "loading") attach();
})();
