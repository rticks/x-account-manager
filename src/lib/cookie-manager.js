import {
  X_DOMAINS,
  dedupeCookies,
  extractSessionMeta,
  isFirstPartyOrUnpartitioned,
  isXDomain,
  toRemoveDetails,
  toSetDetails,
} from './cookie-utils.js';

const X_HOME_URL = 'https://x.com/home';
const X_TAB_URL_PATTERNS = ['https://*.x.com/*', 'https://*.twitter.com/*'];
const X_MULTI_LIST_PATH = '/i/api/1.1/account/multi/list.json';
const X_WEB_BEARER_TOKEN =
  'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

/**
 * Resolves the Chrome cookie storeId for a given tabId.
 * @param {number | undefined} tabId
 * @returns {Promise<string>}
 */
export async function resolveStoreId(tabId) {
  const stores = await chrome.cookies.getAllCookieStores();
  if (typeof tabId === 'number') {
    const matched = stores.find((store) => Array.isArray(store.tabIds) && store.tabIds.includes(tabId));
    if (matched) return matched.id;
  }
  return stores[0]?.id || '0';
}

/**
 * Returns all cookies across x.com and twitter.com for the given storeId.
 * @param {string} storeId
 * @returns {Promise<Array<chrome.cookies.Cookie>>}
 */
export async function getAllXCookies(storeId) {
  const batches = [];

  for (const domain of X_DOMAINS) {
    batches.push(chrome.cookies.getAll({ domain, storeId }));
    // Also attempt partitioned cookie lookup where supported by Chromium.
    batches.push(
      chrome.cookies.getAll({ domain, storeId, partitionKey: {} }).catch(() => [])
    );
  }

  const results = await Promise.all(batches);
  return dedupeCookies(results.flat()).filter(
    (cookie) => isXDomain(cookie.domain) && isFirstPartyOrUnpartitioned(cookie)
  );
}

/**
 * Removes all X / Twitter cookies in the given cookie store (local only, no server logout).
 * @param {string} storeId
 * @param {Array<chrome.cookies.Cookie> | null} [existingCookies]
 * @returns {Promise<number>} Number of cookies removed
 */
export async function clearAllXCookies(storeId, existingCookies = null) {
  const cookies = Array.isArray(existingCookies)
    ? existingCookies
    : await getAllXCookies(storeId);
  let removed = 0;

  await Promise.all(
    cookies.map(async (cookie) => {
      const details = toRemoveDetails(cookie, storeId);
      try {
        const res = await chrome.cookies.remove(details);
        if (res) {
          removed += 1;
          return;
        }
      } catch {
        // Retry without partitionKey below if removal with partitionKey threw.
      }

      if (details.partitionKey) {
        try {
          const fallback = { ...details };
          delete fallback.partitionKey;
          const res = await chrome.cookies.remove(fallback);
          if (res) removed += 1;
        } catch {
          // Ignore individual unremovable cookies.
        }
      }
    })
  );

  return removed;
}

async function setPreparedCookies(prepared) {
  const deduped = new Map();
  for (const details of prepared) {
    const partitionStr = JSON.stringify(details.partitionKey || null);
    const key = `${details.domain || details.url}|${details.path || '/'}|${details.name}|${partitionStr}`;
    deduped.set(key, details);
  }

  let applied = 0;
  let failed = 0;

  await Promise.all(
    Array.from(deduped.values()).map(async (details) => {
      try {
        const result = await chrome.cookies.set(details);
        if (result) {
          applied += 1;
          return;
        }
      } catch {
        // Ignore individual set errors and count as failed below.
      }
      failed += 1;
    })
  );

  return { applied, failed };
}

/**
 * Validates target cookies first, snapshots previous session for rollback,
 * clears existing X cookies, and applies the saved account cookies.
 * @param {Array<object>} cookies
 * @param {string} storeId
 * @param {{ previousCookies?: Array<chrome.cookies.Cookie> | null }} [options]
 * @returns {Promise<{ applied: number, failed: number, verifiedCookies: Array<chrome.cookies.Cookie> }>}
 */
export async function applyAccountCookies(cookies, storeId, { previousCookies = null } = {}) {
  if (!Array.isArray(cookies) || cookies.length === 0) {
    throw new Error('保存されたCookieが空のため切り替えできません');
  }

  const nowSec = Date.now() / 1000;
  const prepared = [];
  for (const cookie of cookies) {
    if (!cookie || !isXDomain(cookie.domain) || !isFirstPartyOrUnpartitioned(cookie)) {
      continue;
    }
    const details = toSetDetails(cookie, storeId, nowSec);
    if (details) {
      prepared.push(details);
    }
  }

  const hasValidAuthToken = prepared.some(
    (d) => d.name === 'auth_token' && typeof d.value === 'string' && d.value.length > 0
  );
  if (!hasValidAuthToken) {
    throw new Error('保存されたCookieに有効な auth_token がないか期限切れのため切り替えを中断しました');
  }

  const prevSnapshot = Array.isArray(previousCookies)
    ? previousCookies
    : await getAllXCookies(storeId);
  await clearAllXCookies(storeId, prevSnapshot);

  const { applied, failed } = await setPreparedCookies(prepared);

  const verifiedCookies = await getAllXCookies(storeId);
  const meta = extractSessionMeta(verifiedCookies);
  if (!meta.hasAuthToken) {
    // Best-effort rollback so failed switch does not leave user signed out unnecessarily.
    if (prevSnapshot.length > 0) {
      await clearAllXCookies(storeId, verifiedCookies).catch(() => {});
      const rollbackDetails = prevSnapshot
        .map((c) => toSetDetails(c, storeId, Date.now() / 1000))
        .filter(Boolean);
      await setPreparedCookies(rollbackDetails).catch(() => {});
    }
    throw new Error('auth_token Cookieの適用に失敗しました。Cookieが期限切れか無効の可能性があります。');
  }

  return { applied, failed, verifiedCookies };
}

/**
 * Scrapes current logged-in profile metadata from an open x.com tab DOM.
 * @param {number} tabId
 * @returns {Promise<{ screenName: string, displayName: string, avatarUrl: string } | null>}
 */
export async function scrapeProfileFromTab(tabId) {
  if (typeof tabId !== 'number') return null;

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const switcher = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
        let screenName = '';
        let displayName = '';
        let avatarUrl = '';

        if (switcher) {
          const img = switcher.querySelector('img');
          if (img && typeof img.src === 'string' && img.src.startsWith('https://')) {
            avatarUrl = img.src;
          }

          const lines = (switcher.innerText || '')
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean);

          const handleIndex = lines.findIndex((line) => /^@[A-Za-z0-9_]{1,30}$/.test(line));
          if (handleIndex >= 0) {
            screenName = lines[handleIndex].slice(1);
            if (handleIndex > 0) {
              displayName = lines[handleIndex - 1];
            }
          }
        }

        if (!screenName) {
          const profileLink = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
          const href = profileLink?.getAttribute('href') || '';
          const trimmed = href.replace(/^\/+|\/+$/g, '');
          const reserved = new Set(['home', 'explore', 'notifications', 'messages', 'settings', 'i']);
          if (trimmed && !trimmed.includes('/') && !reserved.has(trimmed)) {
            screenName = trimmed;
          }
        }

        if (!screenName && !displayName && !avatarUrl) {
          return null;
        }

        return { screenName, displayName, avatarUrl };
      },
    });

    return results?.[0]?.result || null;
  } catch {
    return null;
  }
}

/**
 * Finds open X / Twitter tabs sharing the same cookie store.
 * @param {{ windowId?: number, storeId?: string }} [options]
 * @returns {Promise<Array<chrome.tabs.Tab>>}
 */
export async function findXTabs({ windowId, storeId } = {}) {
  const [tabs, stores] = await Promise.all([
    chrome.tabs.query({ url: X_TAB_URL_PATTERNS }),
    chrome.cookies.getAllCookieStores(),
  ]);

  let allowedTabIds = null;
  if (storeId) {
    const matchedStore = stores.find((s) => s.id === storeId);
    if (matchedStore && Array.isArray(matchedStore.tabIds)) {
      allowedTabIds = new Set(matchedStore.tabIds);
    }
  }

  return tabs.filter((tab) => {
    if (typeof tab.id !== 'number') return false;
    if (allowedTabIds) return allowedTabIds.has(tab.id);
    if (typeof windowId === 'number' && tab.windowId === windowId) return true;
    return !tab.incognito;
  });
}

function isAuthFlowUrl(rawUrl) {
  if (!rawUrl) return false;
  try {
    const { pathname } = new URL(rawUrl);
    return (
      pathname.startsWith('/i/flow/login') ||
      pathname.startsWith('/login') ||
      pathname.startsWith('/logout')
    );
  } catch {
    return false;
  }
}

/**
 * Reloads or opens X tabs after switching accounts or preparing a new login.
 * @param {{ windowId?: number, storeId: string, reloadAll?: boolean, loginUrl?: string | null }} options
 * @returns {Promise<void>}
 */
export async function refreshXTabsAfterSwitch({
  windowId,
  storeId,
  reloadAll = true,
  loginUrl = null,
}) {
  const xTabs = await findXTabs({ windowId, storeId });

  if (loginUrl) {
    if (xTabs.length === 0) {
      await chrome.tabs.create({
        url: loginUrl,
        active: true,
        ...(typeof windowId === 'number' ? { windowId } : {}),
      });
      return;
    }

    const primaryTab =
      xTabs.find((t) => t.windowId === windowId && t.active) ||
      xTabs.find((t) => t.windowId === windowId) ||
      xTabs.find((t) => t.active) ||
      xTabs[0];

    await chrome.tabs.update(primaryTab.id, { url: loginUrl, active: true });

    if (reloadAll) {
      await Promise.all(
        xTabs
          .filter((t) => t.id !== primaryTab.id)
          .map((t) => chrome.tabs.reload(t.id).catch(() => {}))
      );
    }
    return;
  }

  if (xTabs.length === 0) {
    await chrome.tabs.create({
      url: X_HOME_URL,
      active: true,
      ...(typeof windowId === 'number' ? { windowId } : {}),
    });
    return;
  }

  const primaryTab =
    xTabs.find((t) => t.windowId === windowId && t.active) ||
    xTabs.find((t) => t.active) ||
    xTabs.find((t) => t.windowId === windowId) ||
    xTabs[0];

  const targets = reloadAll ? xTabs : [primaryTab];

  await Promise.all(
    targets.map((tab) => {
      if (isAuthFlowUrl(tab.url)) {
        return chrome.tabs.update(tab.id, { url: X_HOME_URL }).catch(() => {});
      }
      return chrome.tabs.reload(tab.id).catch(() => {});
    })
  );
}

/**
 * Normalizes `/i/api/1.1/account/multi/list.json` response into a Map keyed by userId.
 * @param {unknown} json
 * @returns {Map<string, { userId: string, displayName: string, screenName: string, avatarUrl: string, isAuthValid: boolean }>}
 */
export function normalizeMultiApiUsers(json) {
  const map = new Map();
  const users = Array.isArray(json?.users) ? json.users : [];

  for (const user of users) {
    if (!user || user.user_id == null) continue;
    const userId = String(user.user_id).trim();
    if (!/^\d+$/.test(userId)) continue;
    map.set(userId, {
      userId,
      displayName: typeof user.name === 'string' ? user.name.trim() : '',
      screenName: typeof user.screen_name === 'string' ? user.screen_name.trim() : '',
      avatarUrl:
        typeof user.avatar_image_url === 'string' && user.avatar_image_url.startsWith('https://')
          ? user.avatar_image_url
          : '',
      isAuthValid: user.is_auth_valid !== false,
    });
  }

  return map;
}

function isPrimaryXOriginTab(url) {
  if (!url) return false;
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && (hostname === 'x.com' || hostname === 'www.x.com');
  } catch {
    return false;
  }
}

async function fetchMultiAccountProfilesFromTab(tabId, ct0) {
  if (typeof tabId !== 'number' || !ct0) return null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: async (apiPath, bearer, csrfToken) => {
        try {
          const resp = await fetch(apiPath, {
            credentials: 'include',
            headers: {
              authorization: `Bearer ${bearer}`,
              'x-csrf-token': csrfToken,
              'x-twitter-active-user': 'yes',
              'x-twitter-auth-type': 'OAuth2Session',
            },
          });
          if (!resp.ok) return null;
          return await resp.json();
        } catch {
          return null;
        }
      },
      args: [X_MULTI_LIST_PATH, X_WEB_BEARER_TOKEN, ct0],
    });
    return results?.[0]?.result || null;
  } catch {
    return null;
  }
}

async function fetchMultiAccountProfilesDirect(ct0) {
  if (!ct0) return null;
  try {
    const resp = await fetch(`https://x.com${X_MULTI_LIST_PATH}`, {
      credentials: 'include',
      headers: {
        authorization: `Bearer ${X_WEB_BEARER_TOKEN}`,
        'x-csrf-token': ct0,
        'x-twitter-active-user': 'yes',
        'x-twitter-auth-type': 'OAuth2Session',
      },
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch {
    return null;
  }
}

/**
 * Fetches metadata (name, screenName, avatar, validity) for all accounts in X's multi-account session.
 * Returns an empty Map on failure so bulk import still works using userId fallback.
 * @param {{ tab?: chrome.tabs.Tab | null, windowId?: number, storeId?: string, ct0?: string }} options
 * @returns {Promise<Map<string, { userId: string, displayName: string, screenName: string, avatarUrl: string, isAuthValid: boolean }>>}
 */
export async function fetchMultiAccountProfiles({ tab, windowId, storeId, ct0 } = {}) {
  if (!ct0 || typeof ct0 !== 'string') {
    return new Map();
  }

  let csrf = ct0;
  try {
    csrf = decodeURIComponent(ct0);
  } catch {
    // Use raw ct0 if decoding fails.
  }

  if (tab && isPrimaryXOriginTab(tab.url)) {
    const json = await fetchMultiAccountProfilesFromTab(tab.id, csrf);
    const map = normalizeMultiApiUsers(json);
    if (map.size > 0) return map;
  }

  const xTabs = await findXTabs({ windowId, storeId });
  for (const xTab of xTabs) {
    if (tab && xTab.id === tab.id) continue;
    if (!isPrimaryXOriginTab(xTab.url)) continue;
    const json = await fetchMultiAccountProfilesFromTab(xTab.id, csrf);
    const map = normalizeMultiApiUsers(json);
    if (map.size > 0) return map;
  }

  if (!storeId || storeId === '0') {
    const json = await fetchMultiAccountProfilesDirect(csrf);
    const map = normalizeMultiApiUsers(json);
    if (map.size > 0) return map;
  }

  return new Map();
}
