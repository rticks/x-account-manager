const ui = {
  accountCountPill: document.getElementById('accountCountPill'),
  toggleSettingsBtn: document.getElementById('toggleSettingsBtn'),
  mainView: document.getElementById('mainView'),
  settingsView: document.getElementById('settingsView'),
  backToMainBtn: document.getElementById('backToMainBtn'),

  sessionCard: document.getElementById('sessionCard'),
  currentAvatar: document.getElementById('currentAvatar'),
  currentDisplayName: document.getElementById('currentDisplayName'),
  currentStatusPill: document.getElementById('currentStatusPill'),
  currentSubtext: document.getElementById('currentSubtext'),
  multiImportBanner: document.getElementById('multiImportBanner'),
  multiImportText: document.getElementById('multiImportText'),
  importAllCurrentBtn: document.getElementById('importAllCurrentBtn'),

  saveCurrentBtn: document.getElementById('saveCurrentBtn'),
  refreshCurrentBtn: document.getElementById('refreshCurrentBtn'),
  newLoginBtn: document.getElementById('newLoginBtn'),

  newLoginConfirmBar: document.getElementById('newLoginConfirmBar'),
  newLoginConfirmText: document.getElementById('newLoginConfirmText'),
  confirmSaveAndNewBtn: document.getElementById('confirmSaveAndNewBtn'),
  confirmSkipAndNewBtn: document.getElementById('confirmSkipAndNewBtn'),
  cancelNewLoginBtn: document.getElementById('cancelNewLoginBtn'),

  controlsSection: document.getElementById('controlsSection'),
  searchWrap: document.getElementById('searchWrap'),
  searchInput: document.getElementById('searchInput'),
  searchHintKbd: document.getElementById('searchHintKbd'),
  clearSearchBtn: document.getElementById('clearSearchBtn'),
  filterBar: document.getElementById('filterBar'),

  accountsList: document.getElementById('accountsList'),
  emptyState: document.getElementById('emptyState'),
  noSearchResults: document.getElementById('noSearchResults'),
  resetFilterBtn: document.getElementById('resetFilterBtn'),

  settingCloseAfterSwitch: document.getElementById('settingCloseAfterSwitch'),
  settingAutoUpdate: document.getElementById('settingAutoUpdate'),
  settingReloadAll: document.getElementById('settingReloadAll'),
  settingExcludeAuthMulti: document.getElementById('settingExcludeAuthMulti'),

  exportAllBtn: document.getElementById('exportAllBtn'),
  importFileInput: document.getElementById('importFileInput'),
  importTextarea: document.getElementById('importTextarea'),
  importPasteBtn: document.getElementById('importPasteBtn'),

  editModal: document.getElementById('editModal'),
  editForm: document.getElementById('editForm'),
  editDisplayName: document.getElementById('editDisplayName'),
  editScreenName: document.getElementById('editScreenName'),
  editMemo: document.getElementById('editMemo'),
  editTags: document.getElementById('editTags'),
  existingTagChips: document.getElementById('existingTagChips'),
  cancelEditBtn: document.getElementById('cancelEditBtn'),

  toast: document.getElementById('toast'),
};

let appState = null;
let searchQuery = '';
let activeFilter = 'all'; // 'all' | 'pinned' | 'tag:<name>'
let selectedAccountId = null;
let openMenuAccountId = null;
let pendingDeleteId = null;
let editingAccountId = null;
let newLoginImportAllMode = false;
let toastTimer = null;
let isBusy = false;

async function sendAction(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response || !response.ok) {
    throw new Error(response?.error || '操作に失敗しました');
  }
  return response.data;
}

function showToast(message, kind = 'success') {
  clearTimeout(toastTimer);
  ui.toast.textContent = message;
  ui.toast.className = `toast ${kind}`;
  toastTimer = setTimeout(() => {
    ui.toast.classList.add('hidden');
  }, 3000);
}

function getInitialLabel(account) {
  const src = account?.displayName || account?.screenName || account?.userId || '@';
  return src.slice(0, 1).toUpperCase();
}

function renderAvatar(container, avatarUrl, fallbackText) {
  container.replaceChildren();
  const safeUrl = typeof avatarUrl === 'string' && avatarUrl.startsWith('https://') ? avatarUrl : '';

  if (safeUrl) {
    const img = document.createElement('img');
    img.src = safeUrl;
    img.alt = '';
    img.decoding = 'async';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => {
      container.replaceChildren();
      container.textContent = fallbackText;
    });
    container.appendChild(img);
    return;
  }

  container.textContent = fallbackText;
}

function downloadJsonFile(payload, filename) {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function formatBackupFilename(prefix = 'x-accounts-backup') {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${prefix}-${y}${m}${d}.json`;
}

function setBusy(busy) {
  isBusy = busy;
  const buttons = document.querySelectorAll('button');
  for (const btn of buttons) {
    if (btn.id === 'toggleSettingsBtn' || btn.id === 'backToMainBtn') continue;
    if (busy) {
      if (!btn.disabled) {
        btn.dataset.busyLock = '1';
        btn.disabled = true;
      }
    } else if (btn.dataset.busyLock === '1') {
      delete btn.dataset.busyLock;
      btn.disabled = false;
    }
  }
}

function isCurrentAccount(account) {
  const current = appState?.current;
  if (!current?.isLoggedIn) return false;
  if (current.savedAccountId && current.savedAccountId === account.id) return true;
  return Boolean(current.userId && account.userId === current.userId);
}

function collectAllTags(accounts) {
  const seen = new Map();
  for (const acc of accounts || []) {
    for (const tag of acc.tags || []) {
      const key = tag.toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, tag);
      }
    }
  }
  return Array.from(seen.values());
}

function getFilteredAccounts() {
  const accounts = appState?.accounts || [];
  return accounts.filter((acc) => {
    if (activeFilter === 'pinned' && !acc.pinned) return false;
    if (activeFilter.startsWith('tag:')) {
      const targetTag = activeFilter.slice(4).toLowerCase();
      const hasTag = (acc.tags || []).some((t) => t.toLowerCase() === targetTag);
      if (!hasTag) return false;
    }
    if (!searchQuery) return true;
    const q = searchQuery.toLowerCase();
    const fields = [
      acc.displayName || '',
      acc.screenName ? `@${acc.screenName}` : '',
      acc.memo || '',
      acc.userId || '',
      ...(acc.tags || []).map((t) => `#${t}`),
    ];
    return fields.some((field) => field.toLowerCase().includes(q));
  });
}

function renderCurrentSession() {
  const current = appState.current;
  const savedMatch = current.savedAccountId
    ? appState.accounts.find((a) => a.id === current.savedAccountId)
    : null;
  const scraped = current.scrapedProfile;

  ui.newLoginConfirmBar.classList.add('hidden');

  const unsavedMulti = current.unsavedMultiAccountCount || 0;
  const multiCount = current.multiAccountCount || 0;
  const showMultiBanner = current.isLoggedIn && multiCount >= 2 && unsavedMulti > 0;
  ui.multiImportBanner.classList.toggle('hidden', !showMultiBanner);
  if (showMultiBanner) {
    ui.multiImportText.textContent = `未保存 ${unsavedMulti}件`;
    ui.importAllCurrentBtn.textContent = `全${multiCount}件を取込`;
  }

  const useCompact = Boolean(current.isLoggedIn && savedMatch && !showMultiBanner);
  ui.sessionCard.classList.toggle('compact', useCompact);

  if (!current.isLoggedIn) {
    renderAvatar(ui.currentAvatar, '', '@');
    ui.currentDisplayName.textContent = '未ログイン';
    ui.currentStatusPill.className = 'status-pill hidden';
    ui.currentSubtext.textContent = '';
    ui.currentSubtext.classList.add('hidden');
    ui.saveCurrentBtn.classList.add('hidden');
    ui.refreshCurrentBtn.classList.add('hidden');
    return;
  }

  const displayName =
    savedMatch?.displayName ||
    scraped?.displayName ||
    (savedMatch?.screenName ? `@${savedMatch.screenName}` : '') ||
    (scraped?.screenName ? `@${scraped.screenName}` : '') ||
    'ログイン中';

  const screenName = savedMatch?.screenName || scraped?.screenName || '';
  const avatarUrl = savedMatch?.avatarUrl || scraped?.avatarUrl || '';
  const fallbackInitial = (displayName || screenName || '@').slice(0, 1).toUpperCase();

  renderAvatar(ui.currentAvatar, avatarUrl, fallbackInitial);
  ui.currentDisplayName.textContent = displayName;

  if (savedMatch) {
    ui.currentStatusPill.textContent = '';
    ui.currentStatusPill.className = 'status-pill hidden';
    ui.saveCurrentBtn.classList.add('hidden');
    ui.refreshCurrentBtn.classList.remove('hidden');
  } else {
    ui.currentStatusPill.textContent = '未保存';
    ui.currentStatusPill.className = 'status-pill unsaved';
    ui.saveCurrentBtn.classList.remove('hidden');
    ui.refreshCurrentBtn.classList.add('hidden');
  }

  const subtext = screenName ? `@${screenName}` : '';
  ui.currentSubtext.textContent = subtext;
  ui.currentSubtext.classList.toggle('hidden', !subtext);
}

function updateSearchAffordances() {
  const hasQuery = searchQuery.length > 0;
  ui.clearSearchBtn.classList.toggle('hidden', !hasQuery);
  ui.searchHintKbd.classList.toggle('hidden', hasQuery);
}

function renderControls() {
  const accounts = appState.accounts || [];
  const allTags = collectAllTags(accounts);
  const hasPins = accounts.some((a) => a.pinned);

  // Reset stale tag filter if tag no longer exists
  if (activeFilter.startsWith('tag:')) {
    const target = activeFilter.slice(4).toLowerCase();
    if (!allTags.some((t) => t.toLowerCase() === target)) {
      activeFilter = 'all';
    }
  } else if (activeFilter === 'pinned' && !hasPins) {
    activeFilter = 'all';
  }

  const showSearch = accounts.length >= 2;
  const showFilters = accounts.length >= 2 && (hasPins || allTags.length > 0);
  ui.controlsSection.classList.toggle('hidden', !showSearch && !showFilters);
  ui.searchWrap.classList.toggle('hidden', !showSearch);
  ui.filterBar.classList.toggle('hidden', !showFilters);

  updateSearchAffordances();

  if (!showFilters) {
    ui.filterBar.replaceChildren();
    return;
  }

  const chips = [{ id: 'all', label: 'すべて' }];
  if (hasPins) {
    chips.push({ id: 'pinned', label: '★' });
  }
  for (const tag of allTags) {
    chips.push({ id: `tag:${tag}`, label: `#${tag}` });
  }

  const frag = document.createDocumentFragment();
  for (const chip of chips) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.role = 'tab';
    const isActive = activeFilter.toLowerCase() === chip.id.toLowerCase();
    btn.className = `filter-chip${isActive ? ' active' : ''}`;
    btn.setAttribute('aria-selected', String(isActive));
    btn.textContent = chip.label;
    btn.addEventListener('click', () => {
      activeFilter = chip.id;
      openMenuAccountId = null;
      renderControls();
      renderAccountsList();
    });
    frag.appendChild(btn);
  }
  ui.filterBar.replaceChildren(frag);
}

function createSwapIconSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  const path = document.createElementNS(ns, 'path');
  path.setAttribute(
    'd',
    'M2.5 5.2H13.5M10.5 2.5L13.5 5.2L10.5 7.9M13.5 10.8H2.5M5.5 8.1L2.5 10.8L5.5 13.5'
  );
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.35');
  path.setAttribute('stroke-linecap', 'square');
  path.setAttribute('stroke-linejoin', 'miter');
  svg.appendChild(path);
  return svg;
}

function createKebabItem(icon, label, extraClass, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `kebab-item${extraClass ? ` ${extraClass}` : ''}`;

  const iconSpan = document.createElement('span');
  iconSpan.textContent = icon;
  iconSpan.setAttribute('aria-hidden', 'true');
  const textSpan = document.createElement('span');
  textSpan.textContent = label;

  btn.appendChild(iconSpan);
  btn.appendChild(textSpan);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenuAccountId = null;
    onClick();
  });
  return btn;
}

function renderAccountCard(account) {
  const isCurrent = isCurrentAccount(account);
  const isSelected = selectedAccountId === account.id;

  const card = document.createElement('article');
  card.className = `account-card${isCurrent ? ' active' : ''}${isSelected ? ' kb-selected' : ''}`;
  card.dataset.accountId = account.id;

  const row = document.createElement('div');
  row.className = 'account-card-row';

  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.setAttribute('aria-hidden', 'true');
  renderAvatar(avatar, account.avatarUrl, getInitialLabel(account));
  row.appendChild(avatar);

  const main = document.createElement('div');
  main.className = 'account-main';
  main.title = isCurrent ? '現在使用中のアカウント' : 'クリックしてこのアカウントに切り替え';
  main.addEventListener('click', () => {
    selectedAccountId = account.id;
    if (!isCurrent) {
      handleSwitchAccount(account.id);
    } else {
      renderAccountsList();
    }
  });

  // Line 1: Pin mark + Display Name + Tags
  const line1 = document.createElement('div');
  line1.className = 'account-line-1';

  if (account.pinned) {
    const pin = document.createElement('span');
    pin.className = 'pin-mark';
    pin.textContent = '★';
    pin.title = 'ピン留め';
    line1.appendChild(pin);
  }

  const nameEl = document.createElement('span');
  nameEl.className = 'account-name';
  nameEl.textContent =
    account.displayName ||
    (account.screenName ? `@${account.screenName}` : 'アカウント');
  line1.appendChild(nameEl);

  for (const tag of (account.tags || []).slice(0, 2)) {
    const tagPill = document.createElement('span');
    tagPill.className = 'tag-pill';
    tagPill.textContent = `#${tag}`;
    line1.appendChild(tagPill);
  }
  main.appendChild(line1);

  // Line 2: @handle + optional memo (never display raw numeric userId)
  if (account.screenName || account.memo) {
    const line2 = document.createElement('div');
    line2.className = 'account-line-2';

    if (account.screenName) {
      const handleEl = document.createElement('span');
      handleEl.className = 'account-handle';
      handleEl.textContent = `@${account.screenName}`;
      line2.appendChild(handleEl);
    }

    if (account.memo) {
      const memoEl = document.createElement('span');
      memoEl.className = 'memo-inline';
      memoEl.textContent = account.memo;
      line2.appendChild(memoEl);
    }
    main.appendChild(line2);
  }
  row.appendChild(main);

  // Right actions: Switch swap icon button (or minimal active indicator) + Kebab menu trigger
  const actions = document.createElement('div');
  actions.className = 'account-actions';

  if (isCurrent) {
    const badge = document.createElement('span');
    badge.className = 'active-indicator';
    badge.title = '使用中';
    const dot = document.createElement('span');
    dot.className = 'active-dot';
    dot.setAttribute('aria-hidden', 'true');
    badge.appendChild(dot);
    const badgeText = document.createElement('span');
    badgeText.textContent = '使用中';
    badge.appendChild(badgeText);
    actions.appendChild(badge);
  } else {
    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.className = 'row-switch-btn';
    switchBtn.title = 'このアカウントに切り替え';
    switchBtn.setAttribute('aria-label', '切り替え');
    switchBtn.appendChild(createSwapIconSvg());
    switchBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      handleSwitchAccount(account.id);
    });
    actions.appendChild(switchBtn);
  }

  const kebabBtn = document.createElement('button');
  kebabBtn.type = 'button';
  kebabBtn.className = 'kebab-btn';
  kebabBtn.textContent = '⋯';
  kebabBtn.title = 'メニューを開く';
  kebabBtn.setAttribute('aria-label', 'メニューを開く');
  kebabBtn.setAttribute('aria-expanded', String(openMenuAccountId === account.id));
  kebabBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenuAccountId = openMenuAccountId === account.id ? null : account.id;
    renderAccountsList();
  });
  actions.appendChild(kebabBtn);

  row.appendChild(actions);
  card.appendChild(row);

  if (openMenuAccountId === account.id) {
    const menu = document.createElement('div');
    menu.className = 'kebab-menu';
    menu.setAttribute('role', 'menu');
    menu.addEventListener('click', (e) => e.stopPropagation());

    menu.appendChild(
      createKebabItem(
        account.pinned ? '☆' : '★',
        account.pinned ? 'ピン留めを解除' : '上部にピン留め',
        '',
        () => {
          renderAccountsList();
          handleTogglePin(account);
        }
      )
    );
    menu.appendChild(
      createKebabItem('✎', '表示名・メモ・タグ編集', '', () => {
        renderAccountsList();
        openEditModal(account);
      })
    );
    menu.appendChild(
      createKebabItem('↓', 'JSONエクスポート', '', () => {
        renderAccountsList();
        handleExportSingle(account);
      })
    );
    menu.appendChild(
      createKebabItem('✕', 'アカウントを削除', 'danger', () => {
        pendingDeleteId = account.id;
        renderAccountsList();
      })
    );
    card.appendChild(menu);
  }

  if (pendingDeleteId === account.id) {
    const confirmBar = document.createElement('div');
    confirmBar.className = 'delete-confirm-bar';

    const label = document.createElement('span');
    label.textContent = 'この保存データを削除しますか？';
    confirmBar.appendChild(label);

    const btns = document.createElement('div');
    btns.className = 'delete-confirm-btns';

    const yesBtn = document.createElement('button');
    yesBtn.type = 'button';
    yesBtn.className = 'btn btn-danger btn-sm';
    yesBtn.textContent = '削除する';
    yesBtn.addEventListener('click', () => handleDeleteAccount(account.id));

    const noBtn = document.createElement('button');
    noBtn.type = 'button';
    noBtn.className = 'btn btn-ghost btn-sm';
    noBtn.textContent = 'キャンセル';
    noBtn.addEventListener('click', () => {
      pendingDeleteId = null;
      renderAccountsList();
    });

    btns.appendChild(yesBtn);
    btns.appendChild(noBtn);
    confirmBar.appendChild(btns);
    card.appendChild(confirmBar);
  }

  return card;
}

function renderAccountsList() {
  const accounts = appState.accounts || [];
  ui.accountCountPill.textContent = String(accounts.length);

  if (accounts.length === 0) {
    selectedAccountId = null;
    ui.accountsList.replaceChildren();
    ui.emptyState.classList.remove('hidden');
    ui.noSearchResults.classList.add('hidden');
    return;
  }

  ui.emptyState.classList.add('hidden');
  const filtered = getFilteredAccounts();

  if (filtered.length === 0) {
    selectedAccountId = null;
    ui.accountsList.replaceChildren();
    ui.noSearchResults.classList.remove('hidden');
    return;
  }

  if (!selectedAccountId || !filtered.some((a) => a.id === selectedAccountId)) {
    selectedAccountId = filtered[0].id;
  }

  ui.noSearchResults.classList.add('hidden');

  const fragment = document.createDocumentFragment();
  for (const acc of filtered) {
    fragment.appendChild(renderAccountCard(acc));
  }
  ui.accountsList.replaceChildren(fragment);

  if (openMenuAccountId) {
    const menu = ui.accountsList.querySelector('.kebab-menu');
    const card = menu?.closest('.account-card');
    if (menu && card) {
      const viewRect = ui.mainView.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      const overflowsBottom = menuRect.bottom > viewRect.bottom - 4;
      const fitsAbove = cardRect.top - menuRect.height >= viewRect.top + 4;
      if (overflowsBottom && fitsAbove) {
        menu.classList.add('flip-up');
      }
    }
  }
}

function renderSettings() {
  const s = appState.settings;
  ui.settingCloseAfterSwitch.checked = s.closePopupOnSwitch !== false;
  ui.settingAutoUpdate.checked = Boolean(s.autoUpdateOnSwitch);
  ui.settingReloadAll.checked = Boolean(s.reloadAllXTabs);
  ui.settingExcludeAuthMulti.checked = Boolean(s.excludeAuthMulti);
}

function renderAll() {
  if (!appState) return;
  renderCurrentSession();
  renderControls();
  renderAccountsList();
  renderSettings();
}

async function refreshStatus() {
  appState = await sendAction('GET_STATUS');
  renderAll();
}

async function handleSaveCurrent(showMessage = true) {
  if (isBusy) return;
  setBusy(true);
  try {
    const data = await sendAction('SAVE_CURRENT_ACCOUNT');
    appState = data;
    renderAll();
    if (showMessage) {
      showToast(data.isNew ? '現在のアカウントを保存しました' : 'Cookieを更新しました');
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleImportAllCurrent() {
  if (isBusy) return;
  setBusy(true);
  try {
    const data = await sendAction('IMPORT_ALL_CURRENT_ACCOUNTS');
    appState = data;
    renderAll();
    let msg = `一括インポート完了: 新規 ${data.importedCount}件 / 更新 ${data.updatedCount}件`;
    if (data.skippedInvalidCount > 0) {
      msg += ` / 無効スキップ ${data.skippedInvalidCount}件`;
    }
    showToast(msg, data.importedCount + data.updatedCount > 0 ? 'success' : 'error');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleSwitchAccount(accountId) {
  if (isBusy) return;
  setBusy(true);
  try {
    appState = await sendAction('SWITCH_ACCOUNT', { accountId });
    pendingDeleteId = null;
    openMenuAccountId = null;
    renderAll();
    showToast('アカウントを切り替えました');
    if (appState.settings?.closePopupOnSwitch !== false) {
      setTimeout(() => window.close(), 120);
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function executeNewLogin({ saveCurrentFirst = false, importAllFirst = false } = {}) {
  if (isBusy) return;
  setBusy(true);
  try {
    appState = await sendAction('PREPARE_NEW_LOGIN', { saveCurrentFirst, importAllFirst });
    openMenuAccountId = null;
    renderAll();
    showToast('ログイン画面を開きました');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

function handleNewLoginClick() {
  if (!appState) return;
  const { isLoggedIn, savedAccountId, multiAccountCount = 0, unsavedMultiAccountCount = 0 } =
    appState.current;

  const hasUnsavedActive = isLoggedIn && !savedAccountId;
  const hasUnsavedMulti = isLoggedIn && unsavedMultiAccountCount > 0;

  if (hasUnsavedActive || hasUnsavedMulti) {
    if (multiCountAtLeastTwo(multiAccountCount) && hasUnsavedMulti) {
      newLoginImportAllMode = true;
      ui.newLoginConfirmText.textContent = `未保存が ${unsavedMultiAccountCount}件 あります。`;
      ui.confirmSaveAndNewBtn.textContent = `全${multiAccountCount}件を保存して進む`;
    } else {
      newLoginImportAllMode = false;
      ui.newLoginConfirmText.textContent = '現在のアカウントが未保存です。';
      ui.confirmSaveAndNewBtn.textContent = '保存して進む';
    }
    ui.newLoginConfirmBar.classList.remove('hidden');
    return;
  }

  executeNewLogin({ saveCurrentFirst: false, importAllFirst: false });
}

function multiCountAtLeastTwo(count) {
  return typeof count === 'number' && count >= 2;
}

async function handleTogglePin(account) {
  if (isBusy) return;
  setBusy(true);
  try {
    appState = await sendAction('UPDATE_ACCOUNT_META', {
      accountId: account.id,
      pinned: !account.pinned,
    });
    renderAll();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleDeleteAccount(accountId) {
  if (isBusy) return;
  setBusy(true);
  try {
    appState = await sendAction('DELETE_ACCOUNT', { accountId });
    pendingDeleteId = null;
    openMenuAccountId = null;
    renderAll();
    showToast('アカウントを削除しました');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

function renderEditTagSuggestions(currentTagsValue) {
  const allTags = collectAllTags(appState?.accounts || []);
  if (allTags.length === 0) {
    ui.existingTagChips.classList.add('hidden');
    ui.existingTagChips.replaceChildren();
    return;
  }

  const currentSet = new Set(
    String(currentTagsValue || '')
      .split(/[,、\s\u3000]+/)
      .map((s) => s.trim().replace(/^#+/, '').toLowerCase())
      .filter(Boolean)
  );

  const available = allTags.filter((t) => !currentSet.has(t.toLowerCase()));
  if (available.length === 0) {
    ui.existingTagChips.classList.add('hidden');
    ui.existingTagChips.replaceChildren();
    return;
  }

  ui.existingTagChips.classList.remove('hidden');
  const frag = document.createDocumentFragment();
  for (const tag of available) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'modal-tag-btn';
    btn.textContent = `+ #${tag}`;
    btn.addEventListener('click', () => {
      const existing = ui.editTags.value.trim();
      ui.editTags.value = existing ? `${existing}, ${tag}` : tag;
      renderEditTagSuggestions(ui.editTags.value);
    });
    frag.appendChild(btn);
  }
  ui.existingTagChips.replaceChildren(frag);
}

function openEditModal(account) {
  editingAccountId = account.id;
  ui.editDisplayName.value = account.displayName || '';
  ui.editScreenName.value = account.screenName || '';
  ui.editMemo.value = account.memo || '';
  ui.editTags.value = (account.tags || []).join(', ');
  renderEditTagSuggestions(ui.editTags.value);
  ui.editModal.classList.remove('hidden');
  ui.editDisplayName.focus();
}

function closeEditModal() {
  editingAccountId = null;
  ui.editModal.classList.add('hidden');
}

async function handleEditSubmit(event) {
  event.preventDefault();
  if (!editingAccountId || isBusy) return;
  setBusy(true);
  try {
    appState = await sendAction('UPDATE_ACCOUNT_META', {
      accountId: editingAccountId,
      displayName: ui.editDisplayName.value,
      screenName: ui.editScreenName.value,
      memo: ui.editMemo.value,
      tags: ui.editTags.value,
    });
    closeEditModal();
    renderAll();
    showToast('アカウント情報を更新しました');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleSettingChange() {
  if (isBusy) return;
  setBusy(true);
  try {
    appState = await sendAction('UPDATE_SETTINGS', {
      settings: {
        closePopupOnSwitch: ui.settingCloseAfterSwitch.checked,
        autoUpdateOnSwitch: ui.settingAutoUpdate.checked,
        reloadAllXTabs: ui.settingReloadAll.checked,
        excludeAuthMulti: ui.settingExcludeAuthMulti.checked,
      },
    });
    renderAll();
    showToast('設定を保存しました');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function handleExportAll() {
  try {
    const payload = await sendAction('EXPORT_DATA');
    if (!payload.accounts || payload.accounts.length === 0) {
      showToast('エクスポートするアカウントがありません', 'error');
      return;
    }
    downloadJsonFile(payload, formatBackupFilename());
    showToast(`${payload.accounts.length}件のアカウントをエクスポートしました`);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleExportSingle(account) {
  try {
    const payload = await sendAction('EXPORT_DATA', { accountId: account.id });
    const slug = account.screenName || account.userId || 'account';
    downloadJsonFile(payload, formatBackupFilename(`x-account-${slug}`));
    showToast('JSONをエクスポートしました');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function importJsonText(rawText) {
  if (isBusy) return;
  const trimmed = rawText.trim();
  if (!trimmed) {
    showToast('JSONを入力してください', 'error');
    return;
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    showToast('JSONの形式が正しくありません', 'error');
    return;
  }

  setBusy(true);
  try {
    const data = await sendAction('IMPORT_DATA', { payload: parsed });
    appState = data;
    renderAll();
    ui.importTextarea.value = '';
    const summary = `追加 ${data.importedCount}件 / 更新 ${data.updatedCount}件` +
      (data.skippedCount > 0 ? ` / スキップ ${data.skippedCount}件` : '');
    showToast(`インポート完了: ${summary}`, data.importedCount + data.updatedCount > 0 ? 'success' : 'error');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

function toggleSettingsView(showSettings) {
  openMenuAccountId = null;
  ui.mainView.classList.toggle('hidden', showSettings);
  ui.settingsView.classList.toggle('hidden', !showSettings);
  ui.toggleSettingsBtn.setAttribute('aria-expanded', String(showSettings));
}

function moveKeyboardSelection(delta) {
  const filtered = getFilteredAccounts();
  if (filtered.length === 0) return;

  const currentIdx = filtered.findIndex((a) => a.id === selectedAccountId);
  const nextIdx =
    currentIdx < 0
      ? delta > 0
        ? 0
        : filtered.length - 1
      : (currentIdx + delta + filtered.length) % filtered.length;

  selectedAccountId = filtered[nextIdx].id;

  const prevSelected = ui.accountsList.querySelector('.account-card.kb-selected');
  if (prevSelected && prevSelected.dataset.accountId !== selectedAccountId) {
    prevSelected.classList.remove('kb-selected');
  }

  let card = ui.accountsList.querySelector(
    `[data-account-id="${CSS.escape(selectedAccountId)}"]`
  );
  if (card) {
    card.classList.add('kb-selected');
  } else {
    renderAccountsList();
    card = ui.accountsList.querySelector(
      `[data-account-id="${CSS.escape(selectedAccountId)}"]`
    );
  }
  card?.scrollIntoView({ block: 'nearest' });
}

function handleKeydown(event) {
  if (!appState) return;
  const tag = event.target?.tagName;
  const isTyping = tag === 'INPUT' || tag === 'TEXTAREA';
  const modalOpen = !ui.editModal.classList.contains('hidden');
  const settingsOpen = !ui.settingsView.classList.contains('hidden');

  if (event.key === 'Escape') {
    if (modalOpen) {
      event.preventDefault();
      closeEditModal();
      return;
    }
    if (openMenuAccountId) {
      event.preventDefault();
      openMenuAccountId = null;
      renderAccountsList();
      return;
    }
    if (!ui.newLoginConfirmBar.classList.contains('hidden')) {
      event.preventDefault();
      ui.newLoginConfirmBar.classList.add('hidden');
      return;
    }
    if (pendingDeleteId) {
      event.preventDefault();
      pendingDeleteId = null;
      renderAccountsList();
      return;
    }
    if (settingsOpen) {
      event.preventDefault();
      toggleSettingsView(false);
      return;
    }
    if (searchQuery) {
      event.preventDefault();
      searchQuery = '';
      ui.searchInput.value = '';
      updateSearchAffordances();
      renderAccountsList();
      return;
    }
    return;
  }

  if (modalOpen || settingsOpen) return;

  if (event.key === '/' && !isTyping && !ui.searchWrap.classList.contains('hidden')) {
    event.preventDefault();
    ui.searchInput.focus();
    ui.searchInput.select();
    return;
  }

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    moveKeyboardSelection(1);
    return;
  }

  if (event.key === 'ArrowUp') {
    event.preventDefault();
    moveKeyboardSelection(-1);
    return;
  }

  const isInteractive = Boolean(
    event.target?.closest?.('button, a, [role="button"], [role="menuitem"], summary')
  );
  if (event.key === 'Enter' && !isInteractive && (!isTyping || event.target === ui.searchInput)) {
    const filtered = getFilteredAccounts();
    if (filtered.length === 0) return;

    let target = filtered.find((a) => a.id === selectedAccountId) || filtered[0];
    if (isCurrentAccount(target)) {
      if (event.target === ui.searchInput) {
        const firstSwitchable = filtered.find((a) => !isCurrentAccount(a));
        if (!firstSwitchable) return;
        target = firstSwitchable;
      } else {
        return;
      }
    }

    event.preventDefault();
    handleSwitchAccount(target.id);
  }
}

function bindEvents() {
  ui.toggleSettingsBtn.addEventListener('click', () => {
    const isHidden = ui.settingsView.classList.contains('hidden');
    toggleSettingsView(isHidden);
  });
  ui.backToMainBtn.addEventListener('click', () => toggleSettingsView(false));

  ui.saveCurrentBtn.addEventListener('click', () => handleSaveCurrent(true));
  ui.refreshCurrentBtn.addEventListener('click', () => handleSaveCurrent(true));
  ui.importAllCurrentBtn.addEventListener('click', handleImportAllCurrent);
  ui.newLoginBtn.addEventListener('click', handleNewLoginClick);

  ui.confirmSaveAndNewBtn.addEventListener('click', () => {
    if (newLoginImportAllMode) {
      executeNewLogin({ importAllFirst: true });
    } else {
      executeNewLogin({ saveCurrentFirst: true });
    }
  });
  ui.confirmSkipAndNewBtn.addEventListener('click', () =>
    executeNewLogin({ saveCurrentFirst: false, importAllFirst: false })
  );
  ui.cancelNewLoginBtn.addEventListener('click', () => {
    ui.newLoginConfirmBar.classList.add('hidden');
  });

  ui.searchInput.addEventListener('input', (e) => {
    searchQuery = e.target.value.trim();
    updateSearchAffordances();
    renderAccountsList();
  });
  ui.clearSearchBtn.addEventListener('click', () => {
    searchQuery = '';
    ui.searchInput.value = '';
    updateSearchAffordances();
    renderAccountsList();
    ui.searchInput.focus();
  });
  ui.resetFilterBtn.addEventListener('click', () => {
    searchQuery = '';
    activeFilter = 'all';
    ui.searchInput.value = '';
    renderControls();
    renderAccountsList();
  });

  ui.settingCloseAfterSwitch.addEventListener('change', handleSettingChange);
  ui.settingAutoUpdate.addEventListener('change', handleSettingChange);
  ui.settingReloadAll.addEventListener('change', handleSettingChange);
  ui.settingExcludeAuthMulti.addEventListener('change', handleSettingChange);

  ui.exportAllBtn.addEventListener('click', handleExportAll);
  ui.importFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      await importJsonText(text);
    } finally {
      e.target.value = '';
    }
  });
  ui.importPasteBtn.addEventListener('click', () => importJsonText(ui.importTextarea.value));

  ui.editForm.addEventListener('submit', handleEditSubmit);
  ui.editTags.addEventListener('input', () => renderEditTagSuggestions(ui.editTags.value));
  ui.cancelEditBtn.addEventListener('click', closeEditModal);
  ui.editModal.addEventListener('click', (e) => {
    if (e.target === ui.editModal) closeEditModal();
  });

  document.addEventListener('click', () => {
    if (openMenuAccountId) {
      openMenuAccountId = null;
      renderAccountsList();
    }
  });
  document.addEventListener('keydown', handleKeydown);
}

bindEvents();
refreshStatus().catch((err) => {
  showToast(err.message, 'error');
});
