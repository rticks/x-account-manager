const ui = {
  accountCountPill: document.getElementById('accountCountPill'),
  toggleSettingsBtn: document.getElementById('toggleSettingsBtn'),
  mainView: document.getElementById('mainView'),
  settingsView: document.getElementById('settingsView'),
  backToMainBtn: document.getElementById('backToMainBtn'),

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
  confirmSaveAndNewBtn: document.getElementById('confirmSaveAndNewBtn'),
  confirmSkipAndNewBtn: document.getElementById('confirmSkipAndNewBtn'),
  cancelNewLoginBtn: document.getElementById('cancelNewLoginBtn'),

  searchSection: document.getElementById('searchSection'),
  searchInput: document.getElementById('searchInput'),
  accountsList: document.getElementById('accountsList'),
  emptyState: document.getElementById('emptyState'),
  noSearchResults: document.getElementById('noSearchResults'),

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
  cancelEditBtn: document.getElementById('cancelEditBtn'),

  toast: document.getElementById('toast'),
};

let appState = null;
let searchQuery = '';
let pendingDeleteId = null;
let editingAccountId = null;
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
  const src = account?.displayName || account?.screenName || account?.userId || 'X';
  return src.slice(0, 1).toUpperCase();
}

function renderAvatar(container, avatarUrl, fallbackText) {
  container.replaceChildren();
  const safeUrl = typeof avatarUrl === 'string' && avatarUrl.startsWith('https://') ? avatarUrl : '';

  if (safeUrl) {
    const img = document.createElement('img');
    img.src = safeUrl;
    img.alt = '';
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
    if (btn.id !== 'toggleSettingsBtn' && btn.id !== 'backToMainBtn') {
      btn.disabled = busy;
    }
  }
}

function renderCurrentSession() {
  const current = appState.current;
  const savedMatch = current.savedAccountId
    ? appState.accounts.find((a) => a.id === current.savedAccountId)
    : null;
  const scraped = current.scrapedProfile;

  ui.newLoginConfirmBar.classList.add('hidden');
  const showMultiBanner = current.isLoggedIn && (current.multiAccountCount || 0) >= 2;
  ui.multiImportBanner.classList.toggle('hidden', !showMultiBanner);
  if (showMultiBanner) {
    const total = current.multiAccountCount;
    const unsaved = current.unsavedMultiAccountCount || 0;
    ui.multiImportText.textContent =
      unsaved > 0
        ? `Xで現在 ${total} 件のアカウントに同時ログイン中です（未保存 ${unsaved} 件）`
        : `Xで現在 ${total} 件のアカウントに同時ログイン中です（すべて保存済み）`;
    ui.importAllCurrentBtn.textContent =
      unsaved > 0
        ? `ログイン中の全 ${total} 件を一括インポート`
        : `全 ${total} 件を一括更新`;
  }

  if (!current.isLoggedIn) {
    renderAvatar(ui.currentAvatar, '', 'X');
    ui.currentDisplayName.textContent = '未ログイン';
    ui.currentStatusPill.textContent = '未ログイン';
    ui.currentStatusPill.className = 'status-pill logged-out';
    ui.currentSubtext.textContent = '保存済みアカウントを選択するか「+ 新規ログイン」を実行';
    ui.saveCurrentBtn.classList.add('hidden');
    ui.refreshCurrentBtn.classList.add('hidden');
    return;
  }

  const displayName =
    scraped?.displayName ||
    savedMatch?.displayName ||
    (scraped?.screenName ? `@${scraped.screenName}` : '') ||
    (savedMatch?.screenName ? `@${savedMatch.screenName}` : '') ||
    (current.userId ? `ID: ${current.userId}` : 'ログイン中');

  const screenName = scraped?.screenName || savedMatch?.screenName || '';
  const avatarUrl = scraped?.avatarUrl || savedMatch?.avatarUrl || '';
  const fallbackInitial = (displayName || screenName || 'X').slice(0, 1).toUpperCase();

  renderAvatar(ui.currentAvatar, avatarUrl, fallbackInitial);
  ui.currentDisplayName.textContent = displayName;

  if (savedMatch) {
    ui.currentStatusPill.textContent = '保存済み';
    ui.currentStatusPill.className = 'status-pill saved';
    ui.saveCurrentBtn.classList.add('hidden');
    ui.refreshCurrentBtn.classList.remove('hidden');
  } else {
    ui.currentStatusPill.textContent = '未保存';
    ui.currentStatusPill.className = 'status-pill unsaved';
    ui.saveCurrentBtn.classList.remove('hidden');
    ui.refreshCurrentBtn.classList.add('hidden');
  }

  const subParts = [];
  if (screenName) subParts.push(`@${screenName}`);
  if (current.userId) subParts.push(`ID: ${current.userId}`);
  subParts.push(`Cookie ${current.cookieCount}件`);
  ui.currentSubtext.textContent = subParts.join(' ・ ');
}

function matchesSearch(account, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  const fields = [
    account.displayName || '',
    account.screenName ? `@${account.screenName}` : '',
    account.memo || '',
    account.userId || '',
  ];
  return fields.some((field) => field.toLowerCase().includes(q));
}

function createMiniActionButton(text, title, extraClass, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `mini-btn${extraClass ? ` ${extraClass}` : ''}`;
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.textContent = text;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function renderAccountCard(account) {
  const isCurrent =
    appState.current.isLoggedIn &&
    ((appState.current.savedAccountId && appState.current.savedAccountId === account.id) ||
      (appState.current.userId && account.userId === appState.current.userId));

  const card = document.createElement('article');
  card.className = `account-card${isCurrent ? ' active' : ''}`;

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
  if (!isCurrent) {
    main.addEventListener('click', () => handleSwitchAccount(account.id));
  }

  const nameRow = document.createElement('div');
  nameRow.className = 'account-name-row';

  const nameEl = document.createElement('span');
  nameEl.className = 'account-name';
  nameEl.textContent =
    account.displayName ||
    (account.screenName ? `@${account.screenName}` : '') ||
    (account.userId ? `ID: ${account.userId}` : '保存済みアカウント');
  nameRow.appendChild(nameEl);

  if (isCurrent) {
    const activePill = document.createElement('span');
    activePill.className = 'active-pill';
    activePill.textContent = '使用中';
    nameRow.appendChild(activePill);
  }
  main.appendChild(nameRow);

  const handleEl = document.createElement('div');
  handleEl.className = 'account-handle';
  const handleParts = [];
  if (account.screenName) handleParts.push(`@${account.screenName}`);
  if (account.userId) handleParts.push(`ID: ${account.userId}`);
  handleEl.textContent = handleParts.join(' ・ ') || '詳細未取得（切替後に自動取得）';
  main.appendChild(handleEl);

  if (account.memo || account.cookieCount > 0) {
    const metaRow = document.createElement('div');
    metaRow.className = 'account-meta-row';
    if (account.memo) {
      const memoBadge = document.createElement('span');
      memoBadge.className = 'memo-badge';
      memoBadge.textContent = account.memo;
      metaRow.appendChild(memoBadge);
    }
    const cookieBadge = document.createElement('span');
    cookieBadge.className = 'cookie-badge';
    cookieBadge.textContent = `${account.cookieCount} Cookie`;
    metaRow.appendChild(cookieBadge);
    main.appendChild(metaRow);
  }

  row.appendChild(main);

  const actions = document.createElement('div');
  actions.className = 'account-actions';

  const switchBtn = document.createElement('button');
  switchBtn.type = 'button';
  switchBtn.className = isCurrent ? 'btn btn-ghost btn-sm' : 'btn btn-primary btn-sm';
  switchBtn.textContent = isCurrent ? '使用中' : '切替';
  switchBtn.disabled = isCurrent;
  switchBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    handleSwitchAccount(account.id);
  });
  actions.appendChild(switchBtn);

  actions.appendChild(
    createMiniActionButton(
      account.pinned ? '★' : '☆',
      account.pinned ? 'ピン留め解除' : '上部にピン留め',
      account.pinned ? 'pinned' : '',
      () => handleTogglePin(account)
    )
  );
  actions.appendChild(
    createMiniActionButton('✎', '表示名・メモを編集', '', () => openEditModal(account))
  );
  actions.appendChild(
    createMiniActionButton('↓', 'このアカウントをJSONエクスポート', '', () =>
      handleExportSingle(account)
    )
  );
  actions.appendChild(
    createMiniActionButton('✕', 'アカウントを削除', 'danger', () => {
      pendingDeleteId = pendingDeleteId === account.id ? null : account.id;
      renderAccountsList();
    })
  );

  row.appendChild(actions);
  card.appendChild(row);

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
  ui.accountCountPill.textContent = `${accounts.length}件`;
  ui.searchSection.classList.toggle('hidden', accounts.length < 2);

  if (accounts.length === 0) {
    ui.accountsList.replaceChildren();
    ui.emptyState.classList.remove('hidden');
    ui.noSearchResults.classList.add('hidden');
    return;
  }

  ui.emptyState.classList.add('hidden');
  const filtered = accounts.filter((acc) => matchesSearch(acc, searchQuery));

  if (filtered.length === 0) {
    ui.accountsList.replaceChildren();
    ui.noSearchResults.classList.remove('hidden');
    return;
  }

  ui.noSearchResults.classList.add('hidden');
  const fragment = document.createDocumentFragment();
  for (const acc of filtered) {
    fragment.appendChild(renderAccountCard(acc));
  }
  ui.accountsList.replaceChildren(fragment);
}

function renderSettings() {
  const s = appState.settings;
  ui.settingAutoUpdate.checked = Boolean(s.autoUpdateOnSwitch);
  ui.settingReloadAll.checked = Boolean(s.reloadAllXTabs);
  ui.settingExcludeAuthMulti.checked = Boolean(s.excludeAuthMulti);
}

function renderAll() {
  if (!appState) return;
  renderCurrentSession();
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
    renderAll();
    showToast('アカウントを切り替えました');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

async function executeNewLogin(saveCurrentFirst) {
  if (isBusy) return;
  setBusy(true);
  try {
    appState = await sendAction('PREPARE_NEW_LOGIN', { saveCurrentFirst });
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
  const { isLoggedIn, savedAccountId } = appState.current;
  if (isLoggedIn && !savedAccountId) {
    ui.newLoginConfirmBar.classList.remove('hidden');
    return;
  }
  executeNewLogin(false);
}

async function handleTogglePin(account) {
  try {
    appState = await sendAction('UPDATE_ACCOUNT_META', {
      accountId: account.id,
      pinned: !account.pinned,
    });
    renderAll();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleDeleteAccount(accountId) {
  if (isBusy) return;
  setBusy(true);
  try {
    appState = await sendAction('DELETE_ACCOUNT', { accountId });
    pendingDeleteId = null;
    renderAll();
    showToast('アカウントを削除しました');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    setBusy(false);
  }
}

function openEditModal(account) {
  editingAccountId = account.id;
  ui.editDisplayName.value = account.displayName || '';
  ui.editScreenName.value = account.screenName || '';
  ui.editMemo.value = account.memo || '';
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
  try {
    appState = await sendAction('UPDATE_SETTINGS', {
      settings: {
        autoUpdateOnSwitch: ui.settingAutoUpdate.checked,
        reloadAllXTabs: ui.settingReloadAll.checked,
        excludeAuthMulti: ui.settingExcludeAuthMulti.checked,
      },
    });
    renderAll();
    showToast('設定を保存しました');
  } catch (err) {
    showToast(err.message, 'error');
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
  ui.mainView.classList.toggle('hidden', showSettings);
  ui.settingsView.classList.toggle('hidden', !showSettings);
  ui.toggleSettingsBtn.setAttribute('aria-expanded', String(showSettings));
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

  ui.confirmSaveAndNewBtn.addEventListener('click', () => executeNewLogin(true));
  ui.confirmSkipAndNewBtn.addEventListener('click', () => executeNewLogin(false));
  ui.cancelNewLoginBtn.addEventListener('click', () => {
    ui.newLoginConfirmBar.classList.add('hidden');
  });

  ui.searchInput.addEventListener('input', (e) => {
    searchQuery = e.target.value.trim();
    renderAccountsList();
  });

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
  ui.cancelEditBtn.addEventListener('click', closeEditModal);
  ui.editModal.addEventListener('click', (e) => {
    if (e.target === ui.editModal) closeEditModal();
  });
}

bindEvents();
refreshStatus().catch((err) => {
  showToast(err.message, 'error');
});
