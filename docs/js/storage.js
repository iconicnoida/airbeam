const IDENTITY_KEY = 'airbeam.identity.v1';
const HISTORY_KEY = 'airbeam.history.v1';
const INSTALL_DISMISSED_KEY = 'airbeam.installDismissed.v1';
const PEER_ID_KEY = 'airbeam.peerId.tab';
const MAX_HISTORY = 50;

export function getOrCreateTabPeerId() {
  try {
    let id = sessionStorage.getItem(PEER_ID_KEY);
    if (!id) {
      id = `p_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      sessionStorage.setItem(PEER_ID_KEY, id);
    }
    return id;
  } catch {
    return `p_${Math.random().toString(36).slice(2, 14)}`;
  }
}

export function loadSavedIdentity() {
  try {
    const raw = localStorage.getItem(IDENTITY_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      name: typeof parsed.name === 'string' ? parsed.name.slice(0, 28) : '',
      color: typeof parsed.color === 'string' ? parsed.color : '',
      deviceType: typeof parsed.deviceType === 'string' ? parsed.deviceType : '',
    };
  } catch {
    return null;
  }
}

export function saveIdentity(identity) {
  try {
    localStorage.setItem(IDENTITY_KEY, JSON.stringify({
      name: identity.name,
      color: identity.color,
      deviceType: identity.deviceType,
    }));
  } catch {}
}

export function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.slice(0, MAX_HISTORY) : [];
  } catch {
    return [];
  }
}

export function saveHistory(list) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(list.slice(0, MAX_HISTORY)));
  } catch {}
}

export function isInstallDismissed() {
  try {
    return localStorage.getItem(INSTALL_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

export function setInstallDismissed(val) {
  try {
    if (val) localStorage.setItem(INSTALL_DISMISSED_KEY, '1');
    else localStorage.removeItem(INSTALL_DISMISSED_KEY);
  } catch {}
}

/* Consume Web Share Target payload stored by sw.js in IndexedDB */
const SHARE_DB_NAME = 'airbeam-share-db';
const SHARE_STORE = 'pending';

export async function consumeSharedPayload() {
  if (!('indexedDB' in window)) return null;
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(SHARE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SHARE_STORE)) {
          db.createObjectStore(SHARE_STORE, { keyPath: 'id' });
        }
      };
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        try {
          const tx = db.transaction(SHARE_STORE, 'readwrite');
          const store = tx.objectStore(SHARE_STORE);
          const getReq = store.get('latest');
          getReq.onsuccess = () => {
            const val = getReq.result || null;
            if (val) store.delete('latest');
            resolve(val);
          };
          getReq.onerror = () => resolve(null);
          tx.oncomplete = () => db.close();
        } catch {
          db.close();
          resolve(null);
        }
      };
    } catch {
      resolve(null);
    }
  });
}
