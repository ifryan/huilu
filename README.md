# 会录 HuiLu

> 开源的本地会议记录工具，提供 Chrome 扩展和桌面应用。录音或录屏后，可用自己配置的服务生成逐字稿、会议纪要与待办。

**状态：开发中（v0.1 MVP）**。需求见 [docs/PRD.md](docs/PRD.md)，架构见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 特性（规划）

- 🎙️ 录制标签页 / 窗口 / 全屏的音频或视频，可同时录制麦克风
- 📝 会后整体转写，区分发言人，逐字稿与视频时间轴联动
- 🤖 AI 导读：关键词、全文概要、章节速览、发言总结、要点回顾、待办事项
- 🔑 自带 API Key：转写支持阿里云百炼 Paraformer、任意 OpenAI 兼容接口（内置 Groq 免费、OpenAI 预设）；纪要支持任意 OpenAI 兼容大模型（通义千问、DeepSeek、Ollama 等）
- 🌐 界面支持简体中文与英文
- 📁 全本地：免登录、无服务端，所有记录以普通文件（mp4 / json / md）保存在你选择的本地文件夹

## 安装 Chrome 扩展（计划中）

本项目暂不上架 Chrome 应用商店，以本地插件形式安装：

1. 从 [Releases](https://github.com/ifryan/huilu/releases) 下载最新版本 zip 并解压到固定目录
2. 打开 `chrome://extensions`，开启右上角「开发者模式」
3. 点击「加载已解压的扩展程序」，选择解压后的目录

扩展录视频时会用固定画布保持编码尺寸，调整被录窗口大小时画面等比缩放。缺少轨道处理 API 的浏览器仍使用原始画面。扩展暂不提供续录。

## 本地开发

```bash
corepack enable
pnpm install
pnpm dev     # 自动打开加载了插件的 Chrome
pnpm --filter @huilu/extension build  # 产物在 apps/extension/.output/chrome-mv3
```

技术栈：WXT · React 19 · TypeScript · Tailwind CSS 4 · shadcn/ui · TanStack Router / Query · Zod · Vercel AI SDK · i18next · pnpm + Turborepo · ESLint + Prettier · Vitest。贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 桌面应用

使用仓库指定的 Node.js 和 pnpm，在仓库根目录执行 `pnpm install` 后运行以下命令。

```bash
pnpm dev:desktop                         # 启动开发版
pnpm --filter @huilu/desktop package:dir  # 生成当前平台的应用目录
pnpm package:desktop                     # 打包当前平台的安装文件
```

编译产物在 `apps/desktop/dist/`，安装文件在 `apps/desktop/release/`。macOS 输出 arm64 和 x64 的 DMG 与 ZIP，Windows 目标为 NSIS。macOS 本地包使用 ad-hoc 签名，未公证，系统可能阻止打开。优先支持 macOS，Windows 尚需真机验收。

- 从主窗口、菜单栏或托盘开始录制。关掉会录主窗口后仍会录制，菜单里可以重新打开。通过主窗口、悬浮条或快捷键结束录制时，需在 3 秒内再次确认。
- 默认全局快捷键为 `Alt+Shift+R`（Mac 上为 `⌥⇧R`）。macOS 上已确认快捷键注册成功，尚未实测按键触发。完整的待验证清单见 [ADR 0006](docs/adr/0006-desktop-app.md#尚未真机验证)。
- 被录窗口关闭或屏幕共享停止时，只要开启了系统声音或麦克风，声音就会继续录制。视频保留最后一帧，点击「更换画面」可接着录新窗口或屏幕。两路声音都关闭时，画面停止会结束并保存录制。
- 在 macOS 的「系统设置 → 隐私与安全性」中分别检查麦克风与「屏幕与系统录音」。仅录声音无需授予画面权限。开发版可能显示为 Electron。系统声音不可用时，检查输出设备和权限，或明确选择「这次只录麦克风」。
- 设置中可更改快捷键、麦克风、画质、帧率、语言和登录启动。选择与扩展相同的数据文件夹即可看到已写入的会议。两端的服务商设置和未完成任务各自保存。
- 音视频先保存在本机。启用转写和纪要后，音频及逐字稿会分别发送给你配置的服务。服务配置含 API Key，保存在应用用户目录的 `settings.json`。打包版目录名为 `HuiLu`，开发版为 `HuiLu Dev`，可用 `HUILU_USER_DATA` 指定隔离目录。

### 继续录一场会议

在桌面应用中打开原记录，点击「继续录音」或「继续录制」。录音会沿用当前的声音开关，视频会先让你选择窗口或屏幕。计时从原时长继续。结束后回到原记录，播放条上的「续录」标记指向新内容。拼接失败时会单独保存新记录，点击通知即可打开。

已有逐字稿时只转写新增部分。若服务支持区分发言人，会额外发送接缝前最多 10 分钟的音频用于匹配发言人。纪要按全文重新生成。手动改过的 `summary.md` 会先另存为 `summary.previous.md`，同名备份会保留。

## 数据目录结构

```
HuiLu/
└── 2026-09-24_1430_需求评审/
    ├── meeting.json      # 元数据
    ├── video.mp4         # 视频（仅音频模式时无）
    ├── audio.webm        # 用于转写的音频
    ├── transcript.json   # 逐字稿
    ├── summary.md        # AI 纪要
    ├── notes.md          # 笔记
    └── frames/           # 画面关键帧
```

## License

[AGPL-3.0](LICENSE)
