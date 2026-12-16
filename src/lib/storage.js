import { extractAuthTokenValue, extractSessionMeta, filterCookiesForSave } from './cookie-utils.js';

export const STORAGE_KEY = 'xam_state_v1';
export const BACKUP_FORMAT = 'x-account-manager-backup';
export const BACKUP_VERSION = 1;

export function createDefaultState() {
  return {
    schemaVersion: 1,
    settings: {
      autoUpdateOnSwitch: true,
      reloadAllXTabs: true,
      excludeAuthMulti: true,
      closePopupOnSwitch: true,
    },
    accounts: [],
  };
}

/**
 * Normalizes tags from a string or array into a deduplicated array (max 10 tags, leading `#` stripped).
 * @param {unknown} input
 * @returns {string[]}
 */
export function normalizeTags(input) {
  let rawItems = [];
  if (Array.isArray(input)) {
    rawItems = input;
  } else if (typeof input === 'string') {
    rawItems = input.split(/[,、\s\u3000]+/);
  } else {
    return [];
  }

  const seenLower = new Set();
  const tags = [];
  for (const item of rawItems) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().replace(/^#+/, '').trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    tags.push(cleaned);
    if (tags.length >= 10) break;
  }
  return tags;
}

/**
 * Allows only safe https:// avatar URLs.
 * @param {unknown} url
 * @returns {string}
 */
export function sanitizeAvatarUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

/**
 * Strips whitespace and leading `@` from screenName.
 * @param {unknown} name
 * @returns {string}
 */
export function normalizeScreenName(name) {
  if (typeof name !== 'string') return '';
  return name.trim().replace(/^@+/, '');
}

function getDefaultStorageArea() {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    return chrome.storage.local;
  }
  throw new Error('chrome.storage.local is not available');
}

function generateFallbackId() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `acc:${crypto.randomUUID()}`;
  }
  return `acc:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeSettings(raw) {
  const defaults = createDefaultState().settings;
  if (!raw || typeof raw !== 'object') return defaults;
  return {
    autoUpdateOnSwitch:
      typeof raw.autoUpdateOnSwitch === 'boolean'
        ? raw.autoUpdateOnSwitch
        : defaults.autoUpdateOnSwitch,
    reloadAllXTabs:
      typeof raw.reloadAllXTabs === 'boolean' ? raw.reloadAllXTabs : defaults.reloadAllXTabs,
    excludeAuthMulti:
      typeof raw.excludeAuthMulti === 'boolean' ? raw.excludeAuthMulti : defaults.excludeAuthMulti,
    closePopupOnSwitch:
      typeof raw.closePopupOnSwitch === 'boolean'
        ? raw.closePopupOnSwitch
        : defaults.closePopupOnSwitch,
  };
}

function normalizeStoredAccount(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const cookies = Array.isArray(raw.cookies) ? raw.cookies : [];
  const meta = extractSessionMeta(cookies);
  const userId =
    typeof raw.userId === 'string' && raw.userId.trim()
      ? raw.userId.trim()
      : meta.userId || '';
  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : userId
        ? `uid:${userId}`
        : generateFallbackId();

  return {
    id,
    userId,
    screenName: normalizeScreenName(raw.screenName),
    displayName: typeof raw.displayName === 'string' ? raw.displayName.trim() : '',
    avatarUrl: sanitizeAvatarUrl(raw.avatarUrl),
    memo: typeof raw.memo === 'string' ? raw.memo.trim() : '',
    tags: normalizeTags(raw.tags),
    pinned: Boolean(raw.pinned),
    cookies,
    savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : now,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
    lastUsedAt: typeof raw.lastUsedAt === 'number' ? raw.lastUsedAt : now,
  };
}

/**
 * Loads state from chrome.storage.local (never chrome.storage.sync).
 * @param {object} [storageArea]
 * @returns {Promise<object>}
 */
export async function loadState(storageArea = getDefaultStorageArea()) {
  const result = await storageArea.get(STORAGE_KEY);
  const raw = result?.[STORAGE_KEY];
  const defaults = createDefaultState();
  if (!raw || typeof raw !== 'object') {
    return defaults;
  }

  const now = Date.now();
  const accounts = Array.isArray(raw.accounts)
    ? raw.accounts.map((acc) => normalizeStoredAccount(acc, now)).filter(Boolean)
    : [];

  return {
    schemaVersion: 1,
    settings: normalizeSettings(raw.settings),
    accounts,
  };
}

/**
 * Persists state to chrome.storage.local.
 * @param {object} state
 * @param {object} [storageArea]
 * @returns {Promise<void>}
 */
export async function saveState(state, storageArea = getDefaultStorageArea()) {
  const payload = {
    schemaVersion: 1,
    settings: normalizeSettings(state?.settings),
    accounts: Array.isArray(state?.accounts) ? state.accounts : [],
  };
  await storageArea.set({ [STORAGE_KEY]: payload });
}

/**
 * Finds an existing saved account by userId, id, or fallback auth_token (for twid-less accounts).
 * @param {Array<object>} accounts
 * @param {{ id?: string, userId?: string, authToken?: string }} [criteria]
 * @returns {object | null}
 */
export function findMatchingAccount(accounts, { id = '', userId = '', authToken = '' } = {}) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (userId) {
    const byUserId = list.find((acc) => acc.userId === userId);
    if (byUserId) return byUserId;
  }
  if (id) {
    const byId = list.find((acc) => acc.id === id);
    if (byId) return byId;
  }
  if (authToken) {
    const byToken = list.find(
      (acc) => (!acc.userId || !userId) && extractAuthTokenValue(acc.cookies) === authToken
    );
    if (byToken) return byToken;
  }
  return null;
}

/**
 * Inserts or updates an account in state, preserving non-empty metadata on refresh.
 * @param {object} state
 * @param {object} input
 * @returns {{ state: object, account: object, isNew: boolean }}
 */
export function upsertAccount(
  state,
  {
    id,
    userId,
    screenName,
    displayName,
    avatarUrl,
    memo,
    tags,
    pinned,
    cookies,
    now = Date.now(),
    lastUsedAt,
    preserveLastUsedAt = false,
  }
) {
  const list = Array.isArray(state?.accounts) ? [...state.accounts] : [];
  const meta = extractSessionMeta(cookies);
  const incomingAuthToken = extractAuthTokenValue(cookies);
  const resolvedUserId =
    typeof userId === 'string' && userId.trim() ? userId.trim() : meta.userId || '';
  const explicitId = typeof id === 'string' && id.trim() ? id.trim() : '';
  const resolvedId = explicitId || (resolvedUserId ? `uid:${resolvedUserId}` : generateFallbackId());

  const matched = findMatchingAccount(list, {
    id: explicitId || (resolvedUserId ? resolvedId : ''),
    userId: resolvedUserId,
    authToken: incomingAuthToken,
  });
  const existingIndex = matched ? list.indexOf(matched) : -1;

  const cleanScreenName = normalizeScreenName(screenName);
  const cleanDisplayName = typeof displayName === 'string' ? displayName.trim() : '';
  const cleanAvatarUrl = sanitizeAvatarUrl(avatarUrl);
  const hasExplicitMemo = typeof memo === 'string';
  const cleanMemo = hasExplicitMemo ? memo.trim() : undefined;
  const hasExplicitTags = tags !== undefined;
  const cleanTags = hasExplicitTags ? normalizeTags(tags) : undefined;

  if (existingIndex >= 0) {
    const prev = list[existingIndex];
    const resolvedLastUsedAt = preserveLastUsedAt
      ? prev.lastUsedAt || now
      : typeof lastUsedAt === 'number'
        ? lastUsedAt
        : now;
    const updated = {
      ...prev,
      id: prev.id || resolvedId,
      userId: prev.userId || resolvedUserId,
      screenName: cleanScreenName || prev.screenName || '',
      displayName: cleanDisplayName || prev.displayName || '',
      avatarUrl: cleanAvatarUrl || prev.avatarUrl || '',
      memo: hasExplicitMemo ? cleanMemo : prev.memo || '',
      tags: hasExplicitTags ? cleanTags : normalizeTags(prev.tags),
      pinned: typeof pinned === 'boolean' ? pinned : Boolean(prev.pinned),
      cookies: Array.isArray(cookies) ? cookies : prev.cookies,
      savedAt: prev.savedAt || now,
      updatedAt: now,
      lastUsedAt: resolvedLastUsedAt,
    };
    list[existingIndex] = updated;
    return {
      state: { ...state, accounts: list },
      account: updated,
      isNew: false,
    };
  }

  const createdLastUsedAt = typeof lastUsedAt === 'number' ? lastUsedAt : now;
  const created = {
    id: resolvedId,
    userId: resolvedUserId,
    screenName: cleanScreenName,
    displayName: cleanDisplayName,
    avatarUrl: cleanAvatarUrl,
    memo: cleanMemo || '',
    tags: hasExplicitTags ? cleanTags : [],
    pinned: Boolean(pinned),
    cookies: Array.isArray(cookies) ? cookies : [],
    savedAt: now,
    updatedAt: now,
    lastUsedAt: createdLastUsedAt,
  };
  list.push(created);

  return {
    state: { ...state, accounts: list },
    account: created,
    isNew: true,
  };
}

/**
 * Updates metadata fields (`displayName`, `screenName`, `memo`, `tags`, `pinned`) for an account.
 * @param {object} state
 * @param {string} accountId
 * @param {object} patch
 * @param {number} [now]
 * @returns {{ state: object, account: object | null }}
 */
export function updateAccountMeta(state, accountId, patch = {}, now = Date.now()) {
  const list = Array.isArray(state?.accounts) ? [...state.accounts] : [];
  const idx = list.findIndex((acc) => acc.id === accountId);
  if (idx < 0) {
    return { state, account: null };
  }

  const prev = list[idx];
  const updated = {
    ...prev,
    displayName:
      typeof patch.displayName === 'string' ? patch.displayName.trim() : prev.displayName,
    screenName:
      typeof patch.screenName === 'string'
        ? normalizeScreenName(patch.screenName)
        : prev.screenName,
    memo: typeof patch.memo === 'string' ? patch.memo.trim() : prev.memo,
    tags: patch.tags !== undefined ? normalizeTags(patch.tags) : normalizeTags(prev.tags),
    pinned: typeof patch.pinned === 'boolean' ? patch.pinned : Boolean(prev.pinned),
    updatedAt: now,
  };

  list[idx] = updated;
  return {
    state: { ...state, accounts: list },
    account: updated,
  };
}

/**
 * Removes an account by ID.
 * @param {object} state
 * @param {string} accountId
 * @returns {{ state: object, deleted: boolean }}
 */
export function deleteAccount(state, accountId) {
  const list = Array.isArray(state?.accounts) ? state.accounts : [];
  const next = list.filter((acc) => acc.id !== accountId);
  return {
    state: { ...state, accounts: next },
    deleted: next.length !== list.length,
  };
}

/**
 * Sorts accounts: pinned first, then lastUsedAt descending, then savedAt descending.
 * @param {Array<object>} accounts
 * @returns {Array<object>}
 */
export function sortAccounts(accounts) {
  const list = Array.isArray(accounts) ? [...accounts] : [];
  return list.sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff !== 0) return pinDiff;
    const usedDiff = (b.lastUsedAt || 0) - (a.lastUsedAt || 0);
    if (usedDiff !== 0) return usedDiff;
    return (b.savedAt || 0) - (a.savedAt || 0);
  });
}

/**
 * Strips raw cookie values before returning account summaries to UI contexts.
 * @param {object} account
 * @returns {object}
 */
export function toPublicAccount(account) {
  const meta = extractSessionMeta(account.cookies);
  return {
    id: account.id,
    userId: account.userId || meta.userId || '',
    screenName: account.screenName || '',
    displayName: account.displayName || '',
    avatarUrl: sanitizeAvatarUrl(account.avatarUrl),
    memo: account.memo || '',
    tags: normalizeTags(account.tags),
    pinned: Boolean(account.pinned),
    cookieCount: Array.isArray(account.cookies) ? account.cookies.length : 0,
    hasAuthToken: meta.hasAuthToken,
    savedAt: account.savedAt || 0,
    updatedAt: account.updatedAt || 0,
    lastUsedAt: account.lastUsedAt || 0,
  };
}

/**
 * Builds a JSON-serializable backup payload for all accounts or a single account.
 * @param {object} state
 * @param {string | null} [accountId]
 * @param {number} [now]
 * @returns {object}
 */
export function buildExportPayload(state, accountId = null, now = Date.now()) {
  const accounts = Array.isArray(state?.accounts) ? state.accounts : [];
  const selected = accountId ? accounts.filter((acc) => acc.id === accountId) : accounts;

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: now,
    accounts: selected.map((acc) => ({
      id: acc.id,
      userId: acc.userId,
      screenName: acc.screenName,
      displayName: acc.displayName,
      avatarUrl: sanitizeAvatarUrl(acc.avatarUrl),
      memo: acc.memo,
      tags: normalizeTags(acc.tags),
      pinned: Boolean(acc.pinned),
      cookies: Array.isArray(acc.cookies) ? acc.cookies : [],
      savedAt: acc.savedAt,
      updatedAt: acc.updatedAt,
      lastUsedAt: acc.lastUsedAt,
    })),
  };
}

function extractImportCandidates(payload) {
  if (!payload) {
    throw new Error('JSONデータが空です');
  }

  // Raw cookie array from Cookie-Editor / EditThisCookie etc.
  if (Array.isArray(payload)) {
    const looksLikeCookies = payload.every(
      (item) => item && typeof item === 'object' && typeof item.name === 'string' && typeof item.domain === 'string'
    );
    if (looksLikeCookies && payload.length > 0) {
      return [{ cookies: payload }];
    }
    // Array of account objects
    const looksLikeAccounts = payload.every(
      (item) => item && typeof item === 'object' && Array.isArray(item.cookies)
    );
    if (looksLikeAccounts) {
      return payload;
    }
    throw new Error('認識できない配列フォーマットです');
  }

  if (typeof payload === 'object') {
    if (Array.isArray(payload.accounts)) {
      return payload.accounts;
    }
    if (Array.isArray(payload.cookies)) {
      return [payload];
    }
  }

  throw new Error('サポートされていないJSON形式です');
}

/**
 * Validates and merges imported JSON payload into current state without wiping unrelated accounts.
 * @param {object} state
 * @param {unknown} payload
 * @param {number} [now]
 * @returns {{ state: object, importedCount: number, updatedCount: number, skippedCount: number }}
 */
export function mergeImportPayload(state, payload, now = Date.now()) {
  const candidates = extractImportCandidates(payload);
  const excludeAuthMulti = state?.settings?.excludeAuthMulti ?? true;

  let nextState = {
    ...state,
    accounts: Array.isArray(state?.accounts) ? [...state.accounts] : [],
  };

  let importedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;

  for (const rawAcc of candidates) {
    if (!rawAcc || !Array.isArray(rawAcc.cookies)) {
      skippedCount += 1;
      continue;
    }

    const filteredCookies = filterCookiesForSave(rawAcc.cookies, {
      excludeAuthMulti,
      onlyXDomains: true,
      nowSec: now / 1000,
    });
    const meta = extractSessionMeta(filteredCookies);
    if (!meta.hasAuthToken) {
      skippedCount += 1;
      continue;
    }

    const result = upsertAccount(nextState, {
      id: typeof rawAcc.id === 'string' ? rawAcc.id : undefined,
      userId:
        typeof rawAcc.userId === 'string' && rawAcc.userId.trim()
          ? rawAcc.userId.trim()
          : meta.userId || '',
      screenName: rawAcc.screenName,
      displayName: rawAcc.displayName,
      avatarUrl: rawAcc.avatarUrl,
      memo: typeof rawAcc.memo === 'string' ? rawAcc.memo : undefined,
      tags: rawAcc.tags !== undefined ? rawAcc.tags : undefined,
      pinned: typeof rawAcc.pinned === 'boolean' ? rawAcc.pinned : undefined,
      cookies: filteredCookies,
      now,
    });

    nextState = result.state;
    if (result.isNew) {
      importedCount += 1;
    } else {
      updatedCount += 1;
    }
  }

  return {
    state: nextState,
    importedCount,
    updatedCount,
    skippedCount,
  };
}
