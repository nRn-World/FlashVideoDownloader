# Progress — Flash Video Downloader

- **Current version:** v3.7.2 (Chrome & Firefox ZIPs + `local-test` built and verified; 32/32 unit tests pass)
- **Chrome Side Panel:** Switched Chrome build to `chrome.sidePanel` (`manifest.json`, `background.js`, `popup.css`, `popup.js`) so native `showSaveFilePicker`/`showDirectoryPicker` dialogs open before downloading without extra windows; removed `save-location.html` / `save-location.js` / `#folder-choice-modal`.
- **Multi-video & Pick on page:** Added multi-select checkboxes + interactive on-page video picker shield (`content.js`), background batch queue (`background.js` `START_BATCH_DOWNLOAD` + `pumpBatchQueue`), and silent Side Panel folder writer (`SAVE_BLOB_TO_CHOSEN_FOLDER`).
- **Limits & What's New:** Free = up to 5 videos/batch, Pro = up to 50 videos/batch, max 2 concurrent downloads for both (`license.js`); tailored Free/Pro `What's New in v3.7.0` localized in all 6 languages (`i18n.js`).
- **Packages ready:** `Flash Video Downloader.zip` (Chrome v3.7.2, 35 files), `Flash Video Downloader Firefox.zip` (Firefox AMO v3.7.2 with `sidebar_action`, 37 files, 0 sidePanel warnings), `local-test/` (unpacked Chrome test).
- **Next steps:** Upload `v3.7.2` ZIPs to Chrome Web Store & Firefox AMO.
