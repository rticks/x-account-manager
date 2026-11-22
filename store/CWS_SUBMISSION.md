# Chrome Web Store 提出 & 自動デプロイガイド

Chrome Web Store API の仕様上、**初回の 1 回目のみ** Developer Dashboard から手動でアップロードし、Item ID を発行する必要があります。2 回目以降は GitHub Actions（`v*` タグ push または手動実行）から自動でアップロード＆審査提出が行われます。

---

## 第1回：初回アップロード用ファイルと入力内容

### 1. ローカルで用意済みのアップロードファイル

- **拡張機能パッケージ ZIP**: `dist/x-account-manager-v1.0.0.zip`（`npm run package` で生成）
- **ストアアイコン (128×128 PNG)**: `icons/icon128.png`
- **プロモーション用小タイル (440×280 24-bit RGB PNG / 透過なし)**: `store/promo-small-440x280.png`
- **スクリーンショット (1280×800 または 640×400 PNG/JPEG)**: 拡張機能ポップアップを開いた状態の画面を 1 枚以上撮影して添付してください（透過なし PNG または JPEG）。

### 2. ストア掲載情報（Store Listing）例

- **タイトル**: `X Account Manager`
- **概要（132文字以内）**:
  `X (x.com) の複数アカウントをCookieごとローカル保存し、5アカウント制限を超えてワンクリック切替できるアカウント管理拡張機能。`
- **カテゴリ**: `ツール` / `生産性向上`（Productivity / Tools）
- **プライバシーポリシー URL**:
  `https://github.com/rticks/x-account-manager/blob/main/PRIVACY.md`

### 3. プライバシー審査欄（コピペ用）

#### Single purpose description（単一の目的）
> Allows users to save and switch between multiple X (x.com) account sessions locally in their browser without hitting the built-in 5-account switcher limit.

#### Permission justifications（権限の正当性理由）

- **`cookies`**:
  > Required to read, clear locally, and restore X (`x.com` / `twitter.com`) session cookies in the user's browser cookie store when the user explicitly saves or switches accounts.
- **`storage`**:
  > Required to store saved account cookie snapshots, user-edited labels/memos, and extension preferences strictly in `chrome.storage.local` on the user's device.
- **`tabs`**:
  > Required to detect active `x.com` tabs, resolve the matching cookie store, and reload or navigate X tabs to `https://x.com/home` or `https://x.com/i/flow/login` when switching accounts or starting a new login.
- **`scripting`**:
  > Required to read the currently signed-in account's display name, `@username`, and avatar URL from an open `x.com` tab DOM, and to query X's same-origin `/i/api/1.1/account/multi/list.json` endpoint during user-initiated bulk import of active multi-account sessions.
- **Host permissions (`https://*.x.com/*`, `https://*.twitter.com/*`)**:
  > Required so the extension can access cookies and interact only with `x.com` and `twitter.com` tabs for saving and switching X sessions. No other websites are accessed.
- **Remote code**:
  > No remote code is used (`No, I am not using Remote code`). All JavaScript is bundled locally in the extension package.

#### Data usage（データの取り扱い申告）

- **収集するユーザーデータ**:
  - **Authentication information**（認証情報：`auth_token` / `ct0` 等のセッション Cookie を `chrome.storage.local` のみに保存、外部送信なし）
  - **Personally identifiable information / User activity** は外部サーバーに送信・収集しないことを明記
- **チェック項目**:
  - 「ユーザーデータを承認された用途以外で第三者に販売・転送しない」にチェック
  - 「広告や信用評価等の目的で使用しない」にチェック

---

## 第2回以降：GitHub Actions 自動アップロード＆審査提出の設定

初回アイテムを作成して審査へ提出（または Item ID を取得）したら、以下を 1 回だけ設定します。

### 1. Google Cloud で Chrome Web Store API とサービスアカウントを有効化

1. [Google Cloud Console](https://console.cloud.google.com/) でプロジェクトを作成または選択。
2. **「API とサービス」＞「ライブラリ」** から **`Chrome Web Store API`** を検索して有効化。
3. **「IAM と管理」＞「サービスアカウント」** でサービスアカウント（例: `cws-publisher`）を作成し、**「キー」＞「鍵を追加」＞「新しい鍵を作成」＞ JSON** をダウンロード。
4. ダウンロードした JSON ファイルの中の **`client_email`**（例: `cws-publisher@xxx.iam.gserviceaccount.com`）を控える。

> **補足（OAuth2 方式を使う場合）**: サービスアカウントの代わりに OAuth2 を使うこともできます。その場合は `CWS_CLIENT_ID` / `CWS_CLIENT_SECRET` / `CWS_REFRESH_TOKEN` を設定してください（`scripts/publish-cws.mjs` は両方自動判定します）。

### 2. Chrome Web Store Developer Dashboard にサービスアカウントを紐づけ

1. [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole) の **「アカウント（Account）」** 画面を開く。
2. **「API アクセス（API access）」** セクションで上記サービスアカウントのメールアドレスを **Publisher / Trusted tester / API access** として追加・保存。
3. Dashboard の URL やアカウントページから **Publisher ID**（UUID 形式）を控える。
4. 拡張機能ページ URL から **Item ID (Extension ID)**（32文字の英小文字）を控える。

### 3. GitHub Repository Secrets を登録

GitHub リポジトリ `https://github.com/rticks/x-account-manager/settings/secrets/actions` を開き、以下を登録します。

| Secret 名 | 値 |
| --- | --- |
| `CWS_PUBLISHER_ID` | Chrome Web Store Developer Dashboard の Publisher ID |
| `CWS_EXTENSION_ID` | 拡張機能の Item ID（32文字） |
| `CWS_SERVICE_ACCOUNT_KEY` | ダウンロードしたサービスアカウント JSON ファイルの中身全文 |

*(OAuth2 方式を使う場合のみ、`CWS_SERVICE_ACCOUNT_KEY` の代わりに `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, `CWS_REFRESH_TOKEN` を登録)*

### 4. 自動公開の実行方法

1. `manifest.json`（および `package.json`）の `version` を上げる（例: `"1.0.1"`）。
2. コミットしてバージョンタグを push する：
   ```bash
   git add manifest.json package.json
   git commit -m "chore: bump version to 1.0.1"
   git tag v1.0.1
   git push origin main v1.0.1
   ```
3. GitHub Actions の **Publish to Chrome Web Store** ワークフローが自動起動し、テスト実行 → ZIP ビルド → Chrome Web Store へアップロード → 審査提出（`DEFAULT_PUBLISH`）→ GitHub Release 作成まで自動完了します。
