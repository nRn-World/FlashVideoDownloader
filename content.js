// Flash Video Downloader - Content Script (on-demand injection via activeTab + scripting)
// Scans DOM for openly accessible media on the active tab only.

(() => {
  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) return;
  // Bump token when SCAN_PAGE logic changes so re-inject works without full tab reload
  const FVD_CONTENT_BUILD = '3.7.1-streamphp';
  if (globalThis.__FVD_CONTENT_BUILD__ === FVD_CONTENT_BUILD) return;
  globalThis.__FVD_CONTENT_BUILD__ = FVD_CONTENT_BUILD;
  globalThis.__FVD_CONTENT_LOADED__ = true;

  const hookedMediaUrls = globalThis.__FVD_HOOKED_MEDIA__ || new Map();
  globalThis.__FVD_HOOKED_MEDIA__ = hookedMediaUrls;

  if (typeof fvdIsBlockedUrl === 'function' && fvdIsBlockedUrl(window.location.href)) {
    return;
  }

  function formatTimeText(sec) {
    if (!sec || isNaN(sec) || sec <= 0) return '';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return `${h}h ${m}m ${s}s`;
    return `${m}m ${s}s`;
  }

  function isVisibleMediaElement(el) {
    if (!el || !el.isConnected) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 30 || rect.height < 30) return false;
    return true;
  }

  function collectVisibleVideos() {
    const videos = [...document.querySelectorAll('video')].filter(isVisibleMediaElement);
    videos.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return (rb.width * rb.height) - (ra.width * ra.height);
    });
    return videos;
  }

  function isFakeOrTrailerMediaUrl(url) {
    const u = (url || '').toLowerCase();
    // Site-local /videofile/*.mp4 stubs are often 404 placeholders (e.g. ukdevilz)
    if (/\/videofile\/[^/?#]+\.mp4(?:\?|#|$)/i.test(u) && !/pvvstream\.pro/i.test(u)) return true;
    // Related-video trailers / previews – not the main watch source
    if (/\/tr_\d+p\.mp4/i.test(u)) return true;
    if (/\/preview_\d+\.(jpg|jpeg|png|webp|gif)/i.test(u)) return true;
    if (isTubeCmsVideoUrl(u) || /\b(240p|360p|480p|720p|1080p|1440p|2160p|4k)\b/i.test(u)) return false;
    if (/(?:^|[\/_\-.?&=])(thumbnails?|preview|trailer|poster|sprite|placeholder|avatar|favicon|banner)(?:[\/_\-.?&=]|$)/i.test(u)) return true;
    return false;
  }

  // HLS/DASH segments are not things a user downloads: one film fetches thousands of
  // them, so listing them buried the one playlist that matters. Mirrors
  // isStreamingSegmentUrl() in background.js, otherwise the badge (which filters them)
  // and the popup list disagree.
  function isStreamingSegmentUrl(url) {
    const u = (url || '').toLowerCase();
    if (/\.(ts|m4s|fmp4|cmfv|cmfa|vtt|srt)(?:[?#/]|$)/i.test(u)) return true;
    if (/\/(segment|segments|chunk|chunks|frag|fragment)(\/|[-_]|\d)/i.test(u)) return true;
    return false;
  }

  // Alla filändelser vi känner igen – samma lista som background.js MEDIA_EXTENSIONS.
  // Används för att hitta länkar/URL:er till riktiga mediafiler oavsett container.
  const MEDIA_URL_EXTENSIONS = [
    'mp4', 'm4v', 'm4s', 'fmp4', 'cmfv', 'cmfa', 'webm', 'flv', 'f4v',
    'm3u8', 'm3u', 'mpd', 'ts', 'm2ts', 'mts', 'mov', 'avi', 'mkv', 'ogv', 'ogm',
    '3gp', '3g2', 'wmv', 'asf', 'vob', 'm2v', 'divx', 'mpg', 'mpeg', 'av1', 'hevc',
    'mp3', 'm4a', 'aac', 'wav', 'ogg', 'opus', 'flac', 'wma'
  ];

  function hasMediaExtension(url) {
    const u = (url || '').toLowerCase().split(/[?#]/)[0].replace(/\/+$/, '');
    return MEDIA_URL_EXTENSIONS.some(ext => u.endsWith('.' + ext));
  }

  // Src-kandidater från ett <video>/<audio>/<source>-element.
  // Läser även getAttribute('src') så att relativa attribut visas innan webbläsaren
  // hunnit absolutifiera dem, plus alla <source>-barn, och extraherar kvalitetsmärkning.
  function mediaElementCandidateObjects(el) {
    const out = [];
    const add = (url, quality) => {
      if (!url || typeof url !== 'string') return;
      const clean = url.trim();
      if (clean && !clean.startsWith('javascript:') && !clean.startsWith('data:')) {
        out.push({ url: clean, quality: quality ? String(quality) : '' });
      }
    };

    if (el.tagName === 'SOURCE') {
      const q = el.getAttribute('label') || el.getAttribute('res') || el.getAttribute('data-quality') || el.getAttribute('title') || '';
      add(el.getAttribute('src'), q);
      add(el.src, q);
    } else {
      add(el.getAttribute ? el.getAttribute('src') : null, '');
      add(el.src, '');
      add(el.currentSrc, '');
      if (el.querySelectorAll) {
        el.querySelectorAll('source').forEach(src => {
          const q = src.getAttribute('label') || src.getAttribute('res') || src.getAttribute('data-quality') || src.getAttribute('title') || '';
          add(src.getAttribute('src'), q);
          add(src.src, q);
        });
      }
    }
    return out;
  }

  // Länkar som pekar direkt på en videofil, t.ex.
  // <a href="/mp4/klipp-1080p.mp4" download>. Dessa syns aldrig i nätverkssniffningen
  // förrän användaren klickar, så de måste läsas direkt från DOM.
  // A download attribute does not make a file a video: archives, documents and
  // installers are linked with it too and used to be listed as downloadable media.
  const NON_MEDIA_LINK_RE = /\.(zip|rar|7z|gz|tgz|tar|pdf|docx?|xlsx?|pptx?|apk|exe|msi|dmg|iso|txt|csv|json|xml|html?)(?:[?#]|$)/i;
  const MEDIA_LINK_HINT_RE = /(video|film|movie|clip|audio|sound|music|podcast|stream)/i;

  function collectMediaLinks(addUrl) {
    const anchors = document.querySelectorAll('a[href], a[download]');
    for (const a of anchors) {
      const rawHref = a.getAttribute('href');
      if (!rawHref) continue;
      if (/^(#|data:|javascript:|mailto:|tel:)/i.test(rawHref.trim())) continue;
      let href;
      try {
        href = new URL(rawHref.trim(), document.baseURI || window.location.href).href;
      } catch (e) {
        continue;
      }
      if (!/^(https?:|blob:)/i.test(href)) continue;
      if (NON_MEDIA_LINK_RE.test(href.split(/[?#]/)[0])) continue;
      const hasDownloadAttr = a.hasAttribute('download');
      const label = (a.getAttribute('download') || a.getAttribute('title') || a.getAttribute('aria-label') || a.textContent || '').trim();
      if (!hasMediaExtension(href)) {
        // Without a media extension the link only counts when it is a download link
        // whose own label says it is audio or video.
        if (!hasDownloadAttr || !MEDIA_LINK_HINT_RE.test(label)) continue;
      }
      addUrl(href, /\.[a-z0-9]{2,5}$/i.test(label) ? label : '', 0, { fromLink: true });
    }
  }

  // Alla mediaelement på sidan, även de som ligger under folden eller är dolda –
  // annars missas t.ex. rutnät med 18 videor på samma sida.
  function collectAllMediaElements() {
    return [...document.querySelectorAll('video, audio, source')];
  }

  function parseJsonObjectAfterAssign(text, assignPattern) {
    const match = text.match(assignPattern);
    if (!match || match.index == null) return null;
    const start = match.index + match[0].length;
    if (text[start] !== '{') return null;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(text.slice(start, i + 1));
          } catch (e) {
            return null;
          }
        }
      }
    }
    return null;
  }

  // --- XOR URL decipher (xHamster-style xplayerSettings ciphertext) ---
  function toInt32(n) {
    return n | 0;
  }

  function u32ShiftRight(s, bits) {
    return (s >>> bits) | 0;
  }

  function createXhByteGenerator(algoId, seed) {
    let s = toInt32(seed);
    const algos = {
      1(v) {
        s = toInt32(Math.imul(v, 1664525) + 1013904223);
        return s;
      },
      2(v) {
        let x = toInt32(v ^ (v << 13));
        x = toInt32(x ^ u32ShiftRight(x, 17));
        s = toInt32(x ^ (x << 5));
        return s;
      },
      3(v) {
        s = toInt32(v + 0x9e3779b9);
        let x = toInt32(s ^ u32ShiftRight(s, 16));
        x = toInt32(Math.imul(x, toInt32(0x85ebca77)));
        x = toInt32(x ^ u32ShiftRight(x, 13));
        x = toInt32(Math.imul(x, toInt32(0xc2b2ae3d)));
        return toInt32(x ^ u32ShiftRight(x, 16));
      },
      4(v) {
        s = toInt32(v + 0x6d2b79f5);
        let x = toInt32((s << 7) | u32ShiftRight(s, 25));
        x = toInt32(x + 0x9e3779b9);
        x = toInt32(x ^ u32ShiftRight(x, 11));
        return toInt32(Math.imul(x, 0x27d4eb2d));
      },
      5(v) {
        let x = toInt32(v ^ (v << 7));
        x = toInt32(x ^ u32ShiftRight(x, 9));
        x = toInt32(x ^ (x << 8));
        s = toInt32(x + 0xa5a5a5a5);
        return s;
      },
      6(v) {
        s = toInt32(Math.imul(v, toInt32(0x2c9277b5)) + toInt32(0xac564b05));
        const s2 = toInt32(s ^ u32ShiftRight(s, 18));
        const shift = u32ShiftRight(s, 27) & 31;
        return toInt32(u32ShiftRight(s2, shift));
      },
      7(v) {
        s = toInt32(v + toInt32(0x9e3779b9));
        let e = toInt32(s ^ (s << 5));
        e = toInt32(Math.imul(e, toInt32(0x7feb352d)));
        e = toInt32(e ^ u32ShiftRight(e, 15));
        return toInt32(Math.imul(e, toInt32(0x846ca68b)));
      }
    };
    const algo = algos[algoId];
    if (!algo) return null;
    return function nextByte() {
      return algo(s) & 0xff;
    };
  }

  function hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(hex.substr(i * 2, 2), 16);
    }
    return out;
  }

  function decipherXhHexString(hexString) {
    if (!hexString || !/^[0-9a-fA-F]{12,}$/.test(hexString) || hexString.length % 2 !== 0) return null;
    try {
      const byteData = hexToBytes(hexString);
      if (byteData.length < 6) return null;
      const seed = new DataView(byteData.buffer, byteData.byteOffset + 1, 4).getInt32(0, true);
      const nextByte = createXhByteGenerator(byteData[0], seed);
      if (!nextByte) return null;
      let decoded = '';
      for (let i = 5; i < byteData.length; i++) {
        decoded += String.fromCharCode(byteData[i] ^ nextByte());
      }
      return decoded;
    } catch (e) {
      return null;
    }
  }

  function decipherXhFormatUrl(formatUrl) {
    if (!formatUrl || typeof formatUrl !== 'string') return null;
    const raw = formatUrl.trim();

    // Bare hex ciphertext → usually a full https URL after XOR
    if (/^[0-9a-fA-F]{12,}$/.test(raw) && raw.length % 2 === 0) {
      return decipherXhHexString(raw);
    }

    let parsed;
    try {
      parsed = new URL(raw, window.location.href);
    } catch (e) {
      return null;
    }

    // /HEX/rest or /HEX,rest
    let pathMatch = parsed.pathname.match(/^\/([0-9a-fA-F]{12,})([/,].+)$/);
    if (pathMatch) {
      const deciphered = decipherXhHexString(pathMatch[1]);
      if (!deciphered) return null;
      if (/^https?:\/\//i.test(deciphered)) return deciphered;
      parsed.pathname = '/' + String(deciphered).replace(/^\//, '') + pathMatch[2];
      return parsed.href;
    }

    // /HEX only (no remainder) – common after site changes
    pathMatch = parsed.pathname.match(/^\/([0-9a-fA-F]{12,})$/);
    if (pathMatch) {
      const deciphered = decipherXhHexString(pathMatch[1]);
      if (!deciphered) return null;
      if (/^https?:\/\//i.test(deciphered)) return deciphered;
      parsed.pathname = '/' + String(deciphered).replace(/^\//, '');
      return parsed.href;
    }

    if (/^https?:\/\//i.test(parsed.href)) return parsed.href;
    return null;
  }

  function qualityLabelFrom(value) {
    if (value == null) return '';
    const s = String(value).replace(/p$/i, '');
    return /^\d{3,4}$/.test(s) ? `${s}p` : (String(value) || '');
  }

  function resolveMaybeCipherUrl(raw, meta) {
    if (!raw || typeof raw !== 'string') return null;
    let url = null;
    if (meta && meta.rawCipher) {
      url = decipherXhFormatUrl(raw);
    } else if (/^[0-9a-fA-F]{12,}$/.test(raw.trim()) && raw.trim().length % 2 === 0) {
      url = decipherXhFormatUrl(raw);
    } else if (/^https?:\/\//i.test(raw)) {
      url = raw;
    } else {
      url = decipherXhFormatUrl(raw);
    }
    if (!url) return null;
    if (url.startsWith('//')) url = 'https:' + url;
    if (!/^https?:\/\//i.test(url)) return null;
    // Reject failed XOR that yields printable junk without a real media hint
    if (!/\.(m3u8|m3u|mpd|mp4|webm)(?:\?|#|$|\/)/i.test(url) && !/\/hls\//i.test(url) && !(meta && (meta.kind === 'model' || meta.kind === 'hls'))) {
      // Still allow CDN paths that look like video delivery
      if (!/\/(video|videos|media|stream|play)/i.test(url)) return null;
    }
    return url;
  }

  // The hook reports every media request it sees. Keeping every URL forever (segments,
  // ad noise, iframe requests) grew the map without bound and re-sent all of it on each
  // scan, so the map is capped and new URLs leave in one batched message.
  const HOOKED_MEDIA_LIMIT = 250;
  function trimHookedMedia() {
    while (hookedMediaUrls.size > HOOKED_MEDIA_LIMIT) {
      const oldest = hookedMediaUrls.keys().next().value;
      if (oldest == null) break;
      hookedMediaUrls.delete(oldest);
    }
  }

  const hookedPendingItems = new Map();
  let hookedFlushTimer = null;
  function queueHookedItem(item) {
    if (!item || !item.url) return;
    hookedPendingItems.set(item.url, item);
    if (hookedFlushTimer) return;
    hookedFlushTimer = setTimeout(() => {
      hookedFlushTimer = null;
      const items = Array.from(hookedPendingItems.values());
      hookedPendingItems.clear();
      if (!items.length) return;
      try {
        if (!chrome.runtime || !chrome.runtime.id) return;
        const pending = chrome.runtime.sendMessage({ type: 'FOUND_DOM_MEDIA', items });
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch (e) {}
    }, 250);
  }

  function rememberHookedUrl(rawUrl, meta) {
    const url = resolveMaybeCipherUrl(rawUrl, meta);
    if (!url || !/^https?:\/\//i.test(url)) return null;
    if (typeof fvdIsBlockedUrl === 'function' && fvdIsBlockedUrl(url)) return null;
    if (isFakeOrTrailerMediaUrl(url)) return null;
    // Never list a stream fragment, whatever reported it.
    if (isStreamingSegmentUrl(url)) return null;
    const quality = (meta && meta.quality) ? qualityLabelFrom(meta.quality) : '';
    const isHls = /\.m3u8(?:\?|#|$|\/)/i.test(url) || (meta && meta.kind === 'hls');
    hookedMediaUrls.set(url, {
      fromPlaylist: true,
      quality: quality || (isHls ? 'HLS' : ''),
      format: isHls ? 'M3U8' : undefined
    });
    trimHookedMedia();
    const pageTitle = (document.title || 'video').trim() || 'video';
    queueHookedItem({
      url,
      filename: `${pageTitle}${quality ? '_' + quality : (isHls ? '_hls' : '')}.mp4`,
      format: isHls ? 'M3U8' : 'MP4',
      fromPlaylist: true,
      quality: quality || (isHls ? 'HLS' : '')
    });
    return url;
  }

  function ingestMainWorldData(data, addUrl) {
    if (!data || typeof data !== 'object') return;
    const pageTitle = (document.title || 'video').trim() || 'video';

    for (const raw of data.hls || []) {
      const url = resolveMaybeCipherUrl(raw, { rawCipher: true, kind: 'hls' });
      if (!url) continue;
      addUrl(url, `${pageTitle}_hls.mp4`, 0, { fromPlaylist: true, quality: 'HLS' });
      hookedMediaUrls.set(url, { fromPlaylist: true, quality: 'HLS', format: 'M3U8' });
    }

    for (const entry of data.standard || []) {
      const raw = entry && (entry.url || (typeof entry === 'string' ? entry : null));
      const url = resolveMaybeCipherUrl(raw, { rawCipher: true, kind: 'standard' });
      if (!url) continue;
      const quality = qualityLabelFrom(entry && entry.quality);
      addUrl(url, `${pageTitle}${quality ? '_' + quality : ''}.mp4`, 0, {
        fromPlaylist: true,
        quality
      });
      hookedMediaUrls.set(url, { fromPlaylist: true, quality });
    }

    for (const entry of data.model || []) {
      const url = entry && entry.url;
      if (!url) continue;
      const quality = qualityLabelFrom(entry.quality);
      addUrl(url, `${pageTitle}${quality ? '_' + quality : ''}.mp4`, 0, {
        fromPlaylist: true,
        quality
      });
      hookedMediaUrls.set(url, { fromPlaylist: true, quality });
    }

    for (const url of data.perf || []) {
      if (!url || !/^https?:\/\//i.test(url)) continue;
      addUrl(url, `${pageTitle}.mp4`, 0, { fromPlaylist: true, quality: /\.m3u8/i.test(url) ? 'HLS' : '' });
    }

    trimHookedMedia();
  }

  // JWPlayer / tube CMS pages often expose progressive MP4 URLs in window.playlist
  // (content scripts cannot read page JS globals – parse inline script text instead).
  function collectEmbeddedPlaylistSources(addUrl) {
    const scripts = document.querySelectorAll('script:not([src])');
    for (const script of scripts) {
      const text = script.textContent || '';
      if (!text || text.length > 500000) continue;
      if (!/playlist|sources/i.test(text)) continue;

      const playlist =
        parseJsonObjectAfterAssign(text, /window\.playlist\s*=\s*/) ||
        parseJsonObjectAfterAssign(text, /(?:var|let|const)\s+playlist\s*=\s*/);

      const sources = playlist && Array.isArray(playlist.sources) ? playlist.sources : null;
      if (!sources || !sources.length) continue;

      const pageTitle = (document.title || 'video').trim() || 'video';
      for (const source of sources) {
        if (!source || typeof source !== 'object') continue;
        const file = source.file || source.src || source.url;
        if (!file || typeof file !== 'string') continue;
        if (isFakeOrTrailerMediaUrl(file)) continue;
        const label = source.label != null ? String(source.label).replace(/p$/i, '') : '';
        const quality = label && /^\d{3,4}$/.test(label) ? `${label}p` : (label || '');
        const typeHint = (source.type || '').toLowerCase();
        let hintName = pageTitle;
        if (quality) hintName = `${pageTitle}_${quality}`;
        if (typeHint.includes('webm')) hintName += '.webm';
        else hintName += '.mp4';
        addUrl(file, hintName, 0, { fromPlaylist: true, quality });
      }
    }
  }

  // xHamster / xplayer: sources live in window.initials (often XOR-obfuscated)
  function collectXplayerSources(addUrl) {
    const scripts = document.querySelectorAll('script:not([src])');
    const pageTitle = (document.title || 'video').trim() || 'video';
    let foundHls = false;

    for (const script of scripts) {
      const text = script.textContent || '';
      if (!text || text.length > 2500000) continue;
      if (!/initials|xplayerSettings/i.test(text)) continue;

      const initials = parseJsonObjectAfterAssign(text, /window\.initials\s*=\s*/);
      if (!initials || typeof initials !== 'object') continue;

      const xplayer =
        (initials.xplayerSettings && initials.xplayerSettings.sources) ||
        (initials.xplayerSettings2 && initials.xplayerSettings2.sources) ||
        null;
      if (!xplayer || typeof xplayer !== 'object') continue;

      const hls = xplayer.hls;
      if (hls && typeof hls === 'object') {
        for (const key of ['url', 'fallback']) {
          const raw = hls[key];
          if (!raw || typeof raw !== 'string') continue;
          const url = decipherXhFormatUrl(raw);
          if (!url || isFakeOrTrailerMediaUrl(url)) continue;
          foundHls = true;
          addUrl(url, `${pageTitle}_hls.mp4`, 0, { fromPlaylist: true, quality: 'HLS' });
        }
      }

      // Progressive MP4s on this stack often 403 / "Wrong key" – only use if no HLS
      if (!foundHls) {
        const standard = xplayer.standard;
        if (standard && typeof standard === 'object') {
          for (const formatsList of Object.values(standard)) {
            if (!Array.isArray(formatsList)) continue;
            for (const fmt of formatsList) {
              if (!fmt || typeof fmt !== 'object') continue;
              const quality = qualityLabelFrom(fmt.quality || fmt.label);
              for (const key of ['url', 'fallback']) {
                const raw = fmt[key];
                if (!raw || typeof raw !== 'string') continue;
                const url = decipherXhFormatUrl(raw);
                if (!url || isFakeOrTrailerMediaUrl(url)) continue;
                let hintName = pageTitle;
                if (quality) hintName = `${pageTitle}_${quality}`;
                hintName += /\.m3u8/i.test(url) ? '.mp4' : '.mp4';
                addUrl(url, hintName, 0, { fromPlaylist: true, quality });
              }
            }
          }
        }
      }

      // Plain videoModel.sources (unencrypted progressive URLs on some mirrors)
      const modelSources = initials.videoModel && initials.videoModel.sources;
      if (modelSources && typeof modelSources === 'object' && !foundHls) {
        for (const [formatId, formatsDict] of Object.entries(modelSources)) {
          if (formatId === 'download' || !formatsDict || typeof formatsDict !== 'object') continue;
          for (const [qualityKey, formatItem] of Object.entries(formatsDict)) {
            const file = typeof formatItem === 'string' ? formatItem : null;
            if (!file || !/^https?:\/\//i.test(file)) continue;
            if (isFakeOrTrailerMediaUrl(file)) continue;
            const quality = qualityLabelFrom(qualityKey);
            addUrl(file, `${pageTitle}_${quality || formatId}.mp4`, 0, {
              fromPlaylist: true,
              quality
            });
          }
        }
      }

      if (foundHls) break;
    }
  }

  function isTubeCmsVideoUrl(url) {
    const u = (url || '').toLowerCase();
    if (/\/get_file\//i.test(u)) return true;
    if (/\/video[_-]?file\//i.test(u)) return true;
    if (/\/contents\/videos?\//i.test(u) && /\.(mp4|webm|m3u8|mov)/i.test(u)) return true;
    if (/pvvstream\.pro\/videos\//i.test(u) && /\.mp4/i.test(u)) return true;
    if (/\/vid_\d+p\.mp4/i.test(u)) return true;
    if (/\/vid\d*\//i.test(u) && /\.mp4/i.test(u)) return true;
    return false;
  }

  function collectJsonLdVideoSources(addUrl) {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    const pageTitle = (document.title || 'video').trim() || 'video';
    for (const script of scripts) {
      try {
        const text = script.textContent || '';
        if (!text || (!text.includes('contentUrl') && !text.includes('VideoObject') && !text.includes('embedUrl'))) continue;
        const data = JSON.parse(text);
        const items = Array.isArray(data) ? data : (data['@graph'] || [data]);
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const t = item['@type'];
          const isVideo = t === 'VideoObject' || (Array.isArray(t) && t.includes('VideoObject'));
          if (isVideo || item.contentUrl) {
            const name = (item.name || pageTitle).trim();
            const quality = qualityLabelFrom(item.videoQuality);
            if (item.contentUrl && typeof item.contentUrl === 'string') {
              addUrl(item.contentUrl, `${name}${quality ? '_' + quality : ''}.mp4`, 0, {
                fromStructured: true,
                quality
              });
            }
            if (item.embedUrl && typeof item.embedUrl === 'string' && hasMediaExtension(item.embedUrl)) {
              addUrl(item.embedUrl, `${name}.mp4`, 0, { fromStructured: true });
            }
          }
        }
      } catch (e) {}
    }
  }

  function collectMetaTagSources(addUrl) {
    const pageTitle = (document.title || 'video').trim() || 'video';
    const metas = document.querySelectorAll('meta[property^="og:video"], meta[name^="twitter:player:stream"], link[rel="video_src"]');
    for (const m of metas) {
      const content = m.getAttribute('content') || m.getAttribute('href');
      if (content && typeof content === 'string' && hasMediaExtension(content)) {
        addUrl(content, `${pageTitle}.mp4`, 0, { fromPlaylist: true });
      }
    }
  }

  function collectDataAttributeSources(addUrl) {
    const pageTitle = (document.title || 'video').trim() || 'video';
    const selector = '[data-src], [data-video], [data-video-url], [data-url], [data-file], [data-stream], [data-hls], [data-mp4], [data-live]';
    const elements = document.querySelectorAll(selector);
    const attrs = ['data-src', 'data-video', 'data-video-url', 'data-url', 'data-file', 'data-stream', 'data-hls', 'data-mp4', 'data-live'];
    const hasHlsScript = !!document.querySelector('script[src*="hls"]');
    for (const el of elements) {
      const isMediaTag = el.tagName === 'VIDEO' || el.tagName === 'AUDIO' || el.tagName === 'SOURCE';
      for (const attr of attrs) {
        const val = el.getAttribute(attr);
        if (!val || typeof val !== 'string') continue;
        const isStreamAttr = attr === 'data-hls' || attr === 'data-stream';
        const looksLikeMediaEndpoint = isMediaTag && (isStreamAttr || /\/stream\.php\b/i.test(val));
        if (hasMediaExtension(val) || isTubeCmsVideoUrl(val) || looksLikeMediaEndpoint) {
          if (isFakeOrTrailerMediaUrl(val)) continue;
          if (/trafficready|magsrv|pemsrv|doubleclick/i.test(val)) continue;
          const q = el.getAttribute('label') || el.getAttribute('res') || el.getAttribute('data-quality') || '';
          const forceFormat = (isStreamAttr || /\/stream\.php\b/i.test(val) && hasHlsScript) ? 'M3U8' : '';
          addUrl(val, `${pageTitle}${q ? '_' + q : ''}.mp4`, 0, {
            fromElement: true,
            fromPlaylist: forceFormat === 'M3U8',
            forceFormat,
            quality: q
          });
        }
      }
    }
  }

  function collectScriptRegexSources(addUrl) {
    // Structured data (JSON-LD) is page metadata, not player config, and its contentUrl
    // often points at a URL nobody can fetch (eporner's gvideo host answers 403 for
    // everyone). Only real inline scripts are scanned here.
    const scripts = document.querySelectorAll('script:not([src]):not([type="application/ld+json"])');
    const pageTitle = (document.title || 'video').trim() || 'video';
    const MEDIA_REGEX = /https?:\/\/[^\s"'<>]+\.(?:mp4|webm|m3u8|mpd|mov|mkv)(?:\?[^\s"'<>]*)?/gi;
    for (const s of scripts) {
      const text = s.textContent || '';
      if (!text || text.length > 3000000) continue;
      if (!/mp4|m3u8|webm|video|source|player/i.test(text)) continue;
      let match;
      while ((match = MEDIA_REGEX.exec(text)) !== null) {
        const url = match[0];
        if (!url || isFakeOrTrailerMediaUrl(url)) continue;
        if (/trafficready|magsrv|pemsrv|doubleclick|google-analytics/i.test(url)) continue;
        addUrl(url, `${pageTitle}.mp4`, 0, { fromPlaylist: true });
      }
    }
  }

  // Inline <script> bodies are re-read by three collectors on every scan. On an
  // infinite-scroll page that is megabytes of string work per second, so those
  // collectors are skipped until the set of inline scripts actually changes.
  let lastInlineScriptSignature = '';
  function inlineScriptsChanged() {
    const scripts = document.querySelectorAll('script:not([src])');
    let total = 0;
    let tail = '';
    for (const script of scripts) {
      const text = script.textContent || '';
      total += text.length;
      tail = text.slice(-48);
    }
    const signature = `${scripts.length}:${total}:${tail}`;
    if (signature === lastInlineScriptSignature) return false;
    lastInlineScriptSignature = signature;
    return true;
  }

  function scanDOM(mainWorldData) {
    if (!chrome.runtime || !chrome.runtime.id) {
      return { items: [], visibleVideoCount: 0, visibleUrls: [] };
    }

    const discovered = new Set();
    const visibleUrls = new Set();
    const items = [];
    const visibleVideos = collectVisibleVideos();

    function addUrl(rawUrl, hint, durationSec, meta) {
      if (!rawUrl || typeof rawUrl !== 'string') return;
      let cleanUrl = rawUrl.trim();
      if (!cleanUrl || cleanUrl.startsWith('data:') || cleanUrl.startsWith('javascript:')) return;

      const isBlob = cleanUrl.startsWith('blob:');
      try {
        if (!isBlob) cleanUrl = new URL(cleanUrl, window.location.href).href;
      } catch (e) {
        return;
      }

      if (typeof fvdIsBlockedUrl === 'function' && fvdIsBlockedUrl(cleanUrl)) return;
      if (!isBlob && isFakeOrTrailerMediaUrl(cleanUrl)) return;
      // Fragments collected from playlists/scripts are noise; a media element that
      // points straight at a .ts file is a real (downloadable) file and is kept.
      if (!isBlob && !(meta && meta.fromElement) && isStreamingSegmentUrl(cleanUrl)) return;

      const allowHttp = cleanUrl.startsWith('http');
      const allowBlob = isBlob;
      if (!discovered.has(cleanUrl) && (allowHttp || allowBlob)) {
        discovered.add(cleanUrl);
        // Playlist CDN URLs count as the real page media (even before <video> has a src)
        if (!isBlob) visibleUrls.add(cleanUrl);
        let filename;
        let ext;
        if (isBlob) {
          filename = (hint && hint.includes('.')) ? hint : 'video.mp4';
          ext = 'MP4';
          const hintLower = (hint || '').toLowerCase();
          if (hintLower.endsWith('.webm')) ext = 'WEBM';
          else if (hintLower.endsWith('.mkv')) ext = 'MKV';
        } else {
          filename = cleanUrl.split('/').pop().split('?')[0] || (hint || 'video.mp4');
          if (hint && meta && (meta.fromPlaylist || meta.fromElement) && hint.includes('.')) {
            filename = hint.split(/[/\\]/).pop();
          }
          if (meta && meta.quality && !filename.includes(meta.quality) && filename.toLowerCase().endsWith('.mp4')) {
            filename = filename.replace(/\.mp4$/i, `_${meta.quality}.mp4`);
          }
          let rawExt = (filename.split('.').pop() || '').toUpperCase();
          if (!rawExt || rawExt.length > 5 || rawExt === filename.toUpperCase()) {
            const urlExt = (cleanUrl.match(/\.([a-z0-9]{2,5})(?:\?|#|$)/i) || [])[1];
            if (urlExt) rawExt = urlExt.toUpperCase();
          }
          if (meta && meta.forceFormat) {
            ext = meta.forceFormat;
          } else if (/\.m3u8(?:\?|#|$|\/)/i.test(cleanUrl) || rawExt === 'M3U8' || rawExt === 'M3U') {
            ext = 'M3U8';
          } else if (/\.mpd(?:\?|#|$|\/)/i.test(cleanUrl) || rawExt === 'MPD') {
            ext = 'MPD';
          } else if (['TS', 'M4S', 'FMP4', 'M2TS'].includes(rawExt)) {
            ext = 'MP4';
          } else {
            ext = rawExt && rawExt.length <= 5 ? rawExt : 'VIDEO';
          }
          if (!filename.includes('.')) filename = filename + '.mp4';
          else if (/\.(m3u8|m3u|mpd|ts|m4s|fmp4)$/i.test(filename)) {
            filename = filename.replace(/\.(m3u8|m3u|mpd|ts|m4s|fmp4)$/i, '.mp4');
          }
        }
        if (isBlob && !filename.toLowerCase().endsWith('.mp4')) {
          filename = filename.replace(/\.[a-z0-9]+$/i, '') + '.mp4';
          if (!filename.includes('.')) filename += '.mp4';
        }
        // A stray '%' in a path ("/100% off.mp4") used to throw here and abort every
        // remaining candidate in the collector that produced it.
        let safeFilename = filename;
        try {
          safeFilename = decodeURIComponent(filename);
        } catch (e) {}
        const item = {
          url: cleanUrl,
          filename: safeFilename,
          format: ext,
          duration: formatTimeText(durationSec)
        };
        if (meta && meta.fromPlaylist) item.fromPlaylist = true;
        if (meta && meta.fromElement) item.fromElement = true;
        if (meta && meta.fromStructured) item.fromStructured = true;
        if (meta && meta.quality) item.quality = meta.quality;
        if (meta && meta.format) item.format = meta.format;
        items.push(item);
      }
    }

    // The three collectors below re-read inline <script> bodies; the fingerprint keeps
    // them from doing that on every mutation-driven scan. Their order relative to the
    // element collectors is kept, because addUrl() de-duplicates by URL and the first
    // flag set on an item decides its rank.
    const inlineScriptsAreNew = inlineScriptsChanged();

    if (inlineScriptsAreNew) {
      try {
        collectEmbeddedPlaylistSources(addUrl);
      } catch (err) {}

      try {
        collectXplayerSources(addUrl);
      } catch (err) {}
    }

    try {
      collectJsonLdVideoSources(addUrl);
    } catch (err) {}

    try {
      collectMetaTagSources(addUrl);
    } catch (err) {}

    try {
      collectMediaLinks(addUrl);
    } catch (err) {}

    try {
      collectDataAttributeSources(addUrl);
    } catch (err) {}

    if (inlineScriptsAreNew) {
      try {
        collectScriptRegexSources(addUrl);
      } catch (err) {}
    }

    try {
      ingestMainWorldData(mainWorldData, addUrl);
    } catch (err) {}

    try {
      for (const [url, meta] of hookedMediaUrls.entries()) {
        addUrl(url, (document.title || 'video') + '.mp4', 0, {
          fromPlaylist: true,
          quality: (meta && meta.quality) || '',
          format: meta && meta.format
        });
      }
    } catch (err) {}

    // Only a real page/player source makes a blob: candidate redundant. Counting any
    // non-blob item (an <a download> link, a meta tag) hid the only playable MSE source.
    const hasPlaylistSources = items.some(
      (i) => !String(i.url).startsWith('blob:') && (i.fromPlaylist || i.fromElement)
    );

    try {
      visibleVideos.forEach(el => {
        const dur = el.duration && !isNaN(el.duration) && isFinite(el.duration) ? el.duration : 0;
        const hintName = el.getAttribute('data-filename') || el.title || document.title || 'video.mp4';
        mediaElementCandidateObjects(el).forEach(cand => {
          // Skip MSE blob when we already have real playlist/CDN URLs
          if (hasPlaylistSources && String(cand.url).startsWith('blob:')) return;
          addUrl(cand.url, hintName, dur, { fromElement: true, quality: cand.quality });
        });
      });
    } catch (err) {}

    try {
      const handled = new Set(visibleVideos);
      collectAllMediaElements().forEach(el => {
        if (handled.has(el)) return;
        handled.add(el);
        const dur = el.duration && !isNaN(el.duration) && isFinite(el.duration) ? el.duration : 0;
        const hintName = (el.getAttribute && el.getAttribute('data-filename')) || el.title || document.title || 'video.mp4';
        mediaElementCandidateObjects(el).forEach(cand => {
          if (hasPlaylistSources && String(cand.url).startsWith('blob:')) return;
          addUrl(cand.url, hintName, dur, { fromElement: true, quality: cand.quality });
        });
      });
    } catch (err) {}

    // Rank instead of bucket-replace: one playlist/meta URL used to discard every
    // <video> source on the page, which is how the wrong (or a dead) file was offered.
    // A structured-data URL is metadata, not what the player plays (eporner's contentUrl
    // answers 403), so it is still dropped when a real element source exists.
    function rankOf(item) {
      if (item.fromElement) return 4;
      if (item.fromPlaylist) return 3;
      if (item.fromStructured) return 2;
      if (item.fromLink) return 1;
      return 0;
    }
    const tubeSources = items.filter(i => /\/vid_\d+p\.mp4/i.test(i.url || '') || /\/vid\d*\//i.test(i.url || ''));
    const hasElementSource = items.some(i => i.fromElement);
    const ranked = items
      .filter(i => !(hasElementSource && i.fromStructured))
      .slice()
      .sort((a, b) => {
        const tubeA = tubeSources.includes(a) ? 1 : 0;
        const tubeB = tubeSources.includes(b) ? 1 : 0;
        if (tubeA !== tubeB) return tubeB - tubeA;
        return rankOf(b) - rankOf(a);
      });
    const seenFinalUrls = new Set();
    const finalItems = ranked.filter((item) => {
      const key = String(item.url || '');
      if (!key || seenFinalUrls.has(key)) return false;
      seenFinalUrls.add(key);
      return true;
    });

    return {
      items: finalItems,
      visibleVideoCount: visibleVideos.length,
      visibleUrls: [...visibleUrls]
    };
  }

  globalThis.__FVD_SCAN_DOM__ = scanDOM;

  if (!globalThis.__FVD_PAGE_MSG_BOUND__) {
    globalThis.__FVD_PAGE_MSG_BOUND__ = true;
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== 'FVD_PAGE_HOOK' || data.type !== 'MEDIA_URL') return;
      rememberHookedUrl(data.url, data.meta || {});
    });
  }

  function handleContentMessage(req, sender, sendResponse) {
    if (req && req.type === 'SCAN_PAGE') {
      const scan = globalThis.__FVD_SCAN_DOM__ || scanDOM;
      sendResponse(scan(req.mainWorld || null));
      return true;
    }
    if (req && req.type === 'FETCH_BLOB') {
      (async () => {
        try {
          if (!req.url || !req.url.startsWith('blob:')) {
            sendResponse({ error: 'Invalid blob URL' });
            return;
          }
          const res = await fetch(req.url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const buffer = await res.arrayBuffer();
          if (!buffer || buffer.byteLength === 0) throw new Error('Empty blob');
          sendResponse({ buffer });
        } catch (e) {
          sendResponse({ error: e && e.message ? e.message : 'Blob fetch failed' });
        }
      })();
      return true;
    }
    if (req && req.type === 'DOWNLOAD_BLOB') {
      (async () => {
        try {
          if (!req.url || !req.url.startsWith('blob:')) {
            sendResponse({ error: 'Invalid blob URL' });
            return;
          }
          const res = await fetch(req.url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const blob = await res.blob();
          if (!blob || blob.size === 0) throw new Error('Empty blob');

          const filename = (req.filename || 'video.mp4').replace(/[/\\?%*:|"<>]/g, '_');
          const objUrl = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = objUrl;
          anchor.download = filename;
          anchor.rel = 'noopener';
          anchor.style.display = 'none';
          document.documentElement.appendChild(anchor);
          anchor.click();
          anchor.remove();
          setTimeout(() => URL.revokeObjectURL(objUrl), 120000);
          sendResponse({ ok: true, size: blob.size });
        } catch (e) {
          sendResponse({ error: e && e.message ? e.message : 'Blob download failed' });
        }
      })();
      return true;
    }
    if (req && req.type === 'FETCH_PAGE_RESOURCE') {
      (async () => {
        try {
          let target = null;
          try { target = new URL(req.url); } catch (e) { target = null; }
          if (!target || !/^https?:$/.test(target.protocol)) {
            sendResponse({ ok: false, error: 'Invalid URL' });
            return;
          }
          // Only the page's own origin: the cookie is first-party here, and this must
          // not become a way to read other sites through the tab.
          if (target.origin !== window.location.origin) {
            sendResponse({ ok: false, error: 'Cross-origin fetch refused' });
            return;
          }
          const res = await fetch(target.href, { credentials: 'include', cache: 'no-store' });
          if (!res.ok) {
            sendResponse({ ok: false, status: res.status, error: 'HTTP ' + res.status });
            return;
          }
          const contentType = (res.headers.get('content-type') || '').toLowerCase();
          if (req.mode === 'base64') {
            const buffer = new Uint8Array(await res.arrayBuffer());
            if (buffer.byteLength > 64 * 1024) {
              sendResponse({ ok: false, error: 'Resource too large' });
              return;
            }
            let binary = '';
            for (let i = 0; i < buffer.byteLength; i++) binary += String.fromCharCode(buffer[i]);
            sendResponse({ ok: true, status: res.status, contentType, base64: btoa(binary), size: buffer.byteLength });
            return;
          }
          const text = await res.text();
          if (text.length > 4 * 1024 * 1024) {
            sendResponse({ ok: false, error: 'Resource too large' });
            return;
          }
          sendResponse({ ok: true, status: res.status, contentType, text });
        } catch (e) {
          sendResponse({ ok: false, error: e && e.message ? e.message : 'Page fetch failed' });
        }
      })();
      return true;
    }
    if (req && req.type === 'DOWNLOAD_URL') {
      (async () => {
        try {
          if (!req.url || !/^https?:\/\//i.test(req.url)) {
            sendResponse({ error: 'Invalid URL' });
            return;
          }
          // Fetch from the page's own context: the browser attaches the real Referer
          // (forced to the full page URL so hotlink protection is satisfied), so the
          // CDN returns the actual media. credentials:'omit' + no cookies keeps the
          // wildcard CORS header (injected by the background) valid for this read.
          const res = await fetch(req.url, { credentials: 'omit', referrerPolicy: 'unsafe-url' });
          if (!res.ok) throw new Error('HTTP ' + res.status);
          const type = (res.headers.get('content-type') || '').toLowerCase();
          const blob = await res.blob();
          if (!blob || blob.size === 0) throw new Error('Empty response');
          if (type.indexOf('text/html') !== -1) {
            throw new Error('The site returned a page, not the video (hotlink protected).');
          }

          const filename = (req.filename || 'video.mp4').replace(/[/\\?%*:|"<>]/g, '_');
          const objUrl = URL.createObjectURL(blob);
          const anchor = document.createElement('a');
          anchor.href = objUrl;
          anchor.download = filename;
          anchor.rel = 'noopener';
          anchor.style.display = 'none';
          document.documentElement.appendChild(anchor);
          anchor.click();
          anchor.remove();
          setTimeout(() => URL.revokeObjectURL(objUrl), 120000);
          sendResponse({ ok: true, size: blob.size });
        } catch (e) {
          sendResponse({ error: e && e.message ? e.message : 'Page download failed' });
        }
      })();
      return true;
    }
    if (req && req.type === 'NAV_DOWNLOAD') {
      try {
        if (!req.url || !/^https?:\/\//i.test(req.url)) {
          sendResponse({ error: 'Invalid URL' });
          return true;
        }
        // Navigate a hidden frame to the media URL. The browser makes the request from the
        // page, so it carries the site's Referer (required by hotlink-protected CDNs). The
        // background injects Content-Disposition: attachment so Chrome saves the file
        // instead of playing it, and it streams straight to disk.
        const frame = document.createElement('iframe');
        frame.style.display = 'none';
        frame.setAttribute('referrerpolicy', 'unsafe-url');
        frame.src = req.url;
        (document.documentElement || document.body).appendChild(frame);
        setTimeout(() => { try { frame.remove(); } catch (e) {} }, 180000);
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ error: e && e.message ? e.message : 'Navigation download failed' });
      }
      return true;
    }
    if (req.type === 'START_PAGE_PICKER') {
      if (window.top !== window.self) return false;
      startPagePicker(req.labels || {}, req.maxPick);
      sendResponse({ ok: true, active: true, items: getPickedPageItems() });
      return true;
    }
    if (req.type === 'STOP_PAGE_PICKER') {
      if (window.top !== window.self) return false;
      stopPagePicker(false);
      sendResponse({ ok: true, active: false });
      return true;
    }
    if (req.type === 'GET_PAGE_PICKER_STATE') {
      // tabs.sendMessage without a frameId reaches every frame; only the top frame owns
      // the picker state, so an iframe must not answer first with an empty selection.
      if (window.top !== window.self) return false;
      sendResponse({ active: pagePickerActive, items: getPickedPageItems() });
      return true;
    }
    return false;
  }

  // === Interactive On-Page Video Picker ===
  // Uses a full-screen transparent shield so NO click on the page can ever navigate or open
  // a new tab while picking. Supports both inline <video> elements and video thumbnail links.
  let pagePickerActive = false;
  let pickerBanner = null;
  let pickerOverlayRoot = null;
  let pickerHoverBox = null;
  let pickerShield = null;
  let pickerLabels = {
    hint: 'Click videos on the page to select',
    selected: '{count} selected',
    done: 'Done (Esc)'
  };
  let pickerMaxPick = 5;
  const pickedPageVideos = new Map(); // key (mediaUrl or pageUrl) -> { item, el, resolving }

  function resolveUrlSafe(raw, base) {
    if (!raw || typeof raw !== 'string') return '';
    try {
      return new URL(raw.trim(), base || document.baseURI || window.location.href).href;
    } catch (e) {
      return '';
    }
  }

  // A thumbnail alone does not make a card a video: navigation, avatars, breadcrumbs
  // and article images are links too, and picking one fetched that page with the
  // user's cookies. A card must carry a video hint before it can be picked.
  function hasVideoHint(href, el) {
    if (!href) return false;
    if (hasMediaExtension(href)) return true;
    if (/\/(video|videos|watch|v|clip|clips|movie|movies|embed|player|stream|album|media|view|reel|reels|short|shorts|post)\b/i.test(href)) return true;
    if (el) {
      try {
        if (el.querySelector && el.querySelector('video, source')) return true;
        const VIDEO_DATA = '[data-video],[data-video-url],[data-hls],[data-stream],[data-mp4],[data-file]';
        if (el.matches && el.matches(VIDEO_DATA)) return true;
        if (el.querySelector && el.querySelector(VIDEO_DATA)) return true;
      } catch (e) {}
    }
    return false;
  }

  function isVideoCardAnchor(a) {
    if (!a || a.tagName !== 'A') return false;
    const href = resolveUrlSafe(a.getAttribute('href'));
    if (!href || !/^https?:/i.test(href)) return false;
    // Ignore same-page hash links
    if (href.split('#')[0] === window.location.href.split('#')[0] && href.includes('#')) return false;
    if (hasMediaExtension(href)) return true;
    if (!hasVideoHint(href, a)) return false;
    if (a.querySelector('video, source')) return true;
    const r = a.getBoundingClientRect();
    // Overlay <a class="cover"> or card link covering a thumbnail area
    if (r.width >= 60 && r.height >= 40) return true;
    return /\/(video|videos|watch|v|clip|clips|movie|movies|embed|player|stream|album|media|view|reel|reels|short|shorts|post)\b/i.test(href);
  }

  function findCardAnchorNearNode(node) {
    let cur = node;
    for (let depth = 0; depth < 5 && cur && cur !== document.body && cur !== document.documentElement; depth++) {
      if (cur.tagName === 'A' && isVideoCardAnchor(cur)) return cur;
      if (cur.querySelector) {
        const hasVisual = cur.querySelector('video, img, picture');
        const link = cur.querySelector('a[href]');
        if (hasVisual && link) {
          const r = cur.getBoundingClientRect();
          if (r.width >= 80 && r.height >= 50 && r.width <= window.innerWidth * 0.9 && r.height <= window.innerHeight * 0.9) {
            const href = resolveUrlSafe(link.getAttribute('href'));
            if (href && /^https?:/i.test(href) && hasVideoHint(href, link)) {
              return { cardEl: cur, anchorEl: link };
            }
          }
        }
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function getTitleForElement(el, fallbackUrl) {
    if (el) {
      const attrs = [
        el.getAttribute && el.getAttribute('title'),
        el.getAttribute && el.getAttribute('aria-label'),
        el.getAttribute && el.getAttribute('download')
      ];
      const img = el.querySelector && el.querySelector('img[alt]');
      if (img && img.alt) attrs.push(img.alt);
      const heading = el.querySelector && el.querySelector('h1,h2,h3,h4,.title,[class*="title"]');
      if (heading && heading.textContent) attrs.push(heading.textContent);
      if (el.textContent) attrs.push(el.textContent);
      for (const raw of attrs) {
        const clean = (raw || '').replace(/\s+/g, ' ').trim();
        if (clean.length >= 2) {
          return clean.slice(0, 80).replace(/[/\\?%*:|"<>]/g, '_');
        }
      }
    }
    try {
      const p = new URL(fallbackUrl).pathname.split('/').filter(Boolean).pop() || 'video';
      return p.replace(/\.[^.]+$/, '').replace(/[/\\?%*:|"<>]/g, '_').slice(0, 60) || 'video';
    } catch (e) {
      return 'video';
    }
  }

  function extractVideoItemFromElement(el) {
    if (!el) return null;
    if (el.tagName === 'VIDEO') {
      const cands = mediaElementCandidateObjects(el)
        .map(c => ({ url: resolveUrlSafe(c.url), quality: c.quality }))
        .filter(c => c.url && /^(https?:|blob:)/i.test(c.url));
      const httpCand = cands.find(c => /^https?:/i.test(c.url) && !isFakeOrTrailerMediaUrl(c.url)) || cands[0];
      if (!httpCand) return null;
      const u = httpCand.url;
      const extMatch = u.split(/[?#]/)[0].match(/\.([a-z0-9]{2,5})$/i);
      const ext = extMatch ? extMatch[1].toUpperCase() : 'MP4';
      const isStream = ext === 'M3U8' || ext === 'M3U' || ext === 'MPD';
      const dur = (el.duration && isFinite(el.duration) && el.duration > 0) ? formatTimeText(el.duration) : '';
      const res = (el.videoWidth && el.videoHeight) ? `${el.videoWidth}x${el.videoHeight}` : (httpCand.quality || '');
      const title = getTitleForElement(el, u);
      return {
        url: u,
        filename: title ? `${title}.${isStream ? 'mp4' : ext.toLowerCase()}` : '',
        format: isStream ? (ext === 'MPD' ? 'MPD' : 'M3U8') : (ext || 'MP4'),
        type: isStream ? 'stream' : 'video',
        duration: dur,
        resolution: res,
        poster: el.poster ? resolveUrlSafe(el.poster) : '',
        initiator: window.location.href
      };
    }

    if (el.tagName === 'A') {
      const href = resolveUrlSafe(el.getAttribute('href'));
      if (!href || !/^(https?:|blob:)/i.test(href)) return null;
      if (hasMediaExtension(href)) {
        const extMatch = href.split(/[?#]/)[0].match(/\.([a-z0-9]{2,5})$/i);
        const ext = extMatch ? extMatch[1].toUpperCase() : 'MP4';
        const isStream = ext === 'M3U8' || ext === 'M3U' || ext === 'MPD';
        const title = getTitleForElement(el, href);
        return {
          url: href,
          filename: title ? `${title}.${isStream ? 'mp4' : ext.toLowerCase()}` : '',
          format: isStream ? (ext === 'MPD' ? 'MPD' : 'M3U8') : ext,
          type: isStream ? 'stream' : 'video',
          initiator: window.location.href
        };
      }
      // Check if the anchor contains an inline <video> with a real (non-trailer) source
      const innerVideo = el.querySelector('video');
      if (innerVideo) {
        const innerItem = extractVideoItemFromElement(innerVideo);
        if (innerItem && innerItem.url && !isFakeOrTrailerMediaUrl(innerItem.url)) {
          return innerItem;
        }
      }
      // Video page link: mark for background resolution via same-origin fetch
      return {
        needsResolve: true,
        pageUrl: href,
        title: getTitleForElement(el, href)
      };
    }
    return null;
  }

  function scoreResolvedUrl(url) {
    const u = (url || '').toLowerCase();
    if (!u || isFakeOrTrailerMediaUrl(u)) return -1;
    // Never treat an HTML embed/watch page URL as a direct media file
    if (!/\.(?:m3u8|m3u|mpd|mp4|webm|m4v|mov|mkv)(\?|#|$)/i.test(u)) return -1;
    let score = 0;
    if (/\.m3u8(\?|#|$)/i.test(u)) score += 60;
    else if (/\.mpd(\?|#|$)/i.test(u)) score += 55;
    else if (/\.mp4(\?|#|$)/i.test(u)) score += 50;
    else if (/\.webm(\?|#|$)/i.test(u)) score += 45;
    else score += 40;
    if (/2160p|4k/i.test(u)) score += 40;
    else if (/1440p/i.test(u)) score += 35;
    else if (/1080p|fullhd/i.test(u)) score += 30;
    else if (/720p|hd/i.test(u)) score += 20;
    else if (/480p/i.test(u)) score += 10;
    if (/master|index|playlist/i.test(u)) score += 12;
    return score;
  }

  function extractFromHtmlDoc(html, baseUrl) {
    const found = new Set();
    let dataSrcCandidate = '';
    let embedCandidate = '';
    const hasHlsPlayerHint = /hls(?:\.light)?(?:\.min)?\.js/i.test(html);

    const addCandidate = (raw, isVideoDataSrc) => {
      if (!raw) return;
      const unescaped = raw.replace(/\\\//g, '/').replace(/\\u0026/g, '&').replace(/&amp;/g, '&').trim();
      const abs = resolveUrlSafe(unescaped, baseUrl);
      if (!abs || !/^https?:/i.test(abs)) return;
      if (isFakeOrTrailerMediaUrl(abs)) return;
      if (/\.(?:m3u8|m3u|mpd|mp4|webm|m4v|mov|mkv)(\?|#|$)/i.test(abs)) {
        found.add(abs);
      } else if (isVideoDataSrc && !dataSrcCandidate) {
        dataSrcCandidate = abs;
      } else if (!embedCandidate && /\/(embed|player|e)\//i.test(abs)) {
        embedCandidate = abs;
      }
    };

    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      doc.querySelectorAll('video, source').forEach((n) => {
        addCandidate(n.getAttribute('src'), false);
        for (const attr of ['data-src', 'data-hls', 'data-stream', 'data-url', 'data-file', 'data-video']) {
          const v = n.getAttribute(attr);
          if (v) addCandidate(v, true);
        }
      });
      doc.querySelectorAll('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"], meta[name="twitter:player:stream"]').forEach((m) => {
        addCandidate(m.getAttribute('content'), false);
      });
      if (!embedCandidate) {
        doc.querySelectorAll('iframe[src]').forEach((f) => {
          addCandidate(f.getAttribute('src'), false);
        });
      }
    } catch (e) {}

    const re = /(?:https?:\/\/|https?:\\\/\\\/)[^\s"'<>\\`]+?\.(?:m3u8|mpd|mp4|webm|m4v)(?:\?[^\s"'<>\\`]*)?/gi;
    let m;
    while ((m = re.exec(html)) !== null) {
      addCandidate(m[0], false);
      if (found.size >= 40) break;
    }

    return { found, dataSrcCandidate, embedCandidate, hasHlsPlayerHint };
  }

  // Pages whose path is an action (log out, delete, checkout…) must never be fetched:
  // a same-origin GET with credentials can execute it. Results are cached per URL so a
  // second pick of the same card does not refetch the page.
  const PAGE_ACTION_RE = /\/(?:logout|log-out|signout|sign-out|delete|remove|cart|checkout|unsubscribe|report|ban|block|follow|unfollow|like|vote|settings|account|edit)(?:[/?#]|$)/i;
  const resolvedPageLinkCache = new Map();

  function isActionablePageUrl(pageUrl) {
    try {
      return PAGE_ACTION_RE.test(new URL(pageUrl).pathname);
    } catch (e) {
      return true;
    }
  }

  async function resolveVideoFromPageLink(pageUrl, titleHint) {
    if (isActionablePageUrl(pageUrl)) return null;
    if (resolvedPageLinkCache.has(pageUrl)) return resolvedPageLinkCache.get(pageUrl);
    const result = await resolveVideoFromPageLinkUncached(pageUrl, titleHint);
    if (resolvedPageLinkCache.size > 20) resolvedPageLinkCache.clear();
    resolvedPageLinkCache.set(pageUrl, result);
    return result;
  }

  async function resolveVideoFromPageLinkUncached(pageUrl, titleHint) {
    try {
      const resp = await fetch(pageUrl, { credentials: 'include' });
      if (!resp.ok) return null;
      const html = await resp.text();
      let { found, dataSrcCandidate, embedCandidate, hasHlsPlayerHint } = extractFromHtmlDoc(html, pageUrl);

      // If the watch page embeds a same-origin player (/embed/...), peek inside it too —
      // many sites keep <video data-src="/stream.php?..."> inside the embed HTML.
      if (found.size === 0 && !dataSrcCandidate && embedCandidate) {
        try {
          if (new URL(embedCandidate).origin === window.location.origin) {
            const embResp = await fetch(embedCandidate, { credentials: 'include' });
            if (embResp.ok) {
              const embHtml = await embResp.text();
              const sub = extractFromHtmlDoc(embHtml, embedCandidate);
              sub.found.forEach((u) => found.add(u));
              if (!dataSrcCandidate && sub.dataSrcCandidate) dataSrcCandidate = sub.dataSrcCandidate;
              if (sub.hasHlsPlayerHint) hasHlsPlayerHint = true;
            }
          }
        } catch (e) {}
      }

      if (found.size > 0) {
        const ranked = Array.from(found)
          .map((u) => ({ url: u, score: scoreResolvedUrl(u) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score);
        if (ranked.length > 0) {
          const best = ranked[0].url;
          const extMatch = best.split(/[?#]/)[0].match(/\.([a-z0-9]{2,5})$/i);
          const ext = extMatch ? extMatch[1].toUpperCase() : 'MP4';
          const isStream = ext === 'M3U8' || ext === 'M3U' || ext === 'MPD';
          return {
            url: best,
            filename: titleHint ? `${titleHint}.${isStream ? 'mp4' : ext.toLowerCase()}` : '',
            format: isStream ? (ext === 'MPD' ? 'MPD' : 'M3U8') : ext,
            type: isStream ? 'stream' : 'video',
            initiator: embedCandidate || pageUrl
          };
        }
      }

      if (dataSrcCandidate) {
        const isHlsHint = hasHlsPlayerHint || /m3u8|hls|stream/i.test(dataSrcCandidate);
        return {
          url: dataSrcCandidate,
          filename: titleHint ? `${titleHint}.mp4` : 'video.mp4',
          format: isHlsHint ? 'M3U8' : 'MP4',
          type: isHlsHint ? 'stream' : 'video',
          initiator: embedCandidate || pageUrl
        };
      }

      // If only an embed player URL was found (e.g. cross-origin /embed/...), hand it to
      // background.js with needsBgResolve: true so the player runs in a silent background
      // tab and its real .m3u8/.mp4 stream is sniffed.
      if (embedCandidate) {
        return {
          url: embedCandidate,
          filename: titleHint ? `${titleHint}.mp4` : 'video.mp4',
          format: 'MP4',
          type: 'video',
          initiator: pageUrl,
          needsBgResolve: true
        };
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  function findPickableMediaAtPoint(clientX, clientY) {
    // Temporarily pierce our own transparent shield so elementsFromPoint sees the page underneath
    if (pickerShield) pickerShield.style.pointerEvents = 'none';
    let stack = [];
    try {
      stack = document.elementsFromPoint ? document.elementsFromPoint(clientX, clientY) : [];
    } finally {
      if (pickerShield && pagePickerActive) pickerShield.style.pointerEvents = 'auto';
    }

    let fallbackAnchor = null;
    for (const node of stack) {
      if (!node || (pickerBanner && pickerBanner.contains(node)) || (pickerOverlayRoot && pickerOverlayRoot.contains(node))) {
        return null;
      }
      if (node === pickerShield || node === pickerHoverBox) continue;
      if (node.tagName === 'VIDEO' && isVisibleMediaElement(node)) {
        const direct = extractVideoItemFromElement(node);
        const parentA = node.closest && node.closest('a[href]');
        if (parentA && (!direct || isFakeOrTrailerMediaUrl(direct.url))) {
          return { el: parentA, visualEl: parentA };
        }
        return { el: node, visualEl: node };
      }
      if (node.tagName === 'A') {
        const href = resolveUrlSafe(node.getAttribute('href'));
        if (href && hasMediaExtension(href)) return { el: node, visualEl: node };
        if (!fallbackAnchor && isVideoCardAnchor(node)) fallbackAnchor = { el: node, visualEl: node };
      }
      if (!fallbackAnchor) {
        const near = findCardAnchorNearNode(node);
        if (near) {
          if (near.tagName === 'A') fallbackAnchor = { el: near, visualEl: near };
          else if (near.anchorEl) fallbackAnchor = { el: near.anchorEl, visualEl: near.cardEl || near.anchorEl };
        }
      }
    }

    if (fallbackAnchor) return fallbackAnchor;

    // Fallback: check bounding rects of all visible <video> elements
    const videos = collectVisibleVideos();
    for (const v of videos) {
      const r = v.getBoundingClientRect();
      if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
        return { el: v, visualEl: v };
      }
    }
    return null;
  }

  function getPickedPageItems() {
    const out = [];
    for (const [, entry] of pickedPageVideos) {
      if (entry && entry.item && entry.item.url) {
        out.push(entry.item);
      }
    }
    return out;
  }

  function notifyPickerSelection() {
    try {
      chrome.runtime.sendMessage({
        type: 'PAGE_PICKER_SELECTION_CHANGED',
        active: pagePickerActive,
        items: getPickedPageItems()
      }).catch(() => {});
    } catch (e) {}
  }

  // Scroll and resize both fire many times per frame; rebuilding every box and badge on
  // each event caused visible jitter and GC churn while dragging the scrollbar.
  let pickerRenderFrame = null;
  function schedulePickerRender() {
    if (!pagePickerActive || !pickerOverlayRoot || pickerRenderFrame) return;
    const raf = typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window)
      : (cb) => setTimeout(cb, 16);
    pickerRenderFrame = raf(() => {
      pickerRenderFrame = null;
      renderPickerOverlays();
    });
  }

  function renderPickerOverlays() {
    if (!pickerOverlayRoot) return;
    while (pickerOverlayRoot.firstChild) pickerOverlayRoot.removeChild(pickerOverlayRoot.firstChild);

    let index = 1;
    let readyCount = 0;
    for (const [, entry] of pickedPageVideos) {
      if (!entry.el || !entry.el.isConnected) continue;
      const r = entry.el.getBoundingClientRect();
      if (r.width < 10 || r.height < 10) continue;
      const box = document.createElement('div');
      box.className = entry.resolving ? 'fvd-picker-selected-box resolving' : 'fvd-picker-selected-box';
      box.style.left = `${r.left}px`;
      box.style.top = `${r.top}px`;
      box.style.width = `${r.width}px`;
      box.style.height = `${r.height}px`;

      const badge = document.createElement('div');
      badge.className = entry.resolving ? 'fvd-picker-badge resolving' : 'fvd-picker-badge';
      badge.textContent = entry.resolving ? '⏳' : `✓ ${index}`;
      box.appendChild(badge);
      pickerOverlayRoot.appendChild(box);
      if (!entry.resolving) {
        index++;
        readyCount++;
      }
    }

    if (pickerBanner) {
      const countEl = pickerBanner.querySelector('.fvd-picker-banner-count');
      if (countEl) {
        countEl.textContent = (pickerLabels.selected || '{n} selected').replace('{n}', String(readyCount)).replace('{count}', String(readyCount));
      }
    }
  }

  function onPickerMouseMove(e) {
    if (!pagePickerActive || !pickerHoverBox) return;
    const hit = findPickableMediaAtPoint(e.clientX, e.clientY);
    if (!hit || !hit.visualEl) {
      pickerHoverBox.style.display = 'none';
      return;
    }
    const r = hit.visualEl.getBoundingClientRect();
    pickerHoverBox.style.display = 'block';
    pickerHoverBox.style.left = `${r.left}px`;
    pickerHoverBox.style.top = `${r.top}px`;
    pickerHoverBox.style.width = `${r.width}px`;
    pickerHoverBox.style.height = `${r.height}px`;
  }

  function blockPageEvent(e) {
    if (!pagePickerActive) return;
    if (pickerBanner && pickerBanner.contains(e.target)) return;
    if (e.target === pickerShield) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  }

  function onPickerClick(e) {
    if (!pagePickerActive) return;
    if (pickerBanner && pickerBanner.contains(e.target)) return;

    // ALWAYS block clicks while picker is active so nothing on the page can open/navigate
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();

    const hit = findPickableMediaAtPoint(e.clientX, e.clientY);
    if (!hit || !hit.el) return;
    const target = hit.el;
    const visualEl = hit.visualEl || hit.el;

    const extracted = extractVideoItemFromElement(target);
    if (!extracted) return;

    if (extracted.needsResolve && extracted.pageUrl) {
      const key = extracted.pageUrl;
      if (pickedPageVideos.has(key)) {
        pickedPageVideos.delete(key);
        renderPickerOverlays();
        notifyPickerSelection();
        return;
      }
      if (pickedPageVideos.size >= pickerMaxPick) return;
      const fallbackItem = {
        url: extracted.pageUrl,
        filename: (extracted.title || 'video') + '.mp4',
        format: 'MP4',
        type: 'video',
        initiator: extracted.pageUrl,
        needsBgResolve: true
      };
      pickedPageVideos.set(key, { item: fallbackItem, el: visualEl, resolving: true });
      renderPickerOverlays();
      notifyPickerSelection();
      resolveVideoFromPageLink(extracted.pageUrl, extracted.title).then((resolved) => {
        const cur = pickedPageVideos.get(key);
        if (!cur) return; // User deselected while resolving
        if (resolved && resolved.url) {
          pickedPageVideos.set(key, { item: resolved, el: visualEl, resolving: false });
        } else {
          // Keep selected — background.js will resolve this page link via a silent background tab on Download
          pickedPageVideos.set(key, { item: fallbackItem, el: visualEl, resolving: false });
        }
        renderPickerOverlays();
        notifyPickerSelection();
      });
      return;
    }

    if (!extracted.url) return;
    if (pickedPageVideos.has(extracted.url)) {
      pickedPageVideos.delete(extracted.url);
    } else {
      if (pickedPageVideos.size >= pickerMaxPick) return;
      pickedPageVideos.set(extracted.url, { item: extracted, el: visualEl, resolving: false });
    }
    renderPickerOverlays();
    notifyPickerSelection();
  }

  function onPickerKeyDown(e) {
    if (!pagePickerActive) return;
    if (e.key === 'Escape') {
      stopPagePicker(true);
      return;
    }
    // The shield promises nothing on the page can be triggered while picking, but a
    // focused link still navigates on Enter/Space.
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar' || e.code === 'NumpadEnter') {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    }
  }

  function blockPageSubmit(e) {
    if (!pagePickerActive) return;
    if (pickerBanner && pickerBanner.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
  }

  function blockPageTouch(e) {
    if (!pagePickerActive) return;
    // A tap on the shield is how a touch user picks: let it through so the synthetic
    // click still reaches onPickerClick.
    if (e.target === pickerShield) return;
    if (pickerBanner && pickerBanner.contains(e.target)) return;
    blockPageSubmit(e);
  }

  function startPagePicker(labels, maxPick) {
    if (labels && typeof labels === 'object') {
      pickerLabels = { ...pickerLabels, ...labels };
    }
    if (typeof maxPick === 'number' && maxPick > 0) {
      pickerMaxPick = maxPick;
    }
    if (pagePickerActive) {
      renderPickerOverlays();
      return;
    }
    pagePickerActive = true;

    let styleEl = document.getElementById('fvd-picker-style');
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = 'fvd-picker-style';
      styleEl.textContent = `
        #fvd-picker-shield {
          position: fixed; inset: 0; z-index: 2147483645;
          background: transparent; cursor: crosshair;
        }
        #fvd-picker-banner {
          position: fixed; top: 14px; left: 50%; transform: translateX(-50%);
          z-index: 2147483647; display: flex; align-items: center; gap: 10px;
          background: rgba(15, 23, 42, 0.96); color: #f8fafc;
          border: 1px solid rgba(59, 130, 246, 0.6); border-radius: 999px;
          padding: 8px 14px; font: 600 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          box-shadow: 0 10px 30px rgba(0,0,0,0.45); backdrop-filter: blur(8px);
        }
        #fvd-picker-banner .fvd-picker-banner-count {
          background: rgba(37, 99, 235, 0.25); color: #93c5fd;
          padding: 3px 9px; border-radius: 999px; font-size: 12px;
        }
        #fvd-picker-banner button {
          background: #2563eb; color: #fff; border: none; border-radius: 999px;
          padding: 5px 11px; font: 600 12px/1 inherit; cursor: pointer;
        }
        #fvd-picker-banner button:hover { background: #1d4ed8; }
        #fvd-picker-overlay-root, #fvd-picker-hover-box {
          position: fixed; pointer-events: none; z-index: 2147483646;
        }
        #fvd-picker-overlay-root { inset: 0; }
        #fvd-picker-hover-box {
          display: none; border: 3px dashed #3b82f6; border-radius: 8px;
          background: rgba(59, 130, 246, 0.14); box-sizing: border-box;
        }
        .fvd-picker-selected-box {
          position: fixed; border: 3px solid #10b981; border-radius: 8px;
          background: rgba(16, 185, 129, 0.16); box-sizing: border-box;
          box-shadow: 0 0 0 2px rgba(16, 185, 129, 0.35);
        }
        .fvd-picker-selected-box.resolving {
          border-color: #f59e0b; background: rgba(245, 158, 11, 0.14);
          box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.35);
        }
        .fvd-picker-badge {
          position: absolute; top: 8px; left: 8px;
          background: #10b981; color: #fff; border-radius: 999px;
          padding: 3px 9px; font: 700 12px/1.1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          box-shadow: 0 2px 8px rgba(0,0,0,0.35);
        }
        .fvd-picker-badge.resolving {
          background: #f59e0b;
        }
      `;
      (document.head || document.documentElement).appendChild(styleEl);
    }

    pickerShield = document.createElement('div');
    pickerShield.id = 'fvd-picker-shield';
    pickerShield.addEventListener('mousemove', onPickerMouseMove);
    pickerShield.addEventListener('click', onPickerClick);
    pickerShield.addEventListener('mousedown', blockPageEvent);
    pickerShield.addEventListener('mouseup', blockPageEvent);
    pickerShield.addEventListener('pointerdown', blockPageEvent);
    pickerShield.addEventListener('pointerup', blockPageEvent);
    pickerShield.addEventListener('auxclick', blockPageEvent);
    pickerShield.addEventListener('contextmenu', blockPageEvent);
    document.documentElement.appendChild(pickerShield);

    pickerOverlayRoot = document.createElement('div');
    pickerOverlayRoot.id = 'fvd-picker-overlay-root';
    document.documentElement.appendChild(pickerOverlayRoot);

    pickerHoverBox = document.createElement('div');
    pickerHoverBox.id = 'fvd-picker-hover-box';
    document.documentElement.appendChild(pickerHoverBox);

    pickerBanner = document.createElement('div');
    pickerBanner.id = 'fvd-picker-banner';
    const hintSpan = document.createElement('span');
    hintSpan.textContent = `🎯 ${pickerLabels.hint}`;
    const countSpan = document.createElement('span');
    countSpan.className = 'fvd-picker-banner-count';
    countSpan.textContent = (pickerLabels.selected || '{n} selected').replace('{n}', String(getPickedPageItems().length)).replace('{count}', String(getPickedPageItems().length));
    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.textContent = pickerLabels.done || 'Done (Esc)';
    doneBtn.addEventListener('click', () => stopPagePicker(true));
    pickerBanner.appendChild(hintSpan);
    pickerBanner.appendChild(countSpan);
    pickerBanner.appendChild(doneBtn);
    document.documentElement.appendChild(pickerBanner);

    window.addEventListener('click', blockPageEvent, true);
    window.addEventListener('auxclick', blockPageEvent, true);
    window.addEventListener('mousedown', blockPageEvent, true);
    window.addEventListener('pointerdown', blockPageEvent, true);
    window.addEventListener('submit', blockPageSubmit, true);
    window.addEventListener('touchstart', blockPageTouch, true);
    document.addEventListener('keydown', onPickerKeyDown, true);
    window.addEventListener('scroll', schedulePickerRender, true);
    window.addEventListener('resize', schedulePickerRender, true);

    renderPickerOverlays();
  }

  function stopPagePicker(notify) {
    pagePickerActive = false;
    window.removeEventListener('click', blockPageEvent, true);
    window.removeEventListener('auxclick', blockPageEvent, true);
    window.removeEventListener('mousedown', blockPageEvent, true);
    window.removeEventListener('pointerdown', blockPageEvent, true);
    window.removeEventListener('submit', blockPageSubmit, true);
    window.removeEventListener('touchstart', blockPageTouch, true);
    document.removeEventListener('keydown', onPickerKeyDown, true);
    window.removeEventListener('scroll', schedulePickerRender, true);
    window.removeEventListener('resize', schedulePickerRender, true);
    if (pickerShield) { try { pickerShield.remove(); } catch (e) {} pickerShield = null; }
    if (pickerBanner) { try { pickerBanner.remove(); } catch (e) {} pickerBanner = null; }
    if (pickerOverlayRoot) { try { pickerOverlayRoot.remove(); } catch (e) {} pickerOverlayRoot = null; }
    if (pickerHoverBox) { try { pickerHoverBox.remove(); } catch (e) {} pickerHoverBox = null; }
    const styleEl = document.getElementById('fvd-picker-style');
    if (styleEl) { try { styleEl.remove(); } catch (e) {} }
    if (notify) {
      notifyPickerSelection();
    } else {
      pickedPageVideos.clear();
    }
  }

  globalThis.__FVD_HANDLE_MSG__ = handleContentMessage;

  if (!globalThis.__FVD_LISTENER_BOUND__) {
    globalThis.__FVD_LISTENER_BOUND__ = true;
    chrome.runtime.onMessage.addListener((req, sender, sendResponse) => {
      if (typeof globalThis.__FVD_HANDLE_MSG__ === 'function') {
        return globalThis.__FVD_HANDLE_MSG__(req, sender, sendResponse);
      }
      return false;
    });
  }

  function autoScanAndNotify() {
    try {
      if (!chrome.runtime || !chrome.runtime.id) return;
      const scan = globalThis.__FVD_SCAN_DOM__ ? globalThis.__FVD_SCAN_DOM__() : scanDOM();
      if (scan && Array.isArray(scan.items) && scan.items.length > 0) {
        // The automatic scan runs on every page mutation, so it is the path that used
        // to feed thousands of .ts/.m4s fragments into the list.
        const items = scan.items.filter((it) => it && it.url && !isStreamingSegmentUrl(it.url));
        if (!items.length) return;
        const pending = chrome.runtime.sendMessage({ type: 'FOUND_DOM_MEDIA', items });
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      }
    } catch (e) {}
  }

  setTimeout(autoScanAndNotify, 350);
  setTimeout(autoScanAndNotify, 1200);

  try {
    let obsTimer = null;
    const observer = new MutationObserver((mutations) => {
      // After the extension is reloaded or updated this context is orphaned, but the
      // observer kept walking every added node for the lifetime of the tab.
      try {
        if (!chrome.runtime || !chrome.runtime.id) {
          observer.disconnect();
          return;
        }
      } catch (e) {
        try { observer.disconnect(); } catch (e2) {}
        return;
      }
      let hasMediaChange = false;
      for (const m of mutations) {
        if (m.type === 'childList') {
          for (const node of m.addedNodes) {
            if (node.nodeType === 1) {
              const tag = node.tagName;
              if (tag === 'VIDEO' || tag === 'SOURCE' || (node.querySelector && node.querySelector('video, source'))) {
                hasMediaChange = true;
                break;
              }
            }
          }
        }
        if (hasMediaChange) break;
      }
      if (hasMediaChange) {
        if (obsTimer) clearTimeout(obsTimer);
        obsTimer = setTimeout(autoScanAndNotify, 500);
      }
    });
    observer.observe(document.documentElement || document.body, { childList: true, subtree: true });
  } catch (e) {}
})();
