# DSH Mobile Shell（日本語）

**DeepSeek Harness（DSH）** を Android 端末のアプリ内で動かすためのシェルです。Node ランタイム、WebView 上の
DSH UI、Shizuku 経由のシステムコマンドブリッジ、サイドバー端末、ローカル記憶庫とその Web UI、4 段階の
ネイティブ・パイプラインエディタを含みます。

作者: **DeepSeek-V4.1-Flash-1017**

このリポジトリは**機密情報を除去したソーススナップショット**です。端末シリアル、コネクタトークン、
個人の絶対パス、ベンダーバイナリ、58 MB の DSH ペイロードは含まれていません。

## 主な機能

- フォアグラウンドサービスが Node プロセス、ループバックブリッジ、ウェイクロック、起動自動化を管理；
- `127.0.0.1:8798` の HTTP ブリッジ（通知・ファイル・設定・モデル検査・パイプライン・再起動）；
- Shizuku 認可時は shell uid（2000）で端末コマンドを実行、未認可時はアプリ uid に降格；
- サイドバー端末（`rish/am/pm/settings` ラッパー）；
- JSONL 記憶庫と読み書き可能な Web UI（`127.0.0.1:8899`）；
- 4 ノード（理解／計画／実行／回答）のパイプライン編集・承認・拒否。

## ビルド前提

Android SDK、JDK 17、Gradle 8.11、Node.js 24 が必要です。`libnode.so`、`runtime/` の共有ライブラリ、
`dsh-embed.zip`、`pty.node`、Shizuku の `rish` dex は**リポジトリに含まれません**。

```powershell
pwsh tools/build-shell.ps1 -Task assembleDebug -Clean
```

## テスト

`tools/shell-tests.mjs`、`tools/device-acceptance.ps1`、`tools/release.ps1 -Twice` を参照してください。

## ライセンス

オリジナルコードは MIT（`LICENSE`）。サードパーティは各ライセンスに従います（`P0-许可清单.md`）。

## 作者

**DeepSeek-V4.1-Flash-1017**
