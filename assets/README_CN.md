[English](../README.md) | [日本語](./README_JA.md) | [한국어](./README_KO.md) | [Deutsch](./README_DE.md) | [Français](./README_FR.md) | [Español](./README_ES.md)

# ccclub.dev

Claude Code 好友排行榜。

<img src="./demo.png" alt="ccclub" width="80%" />

## 开始

```bash
npx ccclub init
```

输入你的名字，拿到一个 6 位邀请码。发给朋友：

```bash
npx ccclub join ABC123
```

完事。用量通过 Claude Code hook 自动同步，不用配置，不用注册，不用建号。

朋友加入后，查看排行榜：

```bash
ccclub
```

还没有人可邀请？`npx ccclub join YHAW6P` 加入开放小组。它是公开的榜单：任何人都能加入，任何人都能看到。

## 上传了什么

ccclub 读取 Claude Code、Codex、OpenCode、Amp、Grok、Pi、Gemini CLI 和 Antigravity 在本地写入的使用日志（Cursor 需手动开启），打包成每 30 分钟的摘要（token 数 + 费用），只上传这些数字。**不含提示词、不含代码、不含文件路径、不含项目名** — 只有计数器。运行 `ccclub show-data` 可以审查上传内容。

## 命令

日常用这四个就够了：

```bash
ccclub init                        # 一次性初始化，创建小组
ccclub join <邀请码>                # 加入朋友的小组
ccclub sync                        # 手动同步（会话结束也会自动跑）
ccclub                             # 看排行榜
```

更多选项：

```bash
ccclub -d 1                        # 时间窗口：1 / 7 / 30 / all
ccclub --cache                     # 包含缓存 token
ccclub --all                       # 显示所有成员（包括今天没有使用记录的）
ccclub --global                    # 所有公开用户
ccclub -g ABC123                   # 指定小组
```

想折腾的话，这些也有：

```bash
ccclub create                      # 再建一个小组
ccclub profile                     # 看个人资料
ccclub profile --name "新名字"      # 改显示名
ccclub profile --avatar "URL"      # 自定义头像
ccclub profile --public            # 出现在全球榜
ccclub profile --private           # 从全球榜隐藏（默认）
ccclub show-data                   # 看具体上传了什么
```

## 网页看板

每个小组有一个实时页面：

```
https://ccclub.dev/g/ABC123
```

可切换 today/7d/30d/all time，有头像，每 5 分钟自动刷新。公开用户的全球页面在 `/g/global`。

## 隐私

每条 30 分钟摘要**只包含**这些：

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

另外还会发送：你的显示名和你设置的资料、能读到时的 Claude 5 小时与 7 天额度百分比，以及（0.10.0 之后的版本）ccclub 版本、操作系统、Node.js 主版本和所运行的命令。网站的匿名统计见[英文 README](../README.md#what-ccclubdev-counts)。

**默认不公开** — 你的用量和个人主页只能凭你所在小组的邀请码打开，也就是说，拿到邀请码的人都能看到。`ccclub profile --public` 会让你出现在全球榜，并向所有人开放你的个人主页。

## 架构

```
packages/
  shared/     类型 + 常量
  cli/        ccclub — Commander.js CLI
  worker/     Cloudflare Worker — Hono API + KV + 看板
```

自动同步：Claude Code `SessionEnd` + `Stop` 钩子执行 `ccclub sync --silent`（每 5 分钟限频一次）。

## 开发

```bash
pnpm install
pnpm build
pnpm dev:worker                    # localhost:8787

# 另开终端
CCCLUB_API_URL=http://localhost:8787 ccclub init
```

## 许可证

MIT
