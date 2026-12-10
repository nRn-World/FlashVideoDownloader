// Flash Video Downloader - Offscreen HLS Download Engine (Full Pipeline)
// This runs in a real DOM context with URL.createObjectURL, Blob, and anchor downloads.

// platform.js decides these from the browser's capabilities; the defaults keep the
// engine working when it is loaded on its own (unit tests), where it is the desktop
// engine: an iframe with a download manager behind it.
const FVD_DL_API = typeof FVD_HAS_DOWNLOADS_API === 'undefined' ? true : FVD_HAS_DOWNLOADS_API;
const FVD_ENGINE_ACTIVE = typeof FVD_ENGINE_IS_ACTIVE === 'undefined' ? true : FVD_ENGINE_IS_ACTIVE;

const activeDownloadsMap = new Map();
const downloadAbortControllers = new Map();
let activeDownload = null; // last active (compat)

function getAbortSignal(downloadId) {
  if (!downloadAbortControllers.has(downloadId)) {
    downloadAbortControllers.set(downloadId, new AbortController());
  }
  return downloadAbortControllers.get(downloadId).signal;
}

function abortDownloadFetches(downloadId) {
  const ac = downloadAbortControllers.get(downloadId);
  if (ac) ac.abort();
  downloadAbortControllers.delete(downloadId);
}

function cleanupDownloadAbort(downloadId) {
  downloadAbortControllers.delete(downloadId);
}

async function syncDownloadControlFromSession(dl) {
  if (!dl || !dl.id) return;
  try {
    if (!chrome.storage || !chrome.storage.session) return;
    const key = 'dlCtrl_' + dl.id;
    const data = await chrome.storage.session.get(key);
    const ctrl = data[key];
    if (ctrl === 'cancelled') {
      dl.status = 'cancelled';
      abortDownloadFetches(dl.id);
    } else if (ctrl === 'paused' && dl.status === 'downloading') {
      dl.status = 'paused';
    } else if (ctrl === 'downloading' && dl.status === 'paused') {
      dl.status = 'downloading';
    }
  } catch (e) {}
}

function getDl(id) {
  return activeDownloadsMap.get(id) || null;
}

// Behåll original container-typ via filändelse så att t.ex. .avi/.mkv/.flv inte
// sparas som video/mp4 (det gör att filen felaktas av spelare och system).
const CONTAINER_MIME_BY_EXT = {
  mp4: 'video/mp4', m4v: 'video/x-m4v', fmp4: 'video/mp4', m4s: 'video/iso.segment',
  webm: 'video/webm', ogv: 'video/ogg', ogg: 'video/ogg',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo', mov: 'video/quicktime',
  flv: 'video/x-flv', f4v: 'video/x-f4v', wmv: 'video/x-ms-wmv', asf: 'video/x-ms-asf',
  '3gp': 'video/3gpp', '3g2': 'video/3gpp2', ts: 'video/mp2t', m2ts: 'video/mp2t',
  mts: 'video/mp2t', vob: 'video/mpeg', mpg: 'video/mpeg', mpeg: 'video/mpeg',
  m2v: 'video/mpeg', divx: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wma: 'audio/x-ms-wma'
};

function mimeForContainer(filename) {
  const lower = String(filename || '').toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return 'video/mp4';
  return CONTAINER_MIME_BY_EXT[lower.slice(dot + 1)] || 'video/mp4';
}

function formatDurationSeconds(sec) {
  if (!sec || isNaN(sec) || sec <= 0) return '';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}h ${m}m ${s}s`;
  return `${m}m ${s}s`;
}

function formatBytes(bytes) {
  if (!bytes || isNaN(bytes) || bytes <= 0) return '';
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${sizes[i]}`;
}

function buildRefererCandidates(resourceUrl, pageReferer) {
  // Referer and Origin are forbidden request headers: browsers strip both from fetch(), so
  // the old four-candidate list (page referer, page origin, resource origin, none) sent the
  // same request up to four times - a 403 on one segment then cost 20 requests, and a
  // 1000-segment stream 20 000. The page referer reaches the CDN through the session DNR
  // rule instead (primeStreamRefererHosts), so only that and one bare retry stay.
  const list = [];
  const add = (r) => {
    if (!r || typeof r !== 'string') return;
    const trimmed = r.trim();
    if (!trimmed || list.includes(trimmed)) return;
    list.push(trimmed);
  };
  if (pageReferer) add(pageReferer);
  // Always attempt at least once, and once more without a Referer: some CDNs reject a
  // forged one, and a list with no candidate at all would make the request never happen.
  if (!list.length || list[list.length - 1] !== '') list.push('');
  return list;
}

/** Fetch with page/CDN Referer fallbacks — critical for embed CDNs (vidsrc etc.) */
async function fetchWithReferer(url, options = {}) {
  const pageReferer = options.pageReferer || null;
  // fetch() defaults to credentials "same-origin", and this document is not the media
  // host, so the page's cookies were dropped on every stream request. Sites that sign a
  // stream against a session cookie (turkipcam's /stream.php) answered 403 and the
  // download stopped at the first playlist request. Chrome treats an extension request
  // as same-site with its host permissions, so "include" is what sends that cookie; a
  // caller can still opt out with 'omit'.
  const fetchOpts = { credentials: 'include', ...options };
  delete fetchOpts.pageReferer;

  const referers = buildRefererCandidates(url, pageReferer);
  let lastRes = null;
  let lastErr = null;

  for (const referer of referers) {
    try {
      const headers = new Headers(fetchOpts.headers || {});
      if (referer) {
        headers.set('Referer', referer);
        try { headers.set('Origin', new URL(referer).origin); } catch (e) {}
      } else {
        headers.delete('Referer');
        headers.delete('Origin');
      }
      const res = await fetch(url, { ...fetchOpts, headers });
      lastRes = res;
      if (res.ok) return res;
      // Permanent miss — no point trying other referers
      if (res.status === 404 || res.status === 410) return res;
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      lastErr = e;
    }
  }
  if (lastRes) return lastRes;
  throw lastErr || new Error('Fetch failed');
}

function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Ask the page itself for a playlist or key. A signed media URL is often bound to the
 * site's session cookie, and the engine's own request can be refused where the page's
 * same-origin request succeeds. The content script performs the fetch and returns the
 * body; tabId is the tab the download was started from.
 */
async function fetchResourceFromPage(downloadId, url, mode, tabId, pageReferer) {
  try {
    const reply = await chrome.runtime.sendMessage({
      type: 'PAGE_FETCH_RESOURCE',
      downloadId: downloadId,
      url: url,
      mode: mode || 'text',
      tabId: tabId != null ? tabId : null,
      pageReferer: pageReferer || null
    });
    return reply || null;
  } catch (e) {
    return null;
  }
}

function isHlsPlaylistText(text) {
  return typeof text === 'string' && text.replace(/^\uFEFF/, '').trimStart().startsWith('#EXTM3U');
}

/**
 * Read an HLS playlist, falling back to the page context when the engine's request is
 * refused or answers with something that is not a playlist. Returns { text, url } or
 * null when neither path produced a playlist.
 */
async function fetchPlaylistText(downloadId, url, pageReferer, tabId, fetchSignal) {
  let res = null;
  try {
    res = await fetchWithReferer(url, {
      signal: fetchSignal,
      cache: 'no-store',
      pageReferer: pageReferer || null
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    res = null;
  }
  if (res && res.ok) {
    let text = '';
    try { text = await res.text(); } catch (e) { text = ''; }
    if (isHlsPlaylistText(text)) return { text: text, url: res.url || url };
  }
  const viaPage = await fetchResourceFromPage(downloadId, url, 'text', tabId, pageReferer);
  if (viaPage && viaPage.ok && isHlsPlaylistText(viaPage.text)) {
    return { text: viaPage.text, url: url };
  }
  return null;
}

function hostOfStreamUrl(url) {
  try { return new URL(url).host || ''; } catch (e) { return ''; }
}

/**
 * The engine's own requests leave the extension origin, so a CDN that pins the referer
 * (txxx's ahcdn token, for example) answers them with 403. background.js keeps one
 * session DNR rule per host that supplies the page Referer; ask for the hosts here before
 * the first request to them. Repeat calls are cheap: the background skips hosts it has
 * already covered, and re-adds all of them if its worker was restarted mid-download.
 */
async function primeStreamRefererHosts(downloadId, hosts, pageReferer) {
  const list = Array.from(new Set((hosts || []).filter(Boolean)));
  if (!list.length) return;
  try {
    await chrome.runtime.sendMessage({
      type: 'STREAM_REFERER_HOSTS',
      downloadId: downloadId,
      pageReferer: pageReferer || null,
      hosts: list
    });
  } catch (e) {}
}

/**
 * A media URL often answers with a redirect to a token CDN on another host, and that hop
 * needs the page Referer as well - the host is only visible in a response. Ask the
 * background to take the redirect once and cover the host it lands on.
 */
async function askBackgroundToResolveStreamHost(downloadId, url, pageReferer) {
  try {
    const reply = await chrome.runtime.sendMessage({
      type: 'RESOLVE_STREAM_HOST',
      downloadId: downloadId,
      url: url,
      pageReferer: pageReferer || null
    });
    return !!(reply && reply.ok);
  } catch (e) {
    return false;
  }
}

function sleepMs(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// === Firefox for Android: saving without a download manager ===
// There is no downloads API there, so a finished file can only reach the browser as an
// anchor with [download] on a page the user can see and tap. That is why background.js
// runs the engine in a real tab on Android instead of the hidden iframe it uses on
// desktop: this page is that tab.
let engineLanguage = 'en';

function tEngine(key, fallback) {
  try {
    if (typeof i18n !== 'undefined') {
      const table = i18n[engineLanguage] || i18n.en;
      if (table && table[key]) return table[key];
    }
  } catch (e) {}
  return fallback || '';
}

function setEngineStatus(text, busy) {
  const el = document.getElementById('fvd-engine-status');
  if (!el) return;
  el.textContent = text || '';
  el.setAttribute('data-busy', busy ? '1' : '');
}

function showEnginePage() {
  const ui = document.getElementById('fvd-engine-ui');
  if (ui) ui.hidden = false;
  const title = document.getElementById('fvd-engine-title');
  document.title = tEngine('engineTitle', 'Saving your download');
  if (title) title.textContent = tEngine('engineTitle', 'Saving your download');
  const keepOpen = document.getElementById('fvd-engine-keep-open');
  if (keepOpen) keepOpen.textContent = tEngine('engineKeepOpen', 'Keep this tab open until the file is saved.');
}

// The page follows the download it is holding: on Android this is the only progress the
// user can see, because there is no download manager entry to watch.
function reportEngineProgress(dl) {
  if (!dl) return;
  if (dl.status === 'merging') {
    setEngineStatus(tEngine('mergingVideo', 'Merging all parts into full MP4 video file...'), true);
    return;
  }
  if (dl.status === 'completed') {
    setEngineStatus(tEngine('engineReadyToSave', 'Ready - tap the file link above to save it.'), false);
    return;
  }
  if (dl.status === 'error') {
    setEngineStatus(dl.error || tEngine('errorOccurred', 'An error occurred'), false);
    return;
  }
  const percent = Number(dl.percent) || 0;
  setEngineStatus(`${tEngine('downloading', 'Downloading...')} ${percent}%`, true);
}

function deliverDownloadAsSaveLink(blobUrl, filename) {
  showEnginePage();
  const list = document.getElementById('fvd-save-link');
  // One slot per download: a second file must not replace the first one's link.
  const slot = document.createElement('div');
  slot.className = 'fvd-save-slot';
  const caption = document.createElement('p');
  caption.className = 'fvd-save-name';
  caption.textContent = filename;
  slot.appendChild(caption);
  if (list) list.appendChild(slot);

  const anchor = fvdShowSaveLink(document, slot, blobUrl, filename, tEngine('engineTapToSave', 'Tap here to save the file'));
  if (!anchor) throw new Error('Could not prepare the file for saving');
  setEngineStatus(tEngine('engineReadyToSave', 'Ready - tap the file link above to save it.'), false);

  // The tap has to be a real one and the user has to see what to tap, so the tab is
  // brought forward now that the file exists - not when the download started.
  try {
    chrome.runtime.sendMessage({ type: 'ACTIVATE_ENGINE_TAB' }).catch(() => {});
  } catch (e) {}
  return anchor;
}

// A finished file waits for a tap on Android, so its object URL has to outlive the
// download by far more than the two minutes desktop needs - there the download manager
// has already taken the bytes by then. Still bounded, so a large merge does not sit in
// memory for the rest of the session.
const FVD_BLOB_URL_LIFETIME_MS = FVD_DL_API ? 120000 : 30 * 60 * 1000;

function releaseBlobUrlLater(blobUrl) {
  setTimeout(() => URL.revokeObjectURL(blobUrl), FVD_BLOB_URL_LIFETIME_MS);
}

// Read once: the page serves one download session and the setting cannot change while
// a file is already waiting to be saved.
try {
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(['appLanguage']).then((data) => {
      if (data && data.appLanguage && typeof i18n !== 'undefined' && i18n[data.appLanguage]) {
        engineLanguage = data.appLanguage;
      }
    }).catch(() => {});
  }
} catch (e) {}

// The destination the user chose when the download started, if any. Consumed here so the
// finished file goes straight to that folder instead of prompting for it after everything
// has already been downloaded.
async function takePendingSaveTarget(downloadId) {
  if (!downloadId || typeof fvdTakePendingSaveTarget !== 'function') return null;
  try {
    return await fvdTakePendingSaveTarget(downloadId);
  } catch (e) {
    return null;
  }
}

// Resolve the finished bytes once. A Blob already lives in the browser's blob store, so the
// save paths below can write it directly instead of fetching the object URL again - which
// used to copy the whole file a second and a third time for a two hour stream.
async function blobForDelivery(blobUrl, prebuilt) {
  if (prebuilt && typeof Blob !== 'undefined' && prebuilt instanceof Blob) return prebuilt;
  try {
    return await fetch(blobUrl).then(r => r.blob());
  } catch (e) {
    return null;
  }
}

async function deliverDownload(blobUrl, filename, downloadId, prebuiltBlob) {
  const safeName = (filename || 'video.mp4').replace(/[/\\?%*:|"<>]/g, '_').replace(/^\/+/, '');
  const knownBlob = prebuiltBlob || null;

  // Always check the user's chosen save target FIRST — in Chrome MV3 offscreen documents
  // chrome.downloads is undefined (so FVD_DL_API is false), yet IndexedDB handles and
  // chrome.runtime messaging to the Side Panel work without chrome.downloads.
  const chosenTarget = await takePendingSaveTarget(downloadId);
  if (chosenTarget && typeof fvdWriteBlobToSaveTarget === 'function') {
    let wroteTarget = false;
    try {
      const blob = await blobForDelivery(blobUrl, knownBlob);
      wroteTarget = !!(blob && await fvdWriteBlobToSaveTarget(chosenTarget, blob, safeName));
    } catch (e) {
      console.warn('[FVD Offscreen] chosen folder write failed:', e && e.message ? e.message : e);
    }
    if (wroteTarget) return;
    // A failed write must not swallow the destination the user picked: put it back so the
    // next attempt still saves there instead of prompting again (disk full, revoked grant).
    try {
      if (typeof fvdSavePendingSaveTarget === 'function') {
        await fvdSavePendingSaveTarget(downloadId, chosenTarget.handle, chosenTarget.kind);
      }
    } catch (e) {}
    console.warn('[FVD Offscreen] could not write to the chosen folder; trying Side Panel writer');
  }

  // Fallback for Chrome offscreen permission scoping: ask the live Side Panel (which owns
  // the granted FileSystemDirectoryHandle from showDirectoryPicker) to write the blob
  // directly into the chosen folder so Chrome never pops up Save As per video.
  if (downloadId && typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
    try {
      const panelRes = await chrome.runtime.sendMessage({
        type: 'SAVE_BLOB_TO_CHOSEN_FOLDER',
        downloadId,
        blobUrl,
        filename: safeName
      });
      if (panelRes && panelRes.ok) return;
    } catch (e) {
      // Side panel may be closed or have no live handle for this downloadId
    }
  }

  // Firefox desktop: the engine iframe of the background page has the downloads API.
  if (typeof chrome !== 'undefined' && chrome.downloads && typeof chrome.downloads.download === 'function') {
    let useCustomDir = false;
    let askSave = false;
    try {
      if (chrome.storage && chrome.storage.local) {
        const data = await chrome.storage.local.get([
          'useDefaultDownloadFolder',
          'useCustomDirectory',
          'askSaveEachTime'
        ]);
        useCustomDir = data.useDefaultDownloadFolder === true && data.useCustomDirectory === true;
        askSave = data.askSaveEachTime === true && !useCustomDir;
      }
    } catch (e) {
      console.warn('[FVD Offscreen] storage read failed:', e && e.message ? e.message : e);
    }

    if (useCustomDir && typeof fvdWriteBlobToDirectory === 'function') {
      try {
        const blob = await blobForDelivery(blobUrl, knownBlob);
        const ok = !!(blob && await fvdWriteBlobToDirectory(blob, safeName));
        if (ok) return;
      } catch (e) {
        console.warn('[FVD Offscreen] custom folder write failed:', e && e.message ? e.message : e);
      }
    }

    // Download from THIS document — the blob: URL belongs to this context
    await chrome.downloads.download({
      url: blobUrl,
      filename: safeName,
      saveAs: askSave
    });
    return;
  }

  // Chrome runs this engine in an OFFSCREEN document, where chrome.downloads does not exist
  // (chrome.runtime is the only API there) and a save-link page could never be clicked. The
  // service worker does have the download manager, so a tracked download is handed over there
  // BEFORE any save-link fallback - otherwise the finished file was silently lost while the
  // download still reported success. An engine page holding an untracked blob (the Android
  // tab) keeps its own tap-to-save link instead.
  let lastSaveError = null;
  if (downloadId && typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function') {
    try {
      const res = await chrome.runtime.sendMessage({
        type: 'SAVE_DOWNLOAD_FILE',
        blobUrl,
        filename: safeName
      });
      if (res && res.status !== 'error') return;
      lastSaveError = (res && res.error) || null;
    } catch (e) {
      lastSaveError = e && e.message ? e.message : null;
    }
  }

  // No download manager at all (Firefox for Android): the engine runs in a real tab, so a
  // tap-to-save link there is exactly the right ending.
  if (!FVD_DL_API) {
    return deliverDownloadAsSaveLink(blobUrl, safeName);
  }

  throw new Error(lastSaveError || 'Could not save the downloaded file.');
}

/** Remux MPEG-TS HLS segments into a playable MP4 using mux.js (included in lib/) */
function remuxTsSegmentsToMp4(tsBuffers) {
  if (typeof muxjs === 'undefined' || !muxjs.mp4 || !muxjs.mp4.Transmuxer) {
    console.warn('[FVD Offscreen] mux.js unavailable – saving raw TS container');
    return new Blob(tsBuffers, { type: 'video/mp2t' });
  }
  const transmuxer = new muxjs.mp4.Transmuxer({ keepOriginalTimestamps: true });
  const mp4Parts = [];
  let initSegment = null;

  transmuxer.on('data', (segment) => {
    if (segment.initSegment) initSegment = segment.initSegment;
    if (segment.data) mp4Parts.push(segment.data);
  });

  for (const buf of tsBuffers) {
    if (!buf) continue;
    transmuxer.push(new Uint8Array(buf));
    transmuxer.flush();
  }

  if (initSegment) mp4Parts.unshift(initSegment);
  if (mp4Parts.length === 0) {
    return new Blob(tsBuffers, { type: 'video/mp2t' });
  }
  return new Blob(mp4Parts, { type: 'video/mp4' });
}

/** Peek at the first bytes of a buffer without copying it. */
function headBytes(buffer, count) {
  if (!buffer) return null;
  if (ArrayBuffer.isView(buffer)) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, Math.min(count, buffer.byteLength));
  }
  if (typeof buffer.byteLength === 'number') {
    return new Uint8Array(buffer, 0, Math.min(count, buffer.byteLength));
  }
  return null;
}

// MPEG-TS packets start with the sync byte 0x47, then repeat every 188 bytes.
// Many CDNs serve segments from URLs with no .ts suffix, so the URL says nothing
// about the container and the bytes are the only reliable answer.
function looksLikeMpegTs(buffer) {
  const bytes = headBytes(buffer, 377);
  if (!bytes || bytes.length < 188 || bytes[0] !== 0x47) return false;
  if (bytes.length >= 377 && bytes[188] !== 0x47) return false;
  return true;
}

// ISO BMFF top level box types used by fragmented MP4 HLS (init segment and media segments).
function looksLikeFmp4(buffer) {
  const bytes = headBytes(buffer, 8);
  if (!bytes || bytes.length < 8) return false;
  const type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return type === 'ftyp' || type === 'styp' || type === 'moof' || type === 'sidx' ||
    type === 'emsg' || type === 'moov' || type === 'free';
}

/** True when the first bytes are an error page, a manifest or JSON - not video data. */
function isMediaErrorBody(buffer) {
  if (!buffer) return true;
  const length = buffer.byteLength || buffer.size || 0;
  if (!length) return true;
  const bytes = headBytes(buffer, 200);
  if (!bytes || !bytes.length) return false;
  let text = '';
  for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
  const head = text.trimStart().toLowerCase();
  return head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<head') ||
    head.startsWith('<body') || head.startsWith('<script') || head.startsWith('<?xml') ||
    head.startsWith('<mpd') || head.startsWith('{') || head.startsWith('[') ||
    head.startsWith('#extm3u');
}

/**
 * A merged HLS/DASH download has to start with a container signature. Without this check a
 * stream whose segments were all served as HTML error pages reached 100 % and was saved as
 * an unplayable file.
 */
async function assertPlayableBlob(blob) {
  if (!blob || !blob.size) throw new Error('The download produced an empty file.');
  const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  if (!head.length) throw new Error('The download produced an empty file.');
  const isTs = head[0] === 0x47;
  const boxType = String.fromCharCode(head[4] || 0, head[5] || 0, head[6] || 0, head[7] || 0);
  const isIsoBmff = ['ftyp', 'styp', 'moof', 'moov', 'sidx', 'free', 'emsg'].indexOf(boxType) !== -1;
  const isEbml = head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
  const isFlv = head[0] === 0x46 && head[1] === 0x4c && head[2] === 0x56;
  const isMpegPs = head[0] === 0x00 && head[1] === 0x00 && head[2] === 0x01;
  if (!isTs && !isIsoBmff && !isEbml && !isFlv && !isMpegPs) {
    throw new Error('The downloaded parts do not form a playable video (the server probably sent an error page).');
  }
}

function mergeHlsBuffers(buffers, segments, initSegment) {
  const usable = buffers.filter(Boolean);
  // Sniff the first segment: a TS stream has to be remuxed into MP4, an fMP4 stream
  // only has to be joined, but it needs its EXT-X-MAP init segment in front or the
  // result is a file no player can open.
  const firstIsTs = usable.length
    ? looksLikeMpegTs(usable[0])
    : segments.some(s => /\.ts(\?|#|$)/i.test(s.url));
  if (firstIsTs) {
    return remuxTsSegmentsToMp4(usable);
  }
  const parts = initSegment ? [initSegment, ...usable] : usable;
  return new Blob(parts, { type: 'video/mp4' });
}

// === DRM detection ===
// An encrypted stream can never become a playable file: the decryption key lives
// on the service's licence server, not in the stream. Downloading one only wastes
// the user's time and bandwidth, so we detect it and stop instead of saving a
// broken file. This is detection only - we do not and cannot decrypt anything.
const DRM_PROTECTED_ERROR = 'This stream is encrypted (DRM-protected), so it cannot be downloaded. The file would play as black or distorted picture with no sound. Please find a version of this video that is not encrypted.';

// DASH schemeIdUri values that mean the payload is encrypted
const DRM_SCHEME_URIS = [
  'urn:mpeg:dash:mp4protection:2011',              // Common Encryption (cenc / cbcs)
  'urn:mpeg:dash:mp4protection:2012',
  'urn:mpeg:dash:2649:2013',                       // PlayReady
  'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed', // Widevine
  'urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95', // PlayReady
  'urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2', // Widevine
  'urn:uuid:1077efec-c0b2-4d02-ace3-3c1e52e2fb4f', // Widevine
  'urn:uuid:d08a4f18-10f3-4a50-bbb4-cfd0d5b5fcc0', // PlayReady
  'urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e', // ClearKey - still needs a key we do not have
  'urn:mpeg:dash:13818:1:ca_descriptor:2011',
  'com.apple.streamingkeydelivery'                 // FairPlay
];

function isDrmScheme(schemeIdUri) {
  const s = String(schemeIdUri || '').trim().toLowerCase();
  if (!s) return false;
  return DRM_SCHEME_URIS.some(k => s === k || s.startsWith(k));
}

function directContentProtection(el) {
  const out = [];
  if (!el || !el.childNodes) return out;
  for (const child of el.childNodes) {
    if (child.nodeType === 1 && child.nodeName && child.nodeName.toLowerCase() === 'contentprotection') out.push(child);
  }
  return out;
}

// ContentProtection is inherited down the tree:
// MPD > Period > AdaptationSet > Representation
function isRepresentationEncrypted(rep) {
  let node = rep;
  while (node && node.nodeType === 1) {
    if ((node.nodeName || '').toLowerCase() === 'mpd') return false;
    for (const cp of directContentProtection(node)) {
      if (isDrmScheme(cp.getAttribute('schemeIdUri'))) return true;
    }
    node = node.parentElement;
  }
  return false;
}

// Detect an encrypted fragmented-MP4 stream from the bytes we downloaded.
// Init segments declare it with 'encv' (encrypted sample entry) plus 'cenc' /
// 'tenc'; media fragments carry 'senc' / 'saiz' instead, which is all we have to
// go on for HLS, where no init segment is fetched. None of these 4CCs ever occur
// in a clear stream, so this cannot misfire on unencrypted content.
const FMP4_ENCRYPTION_MARKERS = [
  [0x65, 0x6e, 0x63, 0x76], // encv  encrypted sample entry (init)
  [0x63, 0x65, 0x6e, 0x63], // cenc  Common Encryption scheme (init)
  [0x74, 0x65, 0x6e, 0x63], // tenc  track encryption box (init)
  [0x73, 0x65, 0x6e, 0x63], // senc  sample encryption (fragment)
  [0x73, 0x61, 0x69, 0x7a], // saiz  sample aux info sizes (fragment)
  [0x70, 0x73, 0x73, 0x68]  // pssh  protection system header (DRM)
];

function isEncryptedFmp4(buffer) {
  if (!buffer) return false;
  let bytes;
  if (buffer instanceof ArrayBuffer) bytes = new Uint8Array(buffer);
  else if (ArrayBuffer.isView(buffer)) bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  else return false;
  const limit = Math.min(bytes.length, 65536);
  outer:
  for (let i = 0; i + 4 <= limit; i++) {
    for (const m of FMP4_ENCRYPTION_MARKERS) {
      if (bytes[i] === m[0] && bytes[i + 1] === m[1] && bytes[i + 2] === m[2] && bytes[i + 3] === m[3]) return true;
    }
  }
  return false;
}

// A clear EXT-X-MAP starts with an ISO-BMFF box ('ftyp'/'styp'/'moov' at offset 4).
// A packager may encrypt the media segments but leave the init section clear, and
// decrypting that clear section destroys the only track headers the file has.
function looksLikeMp4InitSection(buffer) {
  if (!buffer) return false;
  let bytes;
  if (buffer instanceof ArrayBuffer) bytes = new Uint8Array(buffer);
  else if (ArrayBuffer.isView(buffer)) bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  else return false;
  if (bytes.length < 8) return false;
  const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  return box === 'ftyp' || box === 'styp' || box === 'moov' || box === 'free' || box === 'skip';
}

function hexToBytes(hex) {
  // An odd number of digits used to build a Uint8Array of length n/2, which throws
  // "Invalid typed array length" for an IV such as 0x1A2B3. Reject it readably instead.
  const clean = String(hex || '').trim().replace(/^0x/i, '');
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(clean)) {
    throw new Error('Invalid AES IV in playlist (not a hex string).');
  }
  const bytes = new Uint8Array(clean.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(clean.substr(i * 2, 2), 16);
  }
  return bytes;
}

function buildAesIv(sequenceNumber, customIv) {
  if (customIv && customIv.length === 16) return customIv;
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setUint32(12, sequenceNumber, false);
  return iv;
}

function parseHlsKeyLine(line, targetPlaylistUrl) {
  const methodMatch = line.match(/METHOD=([^,\s]+)/);
  if (!methodMatch) return null;
  if (methodMatch[1] === 'NONE') return null;
  if (methodMatch[1] !== 'AES-128') {
    throw new Error(`Encryption method ${methodMatch[1]} is not supported yet`);
  }
  const uriMatch = line.match(/URI="([^"]+)"/);
  if (!uriMatch) return null;
  // A non-identity KEYFORMAT (FairPlay, Widevine) is not a raw AES key we can use, so say
  // so once instead of decoding garbage deep in the segment retry loop.
  const keyFormatMatch = line.match(/KEYFORMAT="([^"]+)"/i);
  if (keyFormatMatch && keyFormatMatch[1].trim().toLowerCase() !== 'identity') {
    throw new Error('This stream uses ' + keyFormatMatch[1] + ' encryption, which cannot be downloaded.');
  }
  const keyUrl = new URL(uriMatch[1], targetPlaylistUrl).href;
  let iv = null;
  const ivMatch = line.match(/IV=0x([0-9a-fA-F]+)/i);
  if (ivMatch) {
    const hexIv = ivMatch[1];
    if (hexIv.length > 32) throw new Error('Invalid AES IV in playlist (longer than 128 bits).');
    // RFC 8216 writes the IV as a 128-bit big-endian value: 0x1A2B means 0x0000...1A2B,
    // NOT "use the media sequence instead" (which decrypted every segment to garbage).
    iv = hexToBytes(hexIv.padStart(32, '0'));
  }
  return { keyUrl, iv };
}

async function fetchAesKeyBytes(keyUrl, pageReferer, pageFetch) {
  let res = null;
  try {
    res = await fetchWithReferer(keyUrl, { cache: 'no-store', pageReferer });
  } catch (e) {
    res = null;
  }
  if (res && res.ok) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength) return bytes;
  }
  // The key sits behind the same signed endpoint as the playlist, so ask the page
  // when the engine's own request was refused.
  if (pageFetch) {
    const viaPage = await pageFetch(keyUrl, 'base64');
    if (viaPage && viaPage.ok && viaPage.base64) return base64ToBytes(viaPage.base64);
  }
  throw new Error('Could not fetch AES-128 encryption key');
}

async function decryptAes128Segment(encryptedBuffer, keyBytes, ivBytes) {
  const cryptoKey = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']
  );
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: ivBytes }, cryptoKey, encryptedBuffer
  );
  return new Uint8Array(decrypted);
}

async function resolveSegmentBuffer(rawBuffer, seg, keyCache, pageReferer, pageFetch) {
  if (!seg.keyInfo) return rawBuffer;
  if (!keyCache.has(seg.keyInfo.keyUrl)) {
    keyCache.set(seg.keyInfo.keyUrl, await fetchAesKeyBytes(seg.keyInfo.keyUrl, pageReferer, pageFetch));
  }
  const keyBytes = keyCache.get(seg.keyInfo.keyUrl);
  const iv = buildAesIv(seg.sequence, seg.keyInfo.iv);
  const decrypted = await decryptAes128Segment(rawBuffer, keyBytes, iv);
  return decrypted;
}

function parseHlsPlaylist(text, targetPlaylistUrl) {
  const segments = [];
  const lines = text.split('\n');
  let currentExtinfDuration = 0;
  let totalSec = 0;
  let mediaSequence = 0;
  let currentKeyInfo = null;
  let isLive = !text.includes('#EXT-X-ENDLIST');
  // A master playlist may declare the key once with EXT-X-SESSION-KEY and then carry media
  // playlists with no EXT-X-KEY at all. Without this the segments were merged encrypted and
  // the saved file could never play.
  for (const rawSessionLine of lines) {
    const sessionLine = rawSessionLine.trim();
    if (sessionLine.startsWith('#EXT-X-SESSION-KEY:')) {
      currentKeyInfo = parseHlsKeyLine(sessionLine, targetPlaylistUrl);
      break;
    }
  }
  // Fragmented MP4 HLS declares the initialization segment once; without it the
  // concatenated media segments have no track headers and will not play.
  let initSegmentUrl = null;
  let initSegmentRange = null;
  let pendingByteRange = null;
  const lastByteRangeEndByUrl = new Map();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.split(':')[1], 10) || 0;
    } else if (line.startsWith('#EXT-X-MAP:')) {
      if (!initSegmentUrl) {
        const uriMatch = line.match(/URI="([^"]+)"/);
        if (uriMatch) {
          try { initSegmentUrl = new URL(uriMatch[1], targetPlaylistUrl).href; } catch (e) {}
        }
        const brMatch = line.match(/BYTERANGE="(\d+)(?:@(\d+))?"/);
        if (brMatch) {
          const len = parseInt(brMatch[1], 10);
          const off = brMatch[2] != null ? parseInt(brMatch[2], 10) : 0;
          if (len > 0) initSegmentRange = { start: off, end: off + len - 1 };
        }
      }
    } else if (line.startsWith('#EXT-X-KEY:')) {
      currentKeyInfo = parseHlsKeyLine(line, targetPlaylistUrl);
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const brMatch = line.match(/#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?/);
      if (brMatch) {
        pendingByteRange = {
          length: parseInt(brMatch[1], 10),
          offset: brMatch[2] != null ? parseInt(brMatch[2], 10) : null
        };
      }
    } else if (line.startsWith('#EXTINF:')) {
      const durMatch = line.match(/#EXTINF:([\d.]+)/);
      currentExtinfDuration = durMatch ? parseFloat(durMatch[1]) : 0;
    } else if (line && !line.startsWith('#')) {
      try {
        const fullUrl = new URL(line, targetPlaylistUrl).href;
        let byteRange = null;
        if (pendingByteRange && pendingByteRange.length > 0) {
          const start = pendingByteRange.offset != null
            ? pendingByteRange.offset
            : (lastByteRangeEndByUrl.has(fullUrl) ? lastByteRangeEndByUrl.get(fullUrl) + 1 : 0);
          const end = start + pendingByteRange.length - 1;
          byteRange = { start, end };
          lastByteRangeEndByUrl.set(fullUrl, end);
          pendingByteRange = null;
        }
        segments.push({
          url: fullUrl,
          duration: currentExtinfDuration,
          keyInfo: currentKeyInfo,
          sequence: mediaSequence,
          byteRange
        });
        totalSec += currentExtinfDuration;
        mediaSequence++;
        currentExtinfDuration = 0;
      } catch (e) {}
    }
  }
  return { segments, totalSec, isLive, initSegmentUrl, initSegmentRange };
}

async function waitIfPaused(dl) {
  while (dl && dl.status === 'paused') {
    await syncDownloadControlFromSession(dl);
    if (dl.status === 'cancelled') return false;
    if (dl.status !== 'paused') break;
    await new Promise(r => setTimeout(r, 150));
    if (dl.status === 'cancelled') return false;
  }
  await syncDownloadControlFromSession(dl);
  return dl && dl.status !== 'cancelled';
}

async function runHlsDownload(downloadId, playlistUrl, filename, pageReferer, tabId) {
  const dl = {
    id: downloadId,
    url: playlistUrl,
    filename: filename,
    status: 'downloading',
    completed: 0,
    total: 0,
    percent: 0,
    totalDurationSec: 0,
    downloadedDurationSec: 0,
    totalDurationFormatted: '',
    downloadedDurationFormatted: '',
    error: null,
    totalBytes: 0
  };
  activeDownloadsMap.set(downloadId, dl);
  activeDownload = dl;
  reportProgressFor(dl);
  const fetchSignal = getAbortSignal(downloadId);
  const refererOpt = { pageReferer: pageReferer || null };
  const pageFetch = (url, mode) => fetchResourceFromPage(downloadId, url, mode, tabId, pageReferer);

  try {
    // 1. Fetch master playlist (respect pause)
    if (!await waitIfPaused(dl)) return;
    let playlist = await fetchPlaylistText(downloadId, playlistUrl, pageReferer, tabId, fetchSignal);
    if (!playlist && await askBackgroundToResolveStreamHost(downloadId, playlistUrl, pageReferer)) {
      playlist = await fetchPlaylistText(downloadId, playlistUrl, pageReferer, tabId, fetchSignal);
    }
    if (!playlist) throw new Error('Could not fetch M3U8 playlist.');
    if (dl.status === 'cancelled') return;
    let text = playlist.text;
    let targetPlaylistUrl = playlist.url || playlistUrl;

    if (text.includes('#EXT-X-STREAM-INF')) {
      const lines = text.split('\n');
      // CMAF ladders often keep audio in a separate rendition (#EXT-X-MEDIA ... URI=).
      // Picking such a variant without merging its audio produced a silent video that
      // still reported 100 % success. Prefer a muxed variant and refuse clearly when
      // the master offers nothing but separate-audio variants.
      const externalAudioGroups = new Set();
      for (const rawMediaLine of lines) {
        const mediaLine = rawMediaLine.trim();
        if (!mediaLine.startsWith('#EXT-X-MEDIA:')) continue;
        const typeMatch = mediaLine.match(/TYPE=([^,\s]+)/);
        if (!typeMatch || typeMatch[1].toUpperCase() !== 'AUDIO') continue;
        if (!/URI=(?:"[^"]*"|[^,\s]+)/.test(mediaLine)) continue;
        const groupMatch = mediaLine.match(/GROUP-ID="([^"]+)"/) || mediaLine.match(/GROUP-ID=([^,\s]+)/);
        if (groupMatch) externalAudioGroups.add(groupMatch[1]);
      }
      let maxBw = 0;
      let bestStreamPath = '';
      let maxExternalBw = 0;
      let externalStreamPath = '';
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith('#EXT-X-STREAM-INF')) {
          const bwMatch = line.match(/BANDWIDTH=(\d+)/);
          const bw = bwMatch ? parseInt(bwMatch[1], 10) : 1;
          const audioMatch = line.match(/AUDIO="([^"]+)"/) || line.match(/AUDIO=([^,\s]+)/);
          const needsExternalAudio = !!(audioMatch && externalAudioGroups.has(audioMatch[1]));
          for (let j = i + 1; j < lines.length; j++) {
            const nextLine = lines[j].trim();
            if (nextLine && !nextLine.startsWith('#')) {
              if (needsExternalAudio) {
                if (bw >= maxExternalBw) { maxExternalBw = bw; externalStreamPath = nextLine; }
              } else if (bw >= maxBw) {
                maxBw = bw;
                bestStreamPath = nextLine;
              }
              break;
            }
          }
        }
      }
      if (!bestStreamPath && externalStreamPath) {
        throw new Error('This stream keeps its audio in a separate track, which cannot be merged into one playable file yet. Try another quality or site.');
      }
      if (bestStreamPath) {
        if (!await waitIfPaused(dl)) return;
        // Resolve against the FINAL master URL: a token CDN redirects /master.m3u8 to
        // /hls/<id>/index.m3u8, and the relative variant path is only correct there.
        targetPlaylistUrl = new URL(bestStreamPath, targetPlaylistUrl).href;
        await primeStreamRefererHosts(downloadId, [hostOfStreamUrl(targetPlaylistUrl)], pageReferer);
        const sub = await fetchPlaylistText(downloadId, targetPlaylistUrl, pageReferer, tabId, fetchSignal);
        if (!sub) throw new Error('Could not load sub-playlist.');
        if (dl.status === 'cancelled') return;
        text = sub.text;
        // Segments resolve against where the sub-playlist actually came from.
        targetPlaylistUrl = sub.url || targetPlaylistUrl;
      }
    }

    // 2. Parse segments (supports AES-128 keys + BYTERANGE + live/VOD detection)
    const { segments, totalSec, isLive, initSegmentUrl, initSegmentRange } = parseHlsPlaylist(text, targetPlaylistUrl);
    if (segments.length === 0) throw new Error('No video segments found in playlist.');
    if (isLive) throw new Error('Live streams are not supported. Try a finished VOD recording instead.');

    // Segment (and AES key) hosts can differ from the playlist host, so hand each of them
    // to the background before the first segment request.
    const streamHosts = new Set();
    for (const seg of segments) {
      const segHost = hostOfStreamUrl(seg.url);
      if (segHost) streamHosts.add(segHost);
      if (seg.keyInfo && seg.keyInfo.keyUrl) {
        const keyHost = hostOfStreamUrl(seg.keyInfo.keyUrl);
        if (keyHost) streamHosts.add(keyHost);
      }
    }
    if (initSegmentUrl) {
      const initHost = hostOfStreamUrl(initSegmentUrl);
      if (initHost) streamHosts.add(initHost);
    }
    await primeStreamRefererHosts(downloadId, Array.from(streamHosts), pageReferer);

    // Fragmented MP4 streams need their init segment in front of the media segments.
    // It is tiny (a few KB) and the file is unplayable without it.
    let initSegmentBuffer = null;
    const keyCache = new Map();
    if (initSegmentUrl) {
      let initFatal = null;
      try {
        const initHeaders = initSegmentRange
          ? { Range: `bytes=${initSegmentRange.start}-${initSegmentRange.end}` }
          : undefined;
        const initRes = await fetchWithReferer(initSegmentUrl, {
          cache: 'no-store',
          signal: fetchSignal,
          headers: initHeaders,
          ...refererOpt
        });
        // A ranged init request answered with 200 carries the whole resource, not the
        // initialisation section, so continuing would save an unplayable file.
        if (initSegmentRange && initRes.status !== 206) {
          throw new Error('the server ignored the init-segment byte range (HTTP ' + initRes.status + ')');
        }
        if (initRes.ok || initRes.status === 206) {
          const initAb = await initRes.arrayBuffer();
          if (isMediaErrorBody(initAb)) {
            throw new Error('the init segment was an error page');
          }
          initSegmentBuffer = initAb;
        } else {
          throw new Error('HTTP ' + initRes.status);
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        initFatal = e;
        console.warn('[FVD Offscreen] Init segment fetch failed:', e && e.message);
      }
      if (dl.status === 'cancelled') return;
      // Without the initialisation section an fMP4 file has no track headers, so it is
      // not worth reporting a success.
      if (initFatal) {
        throw new Error('Could not load the stream initialisation segment: ' + (initFatal.message || initFatal));
      }
    }

    // RFC 8216: an EXT-X-KEY applies to the Media Initialization Section too. The init
    // segment used to be prepended still encrypted, which no player can open.
    if (initSegmentBuffer && segments[0] && segments[0].keyInfo && !looksLikeMp4InitSection(initSegmentBuffer)) {
      try {
        initSegmentBuffer = await resolveSegmentBuffer(
          initSegmentBuffer,
          { keyInfo: segments[0].keyInfo, sequence: segments[0].sequence || 0 },
          keyCache,
          pageReferer,
          pageFetch
        );
      } catch (e) {
        if (e && e.name === 'AbortError') return;
        throw new Error('Could not decrypt the stream initialisation segment (EXT-X-MAP): ' + (e && e.message ? e.message : e));
      }
    }

    const total = segments.length;
    dl.total = total;
    dl.totalDurationSec = Math.round(totalSec);
    dl.totalDurationFormatted = formatDurationSeconds(Math.round(totalSec));
    reportProgressFor(dl);

    // 3. Download segments — moderate concurrency + repair pass (CDN-friendly)
    const buffers = new Array(total);
    let completed = 0;
    let totalLoadedBytes = 0;
    let currentLoadedSec = 0;
    // High concurrency triggers rate-limits on embed CDNs; keep it low
    const concurrency = Math.min(4, total);

    let lastReportAt = 0;
    let lastReportedPercent = -1;
    let pendingReportTimer = null;

    function scheduleProgressReport(force) {
      if (dl.status === 'error' || dl.status === 'cancelled') return;
      const now = Date.now();
      const percentChanged = dl.percent !== lastReportedPercent;
      if (percentChanged) {
        lastReportAt = now;
        lastReportedPercent = dl.percent;
        if (pendingReportTimer) { clearTimeout(pendingReportTimer); pendingReportTimer = null; }
        reportProgressFor(dl);
        return;
      }
      const timeSince = now - lastReportAt;
      if (force || dl.completed === total) {
        lastReportAt = now;
        reportProgressFor(dl);
        if (pendingReportTimer) { clearTimeout(pendingReportTimer); pendingReportTimer = null; }
      } else if (timeSince >= 80) {
        lastReportAt = now;
        reportProgressFor(dl);
      } else if (!pendingReportTimer) {
        pendingReportTimer = setTimeout(() => {
          pendingReportTimer = null;
          lastReportAt = Date.now();
          reportProgressFor(dl);
        }, 80 - timeSince);
      }
    }

    function markSegmentDone(idx, ab, seg) {
      if (buffers[idx]) return;
      buffers[idx] = ab;
      completed++;
      totalLoadedBytes += (ab.byteLength || ab.length || 0);
      currentLoadedSec += seg.duration || 0;
      dl.completed = completed;
      dl.percent = Math.min(100, Math.round((completed / total) * 100));
      dl.downloadedDurationSec = Math.round(currentLoadedSec);
      dl.downloadedDurationFormatted = formatDurationSeconds(Math.round(currentLoadedSec));
      dl.totalBytes = totalLoadedBytes;
      scheduleProgressReport(false);
    }

    async function fetchOneSegment(idx, maxAttempts) {
      const seg = segments[idx];
      // The worker drops its session rules whenever it is restarted, so refresh them now
      // and then instead of failing on a late 403.
      if (idx % 20 === 0) {
        await primeStreamRefererHosts(downloadId, Array.from(streamHosts), pageReferer);
      }
      let attempts = maxAttempts;
      let lastError = null;
      while (attempts > 0) {
        await syncDownloadControlFromSession(dl);
        if (dl.status === 'cancelled') return false;
        if (dl.status === 'paused') {
          if (!await waitIfPaused(dl)) return false;
          attempts = maxAttempts;
        }
        try {
          const segHeaders = seg.byteRange
            ? { Range: `bytes=${seg.byteRange.start}-${seg.byteRange.end}` }
            : undefined;
          const segRes = await fetchWithReferer(seg.url, {
            cache: 'no-store',
            signal: fetchSignal,
            headers: segHeaders,
            ...refererOpt
          });
          if (!segRes.ok && segRes.status !== 206) throw new Error(`Segment ${idx} fetch failed (HTTP ${segRes.status})`);
          // 200 on a ranged request means the server ignored the range and sent the whole
          // resource; concatenating those produced a file many times the real size.
          if (seg.byteRange && segRes.status !== 206) {
            throw new Error(`Segment ${idx} ignored the byte-range request (HTTP ${segRes.status})`);
          }
          let ab = await segRes.arrayBuffer();
          // Signed segment URLs that have expired answer 200 with an HTML error page.
          // Concatenating that produced a "100 % complete" file no player could open.
          if (isMediaErrorBody(ab)) {
            throw new Error('Segment ' + idx + ' was not video data (the server sent an error page)');
          }
          if (seg.keyInfo) {
            ab = await resolveSegmentBuffer(ab, seg, keyCache, pageReferer, pageFetch);
          }
          if (dl.status === 'cancelled') return false;
          markSegmentDone(idx, ab, seg);
          return true;
        } catch (e) {
          if (dl.status === 'cancelled') return false;
          if (e && e.name === 'AbortError') return false;
          lastError = e;
          attempts--;
          if (dl.status === 'paused') continue;
          if (attempts > 0) {
            const backoff = 400 * (maxAttempts - attempts) + Math.floor(Math.random() * 250);
            await sleepMs(backoff);
          }
        }
      }
      console.warn('[FVD Offscreen] Segment failed after retries:', idx, lastError && lastError.message);
      return false;
    }

    async function runPool(indices, poolSize, maxAttempts) {
      let cursor = 0;
      async function worker() {
        while (true) {
          if (dl.status === 'cancelled') return;
          const my = cursor++;
          if (my >= indices.length) return;
          const idx = indices[my];
          if (buffers[idx]) continue;
          await fetchOneSegment(idx, maxAttempts);
        }
      }
      const n = Math.min(poolSize, indices.length) || 1;
      await Promise.all(Array.from({ length: n }, () => worker()));
    }

    // First pass
    const allIdx = Array.from({ length: total }, (_, i) => i);
    await runPool(allIdx, concurrency, 5);
    if (dl.status === 'cancelled') {
      activeDownloadsMap.delete(downloadId);
      cleanupDownloadAbort(downloadId);
      if (activeDownload && activeDownload.id === downloadId) activeDownload = null;
      return;
    }

    // Repair pass — missing segments, serial / low concurrency
    let missing = allIdx.filter(i => !buffers[i]);
    if (missing.length > 0 && dl.status !== 'cancelled') {
      console.warn(`[FVD Offscreen] Repairing ${missing.length} missing segment(s)`);
      await sleepMs(600);
      await runPool(missing, 1, 8);
      missing = allIdx.filter(i => !buffers[i]);
    }
    if (missing.length > 0 && dl.status !== 'cancelled') {
      await sleepMs(1200);
      await runPool(missing, 1, 6);
      missing = allIdx.filter(i => !buffers[i]);
    }

    if (pendingReportTimer) { clearTimeout(pendingReportTimer); pendingReportTimer = null; }
    if (lastReportedPercent !== dl.percent) {
      lastReportedPercent = dl.percent;
      reportProgressFor(dl);
    }

    if (dl.status === 'cancelled') {
      activeDownloadsMap.delete(downloadId);
      cleanupDownloadAbort(downloadId);
      if (activeDownload && activeDownload.id === downloadId) activeDownload = null;
      return;
    }
    if (dl.status === 'paused') {
      if (!await waitIfPaused(dl)) return;
    }
    if (dl.status === 'cancelled') return;

    missing = allIdx.filter(i => !buffers[i]);
    if (missing.length > 0) {
      throw new Error(`Segment ${missing[0]} fetch failed (${missing.length} missing)`);
    }

    // For fMP4 playlists buffers[0] is the first fragment. If it carries CENC
    // markers, remuxing would only produce an unplayable file.
    if (!looksLikeMpegTs(buffers[0]) && (isEncryptedFmp4(initSegmentBuffer) || isEncryptedFmp4(buffers[0]))) {
      throw new Error(DRM_PROTECTED_ERROR);
    }

    // 4. Merge
    dl.status = 'merging';
    dl.percent = 100;
    reportProgressFor(dl);

    const mergedBlob = mergeHlsBuffers(buffers, segments, initSegmentBuffer);
    dl.totalBytes = mergedBlob.size;

    console.log(`[FVD Offscreen] Merged blob size: ${mergedBlob.size} bytes (${formatBytes(mergedBlob.size)})`);
    await assertPlayableBlob(mergedBlob);

    const blobUrl = URL.createObjectURL(mergedBlob);
    const savedFilename = (mergedBlob.type === 'video/mp2t' && filename.endsWith('.mp4'))
      ? filename.replace(/\.mp4$/i, '.ts') : filename;
    try {
      await deliverDownload(blobUrl, savedFilename, downloadId, mergedBlob);
    } finally {
      releaseBlobUrlLater(blobUrl);
    }

    dl.status = 'completed';
    dl.percent = 100;
    reportProgressFor(dl);
    cleanupDownloadAbort(downloadId);

    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_DOWNLOAD_COMPLETE',
      downloadId: downloadId,
      filename: savedFilename,
      url: playlistUrl,
      size: formatBytes(mergedBlob.size),
      duration: dl.totalDurationFormatted || 'Stream'
    });

  } catch (err) {
    console.error('[FVD Offscreen] Download error:', err);
    cleanupDownloadAbort(downloadId);
    if (dl.status === 'cancelled') {
      activeDownloadsMap.delete(downloadId);
      if (activeDownload && activeDownload.id === downloadId) activeDownload = null;
      return;
    }
    if (err && err.name === 'AbortError' && dl.status !== 'error') {
      activeDownloadsMap.delete(downloadId);
      if (activeDownload && activeDownload.id === downloadId) activeDownload = null;
      return;
    }
    dl.status = 'error';
    dl.error = dl.error || (err && err.message) || 'Download failed.';
    reportProgressFor(dl);
  }
}

async function runBufferDownload(downloadId, buffer, filename) {
  const dl = {
    id: downloadId,
    url: 'blob:',
    filename: filename,
    status: 'merging',
    completed: 1,
    total: 1,
    percent: 100,
    totalDurationSec: 0,
    downloadedDurationSec: 0,
    totalDurationFormatted: '',
    downloadedDurationFormatted: '',
    error: null,
    totalBytes: buffer.byteLength || 0
  };
  activeDownloadsMap.set(downloadId, dl);
  activeDownload = dl;
  reportProgressFor(dl);

  try {
    const mergedBlob = new Blob([buffer], { type: mimeForContainer(filename) });
    dl.totalBytes = mergedBlob.size;
    dl.status = 'merging';
    reportProgressFor(dl);

    const blobUrl = URL.createObjectURL(mergedBlob);
    try {
      await deliverDownload(blobUrl, filename, downloadId, mergedBlob);
    } finally {
      releaseBlobUrlLater(blobUrl);
    }

    dl.status = 'completed';
    dl.percent = 100;
    reportProgressFor(dl);
    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_DOWNLOAD_COMPLETE',
      downloadId: downloadId,
      filename: filename,
      url: 'blob:',
      size: formatBytes(mergedBlob.size),
      duration: 'Blob'
    });
  } catch (err) {
    dl.status = 'error';
    dl.error = err.message || 'Blob save failed';
    reportProgressFor(dl);
  }
}

/** Basic DASH/MPD: SegmentTemplate ($Number$) or SegmentList → fMP4 concat */
function parseDashMpd(xmlText, mpdUrl) {
  const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('Invalid MPD playlist.');

  const baseEl = doc.querySelector('BaseURL');
  let baseUrl = mpdUrl;
  try {
    if (baseEl && baseEl.textContent) baseUrl = new URL(baseEl.textContent.trim(), mpdUrl).href;
  } catch (e) {}

  const reps = Array.from(doc.querySelectorAll('Representation'));
  let best = null;
  let bestBw = -1;
  let sawEncrypted = false;
  for (const rep of reps) {
    const mime = (rep.getAttribute('mimeType') || rep.parentElement?.getAttribute('mimeType') || '').toLowerCase();
    const contentType = (rep.parentElement?.getAttribute('contentType') || '').toLowerCase();
    const isVideo = mime.includes('video') || contentType === 'video' || (!mime && !contentType);
    if (!isVideo && mime.includes('audio')) continue;
    // Never pick an encrypted representation - the result could never be played
    if (isRepresentationEncrypted(rep)) {
      sawEncrypted = true;
      continue;
    }
    const bw = parseInt(rep.getAttribute('bandwidth') || '0', 10);
    if (bw >= bestBw) {
      bestBw = bw;
      best = rep;
    }
  }
  if (!best) {
    if (sawEncrypted) throw new Error(DRM_PROTECTED_ERROR);
    throw new Error('No video representation found in MPD.');
  }

  const adapt = best.parentElement;
  const segmentTemplate =
    best.querySelector('SegmentTemplate') ||
    (adapt && adapt.querySelector('SegmentTemplate')) ||
    doc.querySelector('SegmentTemplate');
  const segmentList =
    best.querySelector('SegmentList') ||
    (adapt && adapt.querySelector('SegmentList'));

  const urls = [];
  const pushUrl = (u) => {
    try { urls.push(new URL(u, baseUrl).href); } catch (e) {}
  };

  if (segmentTemplate) {
    const media = segmentTemplate.getAttribute('media') || '';
    const init = segmentTemplate.getAttribute('initialization') || '';
    const startNumber = parseInt(segmentTemplate.getAttribute('startNumber') || '1', 10);
    const timescale = parseInt(segmentTemplate.getAttribute('timescale') || '1', 10) || 1;
    const duration = parseInt(segmentTemplate.getAttribute('duration') || '0', 10);
    const repId = best.getAttribute('id') || '';
    const bandwidth = best.getAttribute('bandwidth') || '';

    const fill = (tpl, n) => tpl
      .replace(/\$RepresentationID\$/g, repId)
      .replace(/\$Bandwidth\$/g, bandwidth)
      .replace(/\$Number(%0(\d+)d)?\$/g, (_, _p, pad) => {
        const num = String(n);
        return pad ? num.padStart(parseInt(pad, 10), '0') : num;
      })
      .replace(/\$Time\$/g, String((n - startNumber) * duration));

    if (init) pushUrl(fill(init, startNumber));

    let count = 0;
    const timeline = segmentTemplate.querySelector('SegmentTimeline');
    if (timeline) {
      let n = startNumber;
      let t = 0;
      for (const s of timeline.querySelectorAll('S')) {
        const d = parseInt(s.getAttribute('d') || '0', 10);
        const r = parseInt(s.getAttribute('r') || '0', 10);
        const tAttr = s.getAttribute('t');
        if (tAttr != null) t = parseInt(tAttr, 10);
        const repeats = r + 1;
        for (let i = 0; i < repeats; i++) {
          const tpl = media.replace(/\$Time\$/g, String(t)).replace(/\$Number(%0(\d+)d)?\$/g, (_, _p, pad) => {
            const num = String(n);
            return pad ? num.padStart(parseInt(pad, 10), '0') : num;
          }).replace(/\$RepresentationID\$/g, repId).replace(/\$Bandwidth\$/g, bandwidth);
          pushUrl(tpl);
          t += d;
          n++;
          count++;
          if (count > 20000) break;
        }
      }
    } else if (duration > 0) {
      // Estimate from Period/@duration (PT#H#M#S) or cap
      let periodSec = 0;
      const period = doc.querySelector('Period');
      const durAttr = (period && period.getAttribute('duration')) || doc.documentElement.getAttribute('mediaPresentationDuration') || '';
      const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?/.exec(durAttr);
      if (m) {
        periodSec = (parseInt(m[1] || '0', 10) * 3600) + (parseInt(m[2] || '0', 10) * 60) + parseFloat(m[3] || '0');
      }
      const segDurSec = duration / timescale;
      const est = periodSec > 0 ? Math.ceil(periodSec / segDurSec) : 300;
      const maxSeg = Math.min(Math.max(est, 1), 20000);
      for (let n = startNumber; n < startNumber + maxSeg; n++) {
        pushUrl(fill(media, n));
      }
    } else {
      throw new Error('DASH SegmentTemplate without duration/timeline is not supported.');
    }
  } else if (segmentList) {
    const init = segmentList.querySelector('Initialization');
    if (init && init.getAttribute('sourceURL')) pushUrl(init.getAttribute('sourceURL'));
    for (const seg of segmentList.querySelectorAll('SegmentURL')) {
      const u = seg.getAttribute('media') || seg.getAttribute('sourceURL');
      if (u) pushUrl(u);
    }
  } else {
    // Single BaseURL file
    const repBase = best.querySelector('BaseURL');
    if (repBase && repBase.textContent) {
      pushUrl(repBase.textContent.trim());
    } else {
      throw new Error('Unsupported DASH structure (need SegmentTemplate or SegmentList).');
    }
  }

  if (urls.length === 0) throw new Error('No DASH segments found.');
  return urls;
}

async function runDashDownload(downloadId, mpdUrl, filename, pageReferer) {
  const dl = {
    id: downloadId,
    url: mpdUrl,
    filename: filename,
    status: 'downloading',
    completed: 0,
    total: 0,
    percent: 0,
    totalDurationSec: 0,
    downloadedDurationSec: 0,
    totalDurationFormatted: '',
    downloadedDurationFormatted: '',
    error: null,
    totalBytes: 0
  };
  activeDownloadsMap.set(downloadId, dl);
  activeDownload = dl;
  reportProgressFor(dl);
  const fetchSignal = getAbortSignal(downloadId);
  const refererOpt = { pageReferer: pageReferer || null };

  try {
    if (!await waitIfPaused(dl)) return;
    const res = await fetchWithReferer(mpdUrl, { signal: fetchSignal, ...refererOpt });
    if (!res.ok) throw new Error('Could not fetch MPD playlist.');
    const xmlText = await res.text();
    if (dl.status === 'cancelled') return;

    const segmentUrls = parseDashMpd(xmlText, mpdUrl);
    const total = segmentUrls.length;
    dl.total = total;
    reportProgressFor(dl);

    // Probe the init segment before pulling the rest of the stream. It is only a
    // few KB, and it tells us straight away whether the payload is encrypted -
    // otherwise a 2 hour stream would download gigabytes of unusable video before
    // anything realises the result cannot be played. If the probe itself fails we
    // carry on and let the post-download check catch it.
    if (total > 1) {
      let probe = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await fetchWithReferer(segmentUrls[0], { cache: 'no-store', signal: fetchSignal, ...refererOpt });
          if (r.ok) { probe = await r.arrayBuffer(); break; }
        } catch (e) {
          if (e && e.name === 'AbortError') throw e;
        }
        if (attempt < 2) await sleepMs(300 * (attempt + 1));
      }
      if (isEncryptedFmp4(probe)) throw new Error(DRM_PROTECTED_ERROR);
    }

    const buffers = new Array(total);
    let completed = 0;
    let totalLoadedBytes = 0;
    let cursor = 0;
    const concurrency = Math.min(4, total);

    async function fetchSeg(idx, attempts) {
      let left = attempts;
      while (left > 0) {
        await syncDownloadControlFromSession(dl);
        if (dl.status === 'cancelled') return false;
        if (dl.status === 'paused') {
          if (!await waitIfPaused(dl)) return false;
          left = attempts;
        }
        try {
          const r = await fetchWithReferer(segmentUrls[idx], {
            cache: 'no-store', signal: fetchSignal, ...refererOpt
          });
          if (!r.ok) throw new Error(`DASH segment ${idx} failed (HTTP ${r.status})`);
          const ab = await r.arrayBuffer();
          if (dl.status === 'cancelled') return false;
          if (!buffers[idx]) {
            buffers[idx] = ab;
            completed++;
            totalLoadedBytes += ab.byteLength || 0;
            dl.completed = completed;
            dl.percent = Math.min(100, Math.round((completed / total) * 100));
            dl.totalBytes = totalLoadedBytes;
            reportProgressFor(dl);
          }
          return true;
        } catch (e) {
          if (e && e.name === 'AbortError') return false;
          left--;
          if (left > 0) await sleepMs(400 * (attempts - left) + 100);
        }
      }
      return false;
    }

    async function worker() {
      while (true) {
        if (dl.status === 'cancelled') return;
        const idx = cursor++;
        if (idx >= total) return;
        await fetchSeg(idx, 5);
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    let missing = [];
    for (let i = 0; i < total; i++) if (!buffers[i]) missing.push(i);
    if (missing.length && dl.status !== 'cancelled') {
      for (const idx of missing) {
        await fetchSeg(idx, 8);
      }
    }
    if (dl.status === 'cancelled') {
      activeDownloadsMap.delete(downloadId);
      cleanupDownloadAbort(downloadId);
      return;
    }
    missing = [];
    for (let i = 0; i < total; i++) if (!buffers[i]) missing.push(i);
    if (missing.length) throw new Error(`DASH segment ${missing[0]} fetch failed (${missing.length} missing)`);

    // The MPD may not declare ContentProtection even when the payload is
    // encrypted, so check the init segment we actually received (buffers[0])
    if (isEncryptedFmp4(buffers[0])) throw new Error(DRM_PROTECTED_ERROR);

    dl.status = 'merging';
    dl.percent = 100;
    reportProgressFor(dl);

    const mergedBlob = new Blob(buffers.filter(Boolean), { type: 'video/mp4' });
    dl.totalBytes = mergedBlob.size;
    await assertPlayableBlob(mergedBlob);
    const blobUrl = URL.createObjectURL(mergedBlob);
    const savedFilename = filename.toLowerCase().endsWith('.mp4') ? filename : filename.replace(/\.\w+$/, '') + '.mp4';
    try {
      await deliverDownload(blobUrl, savedFilename, downloadId, mergedBlob);
    } finally {
      releaseBlobUrlLater(blobUrl);
    }

    dl.status = 'completed';
    reportProgressFor(dl);
    cleanupDownloadAbort(downloadId);
    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_DOWNLOAD_COMPLETE',
      downloadId,
      filename: savedFilename,
      url: mpdUrl,
      size: formatBytes(mergedBlob.size),
      duration: 'DASH'
    });
  } catch (err) {
    console.error('[FVD Offscreen] DASH error:', err);
    cleanupDownloadAbort(downloadId);
    if (dl.status === 'cancelled' || (err && err.name === 'AbortError')) {
      activeDownloadsMap.delete(downloadId);
      return;
    }
    dl.status = 'error';
    dl.error = err && err.message ? err.message : 'DASH download failed.';
    reportProgressFor(dl);
  }
}

async function runGenericDownload(downloadId, fileUrl, filename, pageReferer, tabId) {
  const dl = {
    id: downloadId,
    url: fileUrl,
    filename: filename,
    status: 'downloading',
    completed: 0,
    total: 1,
    percent: 0,
    totalDurationSec: 0,
    downloadedDurationSec: 0,
    totalDurationFormatted: '',
    downloadedDurationFormatted: '',
    error: null,
    totalBytes: 0
  };
  activeDownloadsMap.set(downloadId, dl);
  activeDownload = dl;
  reportProgressFor(dl);

  let fakeTimer = null;
  const fetchSignal = getAbortSignal(downloadId);
  try {
    if (!await waitIfPaused(dl)) return;
    await primeStreamRefererHosts(downloadId, [hostOfStreamUrl(fileUrl)], pageReferer);

    let res = await fetchWithReferer(fileUrl, {
      cache: 'no-store',
      signal: fetchSignal,
      pageReferer: pageReferer || null
    });
    const firstCt = (res.headers.get('content-type') || '').toLowerCase();
    // If blocked (403/401) or answered with an HTML hotlink page, ask background to
    // resolve any redirect hop and attach the page Referer to the final CDN host.
    if ((!res.ok || firstCt.includes('text/html')) && pageReferer) {
      const resolvedHost = await askBackgroundToResolveStreamHost(downloadId, fileUrl, pageReferer);
      if (resolvedHost) {
        res = await fetchWithReferer(fileUrl, {
          cache: 'no-store',
          signal: fetchSignal,
          pageReferer: pageReferer || null
        });
      }
    }
    if (!res.ok) throw new Error(`Could not fetch file (HTTP ${res.status})`);
    if (dl.status === 'cancelled') return;

    const ct = (res.headers.get('content-type') || '').toLowerCase();
    const finalUrl = res.url || fileUrl;
    if (ct.includes('mpegurl') || /\.m3u8?(\?|#|$)/i.test(finalUrl)) {
      activeDownloadsMap.delete(downloadId);
      await runHlsDownload(downloadId, finalUrl, filename, pageReferer, tabId);
      return;
    }
    if (ct.includes('dash+xml') || /\.mpd(\?|#|$)/i.test(finalUrl)) {
      activeDownloadsMap.delete(downloadId);
      await runDashDownload(downloadId, finalUrl, filename, pageReferer);
      return;
    }
    if (ct.includes('text/html') || ct.includes('application/xhtml')) {
      throw new Error('The site returned an HTML page instead of the video');
    }

    const contentLength = parseInt(res.headers.get('content-length') || '0', 10);
    const hasLength = contentLength > 0;
    const total = hasLength ? contentLength : 0;
    dl.isDirect = true;
    dl.downloadTotalBytes = total;
    dl.total = hasLength ? total : 1;

    const reader = res.body ? res.body.getReader() : null;
    const chunks = [];
    let received = 0;
    const startedAt = Date.now();
    let lastReportAt = 0;

    if (reader) {
      while (true) {
        await syncDownloadControlFromSession(dl);
        if (dl.status === 'cancelled') {
          try { await reader.cancel(); } catch(e) {}
          return;
        }
        if (dl.status === 'paused') {
          if (!await waitIfPaused(dl)) return;
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          received += value.byteLength;
          dl.totalBytes = received;
          dl.completed = 1;
          const now = Date.now();
          if (hasLength) {
            dl.percent = Math.min(99, Math.round((received / total) * 100));
            const elapsedSec = (now - startedAt) / 1000;
            if (elapsedSec >= 0.5 && received > 0 && total > received) {
              dl.etaSec = Math.max(0, Math.round((total - received) / (received / elapsedSec)));
            }
          }
          if (now - lastReportAt >= 400) {
            lastReportAt = now;
            reportProgressFor(dl);
          }
        }
      }
    } else {
      const ab = await res.arrayBuffer();
      if (dl.status === 'cancelled') return;
      if (dl.status === 'paused') { if (!await waitIfPaused(dl)) return; }
      chunks.push(new Uint8Array(ab));
      received = ab.byteLength;
      dl.totalBytes = received;
    }

    if (fakeTimer) { clearInterval(fakeTimer); fakeTimer = null; }
    if (dl.status === 'cancelled') return;
    if (dl.status === 'paused') { if (!await waitIfPaused(dl)) return; }

    // Merge chunks -> Blob (alltid video/mp4 för "spara som video")
    dl.status = 'merging';
    dl.percent = 100;
    reportProgressFor(dl);

    // Bygg Blob – behåll original container-typ via filändelse
    const blobParts = chunks.map(c => c instanceof Uint8Array ? c : new Uint8Array(c));
    const mergedBlob = new Blob(blobParts, { type: mimeForContainer(filename) });

    // Sniff the first bytes: never save a 2KB HTML error page or raw #EXTM3U playlist as .mp4!
    if (mergedBlob.size > 0 && mergedBlob.size < 256 * 1024) {
      const headText = (await mergedBlob.slice(0, 256).text()).trimStart();
      if (headText.startsWith('#EXTM3U')) {
        activeDownloadsMap.delete(downloadId);
        await runHlsDownload(downloadId, finalUrl, filename, pageReferer, tabId);
        return;
      }
      if (/^<\?xml[\s\S]*?<MPD\b|^<MPD\b/i.test(headText)) {
        activeDownloadsMap.delete(downloadId);
        await runDashDownload(downloadId, finalUrl, filename, pageReferer);
        return;
      }
      if (/^(<!doctype\s+html|<html\b|<head\b|<body\b|<script\b)/i.test(headText)) {
        throw new Error('The site returned an HTML page instead of the video');
      }
    }

    dl.totalBytes = mergedBlob.size;
    console.log(`[FVD Offscreen] Generic merged ${mergedBlob.size} bytes`);

    const blobUrl = URL.createObjectURL(mergedBlob);
    try {
      await deliverDownload(blobUrl, filename, downloadId, mergedBlob);
    } finally {
      releaseBlobUrlLater(blobUrl);
    }

    dl.status = 'completed';
    dl.percent = 100;
    reportProgressFor(dl);
    cleanupDownloadAbort(downloadId);
    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_DOWNLOAD_COMPLETE',
      downloadId: downloadId,
      filename: filename,
      url: fileUrl,
      size: formatBytes(mergedBlob.size),
      duration: dl.totalDurationFormatted || 'Video'
    });
  } catch (err) {
    cleanupDownloadAbort(downloadId);
    console.error('[FVD Offscreen] Generic error:', err);
    if (dl.status === 'cancelled' || err.name === 'AbortError') {
      activeDownloadsMap.delete(downloadId);
      return;
    }
    dl.status = 'error';
    dl.error = err.message || 'Download failed';
    reportProgressFor(dl);
  } finally {
    // Every early return (cancel, pause abort, HTML page) used to leave the 350 ms fake
    // progress interval alive for the lifetime of the document.
    if (fakeTimer) { clearInterval(fakeTimer); fakeTimer = null; }
  }
}

function reportProgressFor(dl) {
  if (!dl) return;
  activeDownload = dl;
  if (!FVD_DL_API) reportEngineProgress(dl);
  chrome.runtime.sendMessage({
    type: 'OFFSCREEN_PROGRESS',
    state: { ...dl }
  }).catch(() => {});
}

function reportProgress() {
  if (!activeDownload) return;
  reportProgressFor(activeDownload);
}

// ============================================================
// PARALLEL CHUNK DOWNLOADER
// Splits the file into N equal byte-ranges and fetches them
// simultaneously. All chunks are concatenated in order into a
// single Blob so the user always gets one complete file.
//
// threads=1  → Normal speed  (single connection, same as generic)
// threads=4  → Fast (Free + sponsor click)
// threads=8  → Pro (fastest, no sponsor)
// ============================================================
async function runChunkedDownload(downloadId, fileUrl, filename, pageReferer, threads, tabId) {
  const numThreads = Math.max(1, Math.min(threads || 1, 16));

  const dl = {
    id: downloadId,
    url: fileUrl,
    filename: filename,
    status: 'downloading',
    completed: 0,
    total: 1,
    percent: 0,
    totalDurationSec: 0,
    downloadedDurationSec: 0,
    totalDurationFormatted: '',
    downloadedDurationFormatted: '',
    error: null,
    totalBytes: 0
  };
  activeDownloadsMap.set(downloadId, dl);
  activeDownload = dl;
  reportProgressFor(dl);

  const fetchSignal = getAbortSignal(downloadId);
  // A chunk that fails rejects Promise.all while its siblings keep reading. This controller
  // stops them, so an abandoned run cannot keep burning bandwidth or writing progress on top
  // of the single-stream fallback that has already taken over.
  const chunkAbort = new AbortController();
  const abortChunks = () => { try { chunkAbort.abort(); } catch (e) {} };
  try { fetchSignal.addEventListener('abort', abortChunks, { once: true }); } catch (e) {}
  let merged = false;

  try {
    await primeStreamRefererHosts(downloadId, [hostOfStreamUrl(fileUrl)], pageReferer);
    // ── Step 1: HEAD request to probe file size & Range support ──
    let contentLength = 0;
    let supportsRanges = false;

    try {
      const headRes = await fetchWithReferer(fileUrl, {
        method: 'HEAD',
        cache: 'no-store',
        signal: fetchSignal,
        pageReferer: pageReferer || null
      });
      const headCt = (headRes.headers.get('content-type') || '').toLowerCase();
      contentLength = parseInt(headRes.headers.get('content-length') || '0', 10);
      const acceptRanges = headRes.headers.get('accept-ranges') || '';
      const isTextOrPlaylist = headCt.includes('text/html') || headCt.includes('mpegurl') || headCt.includes('dash+xml') || headCt.includes('text/plain');
      supportsRanges = !isTextOrPlaylist && acceptRanges.toLowerCase() === 'bytes' && contentLength > 0;
    } catch (e) {
      // HEAD failed or no CORS — fall back to single stream
      supportsRanges = false;
    }

    // ── Step 2: If Range not supported or single thread, fall back to stream ──
    if (!supportsRanges || numThreads === 1) {
      console.log(`[FVD Chunked] Range not supported or threads=1 → single stream`);
      // Reuse runGenericDownload directly
      activeDownloadsMap.delete(downloadId);
      await runGenericDownload(downloadId, fileUrl, filename, pageReferer, tabId);
      return;
    }

    console.log(`[FVD Chunked] Splitting ${contentLength} bytes into ${numThreads} parallel chunks`);

    // ── Step 3: Split file into N byte ranges ──
    const chunkSize = Math.ceil(contentLength / numThreads);
    const ranges = [];
    for (let i = 0; i < numThreads; i++) {
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize - 1, contentLength - 1);
      ranges.push({ start, end, index: i });
    }

    // ── Step 4: Fetch all chunks in parallel ──
    const chunkBuffers = new Array(numThreads).fill(null);
    let bytesReceived = 0;
    dl.isDirect = true;
    dl.downloadTotalBytes = contentLength;
    const chunkStartedAt = Date.now();
    let lastChunkReportAt = 0;

    const updateChunkProgress = () => {
      const now = Date.now();
      dl.totalBytes = bytesReceived;
      dl.percent = Math.min(99, Math.round((bytesReceived / contentLength) * 100));
      const elapsedSec = (now - chunkStartedAt) / 1000;
      if (elapsedSec >= 0.5 && bytesReceived > 0 && contentLength > bytesReceived) {
        dl.etaSec = Math.max(0, Math.round((contentLength - bytesReceived) / (bytesReceived / elapsedSec)));
      }
      if (now - lastChunkReportAt >= 400) {
        lastChunkReportAt = now;
        reportProgressFor(dl);
      }
    };

    const fetchChunk = async ({ start, end, index }) => {
      const chunkRes = await fetchWithReferer(fileUrl, {
        cache: 'no-store',
        signal: chunkAbort.signal,
        pageReferer: pageReferer || null,
        headers: { 'Range': `bytes=${start}-${end}` }
      });
      // 200 means the server ignored Range and sent the WHOLE file. Accepting that stored the
      // complete video in every chunk, and the merge produced N copies of the file.
      if (chunkRes.status !== 206) {
        throw new Error(chunkRes.status === 200
          ? 'RANGE_IGNORED:' + index
          : `Chunk ${index} failed (HTTP ${chunkRes.status})`);
      }

      const reader = chunkRes.body ? chunkRes.body.getReader() : null;
      const parts = [];
      if (reader) {
        while (true) {
          if (dl.status === 'cancelled') { try { await reader.cancel(); } catch(e){} return; }
          if (dl.status === 'paused') { if (!await waitIfPaused(dl)) return; }
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            parts.push(value);
            bytesReceived += value.byteLength;
            updateChunkProgress();
          }
        }
      } else {
        const ab = await chunkRes.arrayBuffer();
        parts.push(new Uint8Array(ab));
        bytesReceived += ab.byteLength;
        updateChunkProgress();
      }
      // Concatenate this chunk's parts into one Uint8Array
      const totalLen = parts.reduce((s, p) => s + p.byteLength, 0);
      const buf = new Uint8Array(totalLen);
      let offset = 0;
      for (const p of parts) {
        buf.set(p instanceof Uint8Array ? p : new Uint8Array(p), offset);
        offset += p.byteLength;
      }
      const expected = end - start + 1;
      if (buf.byteLength !== expected) {
        throw new Error(`Chunk ${index} incomplete (${buf.byteLength} of ${expected} bytes)`);
      }
      chunkBuffers[index] = buf;
    };

    await Promise.all(ranges.map(fetchChunk));

    if (dl.status === 'cancelled') return;
    if (chunkBuffers.some((part) => !part)) {
      throw new Error('One or more parts of the file did not arrive');
    }

    // ── Step 5: Merge all chunks IN ORDER into a single Blob ──
    dl.status = 'merging';
    dl.percent = 100;
    reportProgressFor(dl);

    const mergedBlob = new Blob(chunkBuffers.filter(Boolean), { type: mimeForContainer(filename) });
    dl.totalBytes = mergedBlob.size;
    merged = true;
    console.log(`[FVD Chunked] Merged ${numThreads} chunks → ${mergedBlob.size} bytes`);

    // ── Step 6: Deliver as single file download ──
    const blobUrl = URL.createObjectURL(mergedBlob);
    try {
      await deliverDownload(blobUrl, filename, downloadId, mergedBlob);
    } finally {
      releaseBlobUrlLater(blobUrl);
    }

    dl.status = 'completed';
    dl.percent = 100;
    reportProgressFor(dl);
    cleanupDownloadAbort(downloadId);
    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_DOWNLOAD_COMPLETE',
      downloadId: downloadId,
      filename: filename,
      url: fileUrl,
      size: formatBytes(mergedBlob.size),
      duration: dl.totalDurationFormatted || 'Video'
    });

  } catch (err) {
    abortChunks();
    cleanupDownloadAbort(downloadId);
    const message = err && err.message ? err.message : '';
    console.error('[FVD Chunked] Error:', err);
    if (dl.status === 'cancelled') {
      activeDownloadsMap.delete(downloadId);
      return;
    }
    // The bytes are already merged: only the save failed. Downloading the whole file again
    // would be pure waste, so surface the save error instead of restarting from byte zero.
    if (merged) {
      dl.status = 'error';
      dl.error = message || 'The file was downloaded but could not be saved.';
      reportProgressFor(dl);
      return;
    }
    if (err && err.name === 'AbortError') {
      activeDownloadsMap.delete(downloadId);
      return;
    }
    // Fallback: retry as single stream. A server that ignores Range lands here too.
    console.warn('[FVD Chunked] Falling back to single-stream download');
    activeDownloadsMap.delete(downloadId);
    await runGenericDownload(downloadId, fileUrl, filename, pageReferer, tabId);
  } finally {
    try { fetchSignal.removeEventListener('abort', abortChunks); } catch (e) {}
  }
}

// Listen for commands from background. On Firefox for Android the iframe inside the
// background page cannot save anything, so it stands down and the engine tab that
// background.js opens handles the download instead - otherwise every download would run
// twice, in two contexts at once.
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!FVD_ENGINE_ACTIVE) return false;
  if (message.type === 'START_OFFSCREEN_HLS') {
    const { downloadId, url, filename, pageReferer, tabId } = message;
    runHlsDownload(downloadId, url, filename, pageReferer || null, tabId != null ? tabId : null);
    sendResponse({ status: 'started' });
  } else if (message.type === 'START_OFFSCREEN_DASH') {
    const { downloadId, url, filename, pageReferer } = message;
    runDashDownload(downloadId, url, filename, pageReferer || null);
    sendResponse({ status: 'started' });
  } else if (message.type === 'START_OFFSCREEN_GENERIC') {
    const { downloadId, url, filename, pageReferer, tabId } = message;
    runGenericDownload(downloadId, url, filename, pageReferer || null, tabId != null ? tabId : null);
    sendResponse({ status: 'started' });
  } else if (message.type === 'START_OFFSCREEN_CHUNKED') {
    const { downloadId, url, filename, pageReferer, threads, tabId } = message;
    runChunkedDownload(downloadId, url, filename, pageReferer || null, threads || 4, tabId != null ? tabId : null);
    sendResponse({ status: 'started' });
  } else if (message.type === 'START_OFFSCREEN_BUFFER') {
    const { downloadId, filename, buffer } = message;
    runBufferDownload(downloadId, buffer, filename);
    sendResponse({ status: 'started' });
  } else if (message.type === 'GET_OFFSCREEN_STATUS') {
    sendResponse({ state: activeDownload });
  } else if (message.type === 'PAUSE_OFFSCREEN_DOWNLOAD' || message.type === 'PAUSE_OFFSCREEN_HLS') {
    const dl = getDl(message.downloadId);
    if (dl && dl.status === 'downloading') {
      dl.status = 'paused';
      reportProgressFor(dl);
    }
    sendResponse({ status: 'ok' });
  } else if (message.type === 'RESUME_OFFSCREEN_DOWNLOAD' || message.type === 'RESUME_OFFSCREEN_HLS') {
    const dl = getDl(message.downloadId);
    if (dl && dl.status === 'paused') {
      dl.status = 'downloading';
      reportProgressFor(dl);
    }
    sendResponse({ status: 'ok' });
  } else if (message.type === 'CANCEL_OFFSCREEN_DOWNLOAD' || message.type === 'CANCEL_OFFSCREEN_HLS') {
    const dl = getDl(message.downloadId);
    if (dl) {
      dl.status = 'cancelled';
      abortDownloadFetches(message.downloadId);
      reportProgressFor(dl);
      setTimeout(() => {
        activeDownloadsMap.delete(message.downloadId);
        cleanupDownloadAbort(message.downloadId);
        if (activeDownload && activeDownload.id === message.downloadId) {
          const remaining = Array.from(activeDownloadsMap.values()).pop() || null;
          activeDownload = remaining;
        }
      }, 300);
    }
    sendResponse({ status: 'cancelled' });
  } else if (message.type === 'GET_ALL_OFFSCREEN') {
    sendResponse({ states: Array.from(activeDownloadsMap.values()) });
  }
  // Every branch above answers synchronously. Returning true for an unknown message kept a
  // message port open that never answered (the sender then saw "The message port closed
  // before a response was received"), so unmatched types are declined here.
  return false;
});
