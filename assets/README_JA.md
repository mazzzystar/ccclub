[English](../README.md) | [中文](./README_CN.md) | [한국어](./README_KO.md) | [Deutsch](./README_DE.md) | [Français](./README_FR.md) | [Español](./README_ES.md)

# ccclub.dev

Claude Code の仲間うちリーダーボード。

<img src="./demo.png" alt="ccclub" width="80%" />

## はじめに

```bash
npx ccclub init
```

名前を入力すると、6文字の招待コードが発行されます。友達に共有しましょう:

```bash
npx ccclub join ABC123
```

以上です。使用量は Claude Code hook で自動同期されます。設定不要、登録不要、アカウント不要。

友達が参加したら、リーダーボードを確認：

```bash
ccclub
```

まだ招待する相手がいない場合は、`npx ccclub join YHAW6P` でオープンクラブに参加できます。これは公開ボードで、誰でも参加でき、誰でも閲覧できます。

## アップロードされるデータ

ccclub は Claude Code、Codex、OpenCode、Amp、Grok、Pi、Gemini CLI、Antigravity がローカルに書き出すログを読み取り（Cursor は任意で有効化）、30分ごとの要約（トークン数 + コスト）にまとめてアップロードします。**プロンプト、コード、ファイルパス、プロジェクト名は一切含まれません** — カウンターのみです。`ccclub show-data` で送信内容を確認できます。

## コマンド

日常使いはこの4つだけ:

```bash
ccclub init                        # 初回セットアップ、グループ作成
ccclub join <CODE>                 # 友達のグループに参加
ccclub sync                        # 手動同期（セッション終了時にも自動実行）
ccclub                             # リーダーボードを表示
```

追加オプション:

```bash
ccclub -d 1                        # 期間選択: 1 / 7 / 30 / all
ccclub --global                    # 公開ユーザー全員
ccclub -g ABC123                   # 特定のグループ
```

その他:

```bash
ccclub create                      # 別のグループを作成
ccclub profile                     # プロフィールを表示
ccclub profile --name "新しい名前"  # 表示名を変更
ccclub profile --avatar "URL"      # カスタムアバター
ccclub profile --public            # グローバルランキングに表示
ccclub profile --private           # グローバルランキングから非表示（デフォルト）
ccclub show-data                   # アップロード内容を確認
```

## Webダッシュボード

各グループにライブページがあります:

```
https://ccclub.dev/g/ABC123
```

期間切替（today/7d/30d/all time）、アバター、5分ごとの自動更新。公開ユーザーのグローバルページは `/g/global` にあります。

## プライバシー

30 分ごとのサマリーに含まれるのは**これだけ**:

```json
{
  "source": "claude",
  "blockStart": "2025-02-13T00:00:00Z",
  "blockEnd": "2025-02-13T00:30:00Z",
  "lastActivityAt": "2025-02-13T00:27:41Z",
  "inputTokens": 48210,
  "outputTokens": 12050,
  "cacheCreationTokens": 0,
  "cacheCreation1hTokens": 0,
  "cacheReadTokens": 31200,
  "reasoningTokens": 0,
  "totalTokens": 91460,
  "costUSD": 0.2184,
  "models": ["claude-sonnet-4-5-20250929"],
  "entryCount": 23,
  "chatCount": 4
}
```

このほか、表示名と設定したプロフィール、取得できる場合は Claude の 5 時間・7 日間の利用率、0.10.0 より後のバージョンでは ccclub のバージョン、OS、Node.js のメジャーバージョン、実行コマンドも送信します。サイト側の匿名集計については[英語版 README](../README.md#what-ccclubdev-counts) を参照してください。

**デフォルトは非公開** — 使用量とプロフィールページは、参加しているグループの招待コードがなければ開けません。つまり、そのコードを持っている人は誰でも見られます。`ccclub profile --public` を実行すると、グローバルランキングに表示され、プロフィールページが全員に公開されます。

## ライセンス

MIT
