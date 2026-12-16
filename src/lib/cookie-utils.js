export const X_DOMAINS = ['x.com', 'twitter.com'];
export const AUTH_MULTI_NAME = 'auth_multi';

const VALID_SAME_SITE = new Set(['no_restriction', 'lax', 'strict']);

function cleanHostname(domain) {
  if (typeof domain !== 'string') return '';
  return domain.trim().toLowerCase().replace(/^\.+/, '');
}

/**
 * Checks whether a cookie domain belongs strictly to x.com or *.x.com.
 * @param {string | undefined | null} domain
 * @returns {boolean}
 */
export function isPrimaryXDomain(domain) {
  const host = cleanHostname(domain);
  return host === 'x.com' || host.endsWith('.x.com');
}

/**
 * Checks whether a cookie domain belongs strictly to x.com, *.x.com, twitter.com, or *.twitter.com.
 * @param {string | undefined | null} domain
 * @returns {boolean}
 */
export function isXDomain(domain) {
  const host = cleanHostname(domain);
  return (
    host === 'x.com' ||
    host.endsWith('.x.com') ||
    host === 'twitter.com' ||
    host.endsWith('.twitter.com')
  );
}

/**
 * Returns true if the cookie is unpartitioned or partitioned strictly under an X/Twitter top-level site
 * without a cross-site ancestor (prevents cross-site embedded tweet cookies from polluting first-party state).
 * @param {object | undefined | null} cookie
 * @returns {boolean}
 */
export function isFirstPartyOrUnpartitioned(cookie) {
  if (!cookie || !cookie.partitionKey) return true;
  const pk = cookie.partitionKey;
  if (typeof pk !== 'object') return false;
  if (pk.hasCrossSiteAncestor === true) return false;
  const site = typeof pk.topLevelSite === 'string' ? pk.topLevelSite.trim() : '';
  if (!site) return false;

  try {
    const host = site.includes('://') ? new URL(site).hostname : site;
    return isXDomain(host);
  } catch {
    return false;
  }
}

/**
 * Normalizes a cookie's sameSite attribute to Chrome cookies API values.
 * @param {string | undefined | null} value
 * @returns {'no_restriction' | 'lax' | 'strict' | undefined}
 */
export function normalizeSameSite(value) {
  if (!value || typeof value !== 'string') return undefined;
  const lower = value.trim().toLowerCase();
  if (lower === 'none' || lower === 'no_restriction') return 'no_restriction';
  if (lower === 'lax') return 'lax';
  if (lower === 'strict') return 'strict';
  return undefined;
}

/**
 * Parses X's `twid` cookie value (e.g. `u%3D1234567890` or `"u=1234567890"`) into a numeric user ID.
 * @param {string | undefined | null} value
 * @returns {string | null}
 */
export function parseTwid(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let cleaned = value.trim().replace(/^"+|"+$/g, '');
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep partially encoded string if decodeURIComponent fails.
  }
  cleaned = cleaned.replace(/^"+|"+$/g, '');
  const match = cleaned.match(/(?:^|[&;])?u=(\d+)(?:$|[&;])/) || cleaned.match(/^(\d+)$/);
  return match ? match[1] : null;
}

/**
 * Parses X's `auth_multi` cookie value (e.g. `"123456:tokenA|789012:tokenB"`) into account pairs.
 * @param {string | undefined | null} value
 * @returns {Array<{ userId: string, authToken: string }>}
 */
export function parseAuthMulti(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  let cleaned = value.trim().replace(/^"+|"+$/g, '');
  try {
    cleaned = decodeURIComponent(cleaned);
  } catch {
    // Keep partially encoded string if decodeURIComponent fails.
  }
  cleaned = cleaned.replace(/^"+|"+$/g, '');
  if (!cleaned) return [];

  const seen = new Set();
  const entries = [];

  for (const segment of cleaned.split('|')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;

    const userId = trimmed.slice(0, colonIdx).trim();
    const authToken = trimmed.slice(colonIdx + 1).trim();
    if (!/^\d+$/.test(userId) || !authToken || /\s/.test(authToken)) {
      continue;
    }
    if (seen.has(userId)) continue;
    seen.add(userId);
    entries.push({ userId, authToken });
  }

  return entries;
}

/**
 * Inspects a cookie array and extracts X session metadata (never exposes raw auth tokens).
 * @param {Array<object>} cookies
 * @returns {{ userId: string | null, hasAuthToken: boolean, hasCt0: boolean, hasAuthMulti: boolean, cookieCount: number, multiAccountUserIds: string[] }}
 */
export function extractSessionMeta(cookies) {
  const list = Array.isArray(cookies) ? cookies : [];
  let userId = null;
  let hasAuthToken = false;
  let hasCt0 = false;
  let hasAuthMulti = false;
  let authMultiEntries = [];

  // Prefer x.com cookies over twitter.com if both exist; ignore non-X and cross-site partitioned cookies.
  const sorted = [...list]
    .filter((cookie) => cookie && typeof cookie.name === 'string' && isXDomain(cookie.domain) && isFirstPartyOrUnpartitioned(cookie))
    .sort((a, b) => {
      const aIsX = isPrimaryXDomain(a?.domain) ? 1 : 0;
      const bIsX = isPrimaryXDomain(b?.domain) ? 1 : 0;
      return aIsX - bIsX;
    });

  for (const cookie of sorted) {
    const val = typeof cookie.value === 'string' ? cookie.value : '';
    if (cookie.name === 'auth_token' && val.length > 0) {
      hasAuthToken = true;
    } else if (cookie.name === 'ct0' && val.length > 0) {
      hasCt0 = true;
    } else if (cookie.name === AUTH_MULTI_NAME && val.length > 0) {
      hasAuthMulti = true;
      const parsedEntries = parseAuthMulti(val);
      if (parsedEntries.length > 0) {
        authMultiEntries = parsedEntries;
      }
    } else if (cookie.name === 'twid') {
      const parsed = parseTwid(val);
      if (parsed) {
        userId = parsed;
      }
    }
  }

  const multiSet = new Set();
  if (hasAuthToken && userId) {
    multiSet.add(userId);
  }
  for (const entry of authMultiEntries) {
    multiSet.add(entry.userId);
  }

  return {
    userId,
    hasAuthToken,
    hasCt0,
    hasAuthMulti,
    cookieCount: sorted.length,
    multiAccountUserIds: Array.from(multiSet),
  };
}

/**
 * Extracts the preferred first-party X `auth_token` value from a cookie array.
 * For internal storage/matching use only; never pass to popup UI.
 * @param {Array<object>} cookies
 * @returns {string}
 */
export function extractAuthTokenValue(cookies) {
  const list = Array.isArray(cookies) ? cookies : [];
  let fallback = '';

  for (const cookie of list) {
    if (
      !cookie ||
      typeof cookie.name !== 'string' ||
      cookie.name !== 'auth_token' ||
      typeof cookie.value !== 'string' ||
      cookie.value.length === 0 ||
      !isXDomain(cookie.domain) ||
      !isFirstPartyOrUnpartitioned(cookie)
    ) {
      continue;
    }
    if (isPrimaryXDomain(cookie.domain)) {
      return cookie.value;
    }
    if (!fallback) {
      fallback = cookie.value;
    }
  }

  return fallback;
}

/**
 * Checks whether a cookie is expired relative to `nowSec`.
 * @param {object} cookie
 * @param {number} [nowSec]
 * @returns {boolean}
 */
export function isCookieExpired(cookie, nowSec = Date.now() / 1000) {
  if (!cookie) return true;
  if (cookie.session) return false;
  return typeof cookie.expirationDate === 'number' && cookie.expirationDate <= nowSec;
}

/**
 * Deduplicates cookies by domain, path, name, and partitionKey.
 * Preserves non-empty values over empty ones when keys match, otherwise keeps latest.
 * @param {Array<object>} cookies
 * @returns {Array<object>}
 */
export function dedupeCookies(cookies) {
  const list = Array.isArray(cookies) ? cookies : [];
  const map = new Map();

  for (const cookie of list) {
    if (!cookie || typeof cookie.name !== 'string' || typeof cookie.domain !== 'string') {
      continue;
    }
    const partitionStr = JSON.stringify(cookie.partitionKey || null);
    const key = `${cookie.domain}|${cookie.path || '/'}|${cookie.name}|${partitionStr}`;
    const existing = map.get(key);
    if (existing && String(existing.value || '').length > 0 && String(cookie.value || '').length === 0) {
      continue;
    }
    map.set(key, cookie);
  }

  return Array.from(map.values());
}

/**
 * Normalizes a cookie into a clean serializable shape for storage.
 * @param {object} cookie
 * @returns {object}
 */
export function normalizeCookieForStorage(cookie) {
  const domain = String(cookie.domain || '').trim();
  const path = typeof cookie.path === 'string' && cookie.path.length > 0 ? cookie.path : '/';
  const hostOnly = typeof cookie.hostOnly === 'boolean' ? cookie.hostOnly : !domain.startsWith('.');
  const session = typeof cookie.session === 'boolean'
    ? cookie.session
    : typeof cookie.expirationDate !== 'number';

  const normalized = {
    name: String(cookie.name),
    value: String(cookie.value ?? ''),
    domain,
    path,
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    sameSite: normalizeSameSite(cookie.sameSite) || 'unspecified',
    hostOnly,
    session,
  };

  if (!session && typeof cookie.expirationDate === 'number' && Number.isFinite(cookie.expirationDate)) {
    normalized.expirationDate = cookie.expirationDate;
  }
  if (cookie.partitionKey && typeof cookie.partitionKey === 'object') {
    normalized.partitionKey = cookie.partitionKey;
  }

  return normalized;
}

/**
 * Filters and normalizes cookies for saving into an account snapshot.
 * @param {Array<object>} cookies
 * @param {{ excludeAuthMulti?: boolean, nowSec?: number }} [options]
 * @returns {Array<object>}
 */
export function filterCookiesForSave(
  cookies,
  { excludeAuthMulti = true, onlyXDomains = true, nowSec = Date.now() / 1000 } = {}
) {
  const deduped = dedupeCookies(cookies);
  const result = [];

  for (const raw of deduped) {
    if (!raw || typeof raw.name !== 'string' || typeof raw.domain !== 'string') continue;
    if (onlyXDomains && !isXDomain(raw.domain)) continue;
    if (!isFirstPartyOrUnpartitioned(raw)) continue;
    if (excludeAuthMulti && raw.name === AUTH_MULTI_NAME) continue;
    if (isCookieExpired(raw, nowSec)) continue;
    result.push(normalizeCookieForStorage(raw));
  }

  return result;
}

/**
 * Builds the URL required by `chrome.cookies.remove` and `chrome.cookies.set`.
 * @param {object} cookie
 * @returns {string}
 */
export function buildCookieUrl(cookie) {
  const scheme = cookie.secure ? 'https' : 'http';
  const host = String(cookie.domain || '').replace(/^\./, '');
  const path = cookie.path || '/';
  return `${scheme}://${host}${path}`;
}

/**
 * Builds details object for `chrome.cookies.remove`.
 * @param {object} cookie
 * @param {string} [storeId]
 * @returns {object}
 */
export function toRemoveDetails(cookie, storeId) {
  const details = {
    url: buildCookieUrl(cookie),
    name: cookie.name,
  };
  if (storeId) {
    details.storeId = storeId;
  }
  if (cookie.partitionKey) {
    details.partitionKey = cookie.partitionKey;
  }
  return details;
}

/**
 * Builds safe details object for `chrome.cookies.set`, or returns `null` if expired/invalid.
 * Handles `hostOnly`, `__Host-`, `__Secure-`, and `sameSite` constraints carefully so Chromium accepts them.
 * @param {object} cookie
 * @param {string} [storeId]
 * @param {number} [nowSec]
 * @returns {object | null}
 */
export function toSetDetails(cookie, storeId, nowSec = Date.now() / 1000) {
  if (!cookie || typeof cookie.name !== 'string' || !cookie.name || typeof cookie.domain !== 'string' || !cookie.domain) {
    return null;
  }

  const normalized = normalizeCookieForStorage(cookie);
  if (isCookieExpired(normalized, nowSec)) {
    return null;
  }

  const isHostPrefix = normalized.name.startsWith('__Host-');
  const isSecurePrefix = normalized.name.startsWith('__Secure-');
  const sameSite = normalizeSameSite(normalized.sameSite);
  const secure = Boolean(
    normalized.secure || isHostPrefix || isSecurePrefix || sameSite === 'no_restriction'
  );
  const path = isHostPrefix ? '/' : normalized.path || '/';

  const details = {
    url: buildCookieUrl({ ...normalized, secure, path }),
    name: normalized.name,
    value: normalized.value,
    path,
    secure,
    httpOnly: Boolean(normalized.httpOnly),
  };

  if (storeId) {
    details.storeId = storeId;
  }

  // Host-only cookies and __Host- cookies MUST omit `domain` in chrome.cookies.set.
  if (!normalized.hostOnly && !isHostPrefix) {
    details.domain = normalized.domain;
  }

  if (sameSite && VALID_SAME_SITE.has(sameSite)) {
    details.sameSite = sameSite;
  }

  if (!normalized.session && typeof normalized.expirationDate === 'number' && normalized.expirationDate > nowSec) {
    details.expirationDate = normalized.expirationDate;
  }

  if (normalized.partitionKey) {
    details.partitionKey = normalized.partitionKey;
  }

  return details;
}

const ACTIVE_ACCOUNT_COOKIE_NAMES = new Set([
  'auth_token',
  'twid',
  'ct0',
  'att',
  AUTH_MULTI_NAME,
]);

function pickTemplateCookie(cookies, name) {
  const list = Array.isArray(cookies) ? cookies : [];
  return (
    list.find((c) => c?.name === name && isPrimaryXDomain(c?.domain) && isFirstPartyOrUnpartitioned(c)) ||
    list.find((c) => c?.name === name && isXDomain(c?.domain) && isFirstPartyOrUnpartitioned(c)) ||
    null
  );
}

/**
 * Builds an isolated cookie snapshot for an account extracted from `auth_multi`.
 * Preserves shared browser/device cookies while replacing `auth_token` and `twid`
 * and stripping active-account-only cookies (`ct0`, `att`, `auth_multi`).
 * @param {Array<object>} baseCookies
 * @param {{ userId: string, authToken: string }} accountPair
 * @param {{ nowSec?: number }} [options]
 * @returns {Array<object>}
 */
export function buildAccountCookiesFromAuthMulti(
  baseCookies,
  { userId, authToken },
  { nowSec = Date.now() / 1000 } = {}
) {
  const cleanUserId = typeof userId === 'string' ? userId.trim() : '';
  const cleanToken = typeof authToken === 'string' ? authToken.trim() : '';
  if (!/^\d+$/.test(cleanUserId)) {
    throw new Error('auth_multi のユーザーIDが不正です');
  }
  if (!cleanToken || /\s/.test(cleanToken)) {
    throw new Error('auth_multi の auth_token が不正です');
  }

  const sharedCookies = filterCookiesForSave(baseCookies, {
    excludeAuthMulti: true,
    nowSec,
  }).filter((c) => !ACTIVE_ACCOUNT_COOKIE_NAMES.has(c.name));

  const fallbackExpiry = Math.floor(nowSec + 365 * 24 * 60 * 60);
  const authTemplate = pickTemplateCookie(baseCookies, 'auth_token');
  const twidTemplate = pickTemplateCookie(baseCookies, 'twid');

  const resolveExpiry = (tpl) =>
    tpl && !tpl.session && typeof tpl.expirationDate === 'number' && tpl.expirationDate > nowSec
      ? tpl.expirationDate
      : fallbackExpiry;

  const authCookie = normalizeCookieForStorage({
    domain: authTemplate?.domain || '.x.com',
    path: authTemplate?.path || '/',
    secure: authTemplate ? Boolean(authTemplate.secure) : true,
    httpOnly: authTemplate ? Boolean(authTemplate.httpOnly) : true,
    sameSite: authTemplate?.sameSite || 'no_restriction',
    hostOnly: typeof authTemplate?.hostOnly === 'boolean' ? authTemplate.hostOnly : false,
    session: false,
    expirationDate: resolveExpiry(authTemplate),
    ...(authTemplate?.partitionKey ? { partitionKey: authTemplate.partitionKey } : {}),
    name: 'auth_token',
    value: cleanToken,
  });

  const twidCookie = normalizeCookieForStorage({
    domain: twidTemplate?.domain || '.x.com',
    path: twidTemplate?.path || '/',
    secure: twidTemplate ? Boolean(twidTemplate.secure) : true,
    httpOnly: twidTemplate ? Boolean(twidTemplate.httpOnly) : false,
    sameSite: twidTemplate?.sameSite || 'no_restriction',
    hostOnly: typeof twidTemplate?.hostOnly === 'boolean' ? twidTemplate.hostOnly : false,
    session: false,
    expirationDate: resolveExpiry(twidTemplate),
    ...(twidTemplate?.partitionKey ? { partitionKey: twidTemplate.partitionKey } : {}),
    name: 'twid',
    value: `u%3D${cleanUserId}`,
  });

  return [...sharedCookies, authCookie, twidCookie];
}
