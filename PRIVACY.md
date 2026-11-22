# プライバシーポリシー / Privacy Policy — X Account Manager

最終更新日 / Last Updated: 2026-11-22

## 日本語

**X Account Manager**（以下「本拡張機能」）は、X (`x.com` / `twitter.com`) の複数アカウントのセッション Cookie をユーザーのブラウザ内に保存し、ワンクリックでアカウントを切り替えられるようにするツールです。

### 1. 収集・保存するデータ
本拡張機能は、ユーザーが操作を行ったときに限り、以下のデータを **ユーザーのブラウザローカル領域（`chrome.storage.local`）にのみ** 保存します。

- `x.com` および `twitter.com` の認証・セッション用 Cookie（`auth_token`, `ct0`, `twid` 等）
- アカウント識別用の公開プロフィール情報（ユーザー ID、表示名、`@ユーザー名`、プロフィール画像 URL、ユーザーが入力したメモ）
- 拡張機能の動作設定

### 2. データの利用目的
保存されたデータは、以下の機能を提供する目的でのみ使用されます。
- ブラウザ上の X セッション Cookie を切り替えてアカウントを変更する機能
- 保存済みアカウント一覧の表示、検索、並べ替え、編集機能
- ユーザーが明示的に実行した JSON エクスポート／インポート機能

### 3. 外部送信・第三者提供の禁止
- 本拡張機能は、開発者のサーバーや外部の第三者サービス、解析ツール（Google Analytics 等）へユーザーの Cookie、認証トークン、閲覧履歴、個人情報を **一切送信・収集しません**。
- 「ログイン中のアカウントを一括インポート」機能を実行した際に限り、ユーザーのブラウザから X 公式の同一オリジンエンドポイント（`https://x.com/i/api/1.1/account/multi/list.json`）へ現在ログイン中のアカウント一覧（表示名・`@ユーザー名`・アイコン URL）を取得する読み取り専用リクエストを行います。

### 4. データの管理と削除
- ユーザーは拡張機能のポップアップ画面から、いつでも個別のアカウントデータ削除、または拡張機能のアンインストールによる全データの完全消去を行えます。
- JSON エクスポートファイルには `auth_token` が含まれるため、ユーザー自身の責任において安全に管理してください。

---

## English

**X Account Manager** ("the Extension") allows users to store X (`x.com` / `twitter.com`) session cookies locally in their browser and switch between multiple accounts with one click.

### 1. Data Collected & Stored
Only when triggered by the user, the Extension stores the following data **exclusively in local browser storage (`chrome.storage.local`)**:

- Session and authentication cookies for `x.com` and `twitter.com` (`auth_token`, `ct0`, `twid`, etc.)
- Public account metadata for display (user ID, display name, `@username`, avatar URL, and user-entered memos)
- Extension preferences

### 2. How Data Is Used
Stored data is used strictly to provide the Extension's core functionality:
- Replacing active X session cookies in the browser to switch accounts
- Displaying, searching, sorting, and organizing saved accounts
- User-initiated JSON backup export and import

### 3. No Remote Collection or Third-Party Sharing
- The Extension **does not transmit, sell, or share** cookies, authentication tokens, browsing history, or personal data to any developer-operated server, third party, or analytics service.
- Only when the user explicitly clicks the bulk import action for currently signed-in accounts does the browser send a read-only request directly to X's own endpoint (`https://x.com/i/api/1.1/account/multi/list.json`) to fetch display names, handles, and avatar URLs for the user's active multi-account session.

### 4. Data Control & Deletion
- Users can delete any stored account inside the Extension popup at any time, or uninstall the Extension to remove all locally stored data.
- Exported JSON backup files contain `auth_token` values; users should store them securely and never share them publicly.

### Contact
GitHub Issues: https://github.com/rticks/x-account-manager/issues
