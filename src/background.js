import {
  AUTH_MULTI_NAME,
  buildAccountCookiesFromAuthMulti,
  extractAuthTokenValue,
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
  scrapeProfileFromTab,
} from './lib/cookie-manager.js';
import {
  buildExportPayload,
  deleteAccount,
  findMatchingAccount,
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
  const [[activeTab], stores] = await Promise.all([
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    chrome.cookies.getAllCookieStores(),
  ]);
  const tabId = activeTab?.id;
  const matchedStore =
    typeof tabId === 'number'
      ? stores.find((store) => Array.isArray(store.tabIds) && store.tabIds.includes(tabId))
      : null;
  const storeId = matchedStore?.id || stores[0]?.id || '0';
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

async function buildStatusResponse(
  state,
  context,
  scrapedProfile = undefined,
  preloadedCookies = null
) {
  const cookies = Array.isArray(preloadedCookies)
    ? preloadedCookies
    : await getAllXCookies(context.storeId);
  const meta = extractSessionMeta(cookies);
  const isLoggedIn = meta.hasAuthToken;
  const currentAuthToken = isLoggedIn ? extractAuthTokenValue(cookies) : '';

  const matchedAccount = isLoggedIn
    ? findMatchingAccount(state.accounts, {
        userId: meta.userId || '',
        authToken: currentAuthToken,
      })
    : null;

  let resolvedProfile = scrapedProfile;
  if (resolvedProfile === undefined) {
    const hasCompleteSavedProfile = Boolean(
      matchedAccount &&
        matchedAccount.displayName &&
        matchedAccount.screenName &&
        matchedAccount.avatarUrl
    );
    resolvedProfile =
      isLoggedIn && !hasCompleteSavedProfile ? await resolveBestScrapedProfile(context) : null;
  }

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

async function saveCurrentSessionCookies(
  state,
  context,
  overrides = {},
  { existingCookies = null, preserveExistingProfile = false } = {}
) {
  const rawCookies = Array.isArray(existingCookies)
    ? existingCookies
    : await getAllXCookies(context.storeId);
  const meta = extractSessionMeta(rawCookies);
  if (!meta.hasAuthToken) {
    throw new Error('現在ログイン中のXアカウント（auth_token）が見つかりません');
  }

  const filteredCookies = filterCookiesForSave(rawCookies, {
    excludeAuthMulti: state.settings.excludeAuthMulti,
  });

  const existing = findMatchingAccount(state.accounts, {
    userId: meta.userId || '',
    authToken: extractAuthTokenValue(rawCookies),
  });

  let scraped = null;
  let screenName;
  let displayName;
  let avatarUrl;

  if (preserveExistingProfile && existing) {
    const needsScrape = !existing.screenName || !existing.displayName || !existing.avatarUrl;
    if (needsScrape) {
      scraped = await resolveBestScrapedProfile(context);
    }
    screenName = overrides.screenName || existing.screenName || scraped?.screenName || '';
    displayName = overrides.displayName || existing.displayName || scraped?.displayName || '';
    avatarUrl = overrides.avatarUrl || existing.avatarUrl || scraped?.avatarUrl || '';
  } else {
    scraped = await resolveBestScrapedProfile(context);
    screenName = overrides.screenName || scraped?.screenName || '';
    displayName = overrides.displayName || scraped?.displayName || '';
    avatarUrl = overrides.avatarUrl || scraped?.avatarUrl || '';
  }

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
    rawCookies,
  };
}

async function importAllCurrentAccounts(state, context, { existingCookies = null } = {}) {
  const rawCookies = Array.isArray(existingCookies)
    ? existingCookies
    : await getAllXCookies(context.storeId);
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
  const activeApiProfile = meta.userId ? profileMap.get(meta.userId) : null;
  const needsActiveScrape =
    meta.hasAuthToken &&
    (!activeApiProfile ||
      !activeApiProfile.screenName ||
      !activeApiProfile.displayName ||
      !activeApiProfile.avatarUrl);
  const scraped = needsActiveScrape ? await resolveBestScrapedProfile(context) : null;

  const baseNow = Date.now();
  let nextState = state;
  let importedCount = 0;
  let updatedCount = 0;
  let skippedInvalidCount = 0;

  if (meta.hasAuthToken) {
    const filteredCookies = filterCookiesForSave(rawCookies, {
      excludeAuthMulti: nextState.settings.excludeAuthMulti,
    });
    const activeResult = upsertAccount(nextState, {
      userId: meta.userId || '',
      screenName: activeApiProfile?.screenName || scraped?.screenName || '',
      displayName: activeApiProfile?.displayName || scraped?.displayName || '',
      avatarUrl: activeApiProfile?.avatarUrl || scraped?.avatarUrl || '',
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
    rawCookies,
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
  const [context, loadedState] = await Promise.all([getActiveTabContext(), loadState()]);
  let state = loadedState;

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
      const status = await buildStatusResponse(saved.state, context, saved.scraped, saved.rawCookies);
      return {
        ...status,
        savedAccount: toPublicAccount(saved.account),
        isNew: saved.isNew,
      };
    }

    case 'IMPORT_ALL_CURRENT_ACCOUNTS': {
      const result = await importAllCurrentAccounts(state, context);
      const status = await buildStatusResponse(
        result.state,
        context,
        result.scraped,
        result.rawCookies
      );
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

      const currentCookies = await getAllXCookies(context.storeId);

      // Optionally refresh currently logged-in saved account's cookies before switching away.
      if (state.settings.autoUpdateOnSwitch) {
        const currentMeta = extractSessionMeta(currentCookies);
        if (currentMeta.hasAuthToken) {
          const currentSaved = findMatchingAccount(state.accounts, {
            userId: currentMeta.userId || '',
            authToken: extractAuthTokenValue(currentCookies),
          });
          if (currentSaved && currentSaved.id !== targetId) {
            const refreshedCookies = filterCookiesForSave(currentCookies, {
              excludeAuthMulti: state.settings.excludeAuthMulti,
            });
            const needsScrape =
              !currentSaved.screenName || !currentSaved.displayName || !currentSaved.avatarUrl;
            const scraped = needsScrape ? await resolveBestScrapedProfile(context) : null;
            const updated = upsertAccount(state, {
              id: currentSaved.id,
              userId: currentMeta.userId || currentSaved.userId,
              screenName: currentSaved.screenName || scraped?.screenName || '',
              displayName: currentSaved.displayName || scraped?.displayName || '',
              avatarUrl: currentSaved.avatarUrl || scraped?.avatarUrl || '',
              cookies: refreshedCookies,
              preserveLastUsedAt: true,
            });
            state = updated.state;
          }
        }
      }

      const target = state.accounts.find((acc) => acc.id === targetId);
      const applyResult = await applyAccountCookies(target.cookies, context.storeId, {
        previousCookies: currentCookies,
      });

      const now = Date.now();
      state = {
        ...state,
        accounts: state.accounts.map((acc) =>
          acc.id === targetId ? { ...acc, lastUsedAt: now } : acc
        ),
      };

      await Promise.all([
        saveState(state),
        refreshXTabsAfterSwitch({
          windowId: context.windowId,
          storeId: context.storeId,
          reloadAll: state.settings.reloadAllXTabs,
        }),
      ]);

      const status = await buildStatusResponse(state, context, null, applyResult.verifiedCookies);
      return {
        ...status,
        applyResult: {
          applied: applyResult.applied,
          failed: applyResult.failed,
        },
      };
    }

    case 'PREPARE_NEW_LOGIN': {
      const currentCookies = await getAllXCookies(context.storeId);
      const currentMeta = extractSessionMeta(currentCookies);
      const matchedCurrent = currentMeta.hasAuthToken
        ? findMatchingAccount(state.accounts, {
            userId: currentMeta.userId || '',
            authToken: extractAuthTokenValue(currentCookies),
          })
        : null;
      const isAlreadySaved = Boolean(matchedCurrent);

      if (message.importAllFirst === true) {
        const imported = await importAllCurrentAccounts(state, context, {
          existingCookies: currentCookies,
        });
        state = imported.state;
      } else if (
        currentMeta.hasAuthToken &&
        (message.saveCurrentFirst || (state.settings.autoUpdateOnSwitch && isAlreadySaved))
      ) {
        const saved = await saveCurrentSessionCookies(
          state,
          context,
          {},
          {
            existingCookies: currentCookies,
            preserveExistingProfile: !message.saveCurrentFirst,
          }
        );
        state = saved.state;
      }

      // Clear local cookies only; never hit X's server-side logout endpoint so saved tokens stay valid.
      await clearAllXCookies(context.storeId, currentCookies);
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
