# 会录 HuiLu 架构设计

## 1. 设计目标

1. **现代**：用 2026 年主流、仍在活跃维护的工具链，开发时改代码能即时生效（热更新），TypeScript 全程强类型
2. **可扩展**：转写服务商、大模型、存储方式、处理步骤、导出格式、纪要模板都可以插拔，**新增一种只需加一个模块，不改主流程**
3. **跨宿主复用**：核心逻辑不依赖 Chrome 或 Electron API，扩展与桌面端共用录制、处理和结果页
4. **稳**：录制和处理任务可以断点恢复；数据格式有版本号，可以向前迁移

## 2. 技术选型

| 层              | 选型（当前版本）                                              | 选它的理由                                                                                                                                                 |
| --------------- | ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 插件框架        | **WXT 0.21**（基于 Vite）                                     | 目前最活跃的插件框架：按目录约定生成入口和 manifest、开发时热更新、同时支持 Chrome / Edge / Firefox；Plasmo 已停滞，CRXJS 只是一个 Vite 插件，结构要自己搭 |
| 桌面宿主        | Electron 45.8.2、electron-vite、electron-builder              | 复用现有 Chromium 录制与存储管线，详见 [ADR 0006](adr/0006-desktop-app.md)                                                                                 |
| 语言            | TypeScript 6.0（strict）                                      | typescript-eslint 目前只支持到 TS 6.0，等它支持 TS 7 后再升级                                                                                              |
| UI              | React 19 + Tailwind CSS 4 + shadcn/ui（Radix）                | 生态最大；shadcn 组件代码直接放进仓库，可以随意改，适合做自己的设计系统                                                                                    |
| 插件内网页路由  | TanStack Router（hash 模式）                                  | 路由参数有类型检查，适合插件页面                                                                                                                           |
| 数据请求 / 缓存 | TanStack Query 5                                              | 统一处理加载、缓存、重试；任务进度实时刷新                                                                                                                 |
| 界面状态        | Zustand 5                                                     | 轻量，不需要样板代码                                                                                                                                       |
| 数据校验        | Zod 4                                                         | 数据格式、配置、模型输出、跨模块消息，全部用同一套 schema 描述和校验                                                                                       |
| 大模型调用      | Vercel AI SDK 7 + `@ai-sdk/openai-compatible`                 | 统一接口，支持结构化输出（直接按 Zod schema 返回纪要 JSON）和流式输出；以后加 Claude、Gemini 等只要换一个包                                                |
| 本地索引        | 原生 IndexedDB（独立可重建缓存；Dexie 全文索引留待后续）      | 历史列表、全文搜索（规划）；U-34 任务队列使用原生 IndexedDB                                                                                                |
| 跨模块通信      | 类型安全的消息层（`@webext-core/messaging` 或自己封装 + Zod） | 后台、离屏文档、侧边栏、网页之间调用像调函数一样，并且有类型检查                                                                                           |
| 国际化          | i18next + react-i18next                                       | **MVP 同时支持简体中文和英文**；翻译 key 有类型检查，测试保证两种语言的 key 完全一致                                                                       |
| 工程            | pnpm workspace + Turborepo                                    | 多个包按依赖顺序构建，有构建缓存                                                                                                                           |
| 代码规范        | ESLint 10（flat config + typescript-eslint）+ Prettier 3      | 生态最成熟、兼容性最好；ESLint 同时负责强制分层规则                                                                                                        |
| 测试            | Vitest 5（单元）+ Playwright（加载真实插件做端到端测试）      | 转写 / 大模型服务商用录好的请求回放来测，不花钱                                                                                                            |
| CI / 发布       | GitHub Actions                                                | 每次提交：检查 + 类型 + 测试 + 构建；打 tag 时自动把插件 zip 发布到 Release                                                                                |

## 3. 仓库结构

```
huilu/
├── apps/
│   ├── desktop/                  # Electron 桌面应用
│   │   ├── resources/            # 托盘模板图标与 macOS entitlements
│   │   └── src/
│   │       ├── shared/           # 设置、IPC、选源和悬浮条规则
│   │       ├── main/             # 系统集成与录制状态机
│   │       ├── preload/          # CommonJS 隔离桥
│   │       └── renderer/         # 主窗口、悬浮条和隐藏录制引擎
│   └── extension/                # WXT 插件
│       ├── entrypoints/
│       │   ├── background.ts     # 后台：调度、消息中心、任务队列唤醒
│       │   ├── offscreen/        # 离屏文档：采集、混音、录制、写盘、执行处理任务
│       │   ├── popup/            # 弹窗：录制设置
│       │   ├── capture.content/  # 页面内录制：在发起录制的网页里取流、混音、录制
│       │   ├── recorder-sink/    # 页面内录制的存储 iframe：把分片写进插件 OPFS
│       │   ├── recorder/         # 采集标签页：网页不能注入时的退路
│       │   ├── app/              # 插件内网页：历史、结果页、设置、首次引导
│       │   └── overlay.content/  # 页面内悬浮录制面板：计时、暂停 / 继续、结束、错误提示
│       ├── platform/             # Chrome 平台适配：把 chrome.* 注入到下面各包
│       └── wxt.config.ts
├── packages/
│   ├── app-shell/                # 共享历史、结果页、设置组件和服务配置
│   ├── core/                     # 领域模型 + 数据格式 + 插件注册中心（无任何浏览器 API）
│   ├── recorder/                 # 录制管线：来源 → 混音 → 编码 → 输出
│   ├── storage/                  # 存储适配器：本地文件夹、OPFS（将来：服务端、WebDAV）
│   ├── providers/                # 转写 / 大模型服务商：百炼 Paraformer、OpenAI 兼容（Groq、OpenAI 预设）
│   ├── pipeline/                 # 会后处理：任务队列 + 可插拔步骤（转写 → 纪要 → 关键帧 …）
│   ├── exporters/                # 导出：MP4、SRT、TXT、Markdown、DOCX …
│   ├── ui/                       # 设计系统：shadcn 组件、主题、图标
│   └── i18n/                     # 多语言文案
├── docs/                         # PRD、架构、ADR（架构决策记录）
├── .github/workflows/            # CI、发布
└── turbo.json / eslint.config.js / .prettierrc.json / pnpm-workspace.yaml
```

**分层规则（保证扩展性的关键）**

- `packages/*` **禁止直接调用 `chrome.*` / 依赖 WXT**（ESLint 规则强制），需要平台能力时通过接口注入，由扩展的 `platform/` 或桌面端的 `src/renderer/platform/` 实现
- 两端通过 `app-shell` 复用会议界面，录制和处理依赖 `recorder`、`pipeline`、`providers`、`storage` 和 `core`
- `app-shell` 的 `@/` 导入优先取宿主文件。桌面端由 Vite 和 TypeScript 共同解析，宿主提供平台、存储、设置、就绪状态和消息，其余回落到共享包

## 4. 运行时结构

### 桌面应用

```text
快捷键 / 托盘 ─┐
主窗口 / 悬浮条 ─┴─ IPC → 主进程 RecorderService → 隐藏引擎 engine.html
                             ↑                      ├─ RecorderController → OPFS
                             └─ 状态、结果通知 ────────└─ ProcessingQueue → IndexedDB / 数据文件夹
```

- 主进程校验 IPC 来源，通过 10 秒有效、仅用一次的授权分别取得系统声音和画面。录音不需要枚举屏幕。引擎禁用后台节流，录制时每 200 ms 推送状态，状态变化立即推送。关闭主窗口不会销毁引擎。
- 引擎并行打开声音输入。系统声音每次取流最多等 10 秒，麦克风每次授权和取流合计最多等 60 秒。`openResilientAudio` 默认最多等可选输入 3 秒再开录，桌面端将它设为 0，系统声音就绪后无需等待麦克风。设备断开时各路独立重连，切换设备会取消上一次请求。超时、取消或停止后到达的流直接释放。麦克风被拒绝后仅在设备变化或重新授权时重试。
- 立体声视频音轨、单声道转写音轨和波形共用一个 `AudioContext`。仅有声视频在开录前预热，音频时钟连续稳定至少 300 ms 且固定画布已收到首帧后开录，最多等 2 秒。预热不计入录制时长。实测数据与验证范围见 [ADR 0006](adr/0006-desktop-app.md#音画同步)。
- 固定画布在改变窗口大小、切换来源或静止时保持视频输出连续。原始画面轨道触发 `ended` 时，只要本次启用了任一声音输入，引擎就立即发送 `engine.videoEnded`，保留音轨并每秒补最后一帧。纯画面录制沿用 `source-ended` 收尾。
- `sourceLost` 表示原始轨道已结束或窗口连续两次枚举缺失。只在录窗口时每 5 秒无缩略图枚举一次。窗口重现仅解除枚举缺失，换源成功后才清除旧轨道的结束状态并监听新轨道。主进程和引擎按录制会话 ID 核对换源请求，上一场的请求不能改变下一场的画面或已记住的来源。悬浮条按焦点与录制状态显示，隐藏时无需重绘波形。
- 打包版使用 `app://huilu`，开发版使用本地开发服务器。沙箱 preload 只暴露业务请求和订阅。主进程在 `ready` 前同步读取 `settings.json`，用界面语言设置 Chromium 的 `lang` 开关，之后原子写入设置。原生菜单经 `@huilu/i18n/translator` 取词。
- 引擎启动时恢复中断录制，再恢复处理队列。收尾和入队之间用只含录制 ID 的待处理标记衔接。纪要生成后先将 AI 标题写入 OPFS 的 `meeting.json`，仅替换尚未提交的桌面会议的 `Meeting_YYYYMMDD_HHmmss` 默认标题。
- `waitingFolder` 时从 OPFS 打开逐字稿和纪要。引擎在等待授权期间用 localStorage 按会议 ID 记住已通知的结果类型，补写同一结果后清除标记，只刷新界面。由逐字稿补生成纪要时另行通知。

### 桌面续录

结果页通过可选操作区发起 `recorder.start({ continuing, target })`。音频会议直接沿用当前声音开关，视频会议先选画面。引擎从已提交的会议目录或本机 OPFS 读取原文件，按实际编码宽高固定画布，按原 AAC 采样率混音。普通桌面录制默认用 48 kHz。界面显示原时长加本次时长，静音计时独立计算。

1. 每一段先独立写入 OPFS。分段的 `manifest.continues` 记录原会议 ID 和已提交的目录名。列表隐藏这些段，并限制编辑、归档原会议。启动恢复、正常结束都经 `ProcessingQueue.append` 调度，正在执行的任务结束后再排队。
2. 桌面引擎注入 `continuations`。转写音频和带声视频分别按各自的音轨结尾接续。`mediabunny` 交替复制编码包并流式写入新子目录。除最后一段外，只保留时间戳早于本段音频结尾的画面包。

   写完回读文件大小和轨道。音频时长应为两段音频时长之和，视频末帧时间戳应为视频接缝时间加上新段的末帧时间戳，两项误差均不得超过 0.5 秒。通过后先持久化待转写起点，再在会议锁内写 `meeting.json` 和 `manifest.json`。后者用 `tracks.*.dir` 切换文件，用 `parts` 记录已接入的 ID 和起点。改写完成后才删除旧分片和续录。重启遇到已在 `parts` 中的段只清理，不重复接入。

3. 提交报错后回读 `manifest.parts`，已含该段就按成功处理。若读到空文件或损坏内容，只有本次提交仍持有原状态时才能回滚。确认原状态完好或已恢复后，才清理该段的暂存目录并另存该段。首次续录纯文件夹会议时，清理后确认本机目录为空才删除它。读盘或恢复失败时保留新旧媒体、续录段和任务检查点，重启后核对。
4. 每轮处理首次访问数据文件夹时固定句柄，读取原件、校验归属、写回媒体和文本都使用同一目录。已切换的会议先同步媒体、时长和接缝标记，通过 `meeting.changed` 刷新回放，再处理文本。失去目录授权时等待重新授权，重试会重新取句柄并校验归属。
5. 没有逐字稿时按整场转写。已有逐字稿时按 `append.fromMs` 取新增音频，支持发言人区分的服务另带最多 10 分钟上下文。按重叠时长从大到小一对一匹配，即使两段各只有一人，也要求重叠至少 1 秒且覆盖新编号在上下文中至少一半发言时间。服务不区分发言人时，单人会议直接沿用原编号。纪要使用应用发言人合并关系后的全文。静音续录保留原文和有效纪要。此前生成失败时按全文补生成，已生成但写回失败时核对输入，只有时长变化就直接补写。
6. 发布新增逐字稿前在 `.huilu-owner.json` 写入 `summaryStale: true`。各宿主都跳过旧纪要，直到新 `summary.json` 写入并回读成功。即使本机任务显示已完成，只要共享纪要失效且大模型已就绪，结果页仍提供「生成纪要」操作。归属文件还保存上次写入的 Markdown 指纹。任一宿主要替换非空、已写完的 Markdown 时，指纹不同或缺失就将原文备份到 `summary.previous.md`，重名时加序号。普通补处理只给已提交的会议补缺失媒体，防止扩展用自己的旧副本覆盖桌面续录。

### Chrome 扩展

```
 弹窗 / 悬浮面板 / 插件网页 ──(类型安全消息)──▶ 后台 Service Worker（调度中心，随时可能被浏览器回收，不做重活）
                                                  │ 创建 / 唤醒
                                                  ▼
                                    离屏文档（长时间运行）
                                    ├─ 录制：tabCapture / getDisplayMedia / 麦克风 → Web Audio 混音 → MediaRecorder
                                    │        → 每 5 秒一个分片写入 OPFS（崩溃最多丢 5 秒）
                                    └─ 处理任务：转写 → 纪要 → 关键帧 → 整理写入用户文件夹
                                                  │
                        IndexedDB（任务队列、进度） + 用户数据文件夹（最终文件）
```

- Service Worker 会被浏览器随时回收，所以**所有耗时工作都放在离屏文档里**，任务状态持久化在 IndexedDB，被打断后可以从上次完成的步骤继续
- 写入用户文件夹需要授权；如果授权失效，任务会停在「待写入」状态，等用户打开插件网页重新授权后自动补写
- 扩展录视频时，`mixCapturedStream` 在混音图建好后用固定画布等比绘制来源，窗口缩放不改变编码尺寸。原始轨道仍负责通知共享结束。仅声音模式、来源已结束或浏览器缺少轨道处理器或生成器时沿用原始轨道。扩展暂不提供续录。
- **录制宿主**：「快捷录制当前标签页」在离屏文档。统一来源选择优先在发起录制的网页里进行（`entrypoints/capture.content`）：后台注入内容脚本并把录制设置交给网页，用户在页面录制面板上点「选择来源」后由 `getDisplayMedia` 弹出共享选择框（它要求网页内的点击；只有它能让窗口来源带上系统声音：标签页录标签页声音，窗口 / 整个屏幕录系统声音，开关默认由 Chrome 决定为关闭）。取流、混音和 MediaRecorder 在内容脚本里运行，分片经私有 MessagePort 交给隐藏的插件 iframe（`entrypoints/recorder-sink`）写入插件 OPFS；iframe 只接受后台校验过一次性令牌的端口。录制跟着网页走（刷新 / 跳转 / 关闭即中断，可从「未完成的录制」恢复），麦克风按网站授权。非 HTTPS 网页或网页不能注入（chrome:// 等）时退回可见的采集标签页（`entrypoints/recorder`）。后台把暂停 / 继续 / 结束转给实际宿主，快捷键同理
- **录制界面分工**：弹窗只负责开始前的设置，开始成功后自动关闭；录制中再打开只显示简短状态和「显示录制面板」。页面内悬浮录制面板是唯一的计时、暂停 / 继续、结束和错误提示入口，悬浮在网页之上、不改变网页布局，可拖动、收起、关闭。录制窗口选好来源后自动最小化、不显示进度，结束后自动关闭；它不能被关闭，关闭会中断录制（数据可在「未完成的录制」中恢复）
- **悬浮面板的注入**：不在 manifest 声明 content script、不申请「所有网站」权限，由后台在用户点击弹窗 / 按快捷键后借 `activeTab` 用 `scripting.executeScript` 注入当前标签页；样式编译进脚本放入 Shadow DOM（不设 web_accessible_resources）。`chrome://` 等不允许注入的页面，弹窗保留并直接提供控制。最近一次结果（已保存 / 部分保存 / 未能保存）和开始失败原因存在后台 session 存储里，悬浮面板和空闲时的弹窗都显示，直到用户关掉（弹窗「知道了」、空闲时关闭面板）或开始新的录制。标签页「音频 + 视频」录制会录下网页画面，展开的面板也会出现在视频里

### Recording → processing integration (U-34)

- 录制结束后，OPFS 的 `recordings/<id>/` 中保存 `manifest.json`、`meeting.json` 和音视频分片。轨道目录默认为 `audio/`、`video/`，续录后以各轨道的 `dir` 为准。打开录制目录后，用 `readTrack('audio', audio.chunks, mimeType, audio.dir)` 得到可作为 `AudioInput.blob` 的惰性拼接文件。
- **媒体格式**：`meeting.media.audio.mimeType` 是 MediaRecorder 实际输出的类型（当前 Chrome 为 `audio/webm;codecs=opus`，约 10 MB/小时）；视频轨按平台探测，Linux 为 `video/mp4;codecs=avc1…,opus`，Windows / macOS 预期为 AAC。转写只用纯音频轨
- **本地解码验证**：`spikes/scripts/avsync.mjs` 的 `decodeErrors` 统计每条流的包数 / 解码帧数，本机已验证的 FFmpeg 8.0.1 Opus 解析器在 WebM 文件末尾的误报（其他版本未验证）单独列在 `ignored`，不计为错误（`npm run test:decode` 回归）。这只证明文件能被本地解码，**服务商能否接受要用真实 Key 实测**
- **服务配置**：`transcriptionSetting` / `llmSetting`（`chrome.storage.local`，含 API Key）。离屏文档没有 `chrome.storage`，需由后台读取后随消息传入，或由后台转发 `storage.watch` 的变化；`dataFolderAuthorizedSetting` 同理
- **数据文件夹**：`dataFolder`（句柄在 IndexedDB，离屏文档同源可读）。离屏文档只能在 `isReady()` 为 true 时写入，不能申请授权；未授权时停在「待写入」，由插件网页重新授权后（`dataFolderAuthorizedSetting` 变化）补写
- **Offscreen lifecycle**: cleanup now checks recorder activity, temporary offscreen operations, and queued/running processing jobs. Reasons include `USER_MEDIA`, `AUDIO_PLAYBACK`, and `BLOBS`; delayed retries keep the document alive. The offscreen document is the single queue writer. Browser startup resumes interrupted jobs.
- **Processing contract**: native IndexedDB (`huilu-pipeline`) persists jobs; OPFS holds intermediate transcripts, summaries, and slice results. Folder authorization is requested only in a visible page. See the [pipeline README](../packages/pipeline/README.md) for states, retry behavior, ownership reservations, and the U-35 file contract, and [U-34 verification](U-34-VERIFICATION.md) for measured coverage and acceptance gaps.

## 5. 扩展点设计

所有可扩展的能力都用同一种模式：**在 `core` 定义接口 → 各实现单独成模块 → 在注册中心登记**。界面（比如设置页的服务商列表、配置表单）根据登记信息自动生成。

```ts
// packages/core —— 转写服务商接口（示意）
export interface TranscriptionProvider {
  id: string // 'dashscope-paraformer' | 'openai-compatible' | ...
  name: string
  configSchema: z.ZodType // 设置页根据它自动生成表单并校验
  capabilities: {
    diarization: boolean // 能否区分发言人
    maxFileBytes?: number // 超出时由管线自动切片
    languages: string[]
  }
  testConnection(config): Promise<void>
  transcribe(input: AudioInput, config, ctx: { signal; onProgress }): Promise<Transcript>
}
registry.transcription.register(paraformer)
registry.transcription.register(openaiCompatible) // 内置 Groq / OpenAI 预设
```

| 扩展点       | MVP 内置实现                                       | 以后加一种要做什么                                       |
| ------------ | -------------------------------------------------- | -------------------------------------------------------- |
| 转写服务商   | 百炼 Paraformer、OpenAI 兼容（Groq / OpenAI 预设） | 新写一个 Provider 模块并登记，比如 Deepgram              |
| 大模型服务商 | OpenAI 兼容（千问、DeepSeek、Ollama …）            | 加一个 AI SDK 的服务商包                                 |
| 存储后端     | 本地文件夹（File System Access）、OPFS             | 实现 `StorageAdapter`，比如服务端 API、WebDAV            |
| 处理步骤     | 转写、纪要、关键帧                                 | 实现 `PipelineStep`，比如翻译、脑图、说话人命名          |
| 纪要模板     | 通用                                               | 新建一个「Prompt + 输出 Zod schema」文件，比如周会、面试 |
| 导出格式     | MP4、SRT、TXT、Markdown                            | 实现 `Exporter`，比如 DOCX、离线 HTML                    |
| 录制来源     | 标签页、窗口 / 屏幕、麦克风                        | 新增一个来源，比如摄像头画中画                           |

## 6. 数据格式（对外契约）

- 每场会议的文件夹里，`meeting.json` 带 `schemaVersion`；`core` 内置按版本逐级迁移的逻辑，老数据打开时自动升级
- Transcript and Summary use the core Zod schemas. Exported JSON Schema files are not implemented yet.
- The user folder is authoritative for completed meetings and edits. OPFS retains recordings and intermediate results until they can be written. In-flight IndexedDB jobs contain operational checkpoints that cannot be rebuilt from the final folder alone; they are not disposable index data.

## 7. 工程规范

- Conventional Commits；PR 必须通过 CI（Prettier、ESLint、类型检查、单元测试、构建）
- 重要技术决定写成 ADR 放进 `docs/adr/`，比如「为什么选 WXT」「为什么所有耗时工作都放在离屏文档」
- 版本号用 Changesets 管理，打 tag 后 GitHub Actions 自动构建 zip 并发布 Release

## 8. 当前进度

| 包                   | 状态                                                                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/desktop`       | macOS 已实测系统录音、窗口录制、换源、崩溃恢复与数据文件夹写入。转写和纪要使用本地模拟服务。Windows 待验收                            |
| `packages/app-shell` | 扩展和桌面共用的 UI 与宿主适配契约                                                                                                    |
| `apps/extension`     | ✅ 框架已搭好：弹窗、侧边栏、插件网页（历史 / 设置 / 首次引导，hash 路由）、后台、离屏文档录制、类型安全消息、中英文切换、固定插件 ID |
| `packages/core`      | ✅ 数据格式（Meeting / Transcript / Summary）、版本迁移、全部扩展点接口、注册中心                                                     |
| `packages/i18n`      | ✅ 中英文文案、语言检测、key 一致性测试                                                                                               |
| `packages/ui`        | ✅ Tailwind 4 主题（含深色模式）、Button 组件                                                                                         |
| `packages/recorder`  | ✅ 两路录制 → OPFS 分片：写后校验、失败即停、开始互斥、崩溃恢复（见包内 README）                                                      |
| `packages/storage`   | ✅ 本地文件夹（File System Access，句柄存 IndexedDB，读写前检查授权）、OPFS；每次写入回读校验大小                                     |
| `packages/providers` | ✅ U-34: Paraformer upload/polling/diarization, compatible ASR, and AI SDK summaries; mock/browser validated, real APIs pending       |
| `packages/pipeline`  | ✅ U-34: persistent queue, splitting, retry/recovery, folder writes, History processing controls; see verification limits             |
| `packages/exporters` | ✅ U-35: TXT / SRT / Markdown, verified MP4 download, AAC/M4A conversion when supported                                               |

## 9. 已确认的决策（2026-09-24）

WXT、React + Tailwind + shadcn/ui、Vercel AI SDK、ESLint + Prettier、MVP 同时支持中英文。
