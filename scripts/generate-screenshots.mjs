import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const STORE_DIR = path.join(ROOT_DIR, 'store');
const WIDTH = 1280;
const HEIGHT = 800;

function findBrowserExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(process.env.LOCALAPPDATA || '', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'),
    'C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'No Chromium browser executable found. Set CHROME_PATH environment variable to Chrome/Edge/Brave.'
  );
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes an 8-bit RGB (colorType 2) or RGBA (colorType 6) PNG and returns opaque 24-bit RGB bytes.
 * Supports all 5 standard PNG scanline filter types (0..4).
 */
function decodePngToOpaqueRgb(pngBuffer) {
  const sig = pngBuffer.subarray(0, 8).toString('hex');
  if (sig !== '89504e470d0a1a0a') {
    throw new Error('Captured screenshot is not a valid PNG');
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts = [];

  let pos = 8;
  while (pos < pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(pos);
    const type = pngBuffer.subarray(pos + 4, pos + 8).toString('ascii');
    const data = pngBuffer.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format from browser: bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const scanlineBytes = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatParts));
  const decoded = new Uint8Array(height * scanlineBytes);

  for (let y = 0; y < height; y += 1) {
    const srcRow = y * (scanlineBytes + 1);
    const dstRow = y * scanlineBytes;
    const filter = inflated[srcRow];

    for (let x = 0; x < scanlineBytes; x += 1) {
      const rawByte = inflated[srcRow + 1 + x];
      const left = x >= bpp ? decoded[dstRow + x - bpp] : 0;
      const up = y > 0 ? decoded[dstRow - scanlineBytes + x] : 0;
      const upLeft = y > 0 && x >= bpp ? decoded[dstRow - scanlineBytes + x - bpp] : 0;

      let val = rawByte;
      if (filter === 1) {
        val = (rawByte + left) & 0xff;
      } else if (filter === 2) {
        val = (rawByte + up) & 0xff;
      } else if (filter === 3) {
        val = (rawByte + ((left + up) >> 1)) & 0xff;
      } else if (filter === 4) {
        val = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
      } else if (filter !== 0) {
        throw new Error(`Unsupported PNG scanline filter type: ${filter}`);
      }
      decoded[dstRow + x] = val;
    }
  }

  const rgb = new Uint8Array(width * height * 3);
  if (colorType === 2) {
    rgb.set(decoded);
    return { width, height, rgb };
  }

  // Composite RGBA onto pure #000000 to produce opaque 24-bit RGB (no alpha channel)
  for (let i = 0, j = 0; i < decoded.length; i += 4, j += 3) {
    const a = decoded[i + 3] / 255;
    rgb[j] = Math.round(decoded[i] * a);
    rgb[j + 1] = Math.round(decoded[i + 1] * a);
    rgb[j + 2] = Math.round(decoded[i + 2] * a);
  }

  return { width, height, rgb };
}

function encodeRgbPng(width, height, rgb) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type 2: 24-bit RGB without alpha
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0;
    raw.set(rgb.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function buildPageShell({ popupCss, icon128DataUri, icon48DataUri, headline, bullets, popupInnerHtml }) {
  return `<!doctype html>
<html lang="ja">
  <head>
    <meta charset="UTF-8" />
    <style>${popupCss}</style>
    <style>
      html,
      body {
        width: 1280px !important;
        height: 800px !important;
        min-height: 800px !important;
        max-height: 800px !important;
        margin: 0 !important;
        padding: 0 !important;
        overflow: hidden !important;
        background-color: #050505 !important;
        background-image:
          linear-gradient(to right, rgba(255, 255, 255, 0.03) 1px, transparent 1px),
          linear-gradient(to bottom, rgba(255, 255, 255, 0.03) 1px, transparent 1px) !important;
        background-size: 64px 64px !important;
      }

      .stage {
        width: 1280px;
        height: 800px;
        padding: 48px 72px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 56px;
      }

      .hero {
        flex: 1;
        max-width: 610px;
        display: flex;
        flex-direction: column;
        gap: 24px;
      }

      .hero-brand {
        display: flex;
        align-items: center;
        gap: 14px;
      }

      .hero-icon {
        width: 56px;
        height: 56px;
        border: 1px solid #333333;
        display: block;
      }

      .hero-app-name {
        font-size: 20px;
        font-weight: 700;
        color: #f2f2f2;
        letter-spacing: -0.01em;
      }

      .hero-app-sub {
        font-family: var(--mono);
        font-size: 12px;
        color: #888888;
        margin-top: 2px;
      }

      .hero-headline {
        margin: 0;
        font-size: 44px;
        font-weight: 800;
        line-height: 1.2;
        letter-spacing: -0.025em;
        color: #ffffff;
      }

      .hero-bullets {
        margin: 0;
        padding: 0;
        list-style: none;
        display: flex;
        flex-direction: column;
        gap: 12px;
        border-left: 2px solid #2a2a2a;
        padding-left: 16px;
      }

      .hero-bullets li {
        display: flex;
        align-items: center;
        gap: 10px;
        font-size: 17px;
        font-weight: 500;
        color: #d0d0d0;
      }

      .bullet-dot {
        width: 6px;
        height: 6px;
        background: #f2f2f2;
        flex-shrink: 0;
      }

      .hero-badges {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
        margin-top: 4px;
      }

      .privacy-pill {
        display: inline-flex;
        align-items: center;
        gap: 8px;
        padding: 7px 12px;
        background: #101010;
        border: 1px solid #2b4a36;
        color: #7ee2a8;
        font-family: var(--mono);
        font-size: 12px;
        font-weight: 700;
      }

      .local-pill {
        display: inline-flex;
        align-items: center;
        padding: 7px 12px;
        background: #101010;
        border: 1px solid #2e2e2e;
        color: #a8a8a8;
        font-family: var(--mono);
        font-size: 12px;
        font-weight: 600;
      }

      .popup-frame {
        width: 402px;
        border: 1px solid #383838;
        background: var(--bg);
        box-shadow:
          0 28px 80px rgba(0, 0, 0, 0.92),
          10px 10px 0 0 #141414;
        overflow: hidden;
        flex-shrink: 0;
        zoom: 0.92;
      }

      .popup-frame .app {
        width: 400px;
        min-height: auto;
        max-height: none;
      }

      .popup-frame .main-view,
      .popup-frame .settings-view {
        overflow: hidden;
      }

      .demo-avatar {
        width: 100%;
        height: 100%;
        display: grid;
        place-items: center;
        font-weight: 800;
        color: #ffffff;
      }
    </style>
  </head>
  <body>
    <div class="stage">
      <div class="hero">
        <div class="hero-brand">
          <img class="hero-icon" src="${icon128DataUri}" alt="" />
          <div>
            <div class="hero-app-name">X Account Manager</div>
            <div class="hero-app-sub">Chrome / Brave Extension (Manifest V3)</div>
          </div>
        </div>
        <h1 class="hero-headline">${headline}</h1>
        <ul class="hero-bullets">
          ${bullets.map((b) => `<li><span class="bullet-dot"></span><span>${b}</span></li>`).join('')}
        </ul>
        <div class="hero-badges">
          <span class="privacy-pill">■ 完全ローカル保存 / 外部送信ゼロ</span>
          <span class="local-pill">Manifest V3 / Open Source</span>
        </div>
      </div>

      <div class="popup-frame">
        <div class="app">
          <header class="header">
            <div class="header-left">
              <div class="brand-badge" aria-hidden="true">
                <img src="${icon48DataUri}" alt="" width="22" height="22" />
              </div>
              <div class="header-title-wrap">
                <h1 class="header-title">X Account Manager</h1>
                <span class="count-pill">6</span>
              </div>
            </div>
            <button type="button" class="icon-btn" aria-label="設定・バックアップ">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path
                  d="M6.6 1.5h2.8l.4 1.7c.4.15.78.35 1.12.6l1.68-.55 1.4 2.42-1.28 1.15c.05.22.08.45.08.68s-.03.46-.08.68l1.28 1.15-1.4 2.42-1.68-.55c-.34.25-.72.45-1.12.6l-.4 1.7H6.6l-.4-1.7a4.6 4.6 0 0 1-1.12-.6l-1.68.55L2 9.33l1.28-1.15A3.6 3.6 0 0 1 3.2 7.5c0-.23.03-.46.08-.68L2 5.67l1.4-2.42 1.68.55c.34-.25.72-.45 1.12-.6l.4-1.7Z"
                  stroke="currentColor"
                  stroke-width="1.35"
                  stroke-linejoin="miter"
                />
                <rect x="6.2" y="5.7" width="3.6" height="3.6" stroke="currentColor" stroke-width="1.35" />
              </svg>
            </button>
          </header>
          ${popupInnerHtml}
        </div>
      </div>
    </div>
  </body>
</html>`;
}

const SWAP_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 5.2H13.5M10.5 2.5L13.5 5.2L10.5 7.9M13.5 10.8H2.5M5.5 8.1L2.5 10.8L5.5 13.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="square" stroke-linejoin="miter"/></svg>`;
const REFRESH_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.5 2.5V6.2H9.8M2.5 13.5V9.8H6.2M3.1 6.4A5.5 5.5 0 0 1 13.2 5.9M12.9 9.6A5.5 5.5 0 0 1 2.8 10.1" stroke="currentColor" stroke-width="1.35" stroke-linecap="square" stroke-linejoin="miter"/></svg>`;

function renderDemoAccountCard({
  name,
  handle,
  memo,
  tags = [],
  color,
  active = false,
  pinned = false,
  selected = false,
}) {
  const initial = name.slice(0, 1).toUpperCase();
  const tagsHtml = tags.slice(0, 2).map((t) => `<span class="tag-pill">#${t}</span>`).join('');
  return `
    <article class="account-card${active ? ' active' : ''}${selected ? ' kb-selected' : ''}">
      <div class="account-card-row">
        <div class="avatar"><div class="demo-avatar" style="background:${color}">${initial}</div></div>
        <div class="account-main">
          <div class="account-line-1">
            ${pinned ? '<span class="pin-mark">★</span>' : ''}
            <span class="account-name">${name}</span>
            ${tagsHtml}
          </div>
          <div class="account-line-2">
            <span class="account-handle">${handle}</span>
            ${memo ? `<span class="memo-inline">${memo}</span>` : ''}
          </div>
        </div>
        <div class="account-actions">
          ${active ? '<span class="active-indicator"><span class="active-dot"></span><span>使用中</span></span>' : `<button type="button" class="row-switch-btn">${SWAP_SVG}</button>`}
          <button type="button" class="kebab-btn">⋯</button>
        </div>
      </div>
    </article>`;
}

function buildScreenshot1Html(ctx) {
  const accountsHtml = [
    renderDemoAccountCard({
      name: 'メインアカウント',
      handle: '@main_account',
      memo: '普段使い',
      tags: ['メイン'],
      color: '#1f1f1f',
      active: true,
      pinned: true,
    }),
    renderDemoAccountCard({
      name: '仕事・開発用',
      handle: '@dev_updates',
      memo: '公式告知・開発ログ',
      tags: ['仕事', '開発'],
      color: '#252525',
      pinned: true,
      selected: true,
    }),
    renderDemoAccountCard({
      name: '情報収集 / News',
      handle: '@tech_reader',
      memo: 'AI・ニュース収集',
      tags: ['情報収集'],
      color: '#1b1b1b',
    }),
    renderDemoAccountCard({
      name: 'デザイン・UIメモ',
      handle: '@ui_bookmarks',
      memo: '参考ストック',
      tags: ['開発'],
      color: '#222222',
    }),
    renderDemoAccountCard({
      name: 'イベント・趣味用',
      handle: '@hobby_events',
      memo: 'イベント告知',
      tags: ['趣味'],
      color: '#191919',
    }),
    renderDemoAccountCard({
      name: 'サブ6号（検証用）',
      handle: '@sandbox_acc6',
      memo: 'テスト用',
      tags: ['仕事'],
      color: '#202020',
    }),
  ].join('');

  const popupInnerHtml = `
    <main class="main-view">
      <section class="session-card">
        <div class="session-card-top">
          <div class="avatar avatar-md"><div class="demo-avatar" style="background:#1c1c1c">メ</div></div>
          <div class="session-info">
            <div class="session-title-row">
              <span class="session-name">メインアカウント</span>
            </div>
            <div class="session-subtext">@main_account</div>
          </div>
          <div class="session-inline-actions">
            <button type="button" class="icon-btn" title="Cookieを更新">${REFRESH_SVG}</button>
            <button type="button" class="btn btn-ghost btn-sm">+ 新規</button>
          </div>
        </div>
        <div class="multi-import-banner">
          <p class="multi-import-text">未保存 2件</p>
          <button type="button" class="btn btn-primary btn-sm">全5件を取込</button>
        </div>
      </section>

      <section class="controls-section">
        <div class="search-wrap">
          <svg class="search-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="2" y="2" width="8.5" height="8.5" stroke="currentColor" stroke-width="1.4" />
            <path d="M10.5 10.5L14.2 14.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="square" />
          </svg>
          <input type="text" class="search-input" value="" placeholder="検索" />
          <kbd class="kbd-hint">/</kbd>
        </div>
        <div class="filter-bar">
          <button type="button" class="filter-chip active">すべて</button>
          <button type="button" class="filter-chip">★</button>
          <button type="button" class="filter-chip">#仕事</button>
          <button type="button" class="filter-chip">#開発</button>
          <button type="button" class="filter-chip">#情報収集</button>
        </div>
      </section>

      <section class="accounts-section">
        <div class="accounts-list" style="padding-bottom:0;">${accountsHtml}</div>
      </section>
    </main>`;

  return buildPageShell({
    ...ctx,
    headline: '5アカウント上限を超えて、<br>ワンクリック切替。',
    bullets: [
      '6個以上のXアカウントをタグ＆ピン留めで整理し高速切替',
      'Xで同時ログイン中の最大5アカウントを一括インポート',
      'キーボード操作（↑↓ / Enter / /検索）で迷わず即切替',
    ],
    popupInnerHtml,
  });
}

function buildScreenshot2Html(ctx) {
  const popupInnerHtml = `
    <section class="settings-view" style="padding:10px 12px 12px;">
      <div class="panel-header">
        <h2 class="panel-title">設定・バックアップ</h2>
        <button type="button" class="btn btn-ghost btn-sm">戻る</button>
      </div>

      <div class="settings-group">
        <h3 class="settings-heading">動作設定</h3>
        <label class="toggle-row">
          <input type="checkbox" checked />
          <span class="toggle-text">
            <strong>切替後にポップアップを自動で閉じる</strong>
            <small>アカウント切り替え完了後、ポップアップを自動で閉じます。</small>
          </span>
        </label>
        <label class="toggle-row">
          <input type="checkbox" checked />
          <span class="toggle-text">
            <strong>切替時に現在のCookieを自動更新</strong>
            <small>保存済みアカウントを使っている場合、別アカウントへ切り替える前に最新Cookieを上書き保存します。</small>
          </span>
        </label>
        <label class="toggle-row">
          <input type="checkbox" checked />
          <span class="toggle-text">
            <strong>開いているすべてのXタブを再読み込み</strong>
            <small>オフにするとアクティブなXタブのみ再読み込みします。</small>
          </span>
        </label>
        <label class="toggle-row">
          <input type="checkbox" checked />
          <span class="toggle-text">
            <strong>auth_multi を保存から除外する（推奨）</strong>
            <small>X標準の5アカウント切替用Cookieを除外し、アカウント間の混在を防ぎます。</small>
          </span>
        </label>
      </div>

      <div class="settings-group">
        <h3 class="settings-heading">バックアップ / 別ブラウザ移行</h3>
        <div class="warning-box">
          エクスポートしたJSONには <code>auth_token</code> が含まれます。第三者に共有しないでください。
        </div>
        <div class="backup-buttons">
          <button type="button" class="btn btn-secondary">全アカウントをJSONエクスポート</button>
          <span class="btn btn-ghost">JSONファイルからインポート</span>
        </div>
        <div class="paste-import-wrap">
          <label class="field-label">JSONを貼り付けてインポート（バックアップJSON / Cookie配列に対応）</label>
          <textarea class="textarea" rows="3" placeholder='[{"name":"auth_token","value":"...","domain":".x.com"}] またはバックアップJSON'></textarea>
          <button type="button" class="btn btn-primary btn-sm">貼り付けたJSONをインポート</button>
        </div>
      </div>

      <div class="settings-group" style="margin-bottom:0;">
        <h3 class="settings-heading">重要な使い方ガイド</h3>
        <div class="guide-box">
          Xの画面から「ログアウト」を押すと、保存済みのトークンがXサーバー側で失効します。別アカウントを追加するときは必ず拡張機能の「+ 新規」を使ってください。
        </div>
      </div>
    </section>`;

  return buildPageShell({
    ...ctx,
    headline: '別ブラウザ移行も、<br>JSONでワンクリック。',
    bullets: [
      '保存済みアカウントをJSON形式でエクスポート＆別PCへ移行',
      '切替後の自動クローズ・最新Cookie自動更新・全Xタブ再読み込み',
      'auth_multi自動分離でアカウント間の混在や上書きを防止',
    ],
    popupInnerHtml,
  });
}

function captureOpaqueScreenshot({ browserPath, htmlContent, outPath, tmpDir, name }) {
  const htmlPath = path.join(tmpDir, `${name}.html`);
  const rawPngPath = path.join(tmpDir, `${name}-raw.png`);
  const profileDir = path.join(tmpDir, `profile-${name}`);
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(htmlPath, htmlContent, 'utf8');

  execFileSync(
    browserPath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${profileDir}`,
      `--window-size=${WIDTH},${HEIGHT}`,
      '--force-device-scale-factor=1',
      '--hide-scrollbars',
      `--screenshot=${rawPngPath}`,
      pathToFileURL(htmlPath).href,
    ],
    { stdio: 'pipe', timeout: 25000 }
  );

  if (!fs.existsSync(rawPngPath)) {
    throw new Error(`Browser failed to write screenshot at ${rawPngPath}`);
  }

  const decoded = decodePngToOpaqueRgb(fs.readFileSync(rawPngPath));
  if (decoded.width !== WIDTH || decoded.height !== HEIGHT) {
    throw new Error(
      `Unexpected screenshot size for ${name}: ${decoded.width}x${decoded.height} (expected ${WIDTH}x${HEIGHT})`
    );
  }

  const finalPng = encodeRgbPng(decoded.width, decoded.height, decoded.rgb);
  fs.writeFileSync(outPath, finalPng);
  console.log(`Generated ${outPath} (${finalPng.length} bytes, ${decoded.width}x${decoded.height} RGB)`);
}

function main() {
  const browserPath = findBrowserExecutable();
  const popupCss = fs.readFileSync(path.join(ROOT_DIR, 'src', 'popup.css'), 'utf8');
  const icon128DataUri = `data:image/png;base64,${fs.readFileSync(path.join(ROOT_DIR, 'icons', 'icon128.png')).toString('base64')}`;
  const icon48DataUri = `data:image/png;base64,${fs.readFileSync(path.join(ROOT_DIR, 'icons', 'icon48.png')).toString('base64')}`;

  fs.mkdirSync(STORE_DIR, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xam-screenshots-'));

  try {
    const ctx = { popupCss, icon128DataUri, icon48DataUri };
    captureOpaqueScreenshot({
      browserPath,
      htmlContent: buildScreenshot1Html(ctx),
      outPath: path.join(STORE_DIR, 'screenshot-1-switcher-1280x800.png'),
      tmpDir,
      name: 'switcher',
    });
    captureOpaqueScreenshot({
      browserPath,
      htmlContent: buildScreenshot2Html(ctx),
      outPath: path.join(STORE_DIR, 'screenshot-2-backup-1280x800.png'),
      tmpDir,
      name: 'backup',
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
