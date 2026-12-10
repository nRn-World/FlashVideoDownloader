// Flash Video Downloader - Background Service Worker (v3.5.4)
// HLS downloads are delegated to offscreen.js which has full DOM/Blob/ObjectURL access.

importScripts('platform.js');
importScripts('blocked-hosts.js');
importScripts('license.js');
importScripts('terms-gate.js');

// Firefox for Android has no downloads API (Mozilla bug 1538348). platform.js owns
// that capability check; the fallback below repeats it only so this file also runs
// when it is loaded on its own, and so a test can drive the flag through a chrome stub.
const FVD_DL_API = typeof FVD_HAS_DOWNLOADS_API === 'undefined'
  ? (typeof chrome !== 'undefined' && !!chrome.downloads && typeof chrome.downloads.download === 'function')
  : FVD_HAS_DOWNLOADS_API;

// Shown only if a save is attempted with no download manager to hand it to.
const NO_DOWNLOAD_MANAGER = 'This browser does not let an extension save the file itself, so the file has to be saved from the download tab.';

const tabMedia = new Map();
const activeDownloads = new Map();
const cleanupScheduled = new Set();
const chromeDownloadMap = new Map(); // chrome.downloads id -> extension download id
const extIdToChromeDl = new Map(); // extension download id -> chrome.downloads id
const pendingBatchQueue = []; // items waiting for a free slot; mirrored into session storage
const batchDownloadIds = new Set(); // ids that came from a batch, so they open no success tab

function urlHasExt(urlLower, ext) {
  // Allow trailing slash after extension (common on KVS tube sites: .../720p.mp4/)
  return new RegExp(
    `\\.${ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\/*(?:\\?|#|$)|\\/+)`,
    'i'
  ).test(urlLower);
}

// Media file extensions - utökad för alla tillåtna videokällor (sparas alltid som video)
const MEDIA_EXTENSIONS = [
  'mp4', 'm4v', 'm4s', 'fmp4', 'cmfv', 'cmfa',
  'webm', 'flv', 'f4v',
  'm3u8', 'm3u',
  'mpd',
  'ts', 'm2ts', 'mts',
  'mov', 'avi', 'mkv', 'ogv', '3gp', '3g2', 'wmv', 'av1', 'hevc', 'vob',
  'mp3', 'm4a', 'aac', 'wav', 'ogg', 'opus', 'flac', 'wma'
];

// Riktiga videobehållare. En URL som pekar på en av dessa är en äkta videofil och
// ska aldrig filtreras bort bara för att sökvägen råkar innehålla /preview/ eller /poster/.
const VIDEO_CONTAINER_EXTENSIONS = [
  'mp4', 'm4v', 'webm', 'mov', 'mkv', 'avi', 'flv', 'f4v',
  'ogv', 'ogm', '3gp', '3g2', 'wmv', 'asf', 'vob', 'm2v', 'divx',
  'mts', 'm2ts', 'mpg', 'mpeg', 'ts', 'm4s', 'fmp4', 'av1', 'hevc', 'h264', 'h265'
];

// Media MIME types - även generiska där filnamn indikerar video
const MEDIA_MIME_TYPES = [
  'video/', 'audio/',
  'application/x-mpegurl', 'application/vnd.apple.mpegurl',
  'application/dash+xml', 'application/vnd.ms-sstr+xml',
  'application/octet-stream', 'binary/octet-stream'
];

function formatBytes(bytes) {
  if (!bytes || isNaN(bytes) || bytes <= 0) return '';
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${sizes[i]}`;
}

function getFormat(url, contentType) {
  const urlLower = (url || '').toLowerCase();
  // Prioritera streaming-manifest (exakta filändelser – undvik att .fmp4 matchar .mp4)
  if (urlHasExt(urlLower, 'm3u8') || urlHasExt(urlLower, 'm3u') || (contentType && contentType.includes('mpegurl'))) return 'M3U8';
  if (urlHasExt(urlLower, 'mpd') || (contentType && contentType.includes('dash+xml'))) return 'MPD';
  for (const ext of MEDIA_EXTENSIONS) {
    if (urlHasExt(urlLower, ext)) return ext.toUpperCase();
  }
  if (contentType) {
    if (contentType.includes('mp4')) return 'MP4';
    if (contentType.includes('webm')) return 'WEBM';
    if (contentType.includes('mpegurl') || contentType.includes('m3u8')) return 'M3U8';
    if (contentType.includes('dash+xml')) return 'MPD';
    if (contentType.includes('flv')) return 'FLV';
    if (contentType.includes('quicktime') || contentType.includes('mov')) return 'MOV';
    if (contentType.includes('x-matroska') || contentType.includes('mkv')) return 'MKV';
    if (contentType.includes('mp3') || contentType.includes('mpeg')) return 'MP3';
    if (contentType.includes('ogg')) return 'OGG';
    if (contentType.includes('video/')) return 'MP4';
    if (contentType.includes('audio/')) return 'MP3';
  }
  return 'MP4';
}

function getCleanFilename(url, headerFilename, contentType) {
  let baseName = '';
  if (headerFilename) {
    baseName = headerFilename;
  } else {
    try {
      const workUrl = url.startsWith('blob:') ? url.slice(5) : url;
      const urlObj = new URL(workUrl);
      // Strip trailing slashes so .../720p.mp4/ still yields 720p.mp4
      const path = urlObj.pathname.replace(/\/+$/, '');
      let rawFilename = path.substring(path.lastIndexOf('/') + 1);
      if (rawFilename) baseName = decodeURIComponent(rawFilename.split('?')[0]);
    } catch (e) {}
  }

  if (!baseName || baseName.length < 2 || baseName === 'videoplayback' || baseName.startsWith('segment') || baseName.startsWith('master') || baseName.startsWith('index') || baseName.startsWith('playlist') || baseName.startsWith('chunk') || baseName.startsWith('frag') || baseName === 'get_file') {
    baseName = `video_${Date.now().toString().slice(-4)}`;
  }

  baseName = baseName.replace(/[/\\?%*:|"<>]/g, '_').replace(/\s+/g, ' ').trim();
  baseName = baseName.replace(/^[._]+|[._]+$/g, '').trim();
  if (baseName.length > 180) baseName = baseName.substring(0, 180).trim();
  baseName = baseName.replace(/\.(php|aspx|asp|jsp|html|htm|bin|do|cgi|axd|mpd)$/i, '');

  const hasKnownMediaExt = MEDIA_EXTENSIONS.some(ext => baseName.toLowerCase().endsWith('.' + ext));
  // Alla tillåtna källor sparas som video (.mp4) för maximal kompatibilitet, utom ren audio
  if (!hasKnownMediaExt) {
    const urlLower = (url || '').toLowerCase();
    const mimeLower = (contentType || '').toLowerCase();
    // behåll audio som mp3, annars alltid mp4
    const isAudioOnly = mimeLower.includes('audio/') && !mimeLower.includes('video') && !urlLower.includes('.mp4') && !urlLower.includes('.m3u8') && !urlLower.includes('.mpd') && !urlLower.includes('video');
    if (isAudioOnly) {
      baseName = `${baseName}.mp3`;
    } else {
      baseName = `${baseName}.mp4`;
    }
  } else {
    // Normalisera streaming-manifest till .mp4 så användaren får en spelbar video
    if (baseName.toLowerCase().endsWith('.m3u8') || baseName.toLowerCase().endsWith('.m3u') || baseName.toLowerCase().endsWith('.mpd')) {
      baseName = baseName.replace(/\.(m3u8|m3u|mpd)$/i, '.mp4');
    } else if (baseName.toLowerCase().endsWith('.ts') || baseName.toLowerCase().endsWith('.m4s') || baseName.toLowerCase().endsWith('.fmp4')) {
      baseName = baseName.replace(/\.(ts|m4s|fmp4)$/i, '.mp4');
    }
  }

  return baseName;
}

function isTubeCmsVideoUrl(url) {
  const u = (url || '').toLowerCase();
  // Kernel Video Sharing / similar adult CMS delivery paths
  if (/\/get_file\//i.test(u)) return true;
  if (/\/video[_-]?file\//i.test(u)) return true;
  if (/\/contents\/videos?\//i.test(u) && /\.(mp4|webm|m3u8|mov)/i.test(u)) return true;
  // pvvstream / JWPlayer progressive CDN (ukdevilz and similar)
  if (/pvvstream\.pro\/videos\//i.test(u) && /\.mp4/i.test(u)) return true;
  if (/\/vid_\d+p\.mp4/i.test(u)) return true;
  if (/\/vid\d*\//i.test(u) && /\.mp4/i.test(u)) return true;
  return false;
}

function isStreamingSegmentUrl(url) {
  const u = (url || '').toLowerCase();
  if (/\.(ts|m4s|fmp4|cmfv|cmfa|vtt|srt)(?:\/*(?:\?|#|$)|\/+)/i.test(u)) return true;
  if (/\/(segment|segments|chunk|chunks|frag|fragment)(\/|[_-]|\d)/i.test(u)) return true;
  return false;
}

function looksLikeStreamManifest(url, contentType) {
  const u = (url || '').toLowerCase();
  const ct = (contentType || '').toLowerCase();
  if (ct.includes('mpegurl') || ct.includes('dash+xml') || ct.includes('apple.mpegurl')) return true;
  if (urlHasExt(u, 'm3u8') || urlHasExt(u, 'm3u') || urlHasExt(u, 'mpd')) return true;
  // Extension-less HLS/DASH masters common on tube CDNs
  if (/\/(playlist|master|index|manifest)(?:[_.-][^/?#]*)?(?:\?|#|$)/i.test(u) && !isStreamingSegmentUrl(u)) return true;
  if (/\/hls\/[^?#]+/i.test(u) && !isStreamingSegmentUrl(u) && !/\.(ts|m4s)(?:\?|#|$)/i.test(u)) return true;
  return false;
}

function isPreviewMediaUrl(url) {
  const u = (url || '').toLowerCase();
  // Related trailers / poster images are never download targets
  if (/\/tr_\d+p\.mp4/i.test(u)) return true;
  if (/\/preview_\d+\.(jpg|jpeg|png|webp|gif)/i.test(u)) return true;
  // Fake site-local videofile stubs (404) – ignore
  if (/\/videofile\/[^/?#]+\.mp4(?:\?|#|$)/i.test(u) && !/pvvstream\.pro/i.test(u)) return true;
  // Real video files from tube CMS / quality variants are not previews
  if (isTubeCmsVideoUrl(u)) return false;
  if (/\/vid_\d+p\.mp4/i.test(u)) return false;
  if (/\b(240p|360p|480p|720p|1080p|1440p|2160p|4k)\b/i.test(u)) return false;
  if (urlHasExt(u, 'm3u8') || urlHasExt(u, 'mpd')) return false;
  // Match preview / trailer tokens as path or query parts
  if (/(?:^|[\/_\-.?&=])(thumbnails?|preview|trailer|poster|sprite|placeholder|avatar|favicon|banner)(?:[\/_\-.?&=]|$)/i.test(u)) return true;
  return false;
}

function addMediaItem(tabId, item) {
  if (!tabId || tabId < 0) return;
  if (item.url && typeof fvdIsBlockedUrl === 'function' && fvdIsBlockedUrl(item.url)) return;
  if (!tabMedia.has(tabId)) tabMedia.set(tabId, new Map());
  const mediaMap = tabMedia.get(tabId);
  if (mediaMap.has(item.url)) {
    const existing = mediaMap.get(item.url);
    const merged = { ...existing, ...item };
    if (!item.duration && existing.duration) merged.duration = existing.duration;
    if (!item.rawSize && existing.rawSize) merged.rawSize = existing.rawSize;
    if (!item.size && existing.size) merged.size = existing.size;
    if (existing.discoveredAt && !item.discoveredAt) merged.discoveredAt = existing.discoveredAt;
    mediaMap.set(item.url, merged);
  } else {
    mediaMap.set(item.url, item);
  }
  updateBadge(tabId);
}

const tabBadgeCounts = new Map(); // tabId -> verified count

function getComputedMediaCount(tabId) {
  const mediaMap = tabMedia.get(tabId);
  if (!mediaMap || mediaMap.size === 0) return 0;
  const items = Array.from(mediaMap.values()).filter(item => {
    if (!item || !item.url) return false;
    if (isStreamingSegmentUrl(item.url)) return false;
    if (isPreviewMediaUrl(item.url)) return false;
    return true;
  });
  if (items.length === 0) return 0;

  // Real player playlist sources take priority
  const playlistItems = items.filter(i => i.fromPlaylist);
  if (playlistItems.length > 0) {
    const uniqueUrls = new Set(playlistItems.map(i => i.url));
    return uniqueUrls.size;
  }

  const uniqueUrls = new Set(items.map(i => i.url));
  return uniqueUrls.size;
}

// Progress ticks arrive many times per second, so writing the whole map on every tick
// serialises everything and lets a stale snapshot win. Writes are coalesced, and every
// terminal transition flushes immediately so a finished download is never lost.
let persistActiveTimer = null;

async function writePersistedActiveDownloads() {
  try {
    await chrome.storage.session.set({
      activeDownloads: Array.from(activeDownloads.values())
    });
  } catch (e) { /* session storage unavailable on very old Chrome */ }
}

function persistActiveDownloads() {
  if (persistActiveTimer) return;
  persistActiveTimer = setTimeout(() => {
    persistActiveTimer = null;
    writePersistedActiveDownloads();
  }, 900);
}

function persistActiveDownloadsNow() {
  if (persistActiveTimer) {
    clearTimeout(persistActiveTimer);
    persistActiveTimer = null;
  }
  return writePersistedActiveDownloads();
}

// The batch queue lives in memory, so it died with the service worker and left every
// remaining item on "queued" forever. It is mirrored into session storage on each change.
function persistBatchQueue() {
  try {
    chrome.storage.session.set({ pendingBatchQueue: pendingBatchQueue.slice() }).catch(() => {});
  } catch (e) {}
}

async function restoreActiveDownloads() {
  try {
    const data = await chrome.storage.session.get(['activeDownloads', 'pendingBatchQueue']);
    if (!data.activeDownloads || !Array.isArray(data.activeDownloads)) return;
    for (const dl of data.activeDownloads) {
      if (!dl || !dl.id) continue;
      if (dl.status === 'downloading' || dl.status === 'paused' || dl.status === 'merging') {
        dl.status = 'error';
        dl.error = 'Download interrupted (extension restarted). Please try again.';
      }
      activeDownloads.set(dl.id, dl);
    }
    // Queued items have to come back too: nothing else pumps them, so they used to stay
    // "queued" in the popup for good after the worker was stopped.
    if (Array.isArray(data.pendingBatchQueue)) {
      for (const item of data.pendingBatchQueue) {
        if (!item || !item.downloadId) continue;
        const tracked = activeDownloads.get(item.downloadId);
        if (!tracked || tracked.status !== 'queued') continue;
        if (!pendingBatchQueue.some((q) => q && q.downloadId === item.downloadId)) {
          pendingBatchQueue.push(item);
        }
      }
    }
    updateBadge();
    if (pendingBatchQueue.length) pumpBatchQueue();
  } catch (e) {}
}

let lastBadgedTabId = null;

// A tab-scoped badge outranks the global one, so a per-tab count stays on screen and
// hides download progress until it is cleared explicitly.
function clearLastTabBadge() {
  if (lastBadgedTabId == null) return;
  try { chrome.action.setBadgeText({ tabId: lastBadgedTabId, text: '' }); } catch (e) {}
  lastBadgedTabId = null;
}

function updateBadge(tabId) {
  let activeDlCount = 0;
  let pausedCount = 0;
  for (const dl of activeDownloads.values()) {
    if (dl.status === 'downloading' || dl.status === 'merging') activeDlCount++;
    if (dl.status === 'paused') pausedCount++;
  }
  if (activeDlCount > 0) {
    clearLastTabBadge();
    chrome.action.setBadgeText({ text: '⚡' });
    chrome.action.setBadgeBackgroundColor({ color: '#10b981' });
    return;
  }
  if (pausedCount > 0) {
    clearLastTabBadge();
    chrome.action.setBadgeText({ text: '⏸' });
    chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
    return;
  }
  if (tabId) {
    let count = 0;
    if (tabBadgeCounts.has(tabId)) {
      count = tabBadgeCounts.get(tabId);
    } else {
      count = getComputedMediaCount(tabId);
    }
    if (count > 0) {
      lastBadgedTabId = tabId;
      chrome.action.setBadgeText({ tabId, text: count.toString() });
      chrome.action.setBadgeBackgroundColor({ tabId, color: '#2563eb' });
    } else {
      chrome.action.setBadgeText({ tabId, text: '' });
      if (lastBadgedTabId === tabId) lastBadgedTabId = null;
    }
  } else {
    chrome.action.setBadgeText({ text: '' });
    clearLastTabBadge();
  }
}

// === Referer injection for downloads (hotlink-protected CDNs) ===
// Some media CDNs (e.g. erome.com) answer 403 unless the request carries the page's
// Referer. Neither fetch() (where Referer is a forbidden header that the browser
// silently drops) nor chrome.downloads.download() (where Referer is an "unsafe request
// header name") can set it. webRequest rewrites headers at the network layer, so it is
// the one place we can attach the real referer. Only hosts of URLs we are actively
// downloading are registered, and entries expire, so ordinary browsing is never touched.
const downloadRefererByHost = new Map(); // host -> { referer, expires }

function registerDownloadReferer(url, referer) {
  if (!url || !referer || !/^https?:\/\//i.test(referer)) return;
  try {
    const host = new URL(url).host;
    if (!host) return;
    downloadRefererByHost.set(host, { referer, expires: Date.now() + 30 * 60 * 1000 });
  } catch (e) {}
}

// === Header rewriting via declarativeNetRequest ===
// A normally installed MV3 extension CANNOT rewrite headers with chrome.webRequest: the
// blocking behaviour needs webRequestBlocking, which is enterprise-only. So every
// { responseHeaders } value returned by the listeners below is silently dropped by
// Chrome - that is why none of the earlier header patches took effect.
// declarativeNetRequest *can* modify headers, and that is exactly what a
// hotlink-protected CDN such as erome.com requires: the media request must carry a
// *.erome.com Referer, and the response must be turned into an attachment so the browser
// saves it instead of playing it.
// Rules go into the SESSION ruleset: it is the only ruleset where condition.tabIds is
// legal, and the only one that never survives a browser restart.
const DNR_ID_BASE = 100000;
const dnrRuleIds = new Set();
let dnrNextId = DNR_ID_BASE + 1;

function dnrReady() {
  return !!(chrome.declarativeNetRequest && chrome.declarativeNetRequest.updateSessionRules);
}

async function addDnrRule(rule) {
  if (!dnrReady() || !rule) return null;
  const id = rule.id || dnrNextId++;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [Object.assign({}, rule, { id })]
    });
    dnrRuleIds.add(id);
    return id;
  } catch (e) {
    console.warn('[FVD] DNR rule rejected:', (e && e.message) || e);
    return null;
  }
}

async function removeDnrRule(id) {
  if (!id) return;
  dnrRuleIds.delete(id);
  if (!dnrReady()) return;
  try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] }); } catch (e) {}
}

// Drop rules that outlived a killed service worker.
async function clearStaleDnrRules() {
  if (!dnrReady()) return;
  try {
    const existing = await chrome.declarativeNetRequest.getSessionRules();
    const ids = (existing || []).map((r) => r.id).filter((id) => id >= DNR_ID_BASE);
    if (ids.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
  } catch (e) {}
}

// Resolved by the startup sweep near the bottom of this file. A download that is still
// running waits for it before adding its own referer rules, so a re-add can never race
// the removal.
let dnrStartupReady = Promise.resolve();

// One host-scoped rule: force the site's Referer onto the request and optionally turn the
// response into an attachment. When tabId is given the rule only matches that tab.
//
// filename === null means "referer only": no Content-Disposition is attached. A rule
// without tabIds matches every tab, so an attachment header there would turn the site's
// own playback into a download for as long as the rule lives. The downloads-manager path
// always saves anyway, so it asks for the referer alone.
function mediaHeaderRule(host, refOrigin, filename, tabId) {
  const condition = {
    requestDomains: [host],
    resourceTypes: ['sub_frame', 'main_frame', 'media', 'object', 'other', 'xmlhttprequest']
  };
  // tabIds is rejected on dynamic rules - session rules only (see addDnrRule).
  if (tabId && tabId > 0) condition.tabIds = [tabId];
  const action = { type: 'modifyHeaders' };
  if (filename) {
    const safe = String(filename).replace(/["\r\n]/g, '');
    action.responseHeaders = [
      { header: 'content-disposition', operation: 'set', value: 'attachment; filename="' + safe + '"' }
    ];
  }
  if (refOrigin) {
    action.requestHeaders = [{ header: 'referer', operation: 'set', value: refOrigin + '/' }];
  }
  if (!action.requestHeaders && !action.responseHeaders) return null;
  return { priority: 1, action, condition };
}

// === Referer for the engine's own stream requests ===
// The offscreen engine fetches playlists and segments itself, so those requests leave the
// extension origin: fetch() cannot set Referer (forbidden header, dropped silently) and
// MV3 cannot rewrite request headers with webRequest (see the note above), while Chrome
// may stamp Origin: chrome-extension://<id> on the same request. A CDN whose token pins
// the referer - txxx/ahcdn send "referer=none,.txxx.com,..." in the stream URL - answers
// that with 403 even though the identical URL works from the page, so the stream fails
// before a single segment arrives. A session DNR rule supplies the page Referer for
// exactly the hosts of the download in flight. The engine reports hosts as it discovers
// them, because segment hosts often differ from the playlist host.
const streamRefererState = new Map(); // downloadId -> { hosts: Set, ids: [], catchAllId }

function hostOfUrl(url) {
  try { return new URL(url).host || ''; } catch (e) { return ''; }
}

async function addStreamRefererRules(downloadId, hosts, pageReferer) {
  if (!downloadId || !dnrReady() || !Array.isArray(hosts) || !hosts.length) return 0;
  if (!pageReferer || !/^https?:\/\//i.test(pageReferer)) return 0;
  let refValue;
  try { refValue = new URL(pageReferer).origin + '/'; } catch (e) { return 0; }
  await dnrStartupReady;

  let state = streamRefererState.get(downloadId);
  if (!state) {
    state = { hosts: new Set(), ids: [] };
    streamRefererState.set(downloadId, state);
  }

  let added = 0;
  for (const host of hosts) {
    const key = String(host || '').trim().toLowerCase();
    if (!key || state.hosts.has(key)) continue;
    const id = await addDnrRule({
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'referer', operation: 'set', value: refValue }]
      },
      condition: {
        requestDomains: [key],
        resourceTypes: ['xmlhttprequest', 'media', 'other', 'object']
      }
    });
    if (id) {
      state.hosts.add(key);
      state.ids.push(id);
      added++;
    }
  }

  // The media URL usually answers with a redirect to a token CDN on another host
  // (txxx.com/get_file/... -> txxx.ahcdn.com, and segments can hop again), and a
  // per-host rule cannot cover a host that is only known after the first response. One
  // rule scoped by initiator covers every request this extension makes for as long as
  // the download runs, redirects included.
  if (!state.catchAllId) {
    const catchAllId = await addDnrRule({
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [{ header: 'referer', operation: 'set', value: refValue }]
      },
      condition: {
        initiatorDomains: [chrome.runtime.id],
        resourceTypes: ['xmlhttprequest', 'media', 'other', 'object']
      }
    });
    if (catchAllId) {
      state.catchAllId = catchAllId;
      state.ids.push(catchAllId);
      added++;
    }
  }

  return added;
}

async function releaseStreamRefererRules(downloadId) {
  const state = streamRefererState.get(downloadId);
  if (!state) return;
  streamRefererState.delete(downloadId);
  for (const id of state.ids) await removeDnrRule(id);
}

// === CORS unlock for page-context downloads ===
// Kept for browsers that still allow response-header rewrites from webRequest. On Chrome
// these patches are no-ops (see the note above), so nothing depends on them.
const corsUnlockUrls = new Map(); // url -> expires

function registerCorsUnlock(url) {
  if (!url || !/^https?:\/\//i.test(url)) return;
  corsUnlockUrls.set(url, Date.now() + 2 * 60 * 1000);
}

// === Page-navigation downloads (Referer + forced save) ===
// The only way a normal MV3 extension can send a real page Referer is to let the PAGE
// make the request. We navigate a hidden frame to the media URL: the browser attaches
// erome's Referer (-> 206 video/mp4 instead of 403 HTML). The CDN sends no
// Content-Disposition, so the navigation would just play the video; we inject
// 'Content-Disposition: attachment' for that one URL so Chrome saves it to disk instead.
// This stays a real browser download (streams to disk, no giant in-memory blob).
const pendingAttachDownloads = new Map(); // url -> { filename, downloadId, expires, resolve, timer }

function armAttachDownload(url, filename, downloadId, timeoutMs) {
  if (!url || !/^https?:\/\//i.test(url)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      const entry = pendingAttachDownloads.get(url);
      if (entry && entry.resolve === resolve) pendingAttachDownloads.delete(url);
      resolve(false);
    }, timeoutMs || 15000);
    pendingAttachDownloads.set(url, {
      filename: filename || 'video.mp4',
      downloadId: downloadId || null,
      expires: Date.now() + 2 * 60 * 1000,
      resolve,
      timer
    });
  });
}

// Releases a waiter early when the page could not even be asked to navigate: without this
// the promise stayed pending for the whole timeout.
function cancelAttachDownload(url) {
  if (!url) return;
  const entry = pendingAttachDownloads.get(url);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  pendingAttachDownloads.delete(url);
  if (entry.resolve) entry.resolve(false);
}

// === Network Sniffing ===
chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const url = details.url;

    // Serve a CORS header for a URL we are actively downloading from the page context:
    // the page fetch carries erome's Referer (so the CDN sends the video), and this
    // header lets the page read the body the CDN would otherwise hide behind CORS.
    if (url && corsUnlockUrls.has(url)) {
      if (corsUnlockUrls.get(url) < Date.now()) {
        corsUnlockUrls.delete(url);
      } else if (details.responseHeaders) {
        const patched = details.responseHeaders.filter((h) => (h.name || '').toLowerCase() !== 'access-control-allow-origin');
        patched.push({ name: 'Access-Control-Allow-Origin', value: '*' });
        return { responseHeaders: patched };
      }
    }

    // Force a page-navigation download to save instead of play: add Content-Disposition.
    if (url && pendingAttachDownloads.has(url)) {
      const entry = pendingAttachDownloads.get(url);
      if (entry.expires < Date.now()) {
        pendingAttachDownloads.delete(url);
      } else if (details.responseHeaders) {
        const safe = (entry.filename || 'video.mp4').replace(/["\r\n]/g, '');
        const patched = details.responseHeaders.filter((h) => (h.name || '').toLowerCase() !== 'content-disposition');
        patched.push({ name: 'Content-Disposition', value: 'attachment; filename="' + safe + '"' });
        return { responseHeaders: patched };
      }
    }

    if (details.tabId < 0) return;
    if (!url || fvdIsBlockedUrl(url)) return;

    let contentType = '';
    let contentLength = 0;
    let contentDispositionFilename = '';

    if (details.responseHeaders) {
      for (const header of details.responseHeaders) {
        const name = header.name.toLowerCase();
        if (name === 'content-type') contentType = (header.value || '').toLowerCase();
        else if (name === 'content-length') contentLength = parseInt(header.value, 10) || 0;
        else if (name === 'content-range') {
          const match = /\/(\d+)/.exec(header.value || '');
          if (match && match[1]) {
            const totalBytes = parseInt(match[1], 10) || 0;
            if (totalBytes > 0) contentLength = totalBytes;
          }
        }
        else if (name === 'content-disposition') {
          const match = /filename\*?=['"]?(?:UTF-\d['"]*)?([^;\r\n"']*)['"]?/i.exec(header.value || '');
          if (match && match[1]) contentDispositionFilename = decodeURIComponent(match[1]);
        }
      }
    }

    const isMediaMime = MEDIA_MIME_TYPES.some(type => {
      if (type === 'application/octet-stream' || type === 'binary/octet-stream') {
        // generisk binär räknas bara som media om filnamn/extension hintar video eller disposition finns
        return contentType === type && (contentDispositionFilename || MEDIA_EXTENSIONS.some(ext => url.toLowerCase().includes('.'+ext)) || isTubeCmsVideoUrl(url));
      }
      return contentType.startsWith(type);
    });
    const urlLower = url.toLowerCase();
    const hasMediaExt = MEDIA_EXTENSIONS.some(ext => urlHasExt(urlLower, ext));
    const hasDispositionVideo = contentDispositionFilename && MEDIA_EXTENSIONS.some(ext => contentDispositionFilename.toLowerCase().endsWith('.'+ext));
    const looksLikeTubeVideo = isTubeCmsVideoUrl(url);
    const looksLikeManifest = looksLikeStreamManifest(url, contentType);

    if (contentLength > 0 && contentLength < 15000 && !looksLikeManifest && !urlLower.includes('.m3u8') && !urlLower.includes('.mpd') && !urlLower.includes('.m3u') && !looksLikeTubeVideo) return;

    if (isStreamingSegmentUrl(url) || isPreviewMediaUrl(url)) return;

    if (isMediaMime || hasMediaExt || hasDispositionVideo || looksLikeTubeVideo || looksLikeManifest) {
      // Never show file size for streaming manifests - 6.5KB is the playlist, not the video (would be false info for a 21min video)
      const isManifest = looksLikeManifest || urlLower.includes('.m3u8') || urlLower.includes('.m3u') || urlLower.includes('.mpd') || urlLower.includes('.m4s') || urlLower.includes('.fmp4') || (contentType.includes('mpegurl') || contentType.includes('dash+xml'));
      const format = getFormat(url, contentType);
      const STREAM_FORMATS = new Set(['M3U8','M3U','MPD','M4S','FMP4','TS','M2TS']);
      const isStreamFormat = STREAM_FORMATS.has(format);
      const reliableSize = (!isManifest && !isStreamFormat && contentLength > 0) ? formatBytes(contentLength) : '';
      const reliableRaw = (!isManifest && !isStreamFormat && contentLength > 0) ? contentLength : 0;
      addMediaItem(details.tabId, {
        url, filename: getCleanFilename(url, contentDispositionFilename, contentType),
        format: looksLikeManifest && format === 'MP4' ? 'M3U8' : format, size: reliableSize,
        rawSize: reliableRaw, contentType, initiator: details.initiator || '',
        discoveredAt: Date.now()
      });
    }
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders', 'extraHeaders']
);

// Rewrite the Referer (and Origin) of requests we are actively downloading, so a
// hotlink-protected CDN sees the real page rather than the extension's own origin.
// Registered only where the API exists; the listener does nothing for hosts we have
// not queued a download for.
try {
  if (chrome.webRequest && chrome.webRequest.onBeforeSendHeaders) {
    chrome.webRequest.onBeforeSendHeaders.addListener((details) => {
      if (!details.url) return;
      let host;
      try { host = new URL(details.url).host; } catch (e) { return; }
      const entry = downloadRefererByHost.get(host);
      if (!entry) return;
      if (entry.expires < Date.now()) { downloadRefererByHost.delete(host); return; }
      const headers = (details.requestHeaders || []).slice();
      let origin = '';
      try { origin = new URL(entry.referer).origin; } catch (e) {}
      let sawReferer = false, sawOrigin = false;
      for (const h of headers) {
        const n = (h.name || '').toLowerCase();
        if (n === 'referer') { h.value = entry.referer; sawReferer = true; }
        else if (n === 'origin' && origin) { h.value = origin; sawOrigin = true; }
      }
      if (!sawReferer) headers.push({ name: 'Referer', value: entry.referer });
      if (!sawOrigin && origin) headers.push({ name: 'Origin', value: origin });
      return { requestHeaders: headers };
    }, { urls: ['<all_urls>'] }, ['requestHeaders', 'extraHeaders', 'modifyHeaders']);
  }
} catch (e) {
  console.warn('[FVD] onBeforeSendHeaders referer rewrite unavailable:', e && e.message);
}

// ── Terms gate for page injection ─────────────────────────────────────────────
// The content script must not reach a page before the user has accepted the
// Agreement, or the extension would already be scanning and capturing media for
// someone who has never seen the terms. The download gate in gateDownloadStart()
// stops the saving, but not this scan, so both are needed.
//
// The state is cached so the common path stays synchronous: a storage read on
// every navigation would delay the MAIN-world hook past the first media request,
// which is exactly what the hook exists to capture. chrome.storage.local survives
// an update, so an existing user keeps their record; a reinstall clears storage
// and the gate is up again.
let fvdTermsAcceptedCache = null;

if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[FVD_TERMS_ACK_KEY]) return;
    fvdTermsAcceptedCache = termsRecordSatisfies(changes[FVD_TERMS_ACK_KEY].newValue, FVD_TERMS_VERSION);
  });
}

async function termsAcceptedForInjection() {
  if (fvdTermsAcceptedCache !== null) return fvdTermsAcceptedCache;
  try {
    fvdTermsAcceptedCache = !(await termsAcceptanceRequired());
  } catch (e) {
    // Fail open, the same rule terms-gate.js applies: never lock a user out of
    // their browser because storage misbehaved.
    console.warn('[FVD] Could not read the terms acknowledgement:', e);
    fvdTermsAcceptedCache = true;
  }
  return fvdTermsAcceptedCache;
}

async function injectContentScriptAfterAcceptance(tabId) {
  try {
    if (await termsAcceptedForInjection()) await ensureContentScript(tabId);
  } catch (e) {
    console.warn('[FVD] content script injection skipped:', e && e.message ? e.message : e);
  }
}

const contentScriptInjectedFor = new Map(); // tabId -> url the last injection was made for

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url) {
    tabMedia.set(tabId, new Map());
    tabBadgeCounts.delete(tabId);
    contentScriptInjectedFor.delete(tabId);
    updateBadge(tabId);
  }
  // A reload keeps the same url, so 'loading' is what marks a new document. Injecting on
  // 'loading' threw (no document yet) and was repeated on 'complete': two full passes per
  // navigation in every frame. One pass per document is enough.
  if (changeInfo.status === 'loading') contentScriptInjectedFor.delete(tabId);
  if (changeInfo.status === 'complete' && tab && tab.url && /^https?:/i.test(tab.url)) {
    if (typeof fvdIsBlockedUrl === 'function' && fvdIsBlockedUrl(tab.url)) return;
    if (contentScriptInjectedFor.get(tabId) === tab.url) return;
    contentScriptInjectedFor.set(tabId, tab.url);
    injectContentScriptAfterAcceptance(tabId);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabMedia.delete(tabId);
  tabBadgeCounts.delete(tabId);
  contentScriptInjectedFor.delete(tabId);
  lastContentInjectionAt.delete(tabId);
});

// === Offscreen Document Management ===
// Chrome: chrome.offscreen API. Firefox: hidden iframe in background-page.html (no offscreen API).
// Firefox for Android: the engine cannot save anything (no downloads API), so it has
// to run somewhere the file itself is reachable. A real tab is that place - a hidden
// iframe cannot be tapped, and a programmatic click there is not guaranteed to start a
// download. The tab is reused across downloads instead of piling up copies.
let engineTabId = null;

async function findEngineTabId() {
  let url;
  try {
    url = chrome.runtime.getURL('offscreen.html');
  } catch (e) {
    return engineTabId;
  }
  try {
    const tabs = await chrome.tabs.query({ url });
    if (tabs && tabs.length && tabs[0].id != null) return tabs[0].id;
  } catch (e) {
    // tabs.query with a url pattern is the reliable lookup; the tracked id is the fallback.
  }
  return engineTabId;
}

async function ensureEngineTab() {
  let tabId = await findEngineTabId();

  if (tabId == null) {
    try {
      const tab = await chrome.tabs.create({ url: chrome.runtime.getURL('offscreen.html'), active: false });
      tabId = tab && tab.id != null ? tab.id : null;
    } catch (e) {
      console.warn('[FVD] could not open the download engine tab:', e && e.message ? e.message : e);
      return null;
    }
  }
  engineTabId = tabId;
  if (tabId == null) return null;

  // A fresh tab is not listening yet: offscreen.js registers its handler at the end of
  // its own load. Sending the download before that rejects, and the download would be
  // marked failed even though nothing was wrong.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    let tab = null;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (e) {
      engineTabId = null;
      return null;
    }
    if (tab && tab.status === 'complete') break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return tabId;
}

async function ensureOffscreenDocument() {
  if (!FVD_DL_API) {
    await ensureEngineTab();
    return;
  }
  try {
    // Firefox / event-page path: offscreen.html is loaded in #fvd-offscreen iframe
    if (typeof document !== 'undefined') {
      const frame = document.getElementById('fvd-offscreen');
      if (frame) {
        if (frame.dataset.ready === '1') return;
        await new Promise((resolve) => {
          const done = () => {
            frame.dataset.ready = '1';
            resolve();
          };
          try {
            if (frame.contentDocument && frame.contentDocument.readyState === 'complete') {
              done();
              return;
            }
          } catch (e) {}
          frame.addEventListener('load', done, { once: true });
          // Safety timeout so downloads are not blocked forever
          setTimeout(done, 1500);
        });
        return;
      }
    }

    if (!chrome.offscreen || typeof chrome.offscreen.hasDocument !== 'function') {
      console.warn('[FVD] chrome.offscreen not available');
      return;
    }
    if (await chrome.offscreen.hasDocument()) return;
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['BLOBS'],
      justification: 'Download HLS segments, merge into full video, and save to disk via DOM Blob/ObjectURL'
    });
    await new Promise(r => setTimeout(r, 80));
  } catch (e) {
    console.warn('[FVD] ensureOffscreenDocument failed:', e && e.message ? e.message : e);
  }
}

async function setDownloadControlFlag(downloadId, control) {
  const key = 'dlCtrl_' + downloadId;
  await chrome.storage.session.set({ [key]: control });
}

async function clearDownloadControlFlag(downloadId) {
  try {
    await chrome.storage.session.remove('dlCtrl_' + downloadId);
  } catch (e) {}
}

async function forwardToOffscreen(type, downloadId) {
  await ensureOffscreenDocument();
  try {
    return await chrome.runtime.sendMessage({ type, downloadId });
  } catch (e) {
    return null;
  }
}

// === Download History ===
function sanitizeHistoryUrl(url) {
  try {
    const u = new URL(url);
    u.search = '';
    u.hash = '';
    return u.href;
  } catch (e) {
    return (url || '').split('?')[0].split('#')[0];
  }
}

async function shouldPromptForSave() {
  try {
    if (!chrome.storage || !chrome.storage.local) return false;
    const data = await chrome.storage.local.get(['askSaveEachTime', 'useDefaultDownloadFolder', 'useCustomDirectory']);
    if (data.useDefaultDownloadFolder === true && data.useCustomDirectory === true) {
      return false;
    }
    return data.askSaveEachTime === true;
  } catch (e) {
    return false;
  }
}

function emitDownloadProgress(dl) {
  if (!dl) return;
  chrome.runtime.sendMessage({ type: 'OFFSCREEN_PROGRESS', state: { ...dl } }).catch(() => {});
}

function scheduleDownloadCleanup(extId) {
  if (cleanupScheduled.has(extId)) return;
  cleanupScheduled.add(extId);
  setTimeout(() => {
    cleanupScheduled.delete(extId);
    const cur = activeDownloads.get(extId);
    if (cur && (cur.status === 'completed' || cur.status === 'error')) {
      activeDownloads.delete(extId);
      persistActiveDownloads();
      updateBadge();
    }
  }, 45000);
}

// Review prompts at download milestones 1, 5 and 10 (popup reads pendingReviewMilestone).
const REVIEW_MILESTONES = [1, 5, 10];
const reviewCountedDownloadIds = new Set();

async function maybeFlagReviewPrompt(downloadId) {
  try {
    if (downloadId) {
      if (reviewCountedDownloadIds.has(downloadId)) return;
      reviewCountedDownloadIds.add(downloadId);
      // Avoid unbounded growth in the service worker
      if (reviewCountedDownloadIds.size > 200) {
        reviewCountedDownloadIds.clear();
        reviewCountedDownloadIds.add(downloadId);
      }
    }

    const data = await chrome.storage.local.get([
      'successfulDownloadCount',
      'reviewPromptsShown',
      'pendingReviewMilestone'
    ]);
    const count = (Number(data.successfulDownloadCount) || 0) + 1;
    const shown = Array.isArray(data.reviewPromptsShown) ? data.reviewPromptsShown : [];
    const updates = { successfulDownloadCount: count };

    if (!data.pendingReviewMilestone) {
      for (const m of REVIEW_MILESTONES) {
        if (count >= m && !shown.includes(m)) {
          updates.pendingReviewMilestone = m;
          break;
        }
      }
    }

    await chrome.storage.local.set(updates);
  } catch (e) {
    console.warn('[FVD] review prompt flag:', e && e.message ? e.message : e);
  }
}

let successPageShownThisSession = false;

// A finished Free download used to open a foreground tab every single time - five tabs for
// a five-item batch, each one stealing focus. It now opens once, in the background, and
// never for a batch item.
function maybeOpenSuccessPage(extId) {
  if (batchDownloadIds.has(extId)) return;
  if (successPageShownThisSession) return;
  if (typeof isProUser !== 'function') return;
  successPageShownThisSession = true;
  isProUser().then(async (status) => {
    if (!status || status.isPro) return;
    try {
      const data = await chrome.storage.session.get(['successPageShown']);
      if (data && data.successPageShown) return;
      await chrome.storage.session.set({ successPageShown: true });
    } catch (e) { /* no session storage: once per worker still beats once per file */ }
    try {
      chrome.tabs.create({ url: chrome.runtime.getURL('download-success.html'), active: false });
    } catch (e) {}
  }).catch(() => {});
}

function completeTrackedDownload(extId) {
  const dl = activeDownloads.get(extId);
  if (!dl) return;

  dl.status = 'completed';
  dl.percent = 100;
  activeDownloads.set(extId, dl);
  persistActiveDownloadsNow();
  emitDownloadProgress(dl);
  maybeFlagReviewPrompt(extId);

  Promise.resolve(
    saveDownloadToHistory({
      filename: dl.filename,
      url: dl.url,
      size: dl.size || 'Direct',
      duration: dl.duration || ''
    })
  ).catch((e) => console.warn('[FVD] history save:', e && e.message ? e.message : e));
  updateBadge();
  scheduleDownloadCleanup(extId);
  const wasBatchItem = batchDownloadIds.has(extId);
  batchDownloadIds.delete(extId);
  releaseStreamRefererRules(extId);
  pumpBatchQueue();
  if (!wasBatchItem) maybeOpenSuccessPage(extId);
}

function failTrackedDownload(extId, message) {
  const dl = activeDownloads.get(extId);
  if (!dl) return;
  dl.status = 'error';
  dl.error = message || 'Download failed';
  activeDownloads.set(extId, dl);
  persistActiveDownloadsNow();
  emitDownloadProgress(dl);
  updateBadge();
  scheduleDownloadCleanup(extId);
  batchDownloadIds.delete(extId);
  // A failed download is not going to use its referer rules again; without this they
  // stayed registered until the worker restarted.
  releaseStreamRefererRules(extId);
  pumpBatchQueue();
}

// Declared here and attached below only where the API exists: at top level on a
// browser without it the registration would throw while the background loads, and
// that would take every other feature down with it.
function handleChromeDownloadChanged(delta) {
  const extId = chromeDownloadMap.get(delta.id);
  if (!extId) return;
  const dl = activeDownloads.get(extId);
  if (!dl) return;

  // A cancelled or already-failed entry must never be resurrected by the transfer it left
  // behind: that is exactly what reported a cancelled download as completed.
  if (dl.status === 'cancelled' || dl.status === 'error') {
    unlinkChromeDownload(delta.id);
    return;
  }

  // Chrome often sends bytesReceived and totalBytes in separate onChanged events.
  // Remember total size so later byte updates can compute real percent.
  dl.isDirect = true;
  if (delta.totalBytes && typeof delta.totalBytes.current === 'number' && delta.totalBytes.current > 0) {
    dl.downloadTotalBytes = delta.totalBytes.current;
  }
  if (delta.fileSize && typeof delta.fileSize.current === 'number' && delta.fileSize.current > 0) {
    dl.downloadTotalBytes = Math.max(dl.downloadTotalBytes || 0, delta.fileSize.current);
  }
  if (delta.paused && typeof delta.paused.current === 'boolean') {
    dl.status = delta.paused.current ? 'paused' : 'downloading';
    if (delta.paused.current) dl.etaSec = null;
    activeDownloads.set(extId, dl);
    persistActiveDownloads();
    emitDownloadProgress(dl);
    updateBadge();
  }
  if (delta.estimatedEndTime && delta.estimatedEndTime.current) {
    const endMs = Date.parse(delta.estimatedEndTime.current);
    if (Number.isFinite(endMs) && dl.status !== 'paused') {
      dl.etaSec = Math.max(0, Math.round((endMs - Date.now()) / 1000));
    }
  }

  if (delta.bytesReceived && typeof delta.bytesReceived.current === 'number') {
    const received = delta.bytesReceived.current || 0;
    dl.totalBytes = received;
    const total = dl.downloadTotalBytes || 0;
    if (total > 0) {
      dl.percent = Math.min(99, Math.round((received / total) * 100));
    }
    activeDownloads.set(extId, dl);
    persistActiveDownloads();
    emitDownloadProgress(dl);
    if (dl.status === 'downloading') {
      chrome.action.setBadgeText({ text: `${dl.percent}%` });
      chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
    }
  }

  if (delta.state && delta.state.current === 'complete') {
    unlinkChromeDownload(delta.id);
    completeTrackedDownload(extId);
  } else if (delta.error || (delta.state && delta.state.current === 'interrupted')) {
    unlinkChromeDownload(delta.id);
    const errText = (delta.error && delta.error.current) || (delta.state && delta.state.current) || 'Download interrupted';
    if (!dl.triedOffscreenFallback && (errText.includes('FORBIDDEN') || errText.includes('FAILED') || errText.includes('UNAUTHORIZED') || errText.includes('BAD_CONTENT') || errText.includes('interrupted'))) {
      dl.triedOffscreenFallback = true;
      activeDownloads.set(extId, dl);
      console.warn('[FVD] Native download error (' + errText + '), falling back to offscreen fetch with referer for ' + extId);
      ensureOffscreenDocument().then(() => {
        chrome.runtime.sendMessage({
          type: 'START_OFFSCREEN_GENERIC',
          downloadId: extId,
          url: dl.url,
          filename: dl.filename,
          pageReferer: dl.pageReferer || null,
          tabId: dl.tabId || null
        }).catch(() => {
          failTrackedDownload(extId, errText);
        });
      }).catch(() => {
        failTrackedDownload(extId, errText);
      });
    } else {
      failTrackedDownload(extId, errText);
    }
  }
}

// Link a browser download created by our page-navigation trigger back to its tracked id.
if (FVD_DL_API && chrome.downloads.onCreated) {
  chrome.downloads.onCreated.addListener((item) => {
    if (!item) return;
    const key = item.url || '';
    const alt = item.finalUrl || '';
    const entry = pendingAttachDownloads.get(key) || (alt ? pendingAttachDownloads.get(alt) : null);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    pendingAttachDownloads.delete(key);
    if (alt) pendingAttachDownloads.delete(alt);
    if (entry.downloadId) {
      chromeDownloadMap.set(item.id, entry.downloadId);
      extIdToChromeDl.set(entry.downloadId, item.id);
      const dl = activeDownloads.get(entry.downloadId);
      if (dl) {
        dl.isDirect = true;
        if (item.totalBytes > 0) dl.downloadTotalBytes = item.totalBytes;
        else if (item.fileSize > 0) dl.downloadTotalBytes = item.fileSize;
        if (typeof item.bytesReceived === 'number' && item.bytesReceived >= 0) {
          dl.totalBytes = item.bytesReceived;
        }
        dl.percent = (dl.downloadTotalBytes > 0)
          ? Math.min(99, Math.round(((dl.totalBytes || 0) / dl.downloadTotalBytes) * 100))
          : 0;
        activeDownloads.set(entry.downloadId, dl);
        persistActiveDownloads();
        emitDownloadProgress(dl);
      }
      // Poll chrome.downloads so live bytes, percent and ETA match Chrome's real download.
      startChromeDownloadPoll(item.id, entry.downloadId);
    }
    if (entry.resolve) entry.resolve(true);
  });
}

if (FVD_DL_API) {
  chrome.downloads.onChanged.addListener(handleChromeDownloadChanged);
}

// Several callers ask for the content script in the same instant (scan, picker, nav
// download). page-hook.js has no re-injection guard, so every extra pass nested another
// copy of its fetch/XHR wrappers. A short window collapses those calls into one.
const lastContentInjectionAt = new Map(); // tabId -> timestamp

async function ensureContentScript(tabId) {
  if (tabId == null) return;
  const now = Date.now();
  if (now - (lastContentInjectionAt.get(tabId) || 0) < 1200) return;
  lastContentInjectionAt.set(tabId, now);
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      world: 'MAIN',
      files: ['page-hook.js']
    });
  } catch (e) {
    console.warn('[FVD] page-hook inject:', e && e.message ? e.message : e);
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: ['blocked-hosts.js', 'content.js']
    });
  } catch (e) {
    console.warn('[FVD] ensureContentScript:', e && e.message ? e.message : e);
  }
}

async function collectMainWorldMedia(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        try {
          if (typeof globalThis.__FVD_COLLECT_PAGE_MEDIA__ === 'function') {
            return globalThis.__FVD_COLLECT_PAGE_MEDIA__();
          }
        } catch (e) {}
        return { hls: [], standard: [], model: [], perf: [] };
      }
    });
    return (results && results[0] && results[0].result) || null;
  } catch (e) {
    console.warn('[FVD] collectMainWorldMedia:', e && e.message ? e.message : e);
    return null;
  }
}

async function saveFileViaDownloads(blobUrl, filename) {
  if (!FVD_DL_API) throw new Error(NO_DOWNLOAD_MANAGER);
  const safeName = (filename || 'video.mp4').replace(/[/\\?%*:|"<>]/g, '_').replace(/^\/+/, '');
  return chrome.downloads.download({
    url: blobUrl,
    filename: safeName,
    saveAs: await shouldPromptForSave()
  });
}

async function saveUrlViaDownloads(fileUrl, filename, pageReferer) {
  // Throwing here is deliberate: the caller already falls back to the engine for any
  // download-manager failure, and the engine is exactly where an Android save happens.
  if (!FVD_DL_API) throw new Error(NO_DOWNLOAD_MANAGER);
  const safeName = (filename || 'video.mp4').replace(/[/\\?%*:|"<>]/g, '_').replace(/^\/+/, '');
  const options = {
    url: fileUrl,
    filename: safeName,
    saveAs: await shouldPromptForSave()
  };
  const hasReferer = pageReferer && /^https?:\/\//i.test(pageReferer);
  if (hasReferer) {
    options.headers = [{ name: 'Referer', value: pageReferer }];
  }
  try {
    return await chrome.downloads.download(options);
  } catch (err) {
    // Some Chrome builds reject Referer as an "unsafe request header name" and fail the
    // whole download. Drop the header and retry: webRequest re-attaches the real referer
    // at the network layer (see registerDownloadReferer / onBeforeSendHeaders).
    if (hasReferer) {
      delete options.headers;
      return chrome.downloads.download(options);
    }
    throw err;
  }
}

// Poll chrome.downloads for progress — onChanged alone often misses byte updates.
const chromeDownloadPollers = new Map(); // chromeDlId -> intervalId

function stopChromeDownloadPoll(chromeDlId) {
  const t = chromeDownloadPollers.get(chromeDlId);
  if (t) {
    clearInterval(t);
    chromeDownloadPollers.delete(chromeDlId);
  }
}

function computeChromeEtaSeconds(item, dl, now) {
  if (item && item.estimatedEndTime) {
    const endMs = Date.parse(item.estimatedEndTime);
    if (Number.isFinite(endMs)) {
      return Math.max(0, Math.round((endMs - now) / 1000));
    }
  }
  const total = dl.downloadTotalBytes || 0;
  const received = dl.totalBytes || 0;
  if (total <= 0 || received <= 0 || received >= total) return null;

  if (!Array.isArray(dl._speedSamples)) dl._speedSamples = [];
  const samples = dl._speedSamples;
  const last = samples[samples.length - 1];
  if (!last || received > last.b) {
    samples.push({ t: now, b: received });
  }
  while (samples.length > 1 && now - samples[0].t > 6000) {
    samples.shift();
  }
  if (samples.length < 2) return null;
  const dtSec = (samples[samples.length - 1].t - samples[0].t) / 1000;
  const dBytes = samples[samples.length - 1].b - samples[0].b;
  if (dtSec < 0.5 || dBytes <= 0) return null;
  const rate = dBytes / dtSec;
  return Math.max(0, Math.round((total - received) / rate));
}

function startChromeDownloadPoll(chromeDlId, extId, opts) {
  if (!FVD_DL_API) return;
  stopChromeDownloadPoll(chromeDlId);
  const tick = async () => {
    try {
      if (!chromeDownloadMap.has(chromeDlId)) {
        stopChromeDownloadPoll(chromeDlId);
        return;
      }
      const items = await chrome.downloads.search({ id: chromeDlId });
      const item = items && items[0];
      if (!item) return;

      // A referer-less request to a hotlink-protected CDN comes back as a small HTML page
      // with status 200, which the download manager saves as "<name>.htm". Discard it
      // rather than leaving a bogus file behind and pretending the download worked.
      if (opts && opts.discardIfHtml && /html|text\/plain/i.test(item.mime || '')) {
        stopChromeDownloadPoll(chromeDlId);
        chromeDownloadMap.delete(chromeDlId);
        console.warn('[FVD] server returned ' + item.mime + ' instead of media; discarding', item.url);
        discardChromeDownload(chromeDlId);
        failTrackedDownload(extId, 'The site returned an HTML page instead of the video (host blocked the request)');
        return;
      }

      const dl = activeDownloads.get(extId);
      if (!dl || dl.status === 'completed' || dl.status === 'error' || dl.status === 'cancelled') {
        stopChromeDownloadPoll(chromeDlId);
        return;
      }

      if (item.state === 'complete') {
        unlinkChromeDownload(chromeDlId);
        completeTrackedDownload(extId);
        return;
      }
      if (item.state === 'interrupted') {
        stopChromeDownloadPoll(chromeDlId);
        return;
      }

      dl.isDirect = true;
      const prevStatus = dl.status;
      if (item.paused === true && dl.status === 'downloading') {
        dl.status = 'paused';
      } else if (item.paused === false && dl.status === 'paused') {
        dl.status = 'downloading';
      }

      const prevTotal = dl.downloadTotalBytes || 0;
      if (item.totalBytes > 0) dl.downloadTotalBytes = item.totalBytes;
      else if (item.fileSize > 0) dl.downloadTotalBytes = item.fileSize;

      const received = item.bytesReceived || 0;
      dl.totalBytes = received;

      const total = dl.downloadTotalBytes || 0;
      let pct = 0;
      if (total > 0 && received >= 0) {
        pct = Math.min(99, Math.round((received / total) * 100));
      }

      const nextEta = dl.status === 'paused' ? null : computeChromeEtaSeconds(item, dl, Date.now());
      const changed = pct !== dl.percent ||
        received !== (dl._lastPolledBytes ?? -1) ||
        total !== prevTotal ||
        nextEta !== (dl.etaSec ?? null) ||
        dl.status !== prevStatus;

      if (changed) {
        dl.percent = pct;
        dl.etaSec = nextEta;
        dl._lastPolledBytes = received;
        activeDownloads.set(extId, dl);
        emitDownloadProgress(dl);
        if (dl.status === 'downloading') {
          chrome.action.setBadgeText({ text: total > 0 ? `${dl.percent}%` : '⬇' });
          chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
        } else if (dl.status === 'paused') {
          chrome.action.setBadgeText({ text: '⏸' });
          chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
        }
      }
    } catch (e) {
      // ignore transient poll errors
    }
  };
  chromeDownloadPollers.set(chromeDlId, setInterval(tick, 500));
  tick();
}

async function saveDownloadToHistory(item) {
  try {
    if (!chrome.storage || !chrome.storage.local) return;
    const data = await chrome.storage.local.get(['downloadHistory', 'autoDelete24h']);
    let history = data.downloadHistory || [];
    const autoDelete = data.autoDelete24h !== false;
    const now = Date.now();
    if (autoDelete) history = history.filter(h => h.timestamp > now - 86400000);
    history.unshift({
      id: 'dl_' + now,
      filename: item.filename,
      url: sanitizeHistoryUrl(item.url),
      size: item.size || 'N/A',
      duration: item.duration || 'N/A',
      timestamp: now
    });
    if (history.length > 50) history = history.slice(0, 50);
    await chrome.storage.local.set({ downloadHistory: history });
  } catch (e) { console.warn('[FVD] Failed to save history:', e && e.message ? e.message : e); }
}

async function purgeExpiredHistory() {
  try {
    const data = await chrome.storage.local.get(['downloadHistory', 'autoDelete24h']);
    if (data.autoDelete24h !== false && data.downloadHistory) {
      const cleaned = data.downloadHistory.filter(h => h.timestamp > Date.now() - 86400000);
      await chrome.storage.local.set({ downloadHistory: cleaned });
    }
  } catch (e) {
    console.warn('[FVD] purgeExpiredHistory:', e && e.message ? e.message : e);
  }
}
try {
  purgeExpiredHistory();
  restoreActiveDownloads();
  dnrStartupReady = clearStaleDnrRules().catch(() => {});
  chrome.action.setBadgeText({ text: '' }).catch(() => {});
} catch(e) {}

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    // whatsNewSeen is deliberately left unset: a fresh install should see the
    // one-time card for the version it installed and dismiss it itself.
    chrome.storage.local.set({
      useDefaultDownloadFolder: false,
      useCustomDirectory: false,
      askSaveEachTime: false,
      autoDelete24h: true,
      showWelcomeTip: true
    });
    try {
      chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') });
    } catch (e) {
      console.warn('[FVD] Could not open welcome page', e);
    }
  }
});

self.addEventListener('error', (e) => console.error('[FVD background error]', e && e.message ? e.message : e));
self.addEventListener('unhandledrejection', (e) => console.error('[FVD unhandled]', e && e.reason ? e.reason : e));

// === HLS / Generic Download Trigger (delegates to offscreen.js) ===
async function canStartNewDownload() {
  try {
    const limits = await getFeatureLimits();
    const maxConcurrent = limits.concurrentDownloads;
    
    // Count currently active downloads (downloading, merging, paused)
    let activeCount = 0;
    for (const dl of activeDownloads.values()) {
      if (dl.status === 'downloading' || dl.status === 'merging' || dl.status === 'paused') {
        activeCount++;
      }
    }
    
    return activeCount < maxConcurrent;
  } catch (e) {
    // Default to 1 if check fails
    return activeDownloads.size === 0;
  }
}

function notifyRateLimit(minutesRemaining) {
  chrome.runtime.sendMessage({
    type: 'RATE_LIMIT_REACHED',
    minutesRemaining: minutesRemaining || FREE_RATE_WINDOW_MINUTES,
    requiresUpgrade: true
  }).catch(() => {});
}

async function notifyConcurrentLimit() {
  // The number comes from license.js instead of a literal, so the message can never
  // promise a different limit from the one the gate actually enforces.
  let maxConcurrentDownloads = 2;
  try {
    const limits = await getFeatureLimits();
    if (limits && Number(limits.concurrentDownloads) > 0) maxConcurrentDownloads = Number(limits.concurrentDownloads);
  } catch (e) {}
  chrome.runtime.sendMessage({
    type: 'DOWNLOAD_LIMIT_REACHED',
    message: 'Up to ' + maxConcurrentDownloads + ' videos download at the same time for maximum speed. Additional videos wait automatically in the background queue.',
    requiresUpgrade: false
  }).catch(() => {});
}

function notifyTermsRequired() {
  chrome.runtime.sendMessage({
    type: 'TERMS_ACCEPTANCE_REQUIRED',
    termsVersion: typeof FVD_TERMS_VERSION === 'string' ? FVD_TERMS_VERSION : null
  }).catch(() => {});
}

// Enforce Free: 1 per window + 1 concurrent. Consumes the slot only when start is allowed.
// The window length lives in license.js (FREE_RATE_WINDOW_HOURS).
async function gateDownloadStart() {
  try {
    // Terms of Service first: every download type (HLS, DASH, chunked, generic,
    // blob) funnels through here, and this is the one place the popup cannot skip.
    // Checked before the concurrency/rate-limit checks so a refused start never
    // burns the user's free download slot.
    if (typeof termsAcceptanceRequired === 'function' && await termsAcceptanceRequired()) {
      notifyTermsRequired();
      return { ok: false, status: 'terms_required' };
    }

    if (!(await canStartNewDownload())) {
      await notifyConcurrentLimit();
      return { ok: false, status: 'concurrent_limit' };
    }

    if (typeof consumeFreeDownloadSlot !== 'function') {
      notifyRateLimit(FREE_RATE_WINDOW_MINUTES);
      return { ok: false, status: 'rate_limited', minutesRemaining: FREE_RATE_WINDOW_MINUTES };
    }

    const rate = await consumeFreeDownloadSlot();
    if (!rate.allowed) {
      notifyRateLimit(rate.minutesRemaining);
      return {
        ok: false,
        status: 'rate_limited',
        minutesRemaining: rate.minutesRemaining || FREE_RATE_WINDOW_MINUTES
      };
    }

    return { ok: true, status: 'started' };
  } catch (e) {
    console.warn('[FVD] Download gate failed:', e);
    notifyRateLimit(FREE_RATE_WINDOW_MINUTES);
    return { ok: false, status: 'rate_limited', minutesRemaining: FREE_RATE_WINDOW_MINUTES };
  }
}

async function startHlsDownload(downloadId, playlistUrl, filename, pageReferer, tabId) {
  const gate = await gateDownloadStart();
  if (!gate.ok) return gate;

  registerDownloadReferer(playlistUrl, pageReferer);
  // The engine requests as the extension origin, so the page Referer has to be supplied at
  // the network layer before the first byte is asked for (see addStreamRefererRules).
  await addStreamRefererRules(downloadId, [hostOfUrl(playlistUrl)], pageReferer);

  try {
    activeDownloads.set(downloadId, {
      id: downloadId, url: playlistUrl, filename: filename,
      status: 'downloading', completed: 0, total: 0, percent: 0,
      totalDurationSec: 0, downloadedDurationSec: 0,
      totalDurationFormatted: '', downloadedDurationFormatted: '',
      error: null, totalBytes: 0
    });
    updateBadge();
    persistActiveDownloads();
    await ensureOffscreenDocument();
    try {
      await chrome.runtime.sendMessage({
        type: 'START_OFFSCREEN_HLS',
        downloadId: downloadId,
        url: playlistUrl,
        filename: filename,
        pageReferer: pageReferer || null,
        tabId: tabId != null ? tabId : null
      });
    } catch (e) {
      // The entry is already failed: reporting success here left the popup at 0 % forever.
      console.warn('[FVD] HLS engine unavailable:', e && e.message);
      failTrackedDownload(downloadId, 'Download engine not available. Update your browser and try again.');
      return { ok: false, status: 'error' };
    }
  } catch (e) {
    console.error('[FVD] startHlsDownload', e);
    failTrackedDownload(downloadId, (e && e.message) || 'Could not start the download');
    return { ok: false, status: 'error' };
  }
  return { ok: true, status: 'started' };
}

async function startDashDownload(downloadId, mpdUrl, filename, pageReferer) {
  const gate = await gateDownloadStart();
  if (!gate.ok) return gate;

  registerDownloadReferer(mpdUrl, pageReferer);

  try {
    activeDownloads.set(downloadId, {
      id: downloadId, url: mpdUrl, filename: filename,
      status: 'downloading', completed: 0, total: 0, percent: 0,
      totalDurationSec: 0, downloadedDurationSec: 0,
      totalDurationFormatted: '', downloadedDurationFormatted: '',
      error: null, totalBytes: 0
    });
    updateBadge();
    persistActiveDownloads();
    await ensureOffscreenDocument();
    try {
      await chrome.runtime.sendMessage({
        type: 'START_OFFSCREEN_DASH',
        downloadId,
        url: mpdUrl,
        filename,
        pageReferer: pageReferer || null
      });
    } catch (e) {
      console.warn('[FVD] DASH engine unavailable:', e && e.message);
      failTrackedDownload(downloadId, 'Download engine not available. Update your browser and try again.');
      return { ok: false, status: 'error' };
    }
  } catch (e) {
    console.error('[FVD] startDashDownload', e);
    failTrackedDownload(downloadId, (e && e.message) || 'Could not start the download');
    return { ok: false, status: 'error' };
  }
  return { ok: true, status: 'started' };
}

async function startBlobDownload(downloadId, tabId, blobUrl, filename) {
  const gate = await gateDownloadStart();
  if (!gate.ok) return gate;

  const dlState = {
    id: downloadId, url: blobUrl, filename: filename,
    status: 'downloading', completed: 0, total: 1, percent: 0,
    totalDurationSec: 0, downloadedDurationSec: 0,
    totalDurationFormatted: '', downloadedDurationFormatted: '',
    error: null, totalBytes: 0
  };
  activeDownloads.set(downloadId, dlState);
  updateBadge();
  persistActiveDownloads();

  // Firefox for Android: a page cannot hand the file to a download manager either, and a
  // click the extension makes on the user's behalf may simply be ignored. So the bytes are
  // read through the content script and the engine tab offers them as a link to tap -
  // the same finish every other Android download gets.
  if (!FVD_DL_API) {
    try {
      await ensureContentScript(tabId);
      const fetched = await chrome.tabs.sendMessage(tabId, { type: 'FETCH_BLOB', url: blobUrl });
      if (!fetched || fetched.error || !fetched.buffer) {
        throw new Error((fetched && fetched.error) || 'Could not read the video from the page');
      }
      await ensureOffscreenDocument();
      await chrome.runtime.sendMessage({
        type: 'START_OFFSCREEN_BUFFER',
        downloadId: downloadId,
        filename: filename,
        buffer: fetched.buffer
      });
      return { ok: true, status: 'started' };
    } catch (e) {
      console.error('[FVD] startBlobDownload (Android)', e);
      failTrackedDownload(downloadId, e && e.message ? e.message : 'Blob download failed');
      return { ok: false, status: 'error' };
    }
  }

  try {
    await ensureContentScript(tabId);
    const blobResponse = await chrome.tabs.sendMessage(tabId, {
      type: 'DOWNLOAD_BLOB',
      url: blobUrl,
      filename: filename
    });

    if (blobResponse && blobResponse.ok) {
      dlState.status = 'completed';
      dlState.percent = 100;
      dlState.totalBytes = blobResponse.size || 0;
      activeDownloads.set(downloadId, dlState);
      persistActiveDownloads();
      emitDownloadProgress(dlState);
      maybeFlagReviewPrompt(downloadId);
      saveDownloadToHistory({
        filename,
        url: blobUrl,
        size: blobResponse.size ? formatBytes(blobResponse.size) : 'Blob',
        duration: ''
      });
      updateBadge();
      scheduleDownloadCleanup(downloadId);
      return { ok: true, status: 'started' };
    }

    const errMsg = blobResponse && blobResponse.error ? blobResponse.error : 'Blob download failed';
    throw new Error(errMsg);
  } catch (e) {
    console.error('[FVD] startBlobDownload', e);
    failTrackedDownload(downloadId, e && e.message ? e.message : 'Blob download failed');
    return { ok: false, status: 'error' };
  }
}

// Download a direct http(s) file by fetching it from inside the page's own context.
// This is the only method that presents the site's real Referer/cookies/Sec-Fetch
// headers to hotlink-protected CDNs (erome, etc.). Returns { ok, size } on success,
// or { ok:false, error } with the concrete reason (HTTP status / CORS / returned a page).
async function tryPageContextDownload(tabId, fileUrl, filename) {
  if (!tabId || !fileUrl || !/^https?:\/\//i.test(fileUrl)) return { ok: false };
  try {
    await ensureContentScript(tabId);
    const res = await chrome.tabs.sendMessage(tabId, { type: 'DOWNLOAD_URL', url: fileUrl, filename });
    if (res && res.ok) return { ok: true, size: res.size || 0 };
    return { ok: false, error: (res && res.error) || 'Page download failed' };
  } catch (e) {
    return { ok: false, error: e && e.message ? e.message : 'No page context available' };
  }
}

// Ask the content script to navigate a hidden frame to the media URL. The request is made
// by the page, so it carries the site's own Referer; a session DNR rule (mediaHeaderRule)
// adds Content-Disposition so Chrome saves the file instead of playing it.
async function triggerNavDownload(tabId, url) {
  if (!tabId || !url || !/^https?:\/\//i.test(url)) return false;
  try {
    await ensureContentScript(tabId);
    const res = await chrome.tabs.sendMessage(tabId, { type: 'NAV_DOWNLOAD', url });
    return !!(res && res.ok);
  } catch (e) {
    return false;
  }
}

// Download a direct file by letting the PAGE navigate to it, with a session DNR rule that
// (a) sets the site's Referer and (b) turns the response into an attachment. The page makes
// the request, so the CDN sees a legitimate navigation, and the injected
// Content-Disposition makes Chrome save the bytes instead of playing them. The download is
// streamed to disk by the browser, so a 1 GB file never sits in memory.
async function startPageNavDownload(downloadId, tabId, fileUrl, filename, pageReferer) {
  if (!tabId || !fileUrl || !/^https?:\/\//i.test(fileUrl)) return false;
  if (!dnrReady()) {
    console.warn('[FVD] declarativeNetRequest unavailable - cannot force a save');
    return false;
  }

  let host = '';
  try { host = new URL(fileUrl).hostname; } catch (e) { return false; }
  if (!host) return false;

  // The referer is deliberately left alone here: the navigation is made by the page, so
  // the browser already sends the site's own Referer. Forcing a value would risk sending a
  // wrong one (e.g. the CDN's own origin) and cause the 403 we are trying to avoid.
  const ruleId = await addDnrRule(mediaHeaderRule(host, '', filename, tabId));
  if (!ruleId) return false;

  // A short wait: triggerNavDownload resolves as soon as the frame's src is set, so a
  // navigation that produces no download used to stall the whole start for 12 s before
  // the native path was even tried.
  const waiter = armAttachDownload(fileUrl, filename, downloadId, 2500);
  const sent = await triggerNavDownload(tabId, fileUrl);
  if (!sent) cancelAttachDownload(fileUrl);
  const created = !!(sent && await waiter);

  if (!created) {
    // The attach match can miss (URL normalised by the download manager, entry expired, a
    // start slower than the wait). If the browser is already fetching the file, adopt that
    // transfer instead of starting a second one and stripping the rule from a live download.
    if (await adoptExistingDownload(downloadId, [fileUrl])) {
      setTimeout(() => removeDnrRule(ruleId), 60000);
      return true;
    }
    await removeDnrRule(ruleId);
    console.warn('[FVD] page-navigation download did not start (nav sent=' + sent + '):', fileUrl);
    return false;
  }
  // Keep the rule for a while so resumed/range requests of this download keep both headers.
  setTimeout(() => removeDnrRule(ruleId), 60000);
  return true;
}

// Native download with a DNR rule supplying the Referer the downloads API cannot set.
// A hotlink-protected CDN answers a referer-less request with a small HTML page and status
// 200, which is what used to end up saved as "<name>.htm". The response is therefore
// verified while the download runs (discardIfHtml below) instead of being trusted.
async function startNativeDnrDownload(downloadId, fileUrl, filename, pageReferer) {
  if (!FVD_DL_API) return false;

  let host = '';
  try { host = new URL(fileUrl).hostname; } catch (e) { return false; }
  // Only a real page referer is usable; the media URL's own origin would be rejected.
  let refOrigin = '';
  try {
    if (pageReferer && /^https?:\/\//i.test(pageReferer)) refOrigin = new URL(pageReferer).origin;
  } catch (e) { refOrigin = ''; }

  // No tabId: download-manager requests do not originate from a tab, so this rule is
  // host-wide. It therefore carries the referer only - an attachment header without a tab
  // scope would turn the site's own playback into a download while the rule lives.
  const ruleId = refOrigin ? await addDnrRule(mediaHeaderRule(host, refOrigin, null, 0)) : null;

  let chromeDlId;
  try {
    chromeDlId = await saveUrlViaDownloads(fileUrl, filename, pageReferer);
  } catch (e) {
    await removeDnrRule(ruleId);
    return false;
  }

  chromeDownloadMap.set(chromeDlId, downloadId);
  extIdToChromeDl.set(downloadId, chromeDlId);
  const dl = activeDownloads.get(downloadId);
  if (dl) {
    dl.isDirect = true;
    dl.percent = dl.percent || 0;
    activeDownloads.set(downloadId, dl);
    persistActiveDownloads();
    emitDownloadProgress(dl);
  }
  startChromeDownloadPoll(chromeDlId, downloadId, { discardIfHtml: true });
  if (ruleId) setTimeout(() => removeDnrRule(ruleId), 60000);
  return true;
}

// Keeps the two maps in step and stops a poller in one place.
function unlinkChromeDownload(chromeDlId) {
  const extId = chromeDownloadMap.get(chromeDlId);
  chromeDownloadMap.delete(chromeDlId);
  if (extId && extIdToChromeDl.get(extId) === chromeDlId) extIdToChromeDl.delete(extId);
  stopChromeDownloadPoll(chromeDlId);
}

// Adopts a transfer the browser already started for this URL, so a missed attach match
// does not end in a second download of the same file.
async function adoptExistingDownload(downloadId, urls) {
  if (!FVD_DL_API || !chrome.downloads || typeof chrome.downloads.search !== 'function') return false;
  const wanted = (urls || []).filter(Boolean);
  if (!wanted.length) return false;
  try {
    const items = await chrome.downloads.search({ state: 'in_progress' });
    const match = (items || []).find((it) => it && it.id != null && !chromeDownloadMap.has(it.id) &&
      (wanted.indexOf(it.url) !== -1 || wanted.indexOf(it.finalUrl) !== -1));
    if (!match) return false;
    chromeDownloadMap.set(match.id, downloadId);
    extIdToChromeDl.set(downloadId, match.id);
    const adoptedDl = activeDownloads.get(downloadId);
    if (adoptedDl) {
      adoptedDl.isDirect = true;
      activeDownloads.set(downloadId, adoptedDl);
    }
    startChromeDownloadPoll(match.id, downloadId, { discardIfHtml: true });
    return true;
  } catch (e) {
    return false;
  }
}

// Cancel a download we started and remove the file if it already landed on disk.
async function discardChromeDownload(chromeDlId) {
  try { await chrome.downloads.cancel(chromeDlId); } catch (e) {}
  try {
    const items = await chrome.downloads.search({ id: chromeDlId });
    if (items && items[0] && items[0].state === 'complete') await chrome.downloads.removeFile(chromeDlId);
  } catch (e) {}
  try { await chrome.downloads.erase({ id: chromeDlId }); } catch (e) {}
}

async function startGenericDownload(downloadId, fileUrl, filename, pageReferer, tabId, opts) {
  if (fileUrl && fileUrl.startsWith('blob:')) {
    console.warn('[FVD] blob: URL must use START_BLOB_DOWNLOAD');
    return { ok: false, status: 'error' };
  }

  // The chunked-to-generic fallback already consumed this start's slot, so it must not run
  // the gate again: a second gate burns another Free download and, with this entry counted
  // as active, always answers concurrent_limit while leaving a phantom record behind.
  if (!(opts && opts.skipGate)) {
    const gate = await gateDownloadStart();
    if (!gate.ok) return gate;
  }

  const dlState = {
    id: downloadId, url: fileUrl, filename: filename,
    status: 'downloading', completed: 0, total: 1, percent: 5,
    totalDurationSec: 0, downloadedDurationSec: 0,
    totalDurationFormatted: '', downloadedDurationFormatted: '',
    error: null, totalBytes: 0,
    pageReferer: pageReferer || null,
    tabId: tabId || null
  };
  activeDownloads.set(downloadId, dlState);
  updateBadge();
  persistActiveDownloads();

  registerDownloadReferer(fileUrl, pageReferer);

  // Path 1: let the page navigate to the file with a DNR rule that forces the save. The
  // page's own Referer satisfies hotlink protection and the browser streams it to disk.
  if (await startPageNavDownload(downloadId, tabId, fileUrl, filename, pageReferer)) {
    return { ok: true, status: 'started' };
  }

  // Path 2: the download manager, with the same DNR rule supplying the Referer it cannot
  // set itself. The response is verified so an HTML interstitial is never kept.
  if (await startNativeDnrDownload(downloadId, fileUrl, filename, pageReferer)) {
    return { ok: true, status: 'started' };
  }

  // Path 3: the engine's own fetch, which is all that is left where no host-level
  // protection applies.
  try {
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({
      type: 'START_OFFSCREEN_GENERIC',
      downloadId: downloadId,
      url: fileUrl,
      filename: filename,
      pageReferer: pageReferer || null,
      tabId: tabId || null
    });
  } catch (fallbackErr) {
    failTrackedDownload(downloadId, (fallbackErr && fallbackErr.message) || 'Download failed');
    return { ok: false, status: 'error' };
  }
  return { ok: true, status: 'started' };
}

// Parallel chunk downloader — routes to offscreen runChunkedDownload
// threads=1: normal (single stream), threads=4: fast, threads=8: pro
// When preferOffscreenForFolder is true (batch download into a chosen folder), skip
// browser-managed navigation/downloads so offscreen.js writes straight into the folder.
async function startChunkedDownload(downloadId, fileUrl, filename, pageReferer, threads, tabId, preferOffscreenForFolder) {
  if (fileUrl && fileUrl.startsWith('blob:')) {
    return startGenericDownload(downloadId, fileUrl, filename, pageReferer, tabId);
  }

  const gate = await gateDownloadStart();
  if (!gate.ok) return gate;

  const dlState = {
    id: downloadId, url: fileUrl, filename: filename,
    status: 'downloading', completed: 0, total: 1, percent: 5,
    totalDurationSec: 0, downloadedDurationSec: 0,
    totalDurationFormatted: '', downloadedDurationFormatted: '',
    error: null, totalBytes: 0,
    pageReferer: pageReferer || null,
    tabId: tabId || null
  };
  activeDownloads.set(downloadId, dlState);
  updateBadge();
  persistActiveDownloads();

  registerDownloadReferer(fileUrl, pageReferer);

  if (preferOffscreenForFolder) {
    try {
      const h = new URL(fileUrl).host;
      if (h) await addStreamRefererRules(downloadId, [h], pageReferer);
    } catch (e) {}
  } else {
    // Primary: download through a page navigation so the browser sends the site's real
    // Referer, which is the only thing a hotlink-protected CDN such as erome.com accepts.
    // The injected Content-Disposition forces a save; chrome.downloads cannot set Referer
    // and a normal MV3 extension cannot rewrite its own requests with webRequest.
    if (await startPageNavDownload(downloadId, tabId, fileUrl, filename, pageReferer)) {
      return { ok: true, status: 'started' };
    }

    // Path 2: the download manager with the DNR referer; the response is verified so an
    // HTML interstitial is never kept. Then the offscreen engine as the last resort.
    if (await startNativeDnrDownload(downloadId, fileUrl, filename, pageReferer)) {
      return { ok: true, status: 'started' };
    }
  }

  try {
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({
      type: 'START_OFFSCREEN_CHUNKED',
      downloadId: downloadId,
      url: fileUrl,
      filename: filename,
      pageReferer: pageReferer || null,
      threads: threads || 1,
      tabId: tabId || null
    });
  } catch (err) {
    console.warn('[FVD] Chunked offscreen failed, falling back to generic:', err && err.message);
    const fallback = await startGenericDownload(downloadId, fileUrl, filename, pageReferer, tabId, { skipGate: true });
    if (!fallback || fallback.ok !== true) {
      const cur = activeDownloads.get(downloadId);
      if (cur && cur.status === 'downloading') {
        failTrackedDownload(downloadId, 'Could not start the download');
      }
    }
    return fallback || { ok: false, status: 'error' };
  }

  return { ok: true, status: 'started' };
}

// === Background Batch Download Queue ===
// Lets the user pick multiple videos and download all of them in the background:
// up to maxConcurrent run in parallel while the rest stay queued and start automatically
// as each download finishes, fails, or is cancelled.
let pumpingBatchQueue = false;

async function resolvePageUrlInBackgroundTab(pageUrl) {
  if (!pageUrl || !/^https?:/i.test(pageUrl)) return null;
  let tempTabId = null;
  try {
    const created = await chrome.tabs.create({ url: pageUrl, active: false });
    tempTabId = created && created.id ? created.id : null;
    if (!tempTabId) return null;
    try { await chrome.tabs.update(tempTabId, { muted: true }); } catch (e) {}

    const pickBestForTab = () => {
      const mediaMap = tabMedia.get(tempTabId);
      if (!mediaMap || mediaMap.size === 0) return null;
      const items = Array.from(mediaMap.values()).filter((m) =>
        m && m.url && /^https?:/i.test(m.url) &&
        !isStreamingSegmentUrl(m.url) &&
        !isPreviewMediaUrl(m.url) &&
        !/html|text\/plain/i.test(m.contentType || '')
      );
      if (!items.length) return null;
      const stream = items.find((m) =>
        m.format === 'M3U8' || m.format === 'MPD' ||
        /mpegurl|dash\+xml/i.test(m.contentType || '') ||
        /\.m3u8(\?|#|$)/i.test(m.url) || /\.mpd(\?|#|$)/i.test(m.url)
      );
      if (stream) return stream;
      // Prefer largest real video file (> 200 KB) over tiny stubs
      const bigDirect = items
        .filter((m) => (/\.(mp4|webm|mkv|mov|m4v)(\?|#|$)/i.test(m.url) || /^video\//i.test(m.contentType || '')) && (m.rawSize || 0) > 200 * 1024)
        .sort((a, b) => (b.rawSize || 0) - (a.rawSize || 0));
      if (bigDirect.length) return bigDirect[0];
      const direct = items.find((m) => /\.(mp4|webm|mkv|mov|m4v)(\?|#|$)/i.test(m.url) || /^video\//i.test(m.contentType || ''));
      return direct || null;
    };

    const deadline = Date.now() + 14000;
    let firstSeenAt = 0;
    let nudgedPlayer = false;
    while (Date.now() < deadline) {
      const found = pickBestForTab();
      if (found) {
        const isStreamOrBig = /\.(m3u8|mpd)(\?|#|$)/i.test(found.url) || (found.rawSize || 0) > 200 * 1024;
        if (isStreamOrBig) return found;
        if (!firstSeenAt) firstSeenAt = Date.now();
        if (Date.now() - firstSeenAt >= 1500) return found;
      } else if (!nudgedPlayer && Date.now() > deadline - 12000) {
        nudgedPlayer = true;
        ensureContentScript(tempTabId).catch(() => {});
        // Nudge click-to-play / muted embed players so they request their .m3u8 / .mp4 stream
        chrome.scripting.executeScript({
          target: { tabId: tempTabId, allFrames: true },
          func: () => {
            try {
              document.querySelectorAll('video').forEach((v) => {
                try { v.muted = true; v.play().catch(() => {}); } catch (e) {}
              });
              const playBtn = document.querySelector(
                '.vjs-big-play-button, .jw-icon-display, .plyr__control--overlaid, [class*="play-btn"], [class*="play-button"], button[aria-label*="Play" i]'
              );
              if (playBtn) try { playBtn.click(); } catch (e) {}
            } catch (e) {}
          }
        }).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, 400));
    }
    return pickBestForTab();
  } catch (e) {
    return null;
  } finally {
    if (tempTabId != null) {
      try { await chrome.tabs.remove(tempTabId); } catch (e) {}
    }
  }
}

async function dispatchBatchItem(msg) {
  if (!msg || !msg.type) return { ok: false, status: 'error' };
  let effectiveMsg = msg;
  const looksLikeEmbedOrPage = msg.url && /^https?:/i.test(msg.url) &&
    !/\.(?:m3u8|m3u|mpd|mp4|webm|m4v|mov|mkv|ts|flv|avi|mp3|m4a)(\?|#|$)/i.test(msg.url) &&
    /\/(embed|watch|video|player|e)\b/i.test(msg.url);
  if ((msg.needsBgResolve || looksLikeEmbedOrPage) && msg.url) {
    const resolved = await resolvePageUrlInBackgroundTab(msg.url);
    if (!resolved || !resolved.url) {
      failTrackedDownload(msg.downloadId, 'Could not find a downloadable video on that page');
      return { ok: false, status: 'error' };
    }
    const rUrl = resolved.url;
    const lower = rUrl.toLowerCase();
    const isDash = resolved.format === 'MPD' || lower.includes('.mpd');
    const isHls = !isDash && (resolved.format === 'M3U8' || lower.includes('.m3u8') || lower.includes('.m3u'));
    effectiveMsg = {
      ...msg,
      url: rUrl,
      pageReferer: msg.url,
      type: isDash ? 'START_DASH_DOWNLOAD' : (isHls ? 'START_HLS_DOWNLOAD' : 'START_CHUNKED_DOWNLOAD'),
      needsBgResolve: false
    };
  }
  const ref = resolvePageReferer(effectiveMsg);
  if (effectiveMsg.type === 'START_HLS_DOWNLOAD') {
    return startHlsDownload(effectiveMsg.downloadId, effectiveMsg.url, effectiveMsg.filename, ref, effectiveMsg.tabId);
  }
  if (effectiveMsg.type === 'START_DASH_DOWNLOAD') {
    return startDashDownload(effectiveMsg.downloadId, effectiveMsg.url, effectiveMsg.filename, ref);
  }
  if (effectiveMsg.type === 'START_BLOB_DOWNLOAD') {
    return startBlobDownload(effectiveMsg.downloadId, effectiveMsg.tabId, effectiveMsg.url, effectiveMsg.filename);
  }
  if (effectiveMsg.type === 'START_GENERIC_DOWNLOAD') {
    return startGenericDownload(effectiveMsg.downloadId, effectiveMsg.url, effectiveMsg.filename, ref, effectiveMsg.tabId);
  }
  return startChunkedDownload(
    effectiveMsg.downloadId,
    effectiveMsg.url,
    effectiveMsg.filename,
    ref,
    effectiveMsg.threads || 1,
    effectiveMsg.tabId,
    effectiveMsg.preferOffscreenForFolder === true
  );
}

async function pumpBatchQueue() {
  if (pumpingBatchQueue || pendingBatchQueue.length === 0) return;
  pumpingBatchQueue = true;
  try {
    while (pendingBatchQueue.length > 0) {
      if (!(await canStartNewDownload())) break;
      const next = pendingBatchQueue.shift();
      persistBatchQueue();
      if (!next || !next.downloadId) continue;
      const tracked = activeDownloads.get(next.downloadId);
      if (tracked && tracked.status === 'cancelled') continue;

      let res = null;
      try {
        res = await dispatchBatchItem(next);
      } catch (e) {
        res = { ok: false, status: 'error' };
      }

      if (res && (res.status === 'rate_limited' || res.status === 'terms_required')) {
        // Stop pumping and clear the queued entry that could not start
        activeDownloads.delete(next.downloadId);
        while (pendingBatchQueue.length > 0) {
          const rest = pendingBatchQueue.shift();
          if (rest && rest.downloadId) activeDownloads.delete(rest.downloadId);
        }
        persistActiveDownloadsNow();
        persistBatchQueue();
        updateBadge();
        break;
      }
      if (res && res.status === 'error') {
        // dispatchBatchItem usually fails the entry itself; this catches the paths that do
        // not, so a queued record can never sit in the list forever.
        const cur = activeDownloads.get(next.downloadId);
        if (cur && cur.status === 'queued') {
          failTrackedDownload(next.downloadId, 'Could not start this download. Please try again.');
        }
        continue;
      }
      if (res && res.status === 'concurrent_limit') {
        // Put back at the front and wait for an active slot to free up
        pendingBatchQueue.unshift(next);
        persistBatchQueue();
        break;
      }
    }
  } finally {
    pumpingBatchQueue = false;
    persistBatchQueue();
  }
}

async function findTabForPage(pageReferer) {
  if (!pageReferer) return null;
  let target;
  try { target = new URL(pageReferer); } catch (e) { return null; }
  try {
    const tabs = await chrome.tabs.query({});
    let sameOriginTabId = null;
    for (const tab of tabs || []) {
      try {
        const u = new URL(tab.url || '');
        if (u.origin === target.origin && tab.id != null) {
          if (u.pathname === target.pathname) return tab.id;
          if (sameOriginTabId == null) sameOriginTabId = tab.id;
        }
      } catch (e) {}
    }
    return sameOriginTabId;
  } catch (e) {}
  return null;
}

function resolvePageReferer(message) {
  if (message.pageReferer) return message.pageReferer;
  if (message.pageUrl) return message.pageUrl;
  if (message.referer) return message.referer;
  // Fall back to sniffed initiator for this media URL on the tab
  try {
    if (message.tabId != null && message.url) {
      const mediaMap = tabMedia.get(message.tabId);
      const item = mediaMap && mediaMap.get(message.url);
      if (item && item.initiator) return item.initiator;
    }
  } catch (e) {}
  return null;
}

// === Message Dispatcher ===
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'IS_URL_BLOCKED') {
    sendResponse({ blocked: fvdIsBlockedUrl(message.url) });
  }
  else if (message.type === 'PURGE_HISTORY') {
    purgeExpiredHistory().then(() => sendResponse({ status: 'ok' }));
    return true;
  }
  else if (message.type === 'SAVE_DOWNLOAD_FILE') {
    saveFileViaDownloads(message.blobUrl, message.filename)
      .then(() => sendResponse({ status: 'ok' }))
      .catch(err => sendResponse({ status: 'error', error: err && err.message ? err.message : 'Download failed' }));
    return true;
  }
  else if (message.type === 'GET_MEDIA') {
    const mediaMap = tabMedia.get(message.tabId);
    sendResponse({ media: mediaMap ? Array.from(mediaMap.values()) : [] });
  }
  else if (message.type === 'REFRESH_MEDIA') {
    const tabId = message.tabId;
    const mediaMap = tabMedia.get(tabId);
    if (mediaMap) {
      for (const url of [...mediaMap.keys()]) {
        if (isStreamingSegmentUrl(url) || isPreviewMediaUrl(url)) {
          mediaMap.delete(url);
        }
      }
      updateBadge(tabId);
      sendResponse({ media: Array.from(mediaMap.values()), status: 'ok' });
    } else {
      sendResponse({ media: [], status: 'ok' });
    }
  }
  // From content script: DOM-discovered media
  else if (message.type === 'FOUND_DOM_MEDIA') {
    const tabId = sender.tab ? sender.tab.id : null;
    if (tabId && Array.isArray(message.items)) {
      message.items.forEach(item => {
        const format = item.format || getFormat(item.url, '');
        addMediaItem(tabId, {
          url: item.url,
          filename: item.filename || getCleanFilename(item.url, '', ''),
          format,
          size: item.size || '',
          duration: item.duration || '',
          rawSize: 0,
          contentType: format === 'M3U8' ? 'application/vnd.apple.mpegurl' : 'video/mp4',
          fromPlaylist: !!item.fromPlaylist,
          quality: item.quality || '',
          discoveredAt: Date.now()
        });
      });
      // Every frame posts its own FOUND_DOM_MEDIA, so a raw message.items.length would
      // reset the badge to the last frame's count. getComputedMediaCount() owns it.
      updateBadge(tabId);
    }
    sendResponse({ status: 'ok' });
  }
  else if (message.type === 'COLLECT_MAIN_WORLD') {
    collectMainWorldMedia(message.tabId)
      .then((data) => sendResponse({ ok: true, data }))
      .catch(() => sendResponse({ ok: false, data: null }));
    return true;
  }
  else if (message.type === 'CLEAR_MEDIA') {
    if (message.tabId) {
      tabMedia.set(message.tabId, new Map());
      tabBadgeCounts.set(message.tabId, 0);
      updateBadge(message.tabId);
    }
    sendResponse({ status: 'ok' });
  }
  else if (message.type === 'SET_TAB_BADGE_COUNT') {
    if (message.tabId != null) {
      const count = Math.max(0, Number(message.count) || 0);
      tabBadgeCounts.set(message.tabId, count);
      updateBadge(message.tabId);
    }
    sendResponse({ status: 'ok' });
  }
  // From offscreen.js: hosts discovered while downloading (segments, AES keys). Each of
  // them gets the page Referer before the engine requests it.
  else if (message.type === 'STREAM_REFERER_HOSTS') {
    addStreamRefererRules(message.downloadId, message.hosts, message.pageReferer)
      .then((added) => sendResponse({ added: added || 0 }))
      .catch(() => sendResponse({ added: 0 }));
    return true;
  }
  // From offscreen.js: the media URL answered 403 because it redirects to a token CDN on
  // a host no rule covers yet. Take the redirect here (the 403 is expected and harmless),
  // read the URL it lands on and cover that host, so the engine's retry can succeed.
  else if (message.type === 'RESOLVE_STREAM_HOST') {
    (async () => {
      let ok = false;
      try {
        if (message.url && /^https?:\/\//i.test(message.url)) {
          const res = await fetch(message.url, { redirect: 'follow', cache: 'no-store', credentials: 'include' });
          let host = '';
          try { host = new URL(res.url).host; } catch (e) {}
          if (host && res.url !== message.url) {
            await addStreamRefererRules(message.downloadId, [host], message.pageReferer);
            ok = true;
          }
        }
      } catch (e) {
        console.warn('[FVD] RESOLVE_STREAM_HOST:', e && e.message ? e.message : e);
      }
      sendResponse({ ok: ok });
    })();
    return true;
  }
  // From offscreen.js: a playlist or AES key refused by the engine's own request is
  // read once in the page context, where the site's cookies are first-party.
  else if (message.type === 'PAGE_FETCH_RESOURCE') {
    (async () => {
      try {
        let tabId = message.tabId;
        if (tabId == null) tabId = await findTabForPage(message.pageReferer);
        if (tabId == null) {
          sendResponse({ ok: false, error: 'No page to fetch from' });
          return;
        }
        await ensureContentScript(tabId);
        const res = await chrome.tabs.sendMessage(tabId, {
          type: 'FETCH_PAGE_RESOURCE',
          url: message.url,
          mode: message.mode || 'text'
        }, { frameId: 0 });
        sendResponse(res || { ok: false, error: 'No response from the page' });
      } catch (e) {
        sendResponse({ ok: false, error: e && e.message ? e.message : 'Page fetch failed' });
      }
    })();
    return true;
  }
  else if (message.type === 'START_HLS_DOWNLOAD') {
    if (fvdIsBlockedUrl(message.url)) {
      sendResponse({ status: 'blocked' });
      return;
    }
    startHlsDownload(message.downloadId, message.url, message.filename, resolvePageReferer(message), message.tabId)
      .then((result) => sendResponse(result || { status: 'started' }))
      .catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  else if (message.type === 'START_DASH_DOWNLOAD') {
    if (fvdIsBlockedUrl(message.url)) {
      sendResponse({ status: 'blocked' });
      return;
    }
    startDashDownload(message.downloadId, message.url, message.filename, resolvePageReferer(message))
      .then((result) => sendResponse(result || { status: 'started' }))
      .catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  else if (message.type === 'START_CHUNKED_DOWNLOAD') {
    if (fvdIsBlockedUrl(message.url)) {
      sendResponse({ status: 'blocked' });
      return;
    }
    startChunkedDownload(message.downloadId, message.url, message.filename, resolvePageReferer(message), message.threads || 1, message.tabId)
      .then((result) => sendResponse(result || { status: 'started' }))
      .catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  else if (message.type === 'START_GENERIC_DOWNLOAD') {
    if (fvdIsBlockedUrl(message.url)) {
      sendResponse({ status: 'blocked' });
      return;
    }
    startGenericDownload(message.downloadId, message.url, message.filename, resolvePageReferer(message), message.tabId)
      .then((result) => sendResponse(result || { status: 'started' }))
      .catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  else if (message.type === 'START_BLOB_DOWNLOAD') {
    if (fvdIsBlockedUrl(message.url)) {
      sendResponse({ status: 'blocked' });
      return;
    }
    startBlobDownload(message.downloadId, message.tabId, message.url, message.filename)
      .then((result) => sendResponse(result || { status: 'started' }))
      .catch(() => sendResponse({ status: 'error' }));
    return true;
  }
  else if (message.type === 'START_BATCH_DOWNLOAD') {
    (async () => {
      try {
        if (typeof termsAcceptanceRequired === 'function' && await termsAcceptanceRequired()) {
          notifyTermsRequired();
          sendResponse({ ok: false, status: 'terms_required' });
          return;
        }
        const rawItems = Array.isArray(message.items) ? message.items : [];
        const validItems = rawItems.filter((it) => it && it.url && it.downloadId && !fvdIsBlockedUrl(it.url));
        if (validItems.length === 0) {
          sendResponse({ ok: false, status: 'empty' });
          return;
        }
        for (const it of validItems) {
          batchDownloadIds.add(it.downloadId);
          if (!activeDownloads.has(it.downloadId)) {
            activeDownloads.set(it.downloadId, {
              id: it.downloadId,
              url: it.url,
              filename: it.filename || 'video.mp4',
              status: 'queued',
              completed: 0,
              total: 1,
              percent: 0,
              totalDurationSec: 0,
              downloadedDurationSec: 0,
              totalDurationFormatted: '',
              downloadedDurationFormatted: '',
              error: null,
              totalBytes: 0,
              pageReferer: resolvePageReferer(it)
            });
          }
          pendingBatchQueue.push(it);
        }
        persistActiveDownloadsNow();
        persistBatchQueue();
        updateBadge();
        pumpBatchQueue();
        sendResponse({ ok: true, status: 'started', count: validItems.length });
      } catch (e) {
        sendResponse({ ok: false, status: 'error' });
      }
    })();
    return true;
  }
  // From popup: get all download states
  // From the engine tab: the file is ready, so bring that tab forward. Without a
  // download manager the save only happens through a click on a real link there.
  else if (message.type === 'ACTIVATE_ENGINE_TAB') {
    (async () => {
      const tabId = await findEngineTabId();
      if (tabId != null) {
        try {
          await chrome.tabs.update(tabId, { active: true });
        } catch (e) {}
      }
      sendResponse({ status: 'ok' });
    })();
    return true;
  }
  else if (message.type === 'GET_ALL_DOWNLOADS') {
    sendResponse({ downloads: Array.from(activeDownloads.values()) });
  }
  // From popup: log a direct (non-HLS) download to history
  else if (message.type === 'LOG_DIRECT_DOWNLOAD') {
    saveDownloadToHistory({
      filename: message.filename, url: message.url,
      size: message.size || 'Direct', duration: message.duration || ''
    });
    sendResponse({ status: 'ok' });
  }
  // From offscreen.js: progress update
  else if (message.type === 'OFFSCREEN_PROGRESS') {
    if (message.state && message.state.id) {
      // cancelled from offscreen -> remove locally too
      if (message.state.status === 'cancelled') {
        activeDownloads.delete(message.state.id);
        persistActiveDownloads();
        clearDownloadControlFlag(message.state.id);
        updateBadge();
        sendResponse({ status: 'ok' });
        return;
      }
      const incoming = message.state;
      const currentState = activeDownloads.get(incoming.id);
      const terminalState = incoming.status === 'completed' || incoming.status === 'error';
      // Late progress from an engine run that was cancelled (or whose entry was removed)
      // must not put the download back in the list.
      if (!terminalState && (!currentState || currentState.status === 'cancelled')) {
        sendResponse({ status: 'ok' });
        return;
      }
      if (terminalState && !currentState) {
        sendResponse({ status: 'ok' });
        return;
      }
      activeDownloads.set(message.state.id, message.state);
      if (terminalState) persistActiveDownloadsNow(); else persistActiveDownloads();

      // Auto-remove completed/error entries after 45s so the banner doesn't grow forever
      if (message.state.status === 'completed' || message.state.status === 'error') {
        clearDownloadControlFlag(message.state.id);
        const sid = message.state.id;
        if (!cleanupScheduled.has(sid)) {
          cleanupScheduled.add(sid);
          setTimeout(() => {
            cleanupScheduled.delete(sid);
            const cur = activeDownloads.get(sid);
            if (cur && (cur.status === 'completed' || cur.status === 'error')) {
              activeDownloads.delete(sid);
              persistActiveDownloads();
              updateBadge();
            }
          }, 45000);
        }
      }

      // A stream that ended, failed or was cancelled no longer needs its referer rules.
      if (['completed', 'error', 'cancelled'].indexOf(message.state.status) !== -1) {
        releaseStreamRefererRules(message.state.id);
        pumpBatchQueue();
      }

      // Update badge with percentage
      if (message.state.status === 'downloading' && message.state.percent) {
        chrome.action.setBadgeText({ text: `${message.state.percent}%` });
        chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
      } else if (message.state.status === 'paused') {
        chrome.action.setBadgeText({ text: '⏸' });
        chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
      } else if (message.state.status === 'merging') {
        chrome.action.setBadgeText({ text: '💾' });
      } else if (message.state.status === 'completed') {
        chrome.action.setBadgeText({ text: '✅' });
        maybeFlagReviewPrompt(message.state.id);
        setTimeout(() => updateBadge(), 5000);
      } else if (message.state.status === 'error') {
        chrome.action.setBadgeText({ text: '❌' });
      }
    }
    sendResponse({ status: 'ok' });
  }
  // From offscreen.js: download completed, save to history
  else if (message.type === 'OFFSCREEN_DOWNLOAD_COMPLETE') {
    releaseStreamRefererRules(message.downloadId);
    if (FVD_DL_API) {
      saveDownloadToHistory({
        filename: message.filename, url: message.url,
        size: message.size || 'Stream', duration: message.duration || ''
      });
    } else {
      // With no download manager, downloads.onChanged never fires: this report is the
      // only completion signal there is. completeTrackedDownload() writes the history
      // entry and finishes the tracked download, so Free users still get the same
      // post-download page as on desktop.
      completeTrackedDownload(message.downloadId);
    }
    sendResponse({ status: 'ok' });
  }
  // From popup: pause / resume / cancel
  else if (message.type === 'PAUSE_DOWNLOAD') {
    (async () => {
      const dl = activeDownloads.get(message.downloadId);
      if (dl) {
        dl.status = 'paused';
        activeDownloads.set(message.downloadId, dl);
        persistActiveDownloads();
        await setDownloadControlFlag(message.downloadId, 'paused');
        // A transfer handed to chrome.downloads has no task in the engine, so the message
        // below reached nobody and Pause looked broken.
        const pausedChromeId = extIdToChromeDl.get(message.downloadId);
        if (pausedChromeId != null && FVD_DL_API && chrome.downloads && chrome.downloads.pause) {
          try { await chrome.downloads.pause(pausedChromeId); } catch (e) {}
        }
        chrome.action.setBadgeText({ text: '⏸' });
        chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
        await forwardToOffscreen('PAUSE_OFFSCREEN_DOWNLOAD', message.downloadId);
      }
      sendResponse({ status: 'paused' });
    })();
    return true;
  }
  else if (message.type === 'RESUME_DOWNLOAD') {
    (async () => {
      const dl = activeDownloads.get(message.downloadId);
      if (dl) {
        dl.status = 'downloading';
        activeDownloads.set(message.downloadId, dl);
        persistActiveDownloads();
        await setDownloadControlFlag(message.downloadId, 'downloading');
        const resumedChromeId = extIdToChromeDl.get(message.downloadId);
        if (resumedChromeId != null && FVD_DL_API && chrome.downloads && chrome.downloads.resume) {
          try { await chrome.downloads.resume(resumedChromeId); } catch (e) {}
        }
        chrome.action.setBadgeText({ text: `${dl.percent || 0}%` });
        chrome.action.setBadgeBackgroundColor({ color: '#3b82f6' });
        await forwardToOffscreen('RESUME_OFFSCREEN_DOWNLOAD', message.downloadId);
      }
      sendResponse({ status: 'resumed' });
    })();
    return true;
  }
  else if (message.type === 'CANCEL_DOWNLOAD') {
    (async () => {
      const qIdx = pendingBatchQueue.findIndex((it) => it && it.downloadId === message.downloadId);
      if (qIdx !== -1) pendingBatchQueue.splice(qIdx, 1);
      const dl = activeDownloads.get(message.downloadId);
      if (dl) {
        dl.status = 'cancelled';
        activeDownloads.set(message.downloadId, dl);
        await persistActiveDownloadsNow();
        await setDownloadControlFlag(message.downloadId, 'cancelled');
        updateBadge();
        releaseStreamRefererRules(message.downloadId);
        // A browser-managed transfer (page navigation or downloads API) is unknown to the
        // engine, so the offscreen cancel below reached nobody and the file still landed.
        const chromeDlId = extIdToChromeDl.get(message.downloadId);
        if (chromeDlId != null) {
          unlinkChromeDownload(chromeDlId);
          if (FVD_DL_API && chrome.downloads) await discardChromeDownload(chromeDlId);
        }
        await forwardToOffscreen('CANCEL_OFFSCREEN_DOWNLOAD', message.downloadId);
      }
      persistBatchQueue();
      pumpBatchQueue();
      sendResponse({ status: 'cancelled' });
    })();
    return true;
  }
  else if (message.type === 'REMOVE_DOWNLOAD_ENTRY') {
    const qIdx = pendingBatchQueue.findIndex((it) => it && it.downloadId === message.downloadId);
    if (qIdx !== -1) pendingBatchQueue.splice(qIdx, 1);
    const removedChromeId = extIdToChromeDl.get(message.downloadId);
    if (removedChromeId != null) unlinkChromeDownload(removedChromeId);
    activeDownloads.delete(message.downloadId);
    batchDownloadIds.delete(message.downloadId);
    releaseStreamRefererRules(message.downloadId);
    persistActiveDownloadsNow();
    persistBatchQueue();
    updateBadge();
    pumpBatchQueue();
    sendResponse({ status: 'removed' });
  }
});

// === Right-click "Download this video" ===
const FVD_CTX_ID = 'fvd-download-media';

// 'video'/'audio' only match when the click lands on the element itself. Most players put
// an overlay, poster or control bar on top of the video, so the menu never appeared there.
// 'page'/'frame'/'link' are included as well and the click handler falls back to the media
// sniffed on the tab, which is what the popup uses too.
function fvdMenuSpec() {
  return {
    id: FVD_CTX_ID,
    title: chrome.i18n.getMessage('ctxDownloadVideo') || 'Download video with Flash Video Downloader',
    contexts: ['video', 'audio', 'page', 'frame', 'link']
  };
}

function fvdCreateContextMenu() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create(fvdMenuSpec(), () => void chrome.runtime.lastError);
  });
}

// Chrome removes every context menu of an extension when it is reloaded, and a reload does
// not fire onInstalled - so without this the menu stayed missing until the browser was
// restarted. Re-creating is idempotent; a duplicate id only raises lastError, which is
// ignored here.
function fvdEnsureContextMenu() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.create(fvdMenuSpec(), () => void chrome.runtime.lastError);
}

function fvdConfigureSidePanel() {
  if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(() => {
  fvdCreateContextMenu();
  fvdConfigureSidePanel();
});
if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    fvdCreateContextMenu();
    fvdConfigureSidePanel();
  });
}
fvdEnsureContextMenu();
fvdConfigureSidePanel();

if (chrome.contextMenus) chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== FVD_CTX_ID || !tab) return;
  const tabId = tab.id;
  const pageUrl = info.frameUrl || info.pageUrl || tab.url || null;
  let url = info.srcUrl || '';
  // Players that use blob:/MediaSource or an empty src: fall back to what was sniffed on
  // this tab. Images are skipped - an album page has plenty of those and the menu is for
  // video - and anything that looks like a video file wins.
  if (!url || url.startsWith('blob:')) {
    const media = Array.from((tabMedia.get(tabId) || new Map()).values())
      .filter(m => m && m.url && !isStreamingSegmentUrl(m.url) && !isPreviewMediaUrl(m.url));
    const looksLikeVideo = (u) => /\.(mp4|webm|mkv|mov|m4v|m3u8|mpd|ts|flv|avi)(\?|#|$)/i.test(u);
    const best = media.find(m => looksLikeVideo(m.url)) || media.find(m => m.url.startsWith('blob:'));
    if (best) url = best.url;
  }
  let res = { ok: false };
  if (url && !fvdIsBlockedUrl(url) && !fvdIsBlockedUrl(pageUrl || '')) {
    const downloadId = btoa(unescape(encodeURIComponent(url))).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24) + Date.now().toString(36);
    const filename = getCleanFilename(url, '', '');
    const format = getFormat(url, '');
    try {
      if (url.startsWith('blob:')) res = await startBlobDownload(downloadId, tabId, url, filename);
      else if (format === 'MPD') res = await startDashDownload(downloadId, url, filename, pageUrl);
      else if (format === 'M3U8') res = await startHlsDownload(downloadId, url, filename, pageUrl);
      else {
        const pro = await isProUser().catch(() => ({}));
        res = await startChunkedDownload(downloadId, url, filename, pageUrl, pro.isPro ? 8 : 1, tabId);
      }
    } catch (e) { res = { ok: false }; }
  }
  // Nothing usable, or terms/limit gate refused: show the panel/popup, which explains and lets the user pick
  if (!res || res.ok === false || (res.status && res.status !== 'started')) {
    if (chrome.sidePanel && typeof chrome.sidePanel.open === 'function') {
      try { await chrome.sidePanel.open({ tabId }); } catch (e) {}
    } else {
      try { await chrome.action.openPopup(); } catch (e) {}
    }
  }
});
