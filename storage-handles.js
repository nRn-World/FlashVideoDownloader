// IndexedDB persistence for File System Access directory handles
const FVD_DB_NAME = 'FVDStorage';
const FVD_DB_VERSION = 1;
const FVD_DIR_KEY = 'downloadDir';

function fvdOpenDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(FVD_DB_NAME, FVD_DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('handles')) {
        db.createObjectStore('handles');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function fvdSaveDirectoryHandle(handle) {
  const db = await fvdOpenDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readwrite');
    tx.objectStore('handles').put(handle, FVD_DIR_KEY);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function fvdGetDirectoryHandle() {
  try {
    const db = await fvdOpenDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('handles', 'readonly');
      const req = tx.objectStore('handles').get(FVD_DIR_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    return null;
  }
}

async function fvdClearDirectoryHandle() {
  try {
    const db = await fvdOpenDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('handles', 'readwrite');
      tx.objectStore('handles').delete(FVD_DIR_KEY);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    return false;
  }
}

async function fvdEnsureDirectoryPermission(handle) {
  if (!handle) return false;
  try {
    let perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm === 'granted') return true;
    perm = await handle.requestPermission({ mode: 'readwrite' });
    return perm === 'granted';
  } catch (e) {
    return false;
  }
}

async function fvdWriteBlobToDirectory(blob, filename) {
  const handle = await fvdGetDirectoryHandle();
  if (!handle) return false;
  if (!(await fvdEnsureDirectoryPermission(handle))) return false;
  const safeName = (filename || 'video.mp4').replace(/[/\\?%*:|"<>]/g, '_');
  const fileHandle = await handle.getFileHandle(safeName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();
  return true;
}

// === Save destinations chosen in the download flow ===
// A stream only becomes a file once every segment has been fetched, so the destination has
// to be known before the download starts. Chrome does not let the popup open the system
// folder dialog, so the folders picked here are kept and offered as buttons next time, and
// the choice for a single download is stored under its id until the engine saves the file.
const FVD_PENDING_PREFIX = 'pending:';
const FVD_FOLDER_PREFIX = 'folder:';
const FVD_PENDING_TTL_MS = 4 * 60 * 60 * 1000;

function fvdPutEntry(key, value) {
  return fvdOpenDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readwrite');
    tx.objectStore('handles').put(value, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  }));
}

function fvdReadEntry(key) {
  return fvdOpenDb().then((db) => new Promise((resolve, reject) => {
    const req = db.transaction('handles', 'readonly').objectStore('handles').get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  }));
}

function fvdDeleteEntry(key) {
  return fvdOpenDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction('handles', 'readwrite');
    tx.objectStore('handles').delete(key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  }));
}

// kind: 'dir' writes the file into the folder, 'file' writes the one picked file.
async function fvdSavePendingSaveTarget(key, handle, kind) {
  if (!key || !handle) return false;
  try {
    const stored = await fvdPutEntry(FVD_PENDING_PREFIX + key, {
      handle,
      kind: kind === 'file' ? 'file' : 'dir',
      savedAt: Date.now()
    });
    // Destinations that were never consumed (the download was cancelled, or another save
    // path was used) must not linger: expired ones are dropped with this write.
    const db = await fvdOpenDb();
    await new Promise((resolve) => {
      const tx = db.transaction('handles', 'readwrite');
      const cursorReq = tx.objectStore('handles').openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const value = cursor.value;
        const expired = !value || !value.savedAt || Date.now() - value.savedAt > FVD_PENDING_TTL_MS;
        if (typeof cursor.key === 'string' && cursor.key.indexOf(FVD_PENDING_PREFIX) === 0 && expired) {
          try { cursor.delete(); } catch (e) {}
        }
        cursor.continue();
      };
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
    return stored;
  } catch (e) {
    return false;
  }
}

// Reads the destination once and removes it: a picked folder belongs to one download.
async function fvdTakePendingSaveTarget(key) {
  if (!key) return null;
  try {
    const entry = await fvdReadEntry(FVD_PENDING_PREFIX + key);
    await fvdDeleteEntry(FVD_PENDING_PREFIX + key).catch(() => false);
    if (!entry || !entry.handle) return null;
    if (!entry.savedAt || Date.now() - entry.savedAt > FVD_PENDING_TTL_MS) return null;
    return { handle: entry.handle, kind: entry.kind === 'file' ? 'file' : 'dir' };
  } catch (e) {
    return null;
  }
}

async function fvdSaveNamedFolder(id, handle) {
  if (!id || !handle) return false;
  try {
    return await fvdPutEntry(FVD_FOLDER_PREFIX + id, { handle, savedAt: Date.now() });
  } catch (e) {
    return false;
  }
}

async function fvdGetNamedFolder(id) {
  if (!id) return null;
  try {
    const entry = await fvdReadEntry(FVD_FOLDER_PREFIX + id);
    return entry && entry.handle ? entry.handle : null;
  } catch (e) {
    return null;
  }
}

async function fvdRemoveNamedFolder(id) {
  if (!id) return false;
  try {
    return await fvdDeleteEntry(FVD_FOLDER_PREFIX + id);
  } catch (e) {
    return false;
  }
}

// "video.mp4" -> "video (1).mp4" when that name is already taken in the folder, so an
// earlier download is never silently overwritten.
async function fvdUniqueFileName(dirHandle, filename) {
  const safe = (filename || 'video.mp4').replace(/[/\\?%*:|"<>]/g, '_');
  const dot = safe.lastIndexOf('.');
  const base = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : '';
  let candidate = safe;
  for (let i = 1; i < 200; i++) {
    try {
      await dirHandle.getFileHandle(candidate);
      candidate = `${base} (${i})${ext}`;
    } catch (e) {
      return candidate;
    }
  }
  return `${base} (${Date.now()})${ext}`;
}

// Serialize folder writes so concurrent batch downloads with identical filenames never
// pick the same candidate name before the first file handle is created.
let fvdFolderWriteChain = Promise.resolve();

function fvdWriteBlobToFolder(dirHandle, blob, filename) {
  if (!dirHandle || !blob) return Promise.resolve(false);
  const run = async () => {
    if (!(await fvdEnsureDirectoryPermission(dirHandle))) return false;
    const name = await fvdUniqueFileName(dirHandle, filename);
    const fileHandle = await dirHandle.getFileHandle(name, { create: true });
    const writable = await fileHandle.createWritable();
    await writable.write(blob);
    await writable.close();
    return true;
  };
  const next = fvdFolderWriteChain.then(run, run);
  fvdFolderWriteChain = next.catch(() => false);
  return next;
}

async function fvdWriteBlobToFileHandle(handle, blob) {
  if (!handle || !blob) return false;
  try {
    const perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') {
      const asked = await handle.requestPermission({ mode: 'readwrite' });
      if (asked !== 'granted') return false;
    }
  } catch (e) {
    return false;
  }
  const writable = await handle.createWritable();
  await writable.write(blob);
  await writable.close();
  return true;
}

async function fvdWriteBlobToSaveTarget(target, blob, filename) {
  if (!target || !target.handle) return false;
  if (target.kind === 'file') return fvdWriteBlobToFileHandle(target.handle, blob);
  return fvdWriteBlobToFolder(target.handle, blob, filename);
}
