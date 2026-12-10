// Flash Video Downloader - Popup Script (v3.5.3)

document.addEventListener('DOMContentLoaded', async () => {
  // ── Terms of Service gate ────────────────────────────────────────────────
  // The popup is unusable until the terms are accepted: the check below runs
  // before any other initialisation, so no listener, timer or media scan is set
  // up while the gate is up. background.js enforces the same rule in
  // gateDownloadStart(), so a download cannot start even if this UI is bypassed.
  const termsGateEl = document.getElementById('terms-gate');
  const btnTermsGateAccept = document.getElementById('btn-terms-gate-accept');
  let termsGateResolver = null;

  // The gate is the first thing a user sees, before applyLanguage() has run, so
  // it translates its own strings from the stored language.
  async function localizeTermsGate() {
    if (!termsGateEl) return;
    let lang = 'en';
    try {
      const stored = await chrome.storage.local.get(['appLanguage']);
      if (stored && stored.appLanguage && i18n[stored.appLanguage]) lang = stored.appLanguage;
    } catch (e) { /* fall back to the English defaults in the markup */ }
    termsGateEl.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (!key) return;
      el.textContent = (i18n[lang] && i18n[lang][key]) || i18n.en[key] || key;
    });
  }

  function showTermsGate() {
    if (termsGateResolver) return termsGateResolver;
    if (!termsGateEl || !btnTermsGateAccept) return Promise.resolve(true);
    // A previous show may have left the button disabled (the gate can reopen after a
    // TERMS_ACCEPTANCE_REQUIRED message), which made it impossible to accept again.
    btnTermsGateAccept.disabled = false;
    return new Promise((resolve) => {
      termsGateResolver = resolve;
      localizeTermsGate().then(() => termsGateEl.classList.remove('hidden'));
      btnTermsGateAccept.addEventListener('click', async () => {
        btnTermsGateAccept.disabled = true;
        try {
          await acceptTerms();
        } catch (e) {
          // Fail open: never lock a user out because storage failed.
          console.warn('[FVD] Could not store the terms acceptance:', e);
        }
        termsGateEl.classList.add('hidden');
        const done = termsGateResolver;
        termsGateResolver = null;
        if (done) done(true);
      }, { once: true });
    });
  }

  async function requireTermsAcceptance() {
    if (typeof termsAcceptanceRequired !== 'function') return true;
    if (!(await termsAcceptanceRequired())) return true;
    return showTermsGate();
  }

  // Everything below this line waits for an accepted record.
  await requireTermsAcceptance();

  const mediaListContainer = document.getElementById('media-list');
  const emptyState = document.getElementById('empty-state');
  const loadingState = document.getElementById('loading-state');
  const searchInput = document.getElementById('search-input');
  const countAll = document.getElementById('count-all');
  const btnRefresh = document.getElementById('btn-refresh');
  const btnClear = document.getElementById('btn-clear');
  const tabButtons = document.querySelectorAll('.tab-btn');

  // Views & Settings
  const viewMain = document.getElementById('view-main');
  const viewSettings = document.getElementById('view-settings');
  const btnSettingsToggle = document.getElementById('btn-settings-toggle');
  const btnBackMain = document.getElementById('btn-back-main');
  const selectLanguage = document.getElementById('select-language');
  const chkAutoDelete = document.getElementById('chk-auto-delete');
  const btnClearHistory = document.getElementById('btn-clear-history');
  const historyListContainer = document.getElementById('history-list');
  const chkAskEachTime = document.getElementById('chk-ask-each-time');
  const fixedLocationOptions = document.getElementById('fixed-location-options');
  const btnPickFolder = document.getElementById('btn-pick-folder');
  const txtSelectedFolder = document.getElementById('txt-selected-folder');

  // Pro elements
  const proSection = document.getElementById('pro-section');
  const proActiveStatus = document.getElementById('pro-active-status');
  const proComparisonTable = document.getElementById('pro-comparison-table');
  const proPurchaseBox = document.getElementById('pro-purchase-box');
  const proSalesBlock = document.getElementById('pro-sales-block');
  const proLicenseEntry = document.getElementById('pro-license-entry');
  const btnBuyPro = document.getElementById('btn-buy-pro');
  const inputLicenseKey = document.getElementById('input-license-key');
  const btnActivateLicense = document.getElementById('btn-activate-license');
  const btnDeactivateLicense = document.getElementById('btn-deactivate-license');
  const licenseResultMessage = document.getElementById('license-result-message');

  // Pro upsell banner (main view)
  const proUpsellBanner = document.getElementById('pro-upsell-banner');
  const txtProUpsellTitle = document.getElementById('txt-pro-upsell-title');
  const txtProUpsellCountdown = document.getElementById('txt-pro-upsell-countdown');
  const txtOfferBadge = document.getElementById('txt-offer-badge');
  const txtOfferWas = document.getElementById('txt-offer-was');
  const txtOfferNow = document.getElementById('txt-offer-now');
  const txtOfferLifetime = document.getElementById('txt-offer-lifetime');
  const txtOfferUrgency = document.getElementById('txt-offer-urgency');
  const btnUpsellBuy = document.getElementById('btn-upsell-buy');
  // License entry inside the front-page offer card (same code, no Settings detour)
  const offerLicenseToggle = document.getElementById('btn-offer-license-toggle');
  const offerLicensePanel = document.getElementById('offer-license-panel');
  const offerLicenseMessage = document.getElementById('offer-license-message');
  const inputLicenseKeyOffer = document.getElementById('input-license-key-offer');
  const btnActivateLicenseOffer = document.getElementById('btn-activate-license-offer');
  // Same campaign, shown in Settings and in the "limit reached" modal
  const txtProPrice = document.getElementById('txt-pro-price');
  const txtProPriceWas = document.getElementById('txt-pro-price-was');
  const txtProSaveBadge = document.getElementById('txt-pro-save-badge');
  const txtRateLimitOffer = document.getElementById('txt-rate-limit-offer');

  let currentLang = 'en'; // Default English
  let allMedia = [];
  let currentFilter = 'all';
  // Whether a fixed folder ("Choose folder on computer") is set. A download click has to
  // know it before any await: with a fixed folder a stream is saved silently there, and
  // without one the destination is chosen before the download starts.
  let fixedSaveFolderActive = false;
  let currentSearch = '';
  let activeTabId = null;
  let activeTabUrl = null;
  let currentlyPlayingCard = null;
  let pendingCancel = null; // { id, url }
  const confirmModal = document.getElementById('confirm-stop-modal');
  const appFooter = document.getElementById('app-footer');
  const txtConfirmTitle = document.getElementById('txt-confirm-title');
  const txtConfirmDesc = document.getElementById('txt-confirm-desc');
  const btnConfirmYes = document.getElementById('btn-confirm-yes');
  const btnConfirmNo = document.getElementById('btn-confirm-no');

  // Batch multi-select & on-page video picker state
  const btnToggleSelect = document.getElementById('btn-toggle-select');
  const btnPickOnPage = document.getElementById('btn-pick-on-page');
  const batchActionBar = document.getElementById('batch-action-bar');
  const btnBatchSelectAll = document.getElementById('btn-batch-select-all');
  const txtBatchCount = document.getElementById('txt-batch-count');
  const btnBatchClear = document.getElementById('btn-batch-clear');
  const btnBatchDownload = document.getElementById('btn-batch-download');
  let selectMode = false;
  let pagePickerActive = false;
  let lastFilteredItems = [];
  const getMaxBatchSelect = () => (isProActive ? 50 : (typeof FREE_DOWNLOAD_LIMIT === 'number' ? FREE_DOWNLOAD_LIMIT : 5));
  const selectedMediaMap = new Map(); // url -> media item
  const liveSaveTargets = new Map(); // downloadId -> { handle, kind: 'file' | 'dir' } (live in Side Panel)

  // Pro status
  let isProActive = false;
  let featureLimits = {};
  let rateLimitStatusInterval = null;
  // Free-tier upsell: shown in the main view while the next free download is pending
  let upsellNextAllowedAt = 0;
  let upsellTickInterval = null;

  // ---------------------------------------------------------------------------
  // Pro price — the single place that decides what the popup charges and shows.
  //
  // There is deliberately NO compare-at ("was") price, no percentage badge and no
  // urgency line by default. Announcing a reduction against a price that was never
  // charged is misleading marketing: Swedish marknadsföringslagen (10 §) and the EU
  // Omnibus Directive (Directive (EU) 2019/2161) require the reference to be the
  // LOWEST price actually applied during the 30 days before the reduction. That is
  // also what Chrome Web Store reviews treat as a deceptive pricing claim.
  //
  // To run a real reduction: set compareAtPrice to the lowest price you actually
  // charged in the previous 30 days, discountPercent to the real reduction, and
  // endsOn to the last day. The struck-through price, the badge, the save badge and
  // the urgency line then switch themselves on, and off again once endsOn passes.
  // ---------------------------------------------------------------------------
  const PRO_OFFER = {
    price: '€10.99',
    compareAtPrice: '',
    discountPercent: 0,
    endsOn: ''
  };

  // false = the affiliate banner keeps running next to the offer card, so no ad
  // clicks are lost. The card then shows a compact version (no feature list) to
  // leave room for the video list. Set to true to give the card the whole screen.
  const HIDE_ADS_WHILE_OFFER_SHOWN = false;

  const CHECKOUT_URL = 'https://ko-fi.com/s/72a48b875e';
  const STORE_REVIEWS_URL = 'https://chromewebstore.google.com/detail/flash-video-downloader/blbajmihakahbldejkginpccillhakdg/reviews';
  const SPONSOR_URL = 'https://asiafilm.org/4/9714681b46a69fbd0e4eae6c7542b0c9';

  // Download ids must be unique per start (re-downloading the same URL used to collide,
  // and the background silently dropped the second job) and must never throw: btoa()
  // raises InvalidCharacterError on any non-Latin code point in the URL.
  function makeDownloadId(suffix) {
    let token = '';
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        token = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
      }
    } catch (e) { /* fall through to Math.random */ }
    if (!token) token = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    return 'dl_' + (suffix ? suffix + '_' : '') + token;
  }

  // Small non-blocking feedback line, used instead of silent failures and alert().
  let toastTimer = null;
  function showToast(message) {
    if (!message) return;
    let host = document.getElementById('toast-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'toast-host';
      host.className = 'toast-host';
      host.setAttribute('role', 'status');
      host.setAttribute('aria-live', 'polite');
      document.body.appendChild(host);
    }
    host.textContent = message;
    host.classList.add('visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => host.classList.remove('visible'), 2400);
  }
  const REVIEW_MILESTONES = [1, 5, 10];
  let reviewPromptShowing = false;
  let currentReviewMilestone = null;

  // Initialize Pro status
  async function initializeProStatus() {
    try {
      if (typeof isProUser === 'function') {
        const proStatus = await isProUser();
        isProActive = proStatus.isPro;
        
        if (typeof getFeatureLimits === 'function') {
          featureLimits = await getFeatureLimits();
        }

        updateProUI();
        updateRateLimitStatus();
        
        // Start rate limit status update interval (only for Free users)
        if (!isProActive) {
          if (rateLimitStatusInterval) clearInterval(rateLimitStatusInterval);
          rateLimitStatusInterval = setInterval(updateRateLimitStatus, 5000); // Update every 5 seconds
        }
      }
    } catch (e) {
      console.warn('[FVD] Pro init failed:', e);
    }
  }

  async function updateRateLimitStatus() {
    const rateLimitStatusEl = document.getElementById('rate-limit-status');
    const rateLimitStatusText = document.getElementById('rate-limit-status-text');
    
    if (!rateLimitStatusEl || !rateLimitStatusText) return;
    
    // Hide for Pro users
    if (isProActive) {
      rateLimitStatusEl.classList.add('hidden');
      hideProUpsell();
      return;
    }
    
    try {
      if (typeof canStartDownload === 'function') {
        const check = await canStartDownload();
        updateProUpsell(check);
        
        if (check.allowed) {
          // Ready to download
          rateLimitStatusEl.classList.remove('hidden');
          rateLimitStatusEl.classList.add('ready');
          rateLimitStatusText.textContent = '✅ ' + (check.remaining == null
            ? t('rateLimitReady')
            // t() fills {count} with the tier limit, so the remaining count needs its
            // own placeholder: {n}. Using {count} here always printed the full limit.
            : t('rateLimitRemaining').replace('{n}', String(Math.max(0, check.remaining))));
        } else if (check.reason === 'rate_limit' && check.minutesRemaining) {
          // Rate limited
          rateLimitStatusEl.classList.remove('hidden');
          rateLimitStatusEl.classList.remove('ready');
          
          rateLimitStatusText.textContent =
            t('rateLimitWaitPlural').replace('{time}', formatDuration(check.minutesRemaining));
        } else {
          // Unknown state, hide
          rateLimitStatusEl.classList.add('hidden');
        }

        // The offer card counts the same timer down, so never stack two of them.
        if (proUpsellBanner && !proUpsellBanner.classList.contains('hidden')) {
          rateLimitStatusEl.classList.add('hidden');
        }
      }
    } catch (e) {
      console.warn('[FVD] Rate limit status check failed:', e);
      rateLimitStatusEl.classList.add('hidden');
      hideProUpsell();
    }
  }

  // --- Pro upsell banner in the main view -----------------------------------
  // Free users see a direct Ko-fi purchase link on the front page once they have
  // downloaded their first video, while the Free download window counts down. The button
  // is a one-click shortcut so nobody has to dig into Settings to buy Pro.

  function formatUpsellTime(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    // A 2-hour wait has to read as "1:59:58", not "119:58".
    if (hours > 0) return hours + ':' + pad(minutes) + ':' + pad(seconds);
    if (minutes > 0) return minutes + ':' + pad(seconds);
    return seconds + 's';
  }

  // "1 h 59 min" / "45 min" / "2 h" — short units come from i18n.
  function formatDuration(totalMinutes) {
    const minutes = Math.max(1, Math.round(Number(totalMinutes) || 0));
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    const hourUnit = t('durationHourShort');
    const minuteUnit = t('durationMinuteShort');
    if (hours <= 0) return rest + ' ' + minuteUnit;
    if (rest === 0) return hours + ' ' + hourUnit;
    return hours + ' ' + hourUnit + ' ' + rest + ' ' + minuteUnit;
  }

  // True only when a real reduction is configured AND still running.
  function isProOfferActive() {
    if (!PRO_OFFER.compareAtPrice || !PRO_OFFER.discountPercent || !PRO_OFFER.endsOn) return false;
    const end = Date.parse(PRO_OFFER.endsOn);
    return !Number.isNaN(end) && Date.now() <= end;
  }

  function currentProPrice() {
    return PRO_OFFER.price;
  }

  function formatOfferDate() {
    if (!PRO_OFFER.endsOn) return '';
    const end = new Date(PRO_OFFER.endsOn);
    if (Number.isNaN(end.getTime())) return '';
    try {
      return end.toLocaleDateString(currentLang, { day: 'numeric', month: 'short', year: 'numeric' });
    } catch (e) {
      return end.toISOString().slice(0, 10);
    }
  }

  // Single source of truth for every price the popup shows.
  function applyProOfferPricing() {
    const offerActive = isProOfferActive();
    const price = currentProPrice();
    const badgeText = t('proDiscountBadge').replace('{percent}', String(PRO_OFFER.discountPercent));

    // Main-view offer card
    if (txtOfferNow) txtOfferNow.textContent = price;
    if (txtOfferWas) {
      txtOfferWas.textContent = offerActive ? PRO_OFFER.compareAtPrice : '';
      txtOfferWas.title = offerActive
        ? t('proOfferRegularHint').replace('{price}', PRO_OFFER.compareAtPrice)
        : '';
      txtOfferWas.classList.toggle('hidden', !offerActive);
    }
    if (txtOfferBadge) {
      // Never write a discount into the badge unless a reduction is genuinely
      // running — otherwise a hidden element still reads "0% OFF".
      txtOfferBadge.textContent = offerActive ? badgeText : '';
      txtOfferBadge.classList.toggle('hidden', !offerActive);
    }
    if (txtOfferLifetime) txtOfferLifetime.textContent = t('proPriceLifetime');
    if (txtOfferUrgency) {
      txtOfferUrgency.textContent = offerActive
        ? t('proOfferUrgency').replace('{date}', formatOfferDate())
        : '';
      txtOfferUrgency.classList.toggle('hidden', !offerActive);
    }
    if (btnUpsellBuy) btnUpsellBuy.textContent = t('proOfferCta') + ' \u00b7 ' + price;

    // Settings → Pro box
    if (txtProPrice) txtProPrice.textContent = price;
    if (txtProPriceWas) {
      txtProPriceWas.textContent = offerActive ? PRO_OFFER.compareAtPrice : '';
      txtProPriceWas.classList.toggle('hidden', !offerActive);
    }
    if (txtProSaveBadge) {
      txtProSaveBadge.textContent = offerActive ? badgeText : '';
      txtProSaveBadge.classList.toggle('hidden', !offerActive);
    }

    // "Download limit reached" modal — always states the price, and only mentions
    // a reduction when one is genuinely running.
    if (txtRateLimitOffer) {
      txtRateLimitOffer.textContent = offerActive
        ? badgeText + ' \u00b7 ' + t('proPriceLifetime') + ' \u00b7 ' + price
        : t('proPriceLifetime') + ' \u00b7 ' + price;
      txtRateLimitOffer.classList.remove('hidden');
    }
  }

  function applyProUpsellText() {
    if (txtProUpsellTitle) txtProUpsellTitle.textContent = t('proUpsellTitle');
    applyProOfferPricing();
  }

  function updateUpsellCountdownText() {
    if (!txtProUpsellCountdown) return;
    if (!upsellNextAllowedAt) {
      txtProUpsellCountdown.textContent = '';
      return;
    }
    const remaining = upsellNextAllowedAt - Date.now();
    if (remaining <= 0) {
      txtProUpsellCountdown.textContent = t('proUpsellReady');
      if (proUpsellBanner) proUpsellBanner.classList.add('ready');
      return;
    }
    txtProUpsellCountdown.textContent = t('proUpsellCountdown').replace('{time}', formatUpsellTime(remaining));
  }

  function startUpsellTick() {
    if (upsellTickInterval) return;
    upsellTickInterval = setInterval(updateUpsellCountdownText, 1000);
  }

  function stopUpsellTick() {
    if (upsellTickInterval) {
      clearInterval(upsellTickInterval);
      upsellTickInterval = null;
    }
  }

  // Only re-render the ad slot when the card actually appears or disappears,
  // otherwise the rotating banner would re-count an impression every tick.
  function setProUpsellVisible(visible) {
    if (!proUpsellBanner) return;
    const wasVisible = !proUpsellBanner.classList.contains('hidden');
    proUpsellBanner.classList.toggle('hidden', !visible);
    if (!visible) collapseOfferLicense();
    if (wasVisible !== visible) updateAdSlot();
  }

  // Reset the front-page license field whenever the card goes away, so a stale
  // key or error message never reappears on the next rate-limit window.
  function collapseOfferLicense() {
    if (offerLicensePanel) offerLicensePanel.classList.add('hidden');
    if (offerLicenseToggle) offerLicenseToggle.setAttribute('aria-expanded', 'false');
    if (inputLicenseKeyOffer) inputLicenseKeyOffer.value = '';
    setLicenseMessage(offerLicenseMessage, '', '');
  }

  function hideProUpsell() {
    setProUpsellVisible(false);
    upsellNextAllowedAt = 0;
    stopUpsellTick();
  }

  function updateProUpsell(check) {
    if (!proUpsellBanner) return;

    const waiting = check && check.allowed === false && check.reason === 'rate_limit';

    // Free users only. The waiting window IS the moment that matters — it is the
    // Free download slot having been used — so the card follows the rate limit
    // itself rather than a download counter that can lag behind.
    if (isProActive || !waiting) {
      hideProUpsell();
      return;
    }

    if (check.nextAllowedAt) {
      upsellNextAllowedAt = check.nextAllowedAt;
    } else if (check.minutesRemaining) {
      upsellNextAllowedAt = Date.now() + check.minutesRemaining * 60 * 1000;
    } else {
      upsellNextAllowedAt = 0;
    }

    if (proUpsellBanner.classList.contains('hidden')) {
      proUpsellBanner.classList.remove('ready');
    }
    applyProUpsellText();
    updateUpsellCountdownText();
    setProUpsellVisible(true);
    startUpsellTick();
  }

  // One-click purchase straight from the front page
  if (btnUpsellBuy) {
    btnUpsellBuy.addEventListener('click', () => {
      try { chrome.tabs.create({ url: CHECKOUT_URL }); } catch (e) {}
      try { window.close(); } catch (e) {}
    });
  }

  // "Already have a license key?" on the front page — expand, paste, activate.
  // Sits below the buy button so a returning buyer never has to open Settings.
  if (offerLicenseToggle) {
    offerLicenseToggle.addEventListener('click', () => {
      const expanding = !!offerLicensePanel && offerLicensePanel.classList.contains('hidden');
      if (offerLicensePanel) offerLicensePanel.classList.toggle('hidden', !expanding);
      offerLicenseToggle.setAttribute('aria-expanded', expanding ? 'true' : 'false');
      if (expanding && inputLicenseKeyOffer) inputLicenseKeyOffer.focus();
    });
  }

  if (btnActivateLicenseOffer) {
    btnActivateLicenseOffer.addEventListener('click', () => {
      activateLicenseKey(inputLicenseKeyOffer, btnActivateLicenseOffer, offerLicenseMessage);
    });
  }

  if (inputLicenseKeyOffer) {
    inputLicenseKeyOffer.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        activateLicenseKey(inputLicenseKeyOffer, btnActivateLicenseOffer, offerLicenseMessage);
      }
    });
  }

  function updateProUI() {
    if (!proSection) return;

    if (isProActive) {
      if (proActiveStatus) proActiveStatus.classList.remove('hidden');
      if (proSalesBlock) proSalesBlock.classList.add('hidden');
      if (proLicenseEntry) proLicenseEntry.classList.add('hidden');
      if (proComparisonTable) proComparisonTable.classList.add('hidden');
      if (proPurchaseBox) proPurchaseBox.classList.add('hidden');
      if (inputLicenseKey) {
        inputLicenseKey.disabled = true;
        inputLicenseKey.value = '';
      }
      if (btnActivateLicense) btnActivateLicense.disabled = true;
    } else {
      if (proActiveStatus) proActiveStatus.classList.add('hidden');
      if (proSalesBlock) proSalesBlock.classList.remove('hidden');
      if (proLicenseEntry) proLicenseEntry.classList.remove('hidden');
      if (proComparisonTable) proComparisonTable.classList.remove('hidden');
      if (proPurchaseBox) proPurchaseBox.classList.remove('hidden');
      if (inputLicenseKey) inputLicenseKey.disabled = false;
      if (btnActivateLicense) btnActivateLicense.disabled = false;
    }

    updateAdSlot();
  }

  // Ad slot — bundled house ads for Free users, never shown to Pro
  function updateAdSlot() {
    const container = document.getElementById('ad-slot-container');
    if (!container || !window.FVDAds) return;

    const offerVisible = !!proUpsellBanner && !proUpsellBanner.classList.contains('hidden');
    const sharesScreen = offerVisible && !HIDE_ADS_WHILE_OFFER_SHOWN;
    // Sharing the screen with the ad: drop the feature list that the Settings
    // comparison table already covers, so the video list keeps its space.
    if (proUpsellBanner) {
      proUpsellBanner.classList.toggle('compact', sharesScreen);
    }
    container.classList.toggle('share-with-offer', sharesScreen);

    if (HIDE_ADS_WHILE_OFFER_SHOWN && offerVisible) {
      window.FVDAds.hide(container);
      return;
    }
    window.FVDAds.render(container, { isPro: isProActive, t });
  }

  // License activation (Settings → Pro) — the same helper the front-page
  // offer card uses, so both entry points behave identically.
  if (btnActivateLicense) {
    btnActivateLicense.addEventListener('click', () => {
      activateLicenseKey(inputLicenseKey, btnActivateLicense, licenseResultMessage);
    });
  }

  // License deactivation
  if (btnDeactivateLicense) {
    btnDeactivateLicense.addEventListener('click', async () => {
      if (!confirm('Are you sure you want to deactivate your Pro license?')) {
        return;
      }

      try {
        if (typeof deactivateLicense === 'function') {
          await deactivateLicense();
          isProActive = false;
          
          if (typeof getFeatureLimits === 'function') {
            featureLimits = await getFeatureLimits();
          }
          
          updateProUI();
          
          // Restart rate limit status updates for Free users
          if (rateLimitStatusInterval) clearInterval(rateLimitStatusInterval);
          rateLimitStatusInterval = setInterval(updateRateLimitStatus, 5000);
          updateRateLimitStatus();
          
          showLicenseMessage('License deactivated', 'success');
          setTimeout(() => showLicenseMessage('', ''), 2000);
        }
      } catch (e) {
        console.warn('[FVD] Deactivate failed:', e);
      }          });
  }

  function showLicenseMessage(message, type) {
    setLicenseMessage(licenseResultMessage, message, type);
  }

  // Shared license activation — Settings → Pro and the front-page offer card call
  // this, so both paths validate, store and refresh Pro state identically.
  async function activateLicenseKey(inputEl, btn, messageEl) {
    if (!inputEl || !btn) return false;

    const key = inputEl.value.trim();
    if (!key) {
      setLicenseMessage(messageEl, 'Please enter a license key', 'error');
      return false;
    }

    btn.disabled = true;
    btn.textContent = '...';

    try {
      if (typeof activateLicense === 'function') {
        const result = await activateLicense(key);

        if (result.success) {
          setLicenseMessage(messageEl, t('licenseActivated'), 'success');
          isProActive = true;

          if (typeof getFeatureLimits === 'function') {
            featureLimits = await getFeatureLimits();
          }

          updateProUI();
          inputEl.value = '';

          // Refreshing the Free-tier state right away would hide the offer card
          // instantly and wipe the confirmation, so let the message be readable first.
          setTimeout(updateRateLimitStatus, 1800);
          setTimeout(() => setLicenseMessage(messageEl, '', ''), 3000);
          return true;
        }

        setLicenseMessage(messageEl, result.error || t('licenseInvalid'), 'error');
      }
    } catch (e) {
      setLicenseMessage(messageEl, t('licenseInvalid'), 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = t('activateLicense');
    }

    return false;
  }

  function setLicenseMessage(messageEl, message, type) {
    if (!messageEl) return;
    messageEl.textContent = message;
    messageEl.className = 'license-hint';
    if (type) messageEl.classList.add(type);
    messageEl.classList.toggle('hidden', !message);
  }

  // Set checkout URL
  if (btnBuyPro) {
    btnBuyPro.href = CHECKOUT_URL;
  }

  // Initialize Pro status once. Running it twice doubled the license check and counted
  // every ad impression twice (ads.js records one impression per render).
  await initializeProStatus();

  // Instant push update — listen to OFFSCREEN_PROGRESS via background echo
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'SAVE_BLOB_TO_CHOSEN_FOLDER' && msg.downloadId && msg.blobUrl) {
      const target = liveSaveTargets.get(msg.downloadId);
      if (!target || !target.handle) return false;
      (async () => {
        try {
          const blob = await fetch(msg.blobUrl).then((r) => r.blob());
          const ok = await fvdWriteBlobToSaveTarget(target, blob, msg.filename || 'video.mp4');
          if (ok) liveSaveTargets.delete(msg.downloadId);
          sendResponse({ ok: !!ok });
        } catch (e) {
          console.warn('[FVD] Side Panel save target write failed:', e && e.message ? e.message : e);
          sendResponse({ ok: false });
        }
      })();
      return true;
    }
    if (msg.type === 'OFFSCREEN_PROGRESS' && msg.state) {
      const dl = msg.state;
      // update card immediately if visible
      const card = document.querySelector(`.media-card[data-url="${CSS.escape(dl.url)}"]`);
      if (card) updateCardDownloadState(card, dl);
      // Update active-downloads banner percent instantly (no poll round-trip)
      applyActiveDownloadProgress(dl);
      if (dl.status === 'completed') {
        maybeShowReviewPrompt();
      }
    } else if (msg.type === 'RATE_LIMIT_REACHED') {
      // Free user hit the download window limit — show the offer card right away
      showRateLimitModal(msg.minutesRemaining);
      updateRateLimitStatus();
    } else if (msg.type === 'DOWNLOAD_LIMIT_REACHED') {
      // Free user hit concurrent download limit (kept for backwards compatibility)
      if (msg.message) showToast(msg.message);
    } else if (msg.type === 'TERMS_ACCEPTANCE_REQUIRED') {
      // Background refused a start because the terms are not accepted yet.
      requireTermsAcceptance();
    } else if (msg.type === 'PAGE_PICKER_SELECTION_CHANGED') {
      pagePickerActive = !!msg.active;
      const picked = Array.isArray(msg.items) ? msg.items : [];
      const pickedUrls = new Set(picked.map((it) => it && it.url).filter(Boolean));
      for (const [u, entry] of Array.from(selectedMediaMap.entries())) {
        if (entry && entry._fromPagePicker && !pickedUrls.has(u)) {
          selectedMediaMap.delete(u);
        }
      }
      // Remove stale temporary/deselected page-picker entries from allMedia so resolving
      // a page link into its real stream URL never leaves a duplicate card behind.
      let listChanged = false;
      const beforeLen = allMedia.length;
      allMedia = allMedia.filter((m) => !(m && m._fromPagePicker && !pickedUrls.has(m.url)));
      if (allMedia.length !== beforeLen) listChanged = true;

      for (const it of picked) {
        if (!it || !it.url) continue;
        if (selectedMediaMap.size >= getMaxBatchSelect() && !selectedMediaMap.has(it.url)) break;
        selectedMediaMap.set(it.url, { ...it, _fromPagePicker: true });
        if (!allMedia.some((m) => m && m.url === it.url)) {
          allMedia.push({ ...it, _fromPagePicker: true, discoveredAt: Date.now() });
          listChanged = true;
        }
      }
      if (listChanged || selectMode) {
        renderList();
      }
      updateBatchUI();
    }
  });

  // Hämta sparade inställningar (engelska + fråga varje gång tills användaren ändrar själv)
  const stored = await chrome.storage.local.get(['appLanguage', 'autoDelete24h', 'useDefaultDownloadFolder', 'useCustomDirectory', 'customDirectoryName', 'askSaveEachTime']);
  currentLang = (stored.appLanguage && i18n[stored.appLanguage]) ? stored.appLanguage : 'en';
  if (selectLanguage) selectLanguage.value = currentLang;
  if (chkAutoDelete) chkAutoDelete.checked = stored.autoDelete24h !== false;
  const hasSavedFolder = stored.useDefaultDownloadFolder === true && stored.useCustomDirectory === true;
  if (chkAskEachTime) chkAskEachTime.checked = stored.askSaveEachTime === true && !hasSavedFolder;
  fixedSaveFolderActive = hasSavedFolder;
  updateSelectedFolderLabel(hasSavedFolder ? (stored.customDirectoryName || '') : '');
  updateRateLimitStatus();

  function updateSelectedFolderLabel(name) {
    if (!txtSelectedFolder) return;
    txtSelectedFolder.textContent = name ? t('selectedFolder').replace('{name}', name) : t('noFolderSelected');
  }

  function updateFolderOptionsVisibility() {
    if (!fixedLocationOptions || !chkAskEachTime) return;
    fixedLocationOptions.classList.toggle('hidden', chkAskEachTime.checked);
  }
  updateFolderOptionsVisibility();

  // In Chrome Side Panel the native Save As dialog stays alive on click, so stream
  // downloads can ask where to save BEFORE fetching any segments — with no extra window.
  async function pickSaveFileForDownload(suggestedName) {
    if (typeof window.showSaveFilePicker !== 'function') {
      return { status: 'unsupported', handle: null };
    }
    const safeName = (suggestedName || 'video.mp4').replace(/[/\\?%*:|"<>]/g, '_');
    const extMatch = safeName.match(/\.([a-z0-9]{2,5})$/i);
    const ext = extMatch ? '.' + extMatch[1].toLowerCase() : '.mp4';
    const acceptMap = {
      '.mp4': { 'video/mp4': ['.mp4'] },
      '.webm': { 'video/webm': ['.webm'] },
      '.mkv': { 'video/x-matroska': ['.mkv'] },
      '.mov': { 'video/quicktime': ['.mov'] },
      '.m4a': { 'audio/mp4': ['.m4a'] },
      '.mp3': { 'audio/mpeg': ['.mp3'] },
      '.ts': { 'video/mp2t': ['.ts'] }
    };
    const accept = acceptMap[ext] || { 'video/mp4': ['.mp4'] };
    try {
      const handle = await window.showSaveFilePicker({
        id: 'fvd-video-save',
        suggestedName: safeName,
        types: [{ description: 'Video', accept }]
      });
      return { status: 'picked', handle };
    } catch (e) {
      if (e && e.name === 'AbortError') {
        return { status: 'cancelled', handle: null };
      }
      console.warn('[FVD] Save file picker failed:', e && e.message ? e.message : e);
      return { status: 'failed', handle: null };
    }
  }

  // Settings: pick the folder every download is saved in directly via the native dialog.
  async function pickFixedDownloadFolder() {
    if (typeof window.showDirectoryPicker !== 'function') return;
    let handle = null;
    try {
      handle = await window.showDirectoryPicker({ id: 'fvd-video-folder', mode: 'readwrite' });
    } catch (e) {
      if (e && e.name !== 'AbortError') {
        console.warn('[FVD] Directory picker failed:', e && e.message ? e.message : e);
      }
      return;
    }
    if (!handle) return;
    try {
      await fvdSaveDirectoryHandle(handle);
      await chrome.storage.local.set({
        useDefaultDownloadFolder: true,
        useCustomDirectory: true,
        customDirectoryName: handle.name || '',
        askSaveEachTime: false
      });
      fixedSaveFolderActive = true;
      if (chkAskEachTime) chkAskEachTime.checked = false;
      updateFolderOptionsVisibility();
      updateSelectedFolderLabel(handle.name || '');
    } catch (e) {
      console.warn('[FVD] Could not save selected folder:', e && e.message ? e.message : e);
    }
  }


  // Firefox for Android has no downloads API (platform.js). No folder can be chosen
  // there - the browser saves the file itself - so the controls are replaced by a line
  // that says where the file goes, rather than offering settings that do nothing.
  // A page that loads this file without platform.js (the local dev preview does) is a
  // desktop page, so the desktop behaviour is the correct default there.
  const hasDownloadsApi = typeof FVD_HAS_DOWNLOADS_API === 'undefined' ? true : FVD_HAS_DOWNLOADS_API;
  if (!hasDownloadsApi) {
    const locationSection = document.getElementById('download-location-section');
    if (locationSection) {
      const askToggle = locationSection.querySelector('.toggle-control');
      if (askToggle) askToggle.classList.add('hidden');
      const folderOptions = document.getElementById('fixed-location-options');
      if (folderOptions) folderOptions.classList.add('hidden');
      const hint = document.getElementById('txt-save-without-downloads-api');
      if (hint) hint.classList.remove('hidden');
    }
  }

  function t(key) {
    const raw = (i18n[currentLang] && i18n[currentLang][key]) || i18n['en'][key] || key;
    // {hours} always reflects the real free-tier window (FREE_RATE_WINDOW_HOURS in
    // license.js), so the copy can never drift away from what the code enforces.
    return String(raw)
      .replace('{count}', String(FREE_DOWNLOAD_LIMIT))
      .replace('{hours}', String(FREE_RATE_WINDOW_HOURS));
  }

  function isRestrictedTabUrl(url) {
    if (!url || typeof url !== 'string') return true;
    return url.startsWith('chrome://') ||
      url.startsWith('chrome-extension://') ||
      url.startsWith('edge://') ||
      url.startsWith('about:');
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Avoid innerHTML (AMO rejects unsafe assignment)
  function clearChildren(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach((key) => {
        const val = props[key];
        if (val == null || val === false) return;
        if (key === 'className') node.className = val;
        else if (key === 'text') node.textContent = val;
        else if (key === 'htmlFor') node.htmlFor = val;
        else if (key.startsWith('on') && typeof val === 'function') node.addEventListener(key.slice(2).toLowerCase(), val);
        else if (key === 'dataset' && typeof val === 'object') {
          Object.keys(val).forEach((dk) => { node.dataset[dk] = val[dk]; });
        } else if (key in node && key !== 'style') {
          try { node[key] = val; } catch (e) { node.setAttribute(key, val); }
        } else {
          node.setAttribute(key, val);
        }
      });
    }
    if (children != null) {
      const list = Array.isArray(children) ? children : [children];
      list.forEach((child) => {
        if (child == null || child === false) return;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
      });
    }
    return node;
  }

  // Hjälpare för sortering: störst först
  function formatBytesPopup(bytes) {
    if (!bytes || isNaN(bytes) || bytes <= 0) return '';
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${sizes[i]}`;
  }
  function parseSizeToBytes(sizeStr) {
    if (!sizeStr || typeof sizeStr !== 'string') return 0;
    const s = sizeStr.trim().toLowerCase();
    if (s === 'web source' || s === 'direct' || s === 'n/a' || s === '' || s === 'stream') return 0;
    const m = s.match(/([\d.,]+)\s*(bytes|kb|mb|gb|tb)?/);
    if (!m) return 0;
    const val = parseFloat(m[1].replace(',', '.'));
    if (isNaN(val)) return 0;
    const unit = (m[2] || 'bytes').toLowerCase();
    const mult = { bytes: 1, kb: 1024, mb: 1024*1024, gb: 1024*1024*1024, tb: 1024*1024*1024*1024 }[unit] || 1;
    return Math.round(val * mult);
  }
  function parseDurationToSec(durStr) {
    if (!durStr || typeof durStr !== 'string') return 0;
    const s = durStr.trim().toLowerCase();
    // format: "1h 2m 3s" eller "2m 30s" eller "1:23" eller "01:02:03"
    if (s.includes('h') || s.includes('m')) {
      let sec = 0;
      const h = s.match(/(\d+)\s*h/);
      const m = s.match(/(\d+)\s*m/);
      const secM = s.match(/(\d+)\s*s/);
      if (h) sec += parseInt(h[1],10)*3600;
      if (m) sec += parseInt(m[1],10)*60;
      if (secM) sec += parseInt(secM[1],10);
      return sec;
    }
    if (s.includes(':')) {
      const parts = s.split(':').map(p=>parseInt(p,10)||0);
      if (parts.length===3) return parts[0]*3600+parts[1]*60+parts[2];
      if (parts.length===2) return parts[0]*60+parts[1];
    }
    const num = parseInt(s,10);
    return isNaN(num)?0:num;
  }
  function getDisplaySize(item) {
    // Never show size for streaming manifests - playlist size (e.g. 6.5KB) is not video size
    const streamFmts = new Set(['M3U8','M3U','MPD','M4S','FMP4','TS','M2TS']);
    if (item.format && streamFmts.has(item.format.toUpperCase())) return '';
    // Validate: 21min video cannot be 6.5KB - hide implausible small sizes
    let raw = 0;
    if (item.rawSize && item.rawSize > 0) raw = item.rawSize;
    else if (item.size && !['Web source','Direct','N/A','Stream',''].includes(item.size)) raw = parseSizeToBytes(item.size);
    else if (item.totalBytes && item.totalBytes > 0) raw = item.totalBytes;
    if (raw > 0) {
      const durSec = parseDurationToSec(item.duration || '');
      // If video is >2min but claimed size <100KB -> false (manifest/segment), hide
      if (durSec > 120 && raw < 100 * 1024) return '';
      // If size <15KB generally unreliable for video
      if (raw < 15 * 1024) return '';
      if (item.rawSize && item.rawSize > 0) return formatBytesPopup(item.rawSize);
      if (item.size && !['Web source','Direct','N/A','Stream',''].includes(item.size)) return item.size;
      if (item.totalBytes && item.totalBytes > 0) return formatBytesPopup(item.totalBytes);
    }
    return '';
  }

  function updateVersionLabels() {
    const version = chrome.runtime.getManifest().version;
    const label = 'v' + version;
    const headerVersion = document.getElementById('txt-app-version');
    const footerVersion = document.getElementById('txt-footer-version');
    const settingsVersion = document.getElementById('txt-settings-version');
    if (headerVersion) headerVersion.textContent = label;
    if (footerVersion) footerVersion.textContent = label;
    if (settingsVersion) settingsVersion.textContent = label;
  }

  function applyLanguage() {
    // Arabic is the one RTL locale: without this the whole panel stayed LTR, with
    // reversed punctuation and bullets on the wrong side.
    document.documentElement.lang = currentLang;
    document.documentElement.dir = currentLang === 'ar' ? 'rtl' : 'ltr';
    document.getElementById('txt-app-title').textContent = t('title');
    updateVersionLabels();
    searchInput.placeholder = t('searchPlaceholder');
    document.getElementById('tab-all-text').textContent = t('all');
    document.getElementById('tab-video-text').textContent = t('video');
    document.getElementById('tab-stream-text').textContent = t('stream');
    updateBatchUI();
    document.getElementById('txt-empty-title').textContent = t('noVideosTitle');
    document.getElementById('txt-empty-desc').textContent = t('noVideosDesc');
    document.getElementById('txt-loading').textContent = t('loading');
    document.getElementById('txt-footer').textContent = t('footerText');
    document.getElementById('txt-lang-title').textContent = t('language');
    document.getElementById('txt-download-title').textContent = t('downloadLocation');
    document.getElementById('txt-ask-each-time').textContent = t('askEachTime');
    if (btnPickFolder) btnPickFolder.textContent = t('pickFolderBtn');
    chrome.storage.local.get(['customDirectoryName']).then(data => {
      updateSelectedFolderLabel(data.customDirectoryName || '');
    });
    document.getElementById('txt-history-title').textContent = t('downloadHistory');
    document.getElementById('txt-auto-delete').textContent = t('autoDelete24h');
    document.getElementById('txt-active-downloads').textContent = t('activeDownloads');
    btnClearHistory.textContent = t('clearHistory');
    btnBackMain.textContent = t('back');
    const txtSupportTitle = document.getElementById('txt-support-title');
    const txtSupportDesc = document.getElementById('txt-support-desc');
    const txtSupportBtn = document.getElementById('txt-support-btn');
    if (txtSupportTitle) txtSupportTitle.textContent = t('supportTitle');
    if (txtSupportDesc) txtSupportDesc.textContent = t('supportDesc');
    if (txtSupportBtn) txtSupportBtn.textContent = t('supportBtn');
    const txtCreditsCreated = document.getElementById('txt-credits-created');
    const btnCopyEmail = document.getElementById('btn-copy-email');
    if (txtCreditsCreated) txtCreditsCreated.textContent = t('creditsCreated');
    if (btnCopyEmail) btnCopyEmail.title = t('copyEmail');
    if (btnCopyEmail) btnCopyEmail.setAttribute('aria-label', t('copyEmail'));
    if (txtConfirmTitle) txtConfirmTitle.textContent = t('confirmStopTitle');
    if (txtConfirmDesc) txtConfirmDesc.textContent = t('confirmStopDesc');
    if (btnConfirmYes) btnConfirmYes.textContent = t('confirmYes');
    if (btnConfirmNo) btnConfirmNo.textContent = t('confirmNo');

    document.querySelectorAll('[data-i18n]').forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (key) el.textContent = t(key);
    });
    // Re-apply review modal texts for current milestone (10 uses a different body string)
    if (reviewPromptShowing && currentReviewMilestone) {
      applyReviewPromptTexts(currentReviewMilestone);
    }
    const proTitleEl = document.getElementById('txt-pro-title');
    const proDescEl = document.getElementById('txt-pro-description');
    const proLifetimeEl = document.getElementById('txt-pro-lifetime');
    const proActiveEl = document.getElementById('txt-pro-active');
    const licenseHintEl = document.getElementById('txt-license-after-purchase');
    if (proTitleEl) proTitleEl.textContent = t('proTitle');
    if (proDescEl) proDescEl.textContent = t('proDescription');
    const proHookEl = document.getElementById('txt-pro-hook');
    if (proHookEl) proHookEl.textContent = t('proHook');
    if (proLifetimeEl) proLifetimeEl.textContent = t('proPriceLifetime');
    if (proActiveEl) proActiveEl.textContent = t('proActive');
    if (licenseHintEl) licenseHintEl.textContent = t('licenseAfterPurchase');
    if (inputLicenseKey) inputLicenseKey.placeholder = t('licenseKeyPlaceholder');
    if (inputLicenseKeyOffer) inputLicenseKeyOffer.placeholder = t('licenseKeyPlaceholder');

    if (viewSettings.classList.contains('hidden')) {
      renderList();
    }
    renderHistory();
    updateAdSlot();
    applyProUpsellText();
    updateUpsellCountdownText();
    // The quota line is assembled from strings, so rebuild it on a language switch
    // instead of leaving the old language until the next 5 s tick.
    updateRateLimitStatus();
  }

  function openSettingsView() {
    viewMain.classList.add('hidden');
    viewSettings.classList.remove('hidden');
    btnSettingsToggle.classList.add('active');
    if (appFooter) appFooter.classList.add('hidden');
    renderHistory();
  }

  function openMainView() {
    viewSettings.classList.add('hidden');
    viewMain.classList.remove('hidden');
    btnSettingsToggle.classList.remove('active');
    if (appFooter) appFooter.classList.remove('hidden');
  }

  function openConfirmModal(downloadId, url) {
    pendingCancel = { id: downloadId, url: url || '' };
    if (txtConfirmTitle) txtConfirmTitle.textContent = t('confirmStopTitle');
    if (txtConfirmDesc) txtConfirmDesc.textContent = t('confirmStopDesc');
    confirmModal.classList.remove('hidden');
    // Move focus into the dialog so Escape/Enter work without a mouse.
    setTimeout(() => { try { btnConfirmNo && btnConfirmNo.focus(); } catch (e) {} }, 30);
  }

  function closeConfirmModal() {
    confirmModal.classList.add('hidden');
    pendingCancel = null;
  }
  if (btnConfirmNo) btnConfirmNo.addEventListener('click', closeConfirmModal);
  if (confirmModal) confirmModal.addEventListener('click', (e) => { if (e.target === confirmModal) closeConfirmModal(); });

  // Rate limit modal
  function showRateLimitModal(minutesRemaining) {
    const modal = document.getElementById('rate-limit-modal');
    if (!modal) return;
    
    const txtRateMessage = document.getElementById('txt-rate-limit-message');

    if (txtRateMessage) {
      txtRateMessage.textContent = t('rateLimitMessagePlural')
        .replace('{time}', formatDuration(minutesRemaining || FREE_RATE_WINDOW_MINUTES));
    }

    modal.classList.remove('hidden');
    setTimeout(() => {
      try { document.getElementById('btn-rate-limit-close').focus(); } catch (e) {}
    }, 30);
  }
  
  function closeRateLimitModal() {
    const modal = document.getElementById('rate-limit-modal');
    if (modal) modal.classList.add('hidden');
  }
  
  const btnRateLimitClose = document.getElementById('btn-rate-limit-close');
  const btnRateLimitUpgrade = document.getElementById('btn-rate-limit-upgrade');
  const rateLimitModal = document.getElementById('rate-limit-modal');
  
  if (btnRateLimitClose) btnRateLimitClose.addEventListener('click', closeRateLimitModal);
  if (btnRateLimitUpgrade) {
    btnRateLimitUpgrade.addEventListener('click', () => {
      closeRateLimitModal();
      openSettingsView();
      // Scroll to Pro section
      setTimeout(() => {
        const proSection = document.getElementById('pro-section');
        if (proSection) proSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 100);
    });
  }
  if (rateLimitModal) rateLimitModal.addEventListener('click', (e) => { if (e.target === rateLimitModal) closeRateLimitModal(); });

  // Review prompts at milestones 1, 5, 10 downloads (3rd has no "Not now")
  const reviewPromptModal = document.getElementById('review-prompt-modal');
  const btnReviewLater = document.getElementById('btn-review-later');
  const btnReviewRate = document.getElementById('btn-review-rate');
  const txtReviewPromptTitle = document.getElementById('txt-review-prompt-title');
  const txtReviewPromptDesc = document.getElementById('txt-review-prompt-desc');

  function closeReviewPromptModal() {
    if (reviewPromptModal) reviewPromptModal.classList.add('hidden');
    reviewPromptShowing = false;
    currentReviewMilestone = null;
  }

  async function markReviewMilestoneShown(milestone) {
    try {
      const data = await chrome.storage.local.get(['reviewPromptsShown']);
      const shown = Array.isArray(data.reviewPromptsShown) ? data.reviewPromptsShown.slice() : [];
      if (milestone && !shown.includes(milestone)) shown.push(milestone);
      await chrome.storage.local.set({
        reviewPromptsShown: shown,
        pendingReviewMilestone: null,
        // Clear legacy one-shot keys if present
        reviewPromptDone: true,
        pendingReviewPrompt: false
      });
    } catch (e) {}
    closeReviewPromptModal();
  }

  function openStoreReviews() {
    try { chrome.tabs.create({ url: STORE_REVIEWS_URL }); } catch (e) {}
  }

  function applyReviewPromptTexts(milestone) {
    const m = milestone || currentReviewMilestone || 1;
    if (txtReviewPromptTitle) txtReviewPromptTitle.textContent = t('reviewPromptTitle');
    if (txtReviewPromptDesc) {
      txtReviewPromptDesc.textContent =
        m === 10 ? t('reviewPromptForcedDesc') : t('reviewPromptDesc');
    }
    if (btnReviewLater) {
      btnReviewLater.classList.remove('hidden');
      btnReviewLater.textContent = t('reviewPromptLater');
    }
    if (btnReviewRate) {
      btnReviewRate.textContent = t('reviewPromptRate');
      btnReviewRate.style.flex = '';
    }
  }

  function showReviewPromptModal(milestone) {
    if (!reviewPromptModal || reviewPromptShowing) return;
    const rateLimitEl = document.getElementById('rate-limit-modal');
    if (rateLimitEl && !rateLimitEl.classList.contains('hidden')) return;

    currentReviewMilestone = milestone;
    reviewPromptShowing = true;
    applyReviewPromptTexts(milestone);
    reviewPromptModal.classList.remove('hidden');
  }

  async function maybeShowReviewPrompt() {
    try {
      const data = await chrome.storage.local.get([
        'successfulDownloadCount',
        'reviewPromptsShown',
        'pendingReviewMilestone'
      ]);
      const count = Number(data.successfulDownloadCount) || 0;
      const shown = Array.isArray(data.reviewPromptsShown) ? data.reviewPromptsShown : [];
      let milestone = data.pendingReviewMilestone || null;

      if (!milestone) {
        for (const m of REVIEW_MILESTONES) {
          if (count >= m && !shown.includes(m)) {
            milestone = m;
            await chrome.storage.local.set({ pendingReviewMilestone: m });
            break;
          }
        }
      }

      if (!milestone || shown.includes(milestone)) return;
      showReviewPromptModal(milestone);
    } catch (e) {}
  }

  if (btnReviewLater) {
    btnReviewLater.addEventListener('click', () => {
      markReviewMilestoneShown(currentReviewMilestone);
    });
  }
  if (btnReviewRate) {
    btnReviewRate.addEventListener('click', () => {
      openStoreReviews();
      markReviewMilestoneShown(currentReviewMilestone);
    });
  }
  if (reviewPromptModal) {
    reviewPromptModal.addEventListener('click', (e) => {
      if (e.target !== reviewPromptModal) return;
      markReviewMilestoneShown(currentReviewMilestone);
    });
  }

  // Show pending review prompt when popup opens (after language is applied below)
  // maybeShowReviewPrompt() is called after applyLanguage()

  const activeDownloadsList = document.getElementById('active-downloads-list');
  if (activeDownloadsList && !activeDownloadsList.dataset.controlsBound) {
    activeDownloadsList.dataset.controlsBound = '1';
    activeDownloadsList.addEventListener('click', async (e) => {
      const btn = e.target.closest('.btn-adl-pause, .btn-adl-resume, .btn-adl-close');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const card = btn.closest('.active-dl-card');
      if (!card || !card.dataset.dlId) return;
      try {
        if (btn.classList.contains('btn-adl-pause')) {
          await chrome.runtime.sendMessage({ type: 'PAUSE_DOWNLOAD', downloadId: card.dataset.dlId });
        } else if (btn.classList.contains('btn-adl-resume')) {
          await chrome.runtime.sendMessage({ type: 'RESUME_DOWNLOAD', downloadId: card.dataset.dlId });
        } else if (btn.classList.contains('btn-adl-close')) {
          openConfirmModal(card.dataset.dlId, card.dataset.dlUrl || '');
        }
      } catch (err) {}
      setTimeout(checkOngoingDownloads, 80);
    });
  }

  if (mediaListContainer && !mediaListContainer.dataset.progressBound) {
    mediaListContainer.dataset.progressBound = '1';
    mediaListContainer.addEventListener('click', async (e) => {
      const btn = e.target.closest('.btn-pause, .btn-resume, .btn-stop');
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const card = btn.closest('.media-card');
      if (!card || !card.dataset.dlId) return;
      try {
        if (btn.classList.contains('btn-pause')) {
          await chrome.runtime.sendMessage({ type: 'PAUSE_DOWNLOAD', downloadId: card.dataset.dlId });
        } else if (btn.classList.contains('btn-resume')) {
          await chrome.runtime.sendMessage({ type: 'RESUME_DOWNLOAD', downloadId: card.dataset.dlId });
        } else if (btn.classList.contains('btn-stop')) {
          openConfirmModal(card.dataset.dlId, card.dataset.url || '');
        }
      } catch (err) {}
      setTimeout(checkOngoingDownloads, 80);
    });
  }

  function renderActiveDownloadControls(ctrlBox, dl) {
    const statusKey = (dl.status === 'downloading' || dl.status === 'paused') ? dl.status : 'idle';
    if (ctrlBox.dataset.dlStatus === statusKey && ctrlBox.childElementCount > 0) return;
    ctrlBox.dataset.dlStatus = statusKey;
    clearChildren(ctrlBox);
    if (dl.status === 'downloading') {
      const pauseBtn = document.createElement('button');
      pauseBtn.className = 'btn-adl btn-adl-pause';
      pauseBtn.title = t('pause');
      pauseBtn.textContent = '⏸';
      ctrlBox.appendChild(pauseBtn);
    } else if (dl.status === 'paused') {
      const resumeBtn = document.createElement('button');
      resumeBtn.className = 'btn-adl btn-adl-resume';
      resumeBtn.title = t('resume');
      resumeBtn.textContent = '▶';
      ctrlBox.appendChild(resumeBtn);
    }
    if (dl.status === 'downloading' || dl.status === 'paused' || dl.status === 'merging' || dl.status === 'queued') {
      const closeBtn = document.createElement('button');
      closeBtn.className = 'btn-adl btn-adl-close';
      closeBtn.title = t('cancel');
      closeBtn.textContent = '✕';
      ctrlBox.appendChild(closeBtn);
    }
  }

  if (btnConfirmYes) btnConfirmYes.addEventListener('click', async () => {
    if (!pendingCancel) return;
    const { id, url } = pendingCancel;
    closeConfirmModal();
    try {
      const dlRes = await chrome.runtime.sendMessage({ type: 'GET_ALL_DOWNLOADS' });
      const dl = dlRes && dlRes.downloads ? dlRes.downloads.find(d => d.id === id) : null;
      const isActive = dl && (dl.status === 'downloading' || dl.status === 'paused' || dl.status === 'merging' || dl.status === 'queued');
      if (isActive) {
        await chrome.runtime.sendMessage({ type: 'CANCEL_DOWNLOAD', downloadId: id });
      } else {
        await chrome.runtime.sendMessage({ type: 'REMOVE_DOWNLOAD_ENTRY', downloadId: id });
      }
      // hide progress on matching card
      if (url) {
        const card = document.querySelector(`.media-card[data-url="${CSS.escape(url)}"]`);
        if (card) {
          const pb = card.querySelector('.progress-box');
          if (pb) pb.classList.add('hidden');
          const db = card.querySelector('.btn-download');
          if (db) { db.disabled = false; db.textContent = t('download'); }
        }
      }
      checkOngoingDownloads();
    } catch (e) {}
  });

  applyLanguage();

  // One-time card with two versions. Free users get the quota news and the rating ask;
  // Pro users get the HLS repair note instead, with no rating ask, because the free plan
  // change does not concern them. Each version has its own seen key so a Pro user who
  // already dismissed the free card still sees the repair note once.
  const WHATS_NEW_VERSION = '3.7.0';
  const WHATS_NEW_PRO_VERSION = '3.7.0';
  const whatsNewEl = document.getElementById('whats-new');
  if (whatsNewEl) {
    let showProNews = !!isProActive;
    if (!showProNews && typeof isProUser === 'function') {
      try { showProNews = !!(await isProUser()).isPro; } catch (e) { showProNews = false; }
    }
    const newsKey = showProNews ? 'whatsNewProSeen' : 'whatsNewSeen';
    const newsVersion = showProNews ? WHATS_NEW_PRO_VERSION : WHATS_NEW_VERSION;
    const markWhatsNewSeen = () => {
      whatsNewEl.classList.add('hidden');
      chrome.storage.local.set({ [newsKey]: newsVersion });
    };
    const seen = await chrome.storage.local.get(newsKey);
    if (seen[newsKey] !== newsVersion) {
      const rateBtn = document.getElementById('btn-whats-new-rate');
      if (showProNews) {
        const titleEl = whatsNewEl.querySelector('.whats-new-title');
        const bodyEl = whatsNewEl.querySelector('.whats-new-body');
        if (titleEl) {
          titleEl.setAttribute('data-i18n', 'whatsNewProTitle');
          titleEl.textContent = t('whatsNewProTitle');
        }
        if (bodyEl) {
          bodyEl.setAttribute('data-i18n', 'whatsNewProBody');
          bodyEl.textContent = t('whatsNewProBody');
        }
        if (rateBtn) rateBtn.classList.add('hidden');
      }
      whatsNewEl.classList.remove('hidden');
      document.getElementById('btn-whats-new-ok').addEventListener('click', markWhatsNewSeen);
      // Opening the review form settles the ask: one appearance, never twice.
      if (!showProNews && rateBtn) {
        rateBtn.addEventListener('click', () => {
          openStoreReviews();
          markWhatsNewSeen();
        });
      }
    }
  }
  maybeShowReviewPrompt();

  let canLoadMedia = false;

  // Hämta aktiv flik
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    showEmptyState(t('errorOccurred'));
  } else {
    activeTabId = tab.id;
    activeTabUrl = tab.url || null;
    if (isRestrictedTabUrl(tab.url)) {
      showEmptyState(t('internalPageBlocked'));
    } else {
      try {
        const blockCheck = await chrome.runtime.sendMessage({ type: 'IS_URL_BLOCKED', url: tab.url });
        if (blockCheck && blockCheck.blocked) {
          showEmptyState(t('blockedSite'));
        } else {
          canLoadMedia = true;
        }
      } catch (e) {
        canLoadMedia = true;
      }
    }
  }

  async function ensureContentScript(tabId) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN',
        files: ['page-hook.js']
      });
    } catch (e) {
      console.warn('[FVD] page-hook injection:', e);
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['blocked-hosts.js', 'content.js']
      });
    } catch (e) {
      console.warn('[FVD] Content script injection:', e);
    }
  }

  async function collectMainWorldMedia(tabId) {
    try {
      const viaBg = await chrome.runtime.sendMessage({ type: 'COLLECT_MAIN_WORLD', tabId });
      if (viaBg && viaBg.data) return viaBg.data;
    } catch (e) {}
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        func: () => {
          try {
            if (typeof globalThis.__FVD_COLLECT_PAGE_MEDIA__ === 'function') {
              return globalThis.__FVD_COLLECT_PAGE_MEDIA__();
            }
          } catch (err) {}
          return { hls: [], standard: [], model: [], perf: [] };
        }
      });
      return (results && results[0] && results[0].result) || null;
    } catch (e) {
      console.warn('[FVD] Main world collect:', e);
      return null;
    }
  }

  function getSafeVideoFilename(originalFilename, url, format, contentType) {
    // Alla tillåtna källor sparas som video (.mp4) för universell uppspelning, utom ren audio
    let name = (originalFilename || '').split('?')[0].split('#')[0].trim();
    name = name.replace(/[/\\?%*:|"<>]/g, '_').replace(/\s+/g, ' ').trim();
    name = name.replace(/\.(php|aspx|asp|jsp|html|htm|bin|do|cgi|axd|mpd|m3u|m3u8|ts|m4s|fmp4|m2ts)$/i, '');
    name = name.replace(/^[._]+|[._]+$/g, '').trim();
    if (name.length > 180) name = name.substring(0, 180).trim();

    const urlLower = (url || '').toLowerCase();
    const formatLower = (format || '').toLowerCase();
    const mimeLower = (contentType || '').toLowerCase();
    const isBlob = urlLower.startsWith('blob:');

    // Audio-only behålls som mp3, allt annat blir mp4-video
    const isAudioOnly = (formatLower === 'mp3' || formatLower === 'm4a' || formatLower === 'wav' || formatLower === 'ogg' || formatLower === 'opus' || formatLower === 'flac')
      || urlLower.includes('.mp3') || urlLower.endsWith('.m4a') || urlLower.endsWith('.wav')
      || (mimeLower.startsWith('audio/') && !mimeLower.startsWith('video/'));
    let targetExt = isAudioOnly ? 'mp3' : 'mp4';

    if (!name || name === 'videoplayback' || name.startsWith('video_') || name.startsWith('master') || name.startsWith('playlist') || name.startsWith('index') || name.startsWith('chunk') || name.startsWith('frag')) {
      name = `video_${Date.now().toString().slice(-4)}`;
    }

    // Ta bort manifest/segment-endelser så det blir .mp4
    if (/\.(ts|m3u8|m3u|mpd|m4s|fmp4|m2ts)$/i.test(name)) {
      name = name.replace(/\.[^.]+$/, '');
    }

    // blob: har ingen filända – ge alltid .mp4 (video)
    if (isBlob && !name.toLowerCase().endsWith('.mp4') && !isAudioOnly) {
      name = name.replace(/\.[^.]+$/, '') + '.mp4';
      if (!name.includes('.')) name += '.mp4';
    }

    const knownVideoExts = ['.mp4','.m4v','.webm','.flv','.f4v','.mov','.avi','.mkv','.ogv','.3gp','.3g2','.wmv','.av1','.hevc','.vob','.mpg','.mpeg'];
    const knownMedia = [...knownVideoExts, '.mp3', '.m4a', '.wav', '.ogg', '.opus', '.flac', '.aac', '.wma'];
    const hasValidExt = knownMedia.some(ext => name.toLowerCase().endsWith(ext));

    if (!hasValidExt) {
      const lastDot = name.lastIndexOf('.');
      if (lastDot > 0 && name.length - lastDot <= 6) {
        name = name.substring(0, lastDot);
      }
      name = `${name}.${targetExt}`;
    } else {
      // Behåll original videoformat (.avi/.mkv/.mov etc) – konvertera bara streaming-manifest till .mp4
      if (/\.(m3u8|m3u|mpd|ts|m4s|fmp4|m2ts)$/i.test(name)) {
        name = name.replace(/\.[^.]+$/, '.mp4');
      }
    }

    return name;
  }

  function isSegmentLikeItem(item) {
    const u = (item.url || '').toLowerCase();
    return /\.(ts|m4s|fmp4|cmfv|cmfa)(\?|#|$)/i.test(u);
  }

  function isBlobItem(item) {
    return (item.url || '').startsWith('blob:');
  }

  function isStreamItem(item) {
    return /\.(m3u8|m3u|mpd)(?:\?|#|$|\/)/i.test(item.url || '');
  }

  function itemByteSize(item) {
    if (typeof item.rawSize === 'number' && item.rawSize > 0) return item.rawSize;
    return parseSizeToBytes(item.size);
  }

  // Alla video-behållare som kan laddas ner direkt – .avi/.mkv/.flv m.m. ska inte
  // sorteras bort till "övrigt" bara för att de inte är mp4/webm.
  const VIDEO_FILE_EXT_RE = /\.(mp4|m4v|webm|mov|mkv|avi|flv|f4v|ogv|ogm|3gp|3g2|wmv|asf|vob|m2v|divx|mts|m2ts|mpg|mpeg|av1|hevc)(\?|#|$|\/)/i;

  function isProgressiveFileItem(item) {
    const u = item.url || '';
    return !u.startsWith('blob:') && VIDEO_FILE_EXT_RE.test(u);
  }

  function qualityRank(item) {
    const q = String(item.quality || item.filename || item.url || '');
    const m = q.match(/(\d{3,4})p/i) || q.match(/x(\d{3,4})(?:\D|$)/i) || q.match(/[_\-](\d{3,4})(?:\D|$)/);
    return m ? parseInt(m[1], 10) : 0;
  }

  function pickBestMediaCandidates(items, maxCount) {
    const sorted = [...items].sort((a, b) => {
      const qDiff = qualityRank(b) - qualityRank(a);
      if (qDiff) return qDiff;
      return itemByteSize(b) - itemByteSize(a);
    });
    const stream = sorted.find(i => isStreamItem(i));
    const blob = sorted.find(i => isBlobItem(i));
    const file = sorted.find(i => isProgressiveFileItem(i));
    const picked = [];
    // Prefer real CDN/file URLs over blob (blob is often incomplete MSE buffer)
    if (file) picked.push(file);
    else if (stream) picked.push(stream);
    else if (blob) picked.push(blob);
    else if (sorted[0]) picked.push(sorted[0]);
    for (const item of sorted) {
      if (picked.length >= maxCount) break;
      if (!picked.some(p => p.url === item.url)) picked.push(item);
    }
    return picked.slice(0, maxCount);
  }

  // Visa alla unika media som DOM-skanningen faktiskt hittade (t.ex. en sida med
  // 18 nedladdningslänkar), men håll en rimlig övre gräns. Enstaka videor visas
  // oförändrat med den gamla topp-3-logiken eftersom budgeten då blir 3.
  const MAX_MEDIA_ROWS = 60;

  function mediaRowBudget(domResponse) {
    const domItems = (domResponse && Array.isArray(domResponse.items)) ? domResponse.items : [];
    const distinct = new Set(domItems.map(i => i && i.url).filter(Boolean));
    return Math.min(MAX_MEDIA_ROWS, Math.max(10, distinct.size));
  }

  function filterToVisiblePageMedia(items, domResponse) {
    let filtered = items.filter(i => !isSegmentLikeItem(i));
    const budget = mediaRowBudget(domResponse);
    if (!domResponse) return pickBestMediaCandidates(filtered, budget);

    const visibleCount = domResponse.visibleVideoCount || 0;
    const visibleUrls = new Set(domResponse.visibleUrls || []);
    const playlistItems = filtered.filter(i => i.fromPlaylist || (domResponse.items || []).some(d => d.url === i.url && d.fromPlaylist));

    // Embedded playlist / xplayer / videojs sources first – these are the real download targets
    const playlistInAll = filtered.filter(i =>
      i.fromPlaylist || playlistItems.some(p => p.url === i.url) || /\/vid_\d+p\.mp4/i.test(i.url || '') || /\/vid\d*\//i.test(i.url || '')
    );
    if (playlistInAll.length > 0) {
      return pickBestMediaCandidates(playlistInAll, Math.min(budget, playlistInAll.length));
    }

    if (visibleCount === 0 && visibleUrls.size === 0) {
      return pickBestMediaCandidates(filtered, budget);
    }

    const realMedia = filtered.filter(i =>
      !isBlobItem(i) && (isProgressiveFileItem(i) || isStreamItem(i))
    );

    if (visibleUrls.size > 0) {
      const direct = filtered.filter(item => visibleUrls.has(item.url));
      const directReal = direct.filter(i => !isBlobItem(i));
      if (directReal.length > 0) {
        const otherReal = realMedia.filter(i => !directReal.some(d => d.url === i.url));
        filtered = [...directReal, ...otherReal];
      } else if (realMedia.length > 0) {
        // DOM only exposed MSE blob: – keep sniffed HLS/MP4 instead of incomplete blob
        filtered = realMedia;
      } else if (direct.length > 0) {
        filtered = direct;
      }
    }

    const files = filtered.filter(i => isProgressiveFileItem(i));
    if (files.length) return pickBestMediaCandidates(files, Math.min(budget, files.length));
    const streams = filtered.filter(i => isStreamItem(i));
    if (streams.length) return pickBestMediaCandidates(streams, Math.min(budget, streams.length));

    const nonBlob = filtered.filter(i => !isBlobItem(i));
    if (nonBlob.length) return pickBestMediaCandidates(nonBlob, Math.min(budget, nonBlob.length));

    if (visibleCount === 1) {
      const blobItem = filtered.find(i => isBlobItem(i));
      if (blobItem) return [blobItem];
      return pickBestMediaCandidates(filtered, 1);
    }

    if (filtered.length > Math.max(visibleCount, 1) * 2) {
      return pickBestMediaCandidates(filtered, Math.max(visibleCount, 1));
    }

    return filtered;
  }

  async function resolveActiveTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) return null;
      activeTabId = tab.id;
      activeTabUrl = tab.url || null;
      return tab;
    } catch (e) {
      return null;
    }
  }

  async function isTabBlocked(tab) {
    if (!tab || !tab.url) return true;
    if (isRestrictedTabUrl(tab.url)) return true;
    try {
      const blockCheck = await chrome.runtime.sendMessage({ type: 'IS_URL_BLOCKED', url: tab.url });
      return !!(blockCheck && blockCheck.blocked);
    } catch (e) {
      return false;
    }
  }

  function mergeDomItems(items, domItems) {
    const byUrl = new Map(items.map(i => [i.url, i]));
    domItems.forEach(domItem => {
      const existing = byUrl.get(domItem.url);
      if (existing) {
        if (domItem.duration) existing.duration = domItem.duration;
        if (domItem.filename) existing.filename = domItem.filename;
        if (domItem.fromPlaylist) existing.fromPlaylist = true;
        if (domItem.quality) existing.quality = domItem.quality;
        existing.fromVisibleDom = true;
      } else {
        const added = {
          url: domItem.url,
          filename: domItem.filename,
          format: domItem.format,
          duration: domItem.duration || '',
          size: 'Web source',
          rawSize: 0,
          discoveredAt: Date.now(),
          fromVisibleDom: true,
          fromPlaylist: !!domItem.fromPlaylist,
          quality: domItem.quality || ''
        };
        items.push(added);
        byUrl.set(domItem.url, added);
      }
    });
    return items;
  }

  // A popup must never sit on "Sniffing..." for ever. Page scanning runs through the tab
  // (script injection and a message to the content script), it can stay pending while a
  // frame is stuck in a navigation - ad iframes do exactly that - and an unanswered
  // message has no timeout of its own. Every step therefore gets a budget and falls back
  // to what the network sniffer has already found.
  function withTimeout(promise, ms, fallback) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(fallback), ms);
      Promise.resolve(promise).then(finish, () => finish(fallback));
    });
  }

  async function fetchMediaForTab({ refresh = false } = {}) {
    const tab = await resolveActiveTab();
    if (!tab || !tab.id) {
      loadingState.classList.add('hidden');
      showEmptyState(t('errorOccurred'));
      return;
    }

    if (await isTabBlocked(tab)) {
      loadingState.classList.add('hidden');
      const blockedMsg = isRestrictedTabUrl(tab.url) ? t('internalPageBlocked') : t('blockedSite');
      showEmptyState(blockedMsg);
      allMedia = [];
      countAll.textContent = '0';
      return;
    }

    loadingState.classList.remove('hidden');
    emptyState.classList.add('hidden');
    clearChildren(mediaListContainer);
    stopCurrentPreview();

    if (refresh) {
      btnRefresh.disabled = true;
      btnRefresh.classList.add('spinning');
    }

    try {
      const msgType = refresh ? 'REFRESH_MEDIA' : 'GET_MEDIA';
      const bgResponse = await withTimeout(
        chrome.runtime.sendMessage({ type: msgType, tabId: activeTabId }),
        2500,
        null
      );

      let items = (bgResponse && bgResponse.media) ? bgResponse.media : [];
      let domResponse = null;

      // Show whatever the network sniffer already has instead of leaving an empty list
      // while the page itself is being scanned.
      if (items.length) {
        allMedia = items;
        renderList();
        loadingState.classList.add('hidden');
      }

      try {
        await withTimeout(ensureContentScript(activeTabId), 2500, null);
        const mainWorld = await withTimeout(collectMainWorldMedia(activeTabId), 2500, null);
        domResponse = await withTimeout(
          chrome.tabs.sendMessage(activeTabId, {
            type: 'SCAN_PAGE',
            mainWorld: mainWorld || null
          }),
          4000,
          null
        );
        if (domResponse && Array.isArray(domResponse.items)) {
          items = mergeDomItems(items, domResponse.items);
        }
      } catch (domErr) {
        console.warn('[FVD] DOM scan failed:', domErr);
      }

      items = filterToVisiblePageMedia(items, domResponse);
      allMedia = items;
      renderList();
      if (activeTabId) {
        chrome.runtime.sendMessage({
          type: 'SET_TAB_BADGE_COUNT',
          tabId: activeTabId,
          count: allMedia.length
        }).catch(() => {});
      }
      checkOngoingDownloads();
    } catch (err) {
      console.error('Error fetching media:', err);
      showEmptyState(t('errorOccurred'));
    } finally {
      loadingState.classList.add('hidden');
      if (refresh) {
        btnRefresh.disabled = false;
        btnRefresh.classList.remove('spinning');
      }
    }
  }

  // Ladda videor från nätverket och sidan
  async function loadMedia() {
    await fetchMediaForTab({ refresh: false });
  }

  function getBadgeClass(format) {
    switch (format.toUpperCase()) {
      case 'MP4': return 'badge-mp4';
      case 'WEBM': return 'badge-webm';
      case 'M3U8': return 'badge-m3u8';
      case 'FLV': return 'badge-flv';
      default: return 'badge-default';
    }
  }

  function stopCurrentPreview() {
    if (currentlyPlayingCard) {
      const prevContainer = currentlyPlayingCard.querySelector('.preview-container');
      const prevPlayBtn = currentlyPlayingCard.querySelector('.btn-play');
      if (prevContainer) {
        prevContainer && clearChildren(prevContainer);
        prevContainer.classList.add('hidden');
      }
      if (prevPlayBtn) {
        prevPlayBtn.textContent = t('play');
        prevPlayBtn.classList.remove('playing');
      }
      currentlyPlayingCard = null;
    }
  }

  function formatEtaPopup(etaSec) {
    if (typeof etaSec !== 'number' || !Number.isFinite(etaSec) || etaSec < 0) return '';
    const s = Math.round(etaSec);
    if (s < 60) return `${s}s`;
    const totalMins = Math.floor(s / 60);
    const remSec = s % 60;
    if (totalMins < 60) {
      return (totalMins < 10 && remSec > 0) ? `${totalMins}m ${remSec}s` : `${totalMins}m`;
    }
    const hrs = Math.floor(totalMins / 60);
    const remMins = totalMins % 60;
    return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  }

  function renderActiveDownloadMeta(dl, adlPercentEl, adlSegEl, adlDurEl, isPaused) {
    const pct = Math.max(0, Math.min(100, Math.round(dl.percent || 0)));
    const isDirect = !!dl.isDirect || (dl.downloadTotalBytes > 0 && (!dl.total || dl.total <= 1));
    const hasTotalBytes = typeof dl.downloadTotalBytes === 'number' && dl.downloadTotalBytes > 0;
    const receivedBytes = typeof dl.totalBytes === 'number' && dl.totalBytes > 0 ? dl.totalBytes : 0;
    const etaStr = !isPaused ? formatEtaPopup(dl.etaSec) : '';

    const statusLabel = isPaused ? t('paused') : t('downloading');
    if (adlPercentEl) {
      adlPercentEl.textContent = (!isDirect || hasTotalBytes) ? `${statusLabel} ${pct}%` : statusLabel;
    }

    if (adlSegEl) {
      if (isDirect) {
        adlSegEl.textContent = etaStr ? `⏱ ${etaStr}` : '';
      } else {
        adlSegEl.textContent = `${dl.completed || 0}/${dl.total || '?'}`;
      }
    }

    if (adlDurEl) {
      const parts = [];
      if (hasTotalBytes) {
        parts.push(`📦 ${formatBytesPopup(receivedBytes)} / ${formatBytesPopup(dl.downloadTotalBytes)}`);
      } else if (receivedBytes > 0) {
        parts.push(`📦 ${formatBytesPopup(receivedBytes)}`);
      }
      if (dl.totalDurationFormatted) {
        parts.push(`${dl.downloadedDurationFormatted || '0s'} / ${dl.totalDurationFormatted}`);
      }
      if (!isDirect && etaStr) {
        parts.push(`⏱ ${etaStr}`);
      }
      adlDurEl.textContent = parts.join(' • ');
    }
  }

  function applyActiveDownloadProgress(dl) {
    if (!dl || !dl.id) return;
    const activeSection = document.getElementById('active-downloads-section');
    const activeList = document.getElementById('active-downloads-list');
    if (!activeSection || !activeList) return;

    const cardId = `adl-${CSS.escape(dl.id)}`;
    let card = activeList.querySelector(`#${cardId}`);

    // Card may not exist yet (first progress tick) — fall back to full refresh
    if (!card) {
      checkOngoingDownloads();
      return;
    }

    activeSection.classList.remove('hidden');
    const adlBar = card.querySelector('.adl-progress-bar-fill');
    const adlPercentEl = card.querySelector('.adl-percent');
    const adlSegEl = card.querySelector('.adl-segments');
    const adlDurEl = card.querySelector('.adl-duration');
    const pct = Math.max(0, Math.min(100, Math.round(dl.percent || 0)));

    if (adlBar) adlBar.style.width = `${pct}%`;

    if (dl.status === 'downloading') {
      renderActiveDownloadMeta(dl, adlPercentEl, adlSegEl, adlDurEl, false);
    } else if (dl.status === 'paused') {
      renderActiveDownloadMeta(dl, adlPercentEl, adlSegEl, adlDurEl, true);
    } else if (dl.status === 'merging' || dl.status === 'completed' || dl.status === 'error') {
      // Status change — rebuild controls/labels via full refresh
      checkOngoingDownloads();
    }
  }

  async function checkOngoingDownloads() {
    const activeSection = document.getElementById('active-downloads-section');
    const activeList = document.getElementById('active-downloads-list');

    try {
      const res = await chrome.runtime.sendMessage({ type: 'GET_ALL_DOWNLOADS' });
      if (res && res.downloads) {
        // Update any matching media cards (same tab)
        res.downloads.forEach(dl => {
          const card = document.querySelector(`.media-card[data-url="${CSS.escape(dl.url)}"]`);
          if (card) {
            updateCardDownloadState(card, dl);
          }
        });

        // Render global Active Downloads banner (visible from ANY window)
        const activeDls = res.downloads.filter(dl => dl.status === 'downloading' || dl.status === 'merging' || dl.status === 'paused' || dl.status === 'queued');
        const completedRecent = res.downloads.filter(dl => dl.status === 'completed' || dl.status === 'error');

        const showList = [...activeDls, ...completedRecent];

        if (showList.length === 0) {
          activeSection.classList.add('hidden');
          clearChildren(activeList);
          return false;
        }

        activeSection.classList.remove('hidden');
        document.getElementById('txt-active-downloads').textContent = t('activeDownloads');

        // Update or create cards for each active download
        showList.forEach(dl => {
          const cardId = `adl-${CSS.escape(dl.id)}`;
          let card = activeList.querySelector(`#${cardId}`);

          if (!card) {
            card = document.createElement('div');
            card.className = 'active-dl-card';
            card.id = cardId;
            card.appendChild(
              el('div', { className: 'adl-top-row' }, [
                el('div', { className: 'adl-title' }),
                el('div', { className: 'adl-controls' })
              ])
            );
            card.appendChild(
              el('div', { className: 'adl-progress-bar-bg' }, [
                el('div', { className: 'adl-progress-bar-fill' })
              ])
            );
            card.appendChild(
              el('div', { className: 'adl-info' }, [
                el('span', { className: 'adl-percent' }),
                el('span', { className: 'adl-segments' })
              ])
            );
            card.appendChild(el('div', { className: 'adl-duration' }));
            activeList.appendChild(card);
          }

          card.querySelector('.adl-title').textContent = dl.filename || 'Video';
          card.dataset.dlId = dl.id;
          card.dataset.dlUrl = dl.url || '';
          const adlBar = card.querySelector('.adl-progress-bar-fill');
          const adlPercentEl = card.querySelector('.adl-percent');
          const adlSegEl = card.querySelector('.adl-segments');
          const adlDurEl = card.querySelector('.adl-duration');
          adlBar.style.width = `${dl.percent || 0}%`;

          const ctrlBox = card.querySelector('.adl-controls');
          renderActiveDownloadControls(ctrlBox, dl);

          if (dl.status === 'downloading') {
            renderActiveDownloadMeta(dl, adlPercentEl, adlSegEl, adlDurEl, false);
          } else if (dl.status === 'paused') {
            renderActiveDownloadMeta(dl, adlPercentEl, adlSegEl, adlDurEl, true);
          } else if (dl.status === 'queued') {
            adlPercentEl.textContent = t('queued');
            adlSegEl.textContent = '';
            adlDurEl.textContent = t('waitingInQueue');
            adlBar.style.width = '0%';
          } else if (dl.status === 'merging') {
            adlPercentEl.textContent = t('saving');
            adlSegEl.textContent = '100%';
            adlDurEl.textContent = t('mergingVideo');
            adlBar.style.width = '100%';
          } else if (dl.status === 'completed') {
            adlPercentEl.textContent = t('downloaded');
            adlSegEl.textContent = '✅';
            adlDurEl.textContent = dl.totalDurationFormatted || t('savedToComputer');
            adlBar.style.width = '100%';
          } else if (dl.status === 'error') {
            adlPercentEl.textContent = t('errorOccurred');
            adlSegEl.textContent = '❌';
            adlDurEl.textContent = dl.error || '';
          }
        });

        // Remove cards for downloads that are no longer active
        const activeIds = new Set(showList.map(dl => `adl-${CSS.escape(dl.id)}`));
        activeList.querySelectorAll('.active-dl-card').forEach(card => {
          if (!activeIds.has(card.id)) {
            card.remove();
          }
        });
        // Tells the adaptive poller how fast to come back.
        return activeDls.length > 0;
      }
      return false;
    } catch (e) {
      return false;
    }
  }

  function updateCardDownloadState(card, dlState) {
    const progressBox = card.querySelector('.progress-box');
    const progressBarFill = card.querySelector('.progress-bar-fill');
    const progressHeader = card.querySelector('.progress-header');
    const progressInfo = card.querySelector('.progress-info');
    const downloadBtn = card.querySelector('.btn-download');

    if (!progressBox) return;

    function ensureCardControls(dl) {
      let ctr = progressBox.querySelector('.progress-controls');
      if (!ctr) {
        ctr = document.createElement('div');
        ctr.className = 'progress-controls';
        progressBox.appendChild(ctr);
      }
      const statusKey = dl.status || 'idle';
      if (ctr.dataset.dlStatus === statusKey && ctr.childElementCount > 0) return;
      ctr.dataset.dlStatus = statusKey;
      const showPause = dl.status === 'downloading' || dl.status === 'paused' || dl.status === 'merging';
      clearChildren(ctr);
      if (showPause) {
        if (dl.status === 'paused') {
          const b = document.createElement('button');
          b.className = 'btn-progress btn-resume';
          b.textContent = t('resume');
          ctr.appendChild(b);
        } else if (dl.status === 'downloading') {
          const b = document.createElement('button');
          b.className = 'btn-progress btn-pause';
          b.textContent = t('pause');
          ctr.appendChild(b);
        } else if (dl.status === 'merging') {
          const s = document.createElement('span');
          s.style.cssText = 'font-size:0.7rem;color:#93c5fd;';
          s.textContent = t('saving');
          ctr.appendChild(s);
        }
      }
      const spacer = document.createElement('span');
      spacer.className = 'spacer';
      ctr.appendChild(spacer);
      if (showPause || dl.status === 'downloading' || dl.status === 'paused' || dl.status === 'merging') {
        const x = document.createElement('button');
        x.className = 'btn-progress btn-stop';
        x.title = t('cancel');
        x.textContent = '✕';
        ctr.appendChild(x);
      }
    }

    if (dlState.id) card.dataset.dlId = dlState.id;

    // Progress lives only in "Active Downloads" while running — hide per-card bar
    if (dlState.status === 'downloading' || dlState.status === 'paused' || dlState.status === 'merging') {
      progressBox.classList.add('hidden');
      downloadBtn.disabled = true;
      if (dlState.status === 'downloading') downloadBtn.textContent = t('downloading');
      else if (dlState.status === 'paused') downloadBtn.textContent = t('paused');
      else downloadBtn.textContent = t('saving');
      return;
    }

    if (dlState.status === 'completed') {
      progressBox.classList.remove('hidden');
      downloadBtn.disabled = false;
      downloadBtn.textContent = t('downloaded');
      progressBarFill.style.width = `100%`;
      clearChildren(progressHeader);
      progressHeader.appendChild(el('span', { text: t('downloaded') }));
      progressHeader.appendChild(el('span', { text: '100%' }));
      progressInfo.textContent = t('savedToComputer');
      // allow closing completed entry
      ensureCardControls({ ...dlState, status: 'completed' });
    } else if (dlState.status === 'error') {
      progressBox.classList.remove('hidden');
      downloadBtn.disabled = false;
      downloadBtn.textContent = t('tryAgain');
      clearChildren(progressHeader);
      const errSpan = el('span', { text: t('errorOccurred') });
      errSpan.style.color = '#ef4444';
      progressHeader.appendChild(errSpan);
      progressInfo.textContent = dlState.error || t('errorOccurred');
      ensureCardControls(dlState);
    } else if (dlState.status === 'queued') {
      // Batch items wait in the background queue. Without this branch the card looked
      // idle, and a second click started a duplicate job for the same URL.
      progressBox.classList.add('hidden');
      downloadBtn.disabled = true;
      downloadBtn.textContent = t('queued');
    } else {
      // Unknown/cancelled state: never leave the button stuck on "Downloading…".
      progressBox.classList.add('hidden');
      downloadBtn.disabled = false;
      downloadBtn.textContent = t('download');
    }
  }

  function renderList() {
    clearChildren(mediaListContainer);
    stopCurrentPreview();

    let filtered = allMedia.filter(item => {
      const STREAM_SET = new Set(['M3U8','M3U','MPD','TS','M2TS','M4S','FMP4']);
      if (currentFilter === 'video' && STREAM_SET.has(item.format)) return false;
      if (currentFilter === 'stream' && !STREAM_SET.has(item.format)) return false;

      if (currentSearch) {
        // DOM items are stored without a filename, so a raw .toLowerCase() threw on the
        // first keystroke and aborted the whole render.
        const matchTitle = String(item.filename || '').toLowerCase().includes(currentSearch);
        const matchUrl = String(item.url || '').toLowerCase().includes(currentSearch);
        return matchTitle || matchUrl;
      }
      return true;
    });

    countAll.textContent = allMedia.length;

    if (filtered.length === 0) {
      showEmptyState();
      return;
    }

    // Störst fil först – fallande sort på faktisk storlek
    filtered.sort((a, b) => {
      const sizeA = (typeof a.rawSize === 'number' && a.rawSize > 0) ? a.rawSize : parseSizeToBytes(a.size);
      const sizeB = (typeof b.rawSize === 'number' && b.rawSize > 0) ? b.rawSize : parseSizeToBytes(b.size);
      // HLS/streams utan bytes hamnar efter direkta filer, men sortera dem på duration om det finns
      if (sizeA !== sizeB) return sizeB - sizeA;
      const durA = parseDurationToSec(a.duration);
      const durB = parseDurationToSec(b.duration);
      if (durA !== durB) return durB - durA;
      return (b.discoveredAt || 0) - (a.discoveredAt || 0);
    });

    emptyState.classList.add('hidden');
    lastFilteredItems = filtered;

    filtered.forEach((item) => {
      const card = document.createElement('div');
      const isSelected = selectedMediaMap.has(item.url);
      card.className = 'media-card' + (selectMode ? ' selectable' : '') + (isSelected ? ' selected' : '');
      card.dataset.url = item.url;

      const safeDownloadName = getSafeVideoFilename(item.filename, item.url, item.format, item.contentType);
      const urlLower = item.url.toLowerCase();
      const isDash = item.format === 'MPD' || urlLower.includes('.mpd');
      const isHls = !isDash && (item.format === 'M3U8' || item.format === 'M3U' || urlLower.includes('.m3u8') || urlLower.includes('.m3u'));
      const isStream = isHls || isDash || ['TS','M4S','FMP4','M2TS'].includes(item.format);
      const displayFormat = isDash ? 'MPD' : (isHls ? 'M3U8' : (item.format || 'MP4'));
      const badgeClass = isHls ? 'badge-m3u8' : isStream ? 'badge-m3u8' : getBadgeClass(item.format);

      const sizeStr = getDisplaySize(item);
      let bottomInfo = '';
      if (sizeStr && item.duration) bottomInfo = `📦 ${sizeStr} • ⏱️ ${item.duration}`;
      else if (sizeStr) bottomInfo = `📦 ${sizeStr}`;
      else if (item.duration) bottomInfo = `⏱️ ${item.duration}`;
      else if (isHls) bottomInfo = t('fullStream');
      else bottomInfo = t('readyToDownload');
      const progressInfoText = sizeStr
        ? `${t('size')}: ${sizeStr} • ${t('duration')}: ${item.duration || t('unknownDuration')}`
        : `${t('duration')}: ${item.duration || t('unknownDuration')}`;

      const metaRow = el('div', { className: 'media-meta-row' });
      if (item.duration) metaRow.appendChild(el('span', { className: 'media-duration-tag', text: `⏱️ ${item.duration}` }));
      if (sizeStr) metaRow.appendChild(el('span', { className: 'media-size-tag', text: `📦 ${sizeStr}` }));
      metaRow.appendChild(el('span', { className: 'media-url', title: item.url, text: item.url }));

      const progressHeader = el('div', { className: 'progress-header' }, [
        el('span', { text: t('downloading') }),
        el('span', { text: '0%' })
      ]);

      const topChildren = [];
      if (selectMode) {
        const chk = el('input', {
          type: 'checkbox',
          className: 'card-select-check',
          checked: isSelected
        });
        chk.addEventListener('click', (e) => e.stopPropagation());
        chk.addEventListener('change', () => {
          if (chk.checked) {
            if (selectedMediaMap.size >= getMaxBatchSelect() && !selectedMediaMap.has(item.url)) {
              chk.checked = false;
              return;
            }
            selectedMediaMap.set(item.url, item);
            card.classList.add('selected');
          } else {
            selectedMediaMap.delete(item.url);
            card.classList.remove('selected');
          }
          updateBatchUI();
        });
        topChildren.push(chk);
        card.addEventListener('click', (e) => {
          if (!selectMode) return;
          if (e.target && e.target.closest('button, input, video, a')) return;
          chk.checked = !chk.checked;
          chk.dispatchEvent(new Event('change'));
        });
      }
      topChildren.push(
        el('div', { className: 'title-container' }, [
          el('span', { className: 'media-title', title: safeDownloadName, text: safeDownloadName }),
          metaRow
        ]),
        el('span', { className: `badge ${badgeClass}`, text: displayFormat })
      );
      card.appendChild(el('div', { className: 'card-top' }, topChildren));
      card.appendChild(el('div', { className: 'preview-container hidden' }));
      card.appendChild(
        el('div', { className: 'progress-box hidden' }, [
          progressHeader,
          el('div', { className: 'progress-bar-bg' }, [el('div', { className: 'progress-bar-fill' })]),
          el('div', { className: 'progress-info', text: progressInfoText })
        ])
      );
      card.appendChild(
        el('div', { className: 'card-bottom' }, [
          el('span', { className: 'media-size', title: bottomInfo, text: bottomInfo }),
          el('div', { className: 'card-actions' }, [
            el('button', { className: 'btn-action btn-play', title: 'Preview', text: t('play') }),
            el('button', { className: 'btn-action btn-copy', title: 'Copy URL', text: t('copy'), dataset: { url: item.url } }),
            el('button', { className: 'btn-action btn-download', title: 'Download', text: t('download') })
          ])
        ])
      );

      const playBtn = card.querySelector('.btn-play');
      const previewContainer = card.querySelector('.preview-container');

      playBtn.addEventListener('click', () => {
        const isCurrentlyThisCard = (currentlyPlayingCard === card);
        stopCurrentPreview();

        if (isCurrentlyThisCard) return;

        previewContainer.classList.remove('hidden');
        clearChildren(previewContainer);
        const sourceEl = el('source');
        sourceEl.src = item.url;
        const videoEl = el('video', {
          className: 'preview-video',
          controls: true,
          autoplay: true,
          playsInline: true,
          preload: 'auto',
          tabIndex: 0
        }, [sourceEl, document.createTextNode(t('formatNotSupportedPreview'))]);
        const osdEl = el('div', { className: 'preview-osd hidden' });
        const wrapper = el('div', { className: 'preview-wrapper' });
        wrapper.style.position = 'relative';
        wrapper.style.width = '100%';
        wrapper.appendChild(videoEl);
        wrapper.appendChild(osdEl);
        previewContainer.appendChild(wrapper);

        let seekState = { delta: 0, timer: null, baseTime: 0 };

        function showPreviewOsd(icon, text, subtext) {
          if (!osdEl) return;
          clearChildren(osdEl);
          osdEl.appendChild(el('span', { text: `${icon} ${text}` }));
          if (subtext) osdEl.appendChild(el('small', { text: subtext }));
          osdEl.classList.remove('hidden');
          osdEl.style.opacity = '1';
          if (osdEl._timer) clearTimeout(osdEl._timer);
          osdEl._timer = setTimeout(() => {
            osdEl.style.opacity = '0';
            setTimeout(() => osdEl.classList.add('hidden'), 200);
          }, 700);
        }

        function smoothSeekPreview(deltaSec) {
          if (!videoEl || !isFinite(videoEl.duration)) {
            try { videoEl.currentTime += deltaSec; } catch(e) {}
            return;
          }

          if (seekState.timer) {
            clearTimeout(seekState.timer);
            seekState.delta += deltaSec;
          } else {
            seekState.delta = deltaSec;
            seekState.baseTime = videoEl.currentTime;
          }

          const target = Math.max(0, Math.min(videoEl.duration, seekState.baseTime + seekState.delta));
          const isFwd = seekState.delta > 0;
          showPreviewOsd(isFwd ? '⏩' : '⏪', `${isFwd ? '+' : ''}${Math.round(seekState.delta)}s`, `${Math.floor(target/60)}:${Math.floor(target%60).toString().padStart(2,'0')}`);

          seekState.timer = setTimeout(() => {
            seekState.timer = null;
            const finalTime = Math.max(0, Math.min(videoEl.duration, seekState.baseTime + seekState.delta));
            seekState.delta = 0;
            if (typeof videoEl.fastSeek === 'function') {
              try { videoEl.fastSeek(finalTime); return; } catch(e) {}
            }
            try { videoEl.currentTime = finalTime; } catch(e) {}
          }, 75);
        }

        videoEl.addEventListener('keydown', (e) => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault();
            e.stopPropagation();
            const step = e.shiftKey ? 10 : (e.ctrlKey ? 30 : 5);
            smoothSeekPreview(e.key === 'ArrowLeft' ? -step : step);
          } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const newVol = e.key === 'ArrowUp' ? Math.min(1, videoEl.volume + 0.05) : Math.max(0, videoEl.volume - 0.05);
            videoEl.volume = newVol;
            showPreviewOsd(newVol > 0 ? '🔊' : '🔇', `${Math.round(newVol * 100)}%`);
          } else if (e.key === ' ') {
            e.preventDefault();
            if (videoEl.paused) videoEl.play(); else videoEl.pause();
          }
        });

        videoEl.onerror = () => {
          clearChildren(previewContainer);
          previewContainer.appendChild(el('div', { className: 'preview-error', text: t('formatNotSupportedPreview') }));
        };

        playBtn.textContent = t('stop');
        playBtn.classList.add('playing');
        currentlyPlayingCard = card;
        setTimeout(() => videoEl.focus(), 100);
      });

      const copyBtn = card.querySelector('.btn-copy');
      copyBtn.addEventListener('click', async () => {
        const flashCopied = () => {
          copyBtn.textContent = t('copied');
          copyBtn.classList.add('copied');
          setTimeout(() => {
            copyBtn.textContent = t('copy');
            copyBtn.classList.remove('copied');
          }, 1400);
        };
        try {
          await navigator.clipboard.writeText(item.url);
          flashCopied();
        } catch (e) {
          // The clipboard API is unavailable in an unfocused panel: fall back to the
          // old selection trick so the button still does what it says.
          const ta = document.createElement('textarea');
          ta.value = item.url;
          ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
          document.body.appendChild(ta);
          ta.select();
          let ok = false;
          try { ok = document.execCommand('copy'); } catch (err) {}
          ta.remove();
          if (ok) flashCopied();
          else showToast(t('copyFailed'));
        }
      });


      const downloadBtn = card.querySelector('.btn-download');

      // Core download function — threads controls parallel chunk count:
      //   threads=1 → Normal/Free (single stream)
      //   threads=4 → Fast (Free + sponsor click)
      //   threads=8 → Pro (max speed, no modal)
      async function startActualDownload(threads) {
        const numThreads = threads || 1;
        const urlLowerDl = item.url.toLowerCase();
        const isDashOnly = item.format === 'MPD' || urlLowerDl.includes('.mpd');

        const downloadId = makeDownloadId();
        const progressBox = card.querySelector('.progress-box');
        if (progressBox) progressBox.classList.add('hidden');
        downloadBtn.disabled = true;
        downloadBtn.textContent = t('downloading');

        const resetDownloadBtn = () => {
          downloadBtn.disabled = false;
          downloadBtn.textContent = t('download');
        };

        const pageReferer = item.initiator || activeTabUrl || null;
        const common = {
          downloadId,
          url: item.url,
          filename: safeDownloadName,
          pageUrl: activeTabUrl || null,
          pageReferer,
          tabId: activeTabId,
          threads: numThreads
        };

        let startMessage;
        if (isDashOnly) {
          startMessage = { type: 'START_DASH_DOWNLOAD', ...common };
        } else if (isHls) {
          startMessage = { type: 'START_HLS_DOWNLOAD', ...common };
        } else if (item.url.startsWith('blob:')) {
          startMessage = {
            type: 'START_BLOB_DOWNLOAD',
            downloadId: downloadId,
            tabId: activeTabId,
            url: item.url,
            filename: safeDownloadName
          };
        } else {
          // Use chunked downloader for all direct video files (MP4, WEBM, etc.)
          startMessage = { type: 'START_CHUNKED_DOWNLOAD', ...common };
        }

        // Ask where to save BEFORE fetching stream segments using the browser's native
        // Save As dialog (no extra window). Runs synchronously from the click handler so
        // Chrome's user-activation check succeeds immediately in the Side Panel.
        if (!fixedSaveFolderActive && (isDashOnly || isHls)) {
          const picked = await pickSaveFileForDownload(safeDownloadName);
          if (picked.status === 'cancelled') {
            resetDownloadBtn();
            return;
          }
          if (picked.status === 'picked' && picked.handle) {
            liveSaveTargets.set(downloadId, { handle: picked.handle, kind: 'file' });
            await fvdSavePendingSaveTarget(downloadId, picked.handle, 'file').catch(() => false);
            if (picked.handle.name) {
              startMessage.filename = picked.handle.name;
            }
          }
        }

        try {
          const res = await chrome.runtime.sendMessage(startMessage);
          if (!res || res.status === 'blocked') { resetDownloadBtn(); return; }
          if (res.status === 'terms_required') {
            // Background refused the start (terms-gate.js). Show the gate again
            // and let the user accept; the download can be retried afterwards.
            resetDownloadBtn();
            await requireTermsAcceptance();
            return;
          }
          if (res.status === 'rate_limited') {
            resetDownloadBtn();
            showRateLimitModal(res.minutesRemaining);
            updateRateLimitStatus();
            return;
          }
          if (res.status === 'concurrent_limit' || res.ok === false) {
            resetDownloadBtn();
            // A start can fail after the terms/quota checks (for example an HLS playlist
            // that cannot be loaded). Without this the click just did nothing.
            if (res.ok === false && res.error) showToast(res.error);
            else if (res.ok === false && res.status === 'error') showToast(t('errorOccurred'));
            return;
          }
        } catch (e) {
          resetDownloadBtn();
          return;
        }

        schedulePoll(0);
      }

      downloadBtn.addEventListener('click', async () => {
        // Pro users: skip modal, max speed (8 threads)
        if (isProActive) {
          await startActualDownload(8);
          return;
        }

        // Free users: show the sponsor choice modal. It must always be escapable —
        // the old version had no Cancel, no backdrop close and no Escape, so the only
        // way out of it opened a third-party tab.
        const modal = document.getElementById('sponsor-dl-modal');
        const btnFast = document.getElementById('btn-sponsor-fast');
        const btnNormal = document.getElementById('btn-sponsor-normal');
        const btnCancel = document.getElementById('btn-sponsor-cancel');
        if (!modal || !btnFast || !btnNormal) { await startActualDownload(1); return; }

        const previousFocus = document.activeElement;

        const onFast = async () => {
          closeModal();
          // Open the sponsor link in a background tab (the user keeps focus).
          try { chrome.tabs.create({ url: SPONSOR_URL, active: false }); } catch (e) {}
          await startActualDownload(4); // 4 parallel chunks = Fast
        };
        const onNormal = async () => {
          closeModal();
          await startActualDownload(1); // 1 thread = Normal
        };
        const onCancel = () => closeModal();
        const onBackdrop = (e) => { if (e.target === modal) closeModal(); };
        const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); closeModal(); } };

        function closeModal() {
          modal.classList.add('hidden');
          btnFast.removeEventListener('click', onFast);
          btnNormal.removeEventListener('click', onNormal);
          if (btnCancel) btnCancel.removeEventListener('click', onCancel);
          modal.removeEventListener('click', onBackdrop);
          document.removeEventListener('keydown', onKey);
          if (previousFocus && typeof previousFocus.focus === 'function') {
            try { previousFocus.focus(); } catch (e) {}
          }
        }

        btnFast.addEventListener('click', onFast);
        btnNormal.addEventListener('click', onNormal);
        if (btnCancel) btnCancel.addEventListener('click', onCancel);
        modal.addEventListener('click', onBackdrop);
        document.addEventListener('keydown', onKey);

        modal.classList.remove('hidden');
        setTimeout(() => { try { btnNormal.focus(); } catch (e) {} }, 30);
      });

      mediaListContainer.appendChild(card);
    });
  }

  // Render download history in settings
  async function renderHistory() {
    const data = await chrome.storage.local.get(['downloadHistory', 'autoDelete24h']);
    let history = data.downloadHistory || [];
    const autoDelete = data.autoDelete24h !== false;

    if (autoDelete) {
      const oneDayAgo = Date.now() - (24 * 60 * 60 * 1000);
      history = history.filter(h => h.timestamp > oneDayAgo);
    }

    // Apply the Free tier history limit. featureLimits can be {} when the license check
    // failed, so fall back to the shipped default instead of silently unlimited history.
    const rawHistoryLimit = Number(featureLimits.historyLimit);
    const historyLimit = isProActive
      ? Infinity
      : (Number.isFinite(rawHistoryLimit) && rawHistoryLimit > 0 ? rawHistoryLimit : 10);
    if (historyLimit !== Infinity) {
      history = history.slice(0, historyLimit);
    }

    clearChildren(historyListContainer);

    if (history.length === 0) {
      historyListContainer.appendChild(el('div', {
        text: t('noHistory')
      }, null));
      const empty = historyListContainer.firstChild;
      empty.style.textAlign = 'center';
      empty.style.padding = '15px';
      empty.style.color = '#64748b';
      empty.style.fontSize = '0.75rem';
      return;
    }

    history.forEach(h => {
      const dateStr = new Date(h.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' ' + new Date(h.timestamp).toLocaleDateString();
      const div = document.createElement('div');
      div.className = 'history-item';
      const metaLeft = h.duration && h.duration !== 'N/A' ? `${h.size || ''} • ⏱️ ${h.duration}` : (h.size || '');
      div.appendChild(el('div', { className: 'history-title', title: h.filename || '', text: h.filename || '' }));
      div.appendChild(el('div', { className: 'history-meta' }, [
        el('span', { text: metaLeft }),
        el('span', { text: dateStr })
      ]));
      historyListContainer.appendChild(div);
    });

    // Show Pro upgrade prompt if history is limited
    if (!isProActive && history.length >= historyLimit) {
      const upgradePrompt = document.createElement('div');
      upgradePrompt.className = 'history-upgrade-prompt';
      const p = el('p', { text: `⚡ ${t('upgradeUnlockFeature')}` });
      p.style.fontSize = '0.72rem';
      p.style.color = '#94a3b8';
      p.style.textAlign = 'center';
      p.style.margin = '8px 0';
      upgradePrompt.appendChild(p);
      historyListContainer.appendChild(upgradePrompt);
    }
  }

  function showEmptyState(customMessage) {
    clearChildren(mediaListContainer);
    // Drop the stale list so "Select all" cannot act on cards that are gone, but keep
    // the selection itself: a search with no hits (or a transient scan error) must not
    // silently discard videos the user already ticked. Only Clear clears the selection.
    lastFilteredItems = [];
    updateBatchUI();
    emptyState.classList.remove('hidden');
    loadingState.classList.add('hidden');
    if (customMessage) {
      emptyState.querySelector('h3').textContent = customMessage;
      emptyState.querySelector('p').textContent = t('noVideosDesc');
    } else {
      emptyState.querySelector('h3').textContent = t('noVideosTitle');
      emptyState.querySelector('p').textContent = t('noVideosDesc');
    }
  }

  // Event Listeners
  searchInput.addEventListener('input', (e) => {
    currentSearch = e.target.value.toLowerCase().trim();
    renderList();
  });

  tabButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      tabButtons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentFilter = btn.dataset.filter;
      renderList();
    });
  });

  btnRefresh.addEventListener('click', async () => {
    if (viewMain.classList.contains('hidden')) {
      openMainView();
    }
    await fetchMediaForTab({ refresh: true });
  });

  btnClear.addEventListener('click', async () => {
    await chrome.runtime.sendMessage({
      type: 'CLEAR_MEDIA',
      tabId: activeTabId
    });
    allMedia = [];
    lastFilteredItems = [];
    selectedMediaMap.clear();
    selectMode = false;
    renderList();
    updateBatchUI();
    if (activeTabId) {
      chrome.runtime.sendMessage({
        type: 'SET_TAB_BADGE_COUNT',
        tabId: activeTabId,
        count: 0
      }).catch(() => {});
    }
  });

  // Settings view toggle. The gear lives in the always-visible header, so
  // clicking it again is the shortest way back to the video list.
  btnSettingsToggle.addEventListener('click', () => {
    if (viewSettings.classList.contains('hidden')) {
      openSettingsView();
    } else {
      openMainView();
    }
  });

  btnBackMain.addEventListener('click', () => {
    openMainView();
  });

  const btnCopyEmail = document.getElementById('btn-copy-email');
  const CREDITS_EMAIL = 'bynrnworld@gmail.com';
  if (btnCopyEmail) {
    btnCopyEmail.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(CREDITS_EMAIL);
        btnCopyEmail.classList.add('copied');
        btnCopyEmail.title = t('emailCopied');
        setTimeout(() => {
          btnCopyEmail.classList.remove('copied');
          btnCopyEmail.title = t('copyEmail');
          btnCopyEmail.setAttribute('aria-label', t('copyEmail'));
        }, 1600);
      } catch (e) {
        const ta = document.createElement('textarea');
        ta.value = CREDITS_EMAIL;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand('copy');
          btnCopyEmail.classList.add('copied');
        } catch (err) {}
        document.body.removeChild(ta);
      }
    });
  }

  // Language switch
  selectLanguage.addEventListener('change', async (e) => {
    currentLang = e.target.value;
    await chrome.storage.local.set({ appLanguage: currentLang });
    applyLanguage();
  });

  // Auto-delete toggle
  chkAutoDelete.addEventListener('change', async (e) => {
    await chrome.storage.local.set({ autoDelete24h: e.target.checked });
    if (e.target.checked) {
      try {
        await chrome.runtime.sendMessage({ type: 'PURGE_HISTORY' });
      } catch (err) {}
    }
    renderHistory();
  });

  chkAskEachTime.addEventListener('change', async (e) => {
    const askEachTime = e.target.checked;
    if (askEachTime) {
      await chrome.storage.local.set({
        askSaveEachTime: true,
        useDefaultDownloadFolder: false,
        useCustomDirectory: false,
        customDirectoryName: ''
      });
      updateSelectedFolderLabel('');
    } else {
      await chrome.storage.local.set({ askSaveEachTime: false });
    }
    // Turning the question on clears the fixed folder (the writes above unset it), so the
    // destination step is the only save path left.
    if (askEachTime) fixedSaveFolderActive = false;
    updateFolderOptionsVisibility();
  });

  if (btnPickFolder) {
    btnPickFolder.addEventListener('click', () => pickFixedDownloadFolder());
  }

  // The popup usually closes while that window is open, so the choice is reflected here
  // through storage changes as well.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (!changes.useCustomDirectory && !changes.customDirectoryName && !changes.useDefaultDownloadFolder) return;
    chrome.storage.local.get(['useDefaultDownloadFolder', 'useCustomDirectory', 'customDirectoryName', 'askSaveEachTime'])
      .then((data) => {
        const fixed = data.useDefaultDownloadFolder === true && data.useCustomDirectory === true;
        fixedSaveFolderActive = fixed;
        if (chkAskEachTime) chkAskEachTime.checked = data.askSaveEachTime === true && !fixed;
        updateFolderOptionsVisibility();
        updateSelectedFolderLabel(fixed ? (data.customDirectoryName || '') : '');
      })
      .catch(() => {});
  });

  // Clear history
  btnClearHistory.addEventListener('click', async () => {
    await chrome.storage.local.set({ downloadHistory: [] });
    renderHistory();
  });

  // ── Adaptive polling ───────────────────────────────────────────────────────
  // The panel used to message the service worker 8 times a second for as long as it was
  // open, keeping the MV3 worker alive for nothing. Poll fast only while a job is active,
  // slowly when idle, and pause while the panel is hidden.
  let pollTimer = null;
  let pollInFlight = false;

  function schedulePoll(delay) {
    if (pollTimer) return;
    const wait = typeof delay === 'number' ? delay : 0;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (pollInFlight) { schedulePoll(400); return; }
      if (document.hidden) { schedulePoll(2000); return; }
      pollInFlight = true;
      let hasActive = false;
      try {
        hasActive = (await checkOngoingDownloads()) === true;
      } catch (e) {
        hasActive = false;
      } finally {
        pollInFlight = false;
      }
      schedulePoll(hasActive ? 200 : 1500);
    }, wait);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) schedulePoll(0);
  });

  window.addEventListener('pagehide', () => {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    if (rateLimitStatusInterval) clearInterval(rateLimitStatusInterval);
    if (upsellTickInterval) clearInterval(upsellTickInterval);
    stopCurrentPreview();
  });

  // ── Modal ergonomics ───────────────────────────────────────────────────────
  // Escape closes any open overlay, so no modal can trap a keyboard user.
  function visibleModal() {
    return ['confirm-stop-modal', 'rate-limit-modal', 'review-prompt-modal', 'sponsor-dl-modal']
      .map((id) => document.getElementById(id))
      .find((el) => el && !el.classList.contains('hidden')) || null;
  }

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const modal = visibleModal();
    // The sponsor modal installs its own Escape handler while it is open.
    if (!modal || modal.id === 'sponsor-dl-modal') return;
    e.preventDefault();
    if (modal.id === 'confirm-stop-modal') closeConfirmModal();
    else if (modal.id === 'rate-limit-modal') closeRateLimitModal();
    else if (modal.id === 'review-prompt-modal') closeReviewPromptModal();
  });

  schedulePoll(0);

  if (canLoadMedia) {
    loadMedia();
  } else {
    loadingState.classList.add('hidden');
  }

  // === Batch Multi-Select & On-Page Video Picker ===
  function updateBatchUI() {
    const count = selectedMediaMap.size;
    if (btnToggleSelect) {
      btnToggleSelect.textContent = selectMode ? t('batchSelectDone') : t('batchSelectBtn');
      btnToggleSelect.classList.toggle('active', selectMode);
    }
    if (btnPickOnPage) {
      btnPickOnPage.textContent = pagePickerActive ? t('batchPickOnPageStop') : t('batchPickOnPageBtn');
      btnPickOnPage.classList.toggle('active', pagePickerActive);
    }
    if (batchActionBar) {
      batchActionBar.classList.toggle('hidden', !selectMode && count === 0 && !pagePickerActive);
    }
    const maxBatch = getMaxBatchSelect();
    if (txtBatchCount) {
      txtBatchCount.textContent = t('batchSelectedCount').replace('{n}', `${count}/${maxBatch}`);
    }
    if (btnBatchSelectAll) {
      const targetItems = lastFilteredItems.slice(0, maxBatch);
      const allSelected = targetItems.length > 0 && targetItems.every((it) => selectedMediaMap.has(it.url));
      btnBatchSelectAll.textContent = allSelected ? t('batchDeselectAll') : t('batchSelectAll');
    }
    if (btnBatchClear) {
      btnBatchClear.textContent = t('cancel');
    }
    if (btnBatchDownload) {
      btnBatchDownload.textContent = t('batchDownloadBtn').replace('{n}', String(count));
      btnBatchDownload.disabled = count === 0;
    }
  }

  async function stopPagePickerIfActive() {
    if (!pagePickerActive) return;
    pagePickerActive = false;
    if (activeTabId) {
      try {
        await chrome.tabs.sendMessage(activeTabId, { type: 'STOP_PAGE_PICKER' });
      } catch (e) {}
    }
    updateBatchUI();
  }

  async function togglePagePicker() {
    if (pagePickerActive) {
      await stopPagePickerIfActive();
      return;
    }
    if (!activeTabId) return;
    await ensureContentScript(activeTabId);
    try {
      const res = await chrome.tabs.sendMessage(activeTabId, {
        type: 'START_PAGE_PICKER',
        maxPick: getMaxBatchSelect(),
        labels: {
          hint: t('pickerBannerHint'),
          selected: t('batchSelectedCount'),
          done: t('pickerBannerDone')
        }
      });
      if (res && res.ok) {
        pagePickerActive = true;
        updateBatchUI();
      } else {
        pagePickerActive = false;
        updateBatchUI();
        showToast(res && res.error ? res.error : t('errorOccurred'));
      }
    } catch (e) {
      pagePickerActive = false;
      updateBatchUI();
      console.warn('[FVD] Could not start page picker:', e && e.message ? e.message : e);
      showToast(t('errorOccurred'));
    }
  }

  async function startBatchDownload() {
    const items = Array.from(selectedMediaMap.values());
    if (items.length === 0) return;

    // Ask for ONE destination folder before starting all downloads in the background.
    // Must run synchronously inside the click handler so user activation is preserved.
    let batchDirHandle = null;
    if (!fixedSaveFolderActive && typeof window.showDirectoryPicker === 'function') {
      try {
        batchDirHandle = await window.showDirectoryPicker({ id: 'fvd-video-folder', mode: 'readwrite' });
        if (batchDirHandle) {
          const granted = await fvdEnsureDirectoryPermission(batchDirHandle);
          if (!granted) return;
        }
      } catch (e) {
        if (e && e.name === 'AbortError') return; // User cancelled folder selection
        console.warn('[FVD] Batch folder picker failed:', e && e.message ? e.message : e);
      }
    } else if (fixedSaveFolderActive && typeof fvdGetDirectoryHandle === 'function') {
      try {
        const fixedHandle = await fvdGetDirectoryHandle();
        if (fixedHandle && await fvdEnsureDirectoryPermission(fixedHandle)) {
          batchDirHandle = fixedHandle;
        }
      } catch (e) {}
    }

    const numThreads = isProActive ? 8 : 1;
    const startMessages = [];
    const ts = Date.now().toString(36);

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!item || !item.url) continue;
      const safeName = getSafeVideoFilename(item.filename, item.url, item.format, item.contentType);
      const urlLower = item.url.toLowerCase();
      const isDashOnly = item.format === 'MPD' || urlLower.includes('.mpd');
      const isHls = !isDashOnly && (item.format === 'M3U8' || item.format === 'M3U' || urlLower.includes('.m3u8') || urlLower.includes('.m3u'));
      const downloadId = makeDownloadId(ts + '_' + idx);

      if (batchDirHandle) {
        liveSaveTargets.set(downloadId, { handle: batchDirHandle, kind: 'dir' });
        await fvdSavePendingSaveTarget(downloadId, batchDirHandle, 'dir').catch(() => false);
      }

      const common = {
        downloadId,
        url: item.url,
        filename: safeName,
        pageUrl: activeTabUrl || null,
        pageReferer: item.initiator || activeTabUrl || null,
        tabId: activeTabId,
        threads: numThreads
      };

      if (isDashOnly) {
        startMessages.push({ type: 'START_DASH_DOWNLOAD', ...common });
      } else if (isHls) {
        startMessages.push({ type: 'START_HLS_DOWNLOAD', ...common });
      } else if (item.url.startsWith('blob:')) {
        startMessages.push({
          type: 'START_BLOB_DOWNLOAD',
          downloadId,
          tabId: activeTabId,
          url: item.url,
          filename: safeName
        });
      } else {
        startMessages.push({
          type: 'START_CHUNKED_DOWNLOAD',
          ...common,
          needsBgResolve: !!item.needsBgResolve,
          preferOffscreenForFolder: !!(batchDirHandle || fixedSaveFolderActive)
        });
      }
    }

    if (startMessages.length === 0) return;

    try {
      const res = await chrome.runtime.sendMessage({
        type: 'START_BATCH_DOWNLOAD',
        items: startMessages
      });
      if (res && res.status === 'terms_required') {
        await requireTermsAcceptance();
        return;
      }
    } catch (e) {
      console.warn('[FVD] Batch download start failed:', e && e.message ? e.message : e);
      return;
    }

    await stopPagePickerIfActive();
    selectMode = false;
    selectedMediaMap.clear();
    renderList();
    updateBatchUI();

    schedulePoll(0);
  }

  if (btnToggleSelect) {
    btnToggleSelect.addEventListener('click', () => {
      selectMode = !selectMode;
      if (!selectMode && !pagePickerActive) {
        selectedMediaMap.clear();
      }
      renderList();
      updateBatchUI();
    });
  }

  if (btnPickOnPage) {
    btnPickOnPage.addEventListener('click', () => {
      togglePagePicker();
    });
  }

  if (btnBatchSelectAll) {
    btnBatchSelectAll.addEventListener('click', () => {
      const targetItems = lastFilteredItems.slice(0, getMaxBatchSelect());
      const allSelected = targetItems.length > 0 && targetItems.every((it) => selectedMediaMap.has(it.url));
      if (allSelected) {
        lastFilteredItems.forEach((it) => selectedMediaMap.delete(it.url));
      } else {
        selectMode = true;
        selectedMediaMap.clear();
        targetItems.forEach((it) => selectedMediaMap.set(it.url, it));
      }
      renderList();
      updateBatchUI();
    });
  }

  if (btnBatchClear) {
    btnBatchClear.addEventListener('click', async () => {
      await stopPagePickerIfActive();
      selectMode = false;
      selectedMediaMap.clear();
      renderList();
      updateBatchUI();
    });
  }

  if (btnBatchDownload) {
    btnBatchDownload.addEventListener('click', () => {
      startBatchDownload();
    });
  }

  // Side Panel stays open across tab switches and page navigations — refresh automatically.
  async function syncActiveTabAndReload() {
    try {
      const [currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!currentTab || !currentTab.id) return;
      if (currentTab.id === activeTabId && currentTab.url === activeTabUrl) return;
      await stopPagePickerIfActive();
      selectMode = false;
      selectedMediaMap.clear();
      updateBatchUI();
      activeTabId = currentTab.id;
      activeTabUrl = currentTab.url || null;
      if (isRestrictedTabUrl(currentTab.url)) {
        showEmptyState(t('internalPageBlocked'));
        return;
      }
      try {
        const blockCheck = await chrome.runtime.sendMessage({ type: 'IS_URL_BLOCKED', url: currentTab.url });
        if (blockCheck && blockCheck.blocked) {
          showEmptyState(t('blockedSite'));
          return;
        }
      } catch (e) {}
      loadMedia();
    } catch (e) {}
  }

  if (chrome.tabs && chrome.tabs.onActivated) {
    chrome.tabs.onActivated.addListener(() => { syncActiveTabAndReload(); });
  }
  if (chrome.tabs && chrome.tabs.onUpdated) {
    chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if (tabId === activeTabId && (changeInfo.url || changeInfo.status === 'complete')) {
        syncActiveTabAndReload();
      }
    });
  }
});


// Route "More tools from nRnWorld" links directly to Firefox AMO on Firefox (Chrome Web Store by default)
(function initNrnMoreToolsLinks() {
  if (!/Firefox/i.test(navigator.userAgent || '')) return;
  document.querySelectorAll('a[data-firefox-href]').forEach(function (a) {
    var ff = a.getAttribute('data-firefox-href');
    if (ff) a.setAttribute('href', ff);
  });
})();

