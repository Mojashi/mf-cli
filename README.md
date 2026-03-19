# mf-kintai

マネーフォワード クラウド勤怠の打刻CLIツール。

ChromeのCookieを自動取得してAPIを叩くので、ブラウザでログイン済みなら認証設定不要。macOS 専用。

## インストール

### バイナリ (推奨)

[Releases](../../releases) から macOS 向けバイナリをダウンロード:

```bash
# Apple Silicon
curl -L -o mf-kintai https://github.com/Mojashi/mf-cli/releases/latest/download/mf-kintai-darwin-arm64

# Intel Mac
curl -L -o mf-kintai https://github.com/Mojashi/mf-cli/releases/latest/download/mf-kintai-darwin-x64

chmod +x mf-kintai
mv mf-kintai /usr/local/bin/
```

### ソースから

```bash
git clone https://github.com/Mojashi/mf-cli.git
cd mf-cli
bun build mf-kintai.ts --compile --outfile mf-kintai
mv mf-kintai /usr/local/bin/
```

## セットアップ

Chrome で [attendance.moneyforward.com](https://attendance.moneyforward.com) にログインした状態で:

```bash
mf-kintai setup
```

勤怠ページから勤務パターンとオフィスロケーションの一覧を自動取得し、番号を選ぶだけで `~/.mf-kintai/config.json` が作成されます。

## 使い方

```bash
# 今月の勤怠一覧
mf-kintai list

# 指定月の一覧
mf-kintai list 2026-02

# 今日の出勤・退勤を登録（出社）
mf-kintai stamp 10:00 19:00

# 日付を指定して登録
mf-kintai stamp 2026-03-04 10:00 19:00

# 在宅勤務として登録
mf-kintai stamp 10:00 19:00 --remote

# CSVから一括登録
mf-kintai batch -f dates.csv
mf-kintai batch -f dates.csv --remote
```

### CSV形式

```csv
# コメント行は無視される
2026-03-02,10:00,19:00
2026-03-03,10:30,20:00
2026-03-04,09:00,18:00
```

月またぎのデータも対応（自動で月ごとにまとめてAPI送信）。

## 仕組み

1. Chrome Cookie DB から `_session_id` を自動復号
2. 編集ページ GET で CSRFトークンと既存データを取得
3. `PUT /my_page/bulk_attendances/` で打刻を登録

セッション切れの場合はブラウザで再ログインすれば復活する。

## License

MIT
