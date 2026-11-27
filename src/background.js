import {
  AUTH_MULTI_NAME,
  buildAccountCookiesFromAuthMulti,
  extractSessionMeta,
  filterCookiesForSave,
  isPrimaryXDomain,
  parseAuthMulti,
} from './lib/cookie-utils.js';
import {
  applyAccountCookies,
  clearAllXCookies,
  fetchMultiAccountProfiles,
  findXTabs,
  getAllXCookies,
  refreshXTabsAfterSwitch,
  resolveStoreId,
  scrapeProfileFromTab,
} from './lib/cookie-manager.js';
import {
  buildExportPayload,
  deleteAccount,
  loadState,
  mergeImportPayload,
  saveState,
  sortAccounts,
  toPublicAccount,
  updateAccountMeta,
  upsertAccount,
} from './lib/storage.js';

const X_LOGIN_URL = 'https://x.com/i/flow/login';

async function getActiveTabContext() {
  const [activeTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const storeId = await resolveStoreId(activeTab?.id);
  return {
    tab: activeTab || null,
    windowId: activeTab?.windowId,
    storeId,
  };
}

function isXTabUrl(url) {
  if (!url) return false;
  try {
    const host = new URL(url).hostname;
    return host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com');
  } catch {
    return false;
  }
}

async function resolveBestScrapedProfile({ tab, windowId, storeId }) {
  if (tab && isXTabUrl(tab.url)) {
    const profile = await scrapeProfileFromTab(tab.id);
    if (profile) return profile;
  }

  const xTabs = await findXTabs({ windowId, storeId });
  for (const xTab of xTabs) {
    if (tab && xTab.id === tab.id) continue;
    const profile = await scrapeProfileFromTab(xTab.id);
    if (profile) return profile;
  }

  return null;
}

async function buildStatusResponse(state, context, scrapedProfile = undefined) {
  const cookies = await getAllXCookies(context.storeId);
  const meta = extractSessionMeta(cookies);
  const isLoggedIn = meta.hasAuthToken;

  let resolvedProfile = scrapedProfile;
  if (resolvedProfile === undefined) {
    resolvedProfile = isLoggedIn ? await resolveBestScrapedProfile(context) : null;
  }

  const matchedAccount = isLoggedIn && meta.userId
    ? state.accounts.find((acc) => acc.userId === meta.userId)
    : null;

  const multiAccountUserIds = Array.isArray(meta.multiAccountUserIds)
    ? meta.multiAccountUserIds
    : [];
  const savedUserIds = new Set(
    state.accounts.map((acc) => acc.userId).filter((uid) => typeof uid === 'string' && uid.length > 0)
  );
  const unsavedMultiAccountCount = multiAccountUserIds.filter((uid) => !savedUserIds.has(uid)).length;

  return {
    current: {
      isLoggedIn,
      userId: meta.userId || '',
      hasAuthToken: meta.hasAuthToken,
      hasCt0: meta.hasCt0,
      hasAuthMulti: meta.hasAuthMulti,
      cookieCount: meta.cookieCount,
      multiAccountCount: multiAccountUserIds.length,
      unsavedMultiAccountCount,
      scrapedProfile: resolvedProfile,
      savedAccountId: matchedAccount?.id || null,
    },
    accounts: sortAccounts(state.accounts).map(toPublicAccount),
    settings: state.settings,
  };
}

function findPreferredCookieValue(cookies, name) {
  const list = Array.isArray(cookies) ? cookies : [];
  const xCookie = list.find(
    (c) => c?.name === name && typeof c.value === 'string' && c.value.length > 0 && isPrimaryXDomain(c.domain)
  );
  if (xCookie) return xCookie.value;
  const anyCookie = list.find(
    (c) => c?.name === name && typeof c.value === 'string' && c.value.length > 0
  );
  return anyCookie ? anyCookie.value : '';
}

async function saveCurrentSessionCookies(state, context, overrides = {}) {
  const rawCookies = await getAllXCookies(context.storeId);
  const meta = extractSessionMeta(rawCookies);
  if (!meta.hasAuthToken) {
    throw new Error('現在ログイン中のXアカウント（auth_token）が見つかりません');
  }

  const filteredCookies = filterCookiesForSave(rawCookies, {
    excludeAuthMulti: state.settings.excludeAuthMulti,
  });

  let scraped = await resolveBestScrapedProfile(context);
  let screenName = overrides.screenName || scraped?.screenName || '';
  let displayName = overrides.displayName || scraped?.displayName || '';
  let avatarUrl = overrides.avatarUrl || scraped?.avatarUrl || '';

  if ((!screenName || !displayName || !avatarUrl) && meta.userId) {
    const ct0Val = findPreferredCookieValue(rawCookies, 'ct0');
    const profileMap = await fetchMultiAccountProfiles({
      tab: context.tab,
      windowId: context.windowId,
      storeId: context.storeId,
      ct0: ct0Val,
    });
    const apiProfile = profileMap.get(meta.userId);
    if (apiProfile) {
      screenName = screenName || apiProfile.screenName || '';
      displayName = displayName || apiProfile.displayName || '';
      avatarUrl = avatarUrl || apiProfile.avatarUrl || '';
      if (!scraped && (screenName || displayName || avatarUrl)) {
        scraped = { screenName, displayName, avatarUrl };
      }
    }
  }

  const result = upsertAccount(state, {
    userId: meta.userId || '',
    screenName,
    displayName,
    avatarUrl,
    memo: typeof overrides.memo === 'string' ? overrides.memo : undefined,
    tags: overrides.tags,
    cookies: filteredCookies,
  });

  await saveState(result.state);
  return {
    state: result.state,
    account: result.account,
    isNew: result.isNew,
    scraped,
  };
}

async function importAllCurrentAccounts(state, context) {
  const rawCookies = await getAllXCookies(context.storeId);
  const meta = extractSessionMeta(rawCookies);
  const authMultiVal = findPreferredCookieValue(rawCookies, AUTH_MULTI_NAME);
  const authMultiEntries = parseAuthMulti(authMultiVal);

  if (!meta.hasAuthToken && authMultiEntries.length === 0) {
    throw new Error('ログイン中のXアカウントが見つかりません');
  }

  const ct0Val = findPreferredCookieValue(rawCookies, 'ct0');
  const profileMap = await fetchMultiAccountProfiles({
    tab: context.tab,
    windowId: context.windowId,
    storeId: context.storeId,
    ct0: ct0Val,
  });
  const scraped = meta.hasAuthToken ? await resolveBestScrapedProfile(context) : null;

  const baseNow = Date.now();
  let nextState = state;
  let importedCount = 0;
  let updatedCount = 0;
  let skippedInvalidCount = 0;

  if (meta.hasAuthToken) {
    const filteredCookies = filterCookiesForSave(rawCookies, {
      excludeAuthMulti: nextState.settings.excludeAuthMulti,
    });
    const activeProfile = meta.userId ? profileMap.get(meta.userId) : null;
    const activeResult = upsertAccount(nextState, {
      userId: meta.userId || '',
      screenName: activeProfile?.screenName || scraped?.screenName || '',
      displayName: activeProfile?.displayName || scraped?.displayName || '',
      avatarUrl: activeProfile?.avatarUrl || scraped?.avatarUrl || '',
      cookies: filteredCookies,
      now: baseNow,
      lastUsedAt: baseNow,
    });
    nextState = activeResult.state;
    if (activeResult.isNew) {
      importedCount += 1;
    } else {
      updatedCount += 1;
    }
  }

  for (let idx = 0; idx < authMultiEntries.length; idx += 1) {
    const { userId, authToken } = authMultiEntries[idx];
    if (meta.hasAuthToken && meta.userId && userId === meta.userId) {
      continue;
    }

    const profile = profileMap.get(userId);
    if (profile && profile.isAuthValid === false) {
      skippedInvalidCount += 1;
      continue;
    }

    const isolatedCookies = buildAccountCookiesFromAuthMulti(rawCookies, {
      userId,
      authToken,
    });
    const entryResult = upsertAccount(nextState, {
      userId,
      displayName: profile?.displayName || '',
      screenName: profile?.screenName || '',
      avatarUrl: profile?.avatarUrl || '',
      cookies: isolatedCookies,
      now: baseNow,
      lastUsedAt: baseNow - 1 - idx,
      preserveLastUsedAt: true,
    });
    nextState = entryResult.state;
    if (entryResult.isNew) {
      importedCount += 1;
    } else {
      updatedCount += 1;
    }
  }

  await saveState(nextState);
  return {
    state: nextState,
    importedCount,
    updatedCount,
    skippedInvalidCount,
    scraped,
  };
}

let mutationQueue = Promise.resolve();

function enqueueMutation(fn) {
  const next = mutationQueue.then(fn, fn);
  mutationQueue = next.catch(() => {});
  return next;
}

async function executeMessage(message) {
  const type = message?.type;
  const context = await getActiveTabContext();
  let state = await loadState();

  switch (type) {
    case 'GET_STATUS': {
      return await buildStatusResponse(state, context);
    }

    case 'SAVE_CURRENT_ACCOUNT': {
      const saved = await saveCurrentSessionCookies(state, context, {
        screenName: message.screenName,
        displayName: message.displayName,
        avatarUrl: message.avatarUrl,
        memo: message.memo,
        tags: message.tags,
      });
      const status = await buildStatusResponse(saved.state, context, saved.scraped);
      return {
        ...status,
        savedAccount: toPublicAccount(saved.account),
        isNew: saved.isNew,
      };
    }

    case 'IMPORT_ALL_CURRENT_ACCOUNTS': {
      const result = await importAllCurrentAccounts(state, context);
      const status = await buildStatusResponse(result.state, context, result.scraped);
      return {
        ...status,
        importedCount: result.importedCount,
        updatedCount: result.updatedCount,
        skippedInvalidCount: result.skippedInvalidCount,
      };
    }

    case 'SWITCH_ACCOUNT': {
      const targetId = message.accountId;
      const targetIndex = state.accounts.findIndex((acc) => acc.id === targetId);
      if (targetIndex < 0) {
        throw new Error('指定されたアカウントが見つかりません');
      }

      // Optionally refresh currently logged-in saved account's cookies before switching away.
      if (state.settings.autoUpdateOnSwitch) {
        const currentCookies = await getAllXCookies(context.storeId);
        const currentMeta = extractSessionMeta(currentCookies);
        if (currentMeta.hasAuthToken && currentMeta.userId) {
          const currentSaved = state.accounts.find((acc) => acc.userId === currentMeta.userId);
          if (currentSaved && currentSaved.id !== targetId) {
            const refreshedCookies = filterCookiesForSave(currentCookies, {
              excludeAuthMulti: state.settings.excludeAuthMulti,
            });
            const scraped = await resolveBestScrapedProfile(context);
            const updated = upsertAccount(state, {
              id: currentSaved.id,
              userId: currentMeta.userId,
              screenName: scraped?.screenName || currentSaved.screenName,
              displayName: scraped?.displayName || currentSaved.displayName,
              avatarUrl: scraped?.avatarUrl || currentSaved.avatarUrl,
              cookies: refreshedCookies,
              preserveLastUsedAt: true,
            });
            state = updated.state;
          }
        }
      }

      const target = state.accounts.find((acc) => acc.id === targetId);
      const applyResult = await applyAccountCookies(target.cookies, context.storeId);

      const now = Date.now();
      state = {
        ...state,
        accounts: state.accounts.map((acc) =>
          acc.id === targetId ? { ...acc, lastUsedAt: now } : acc
        ),
      };
      await saveState(state);

      await refreshXTabsAfterSwitch({
        windowId: context.windowId,
        storeId: context.storeId,
        reloadAll: state.settings.reloadAllXTabs,
      });

      const status = await buildStatusResponse(state, context, null);
      return {
        ...status,
        applyResult,
      };
    }

    case 'PREPARE_NEW_LOGIN': {
      const currentCookies = await getAllXCookies(context.storeId);
      const currentMeta = extractSessionMeta(currentCookies);
      const isAlreadySaved = Boolean(
        currentMeta.userId && state.accounts.some((acc) => acc.userId === currentMeta.userId)
      );

      if (message.importAllFirst === true) {
        const imported = await importAllCurrentAccounts(state, context);
        state = imported.state;
      } else if (
        currentMeta.hasAuthToken &&
        (message.saveCurrentFirst || (state.settings.autoUpdateOnSwitch && isAlreadySaved))
      ) {
        const saved = await saveCurrentSessionCookies(state, context);
        state = saved.state;
      }

      // Clear local cookies only; never hit X's server-side logout endpoint so saved tokens stay valid.
      await clearAllXCookies(context.storeId);
      await refreshXTabsAfterSwitch({
        windowId: context.windowId,
        storeId: context.storeId,
        reloadAll: state.settings.reloadAllXTabs,
        loginUrl: X_LOGIN_URL,
      });

      return await buildStatusResponse(state, context, null);
    }

    case 'UPDATE_ACCOUNT_META': {
      const updated = updateAccountMeta(state, message.accountId, {
        displayName: message.displayName,
        screenName: message.screenName,
        memo: message.memo,
        tags: message.tags,
        pinned: message.pinned,
      });
      if (!updated.account) {
        throw new Error('更新対象のアカウントが見つかりません');
      }
      await saveState(updated.state);
      return await buildStatusResponse(updated.state, context);
    }

    case 'DELETE_ACCOUNT': {
      const removed = deleteAccount(state, message.accountId);
      if (!removed.deleted) {
        throw new Error('削除対象のアカウントが見つかりません');
      }
      await saveState(removed.state);
      return await buildStatusResponse(removed.state, context);
    }

    case 'UPDATE_SETTINGS': {
      const nextSettings = {
        ...state.settings,
        ...(typeof message.settings?.autoUpdateOnSwitch === 'boolean'
          ? { autoUpdateOnSwitch: message.settings.autoUpdateOnSwitch }
          : {}),
        ...(typeof message.settings?.reloadAllXTabs === 'boolean'
          ? { reloadAllXTabs: message.settings.reloadAllXTabs }
          : {}),
        ...(typeof message.settings?.excludeAuthMulti === 'boolean'
          ? { excludeAuthMulti: message.settings.excludeAuthMulti }
          : {}),
        ...(typeof message.settings?.closePopupOnSwitch === 'boolean'
          ? { closePopupOnSwitch: message.settings.closePopupOnSwitch }
          : {}),
      };
      state = { ...state, settings: nextSettings };
      await saveState(state);
      return await buildStatusResponse(state, context);
    }

    case 'EXPORT_DATA': {
      return buildExportPayload(state, message.accountId || null);
    }

    case 'IMPORT_DATA': {
      const merged = mergeImportPayload(state, message.payload);
      await saveState(merged.state);
      const status = await buildStatusResponse(merged.state, context);
      return {
        ...status,
        importedCount: merged.importedCount,
        updatedCount: merged.updatedCount,
        skippedCount: merged.skippedCount,
      };
    }

    default:
      throw new Error(`未知のアクションです: ${String(type)}`);
  }
}

const MUTATING_ACTIONS = new Set([
  'SAVE_CURRENT_ACCOUNT',
  'IMPORT_ALL_CURRENT_ACCOUNTS',
  'SWITCH_ACCOUNT',
  'PREPARE_NEW_LOGIN',
  'UPDATE_ACCOUNT_META',
  'DELETE_ACCOUNT',
  'UPDATE_SETTINGS',
  'IMPORT_DATA',
]);

function handleMessage(message) {
  if (MUTATING_ACTIONS.has(message?.type)) {
    return enqueueMutation(() => executeMessage(message));
  }
  return executeMessage(message);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender?.id !== chrome.runtime.id) {
    sendResponse({ ok: false, error: '不正な送信元からのリクエストです' });
    return false;
  }

  handleMessage(message)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    );
  return true;
});
