<p align="center">
  <img src="icon.svg" width="84" height="84" alt="DSH Native Audio Input icon">
</p>

<h1 align="center">DSH Native Audio Input</h1>

<p align="center"><strong>让所有兼容 Responses 音频格式的音频理解模型真正听见，而不只是收到附件元数据。</strong></p>

<p align="center">
  <img alt="DeepSeek Harness 0.3.0-rc.2" src="https://img.shields.io/badge/DSH-0.3.0--rc.2-4f6bed">
  <img alt="OpenAI Responses input_audio" src="https://img.shields.io/badge/format-Responses%20%C2%B7%20input__audio-10a37f">
  <img alt="tests 16 passed" src="https://img.shields.io/badge/tests-16%20passed-brightgreen">
  <img alt="MIT License" src="https://img.shields.io/badge/license-MIT-blue">
</p>

DSH 0.3.0-rc.2 的模型输入只有文本和图片。通用音频附件在进入模型前会被投影成路径文字，`pi-ai` 的 Responses 转换器也不会生成 `input_audio`。这个插件补上缺失的原生听音链路：**只要当前模型使用兼容的 Responses 音频格式并具备音频理解能力，音频就直接进入当前主模型上下文，没有本地语音转写，也没有第二个模型写摘要。**

插件不绑定 OpenAI 账户、供应商或 Astra 型号。路由按接口格式判断：任何 `model.api === "openai-responses"` 的模型都会经过桥接，由服务商判断该型号是否真的接受音频。**GPT-6.3 Astra 是已完成真实听音验证的参考模型，不是唯一支持目标。**

> 社区插件，不是 OpenAI 或 DeepSeek 官方项目。当前在 DSH Desktop `0.3.0-rc.2`、`@earendil-works/pi-ai 1.9.0` 上用 GPT-6.3 Astra 完成实机验证；其他同格式音频模型的听感与上限取决于各自服务商。

## 主要优势

| 优势 | 意味着什么 |
| --- | --- |
| **所有兼容音频模型共用一条原生链路** | 不硬编码模型 ID 或供应商；任何具备音频理解能力的 Responses 格式模型都走官方 `input_audio.audio_url`。尤其修复了 PTC `code_run` 内调用工具时，嵌套 `audio` 块到不了父模型的断层。 |
| **设置页实时调精度，不用重启** | “设置 → 音频精度”提供省流、标准、高精度三档。保存写入 DSH volatile 配置，下一次音频请求立即按新档编码，原件始终不变。 |
| **Agent 自己听，也能自己清理** | `listen_audio` 按本地路径加载音频；`clear_audio` 清理指定文件或全部较早音频，释放上下文预算。清理不删原件和历史，再次 `listen_audio` 即恢复。 |

## 1. 所有同格式音频理解模型都能真正进入主模型上下文，包括 PTC `code_run`

Agent 可以自己决定听哪个文件：

```json
listen_audio({ "path": "C:\\absolute\\path\\to\\recording.wav" })
```

工具返回真实的 durable `audio` 内容块，同时通过 DSH 的 `tools/post-execute → additionalContexts` 添加一条带 `file` 块的合成用户消息。下一次请求时，桥接把附件句柄替换为官方 `input_audio`，位于同一主模型上下文中。

这条 `additionalContexts` 路线不是装饰，而是 PTC 必需：

- `tool/ptc-dispatch` 里的嵌套 `audio` 块只留在子调用日志，`code_run` 程序拿到的是 canonical JSON。
- 只重写嵌套工具结果，父模型仍然只看到附件 ID、名称和字节数。
- 通过 `additionalContexts` 送达后，PTC 与实际 Native 直接调用都能听到；后续回合也会从 durable 历史继续重放。

**真实 PTC 验证**：模型先调用 `tools.listen_audio` 读取一段合成的语音录音；日志中的 `tool/ptc-dispatch` 返回 `audio + text`，父模型下一步收到合成 `user/message`，随后未经其他工具直接回答出录音中的访问码 `7429`。

## 2. 设置页调音频精度，实时生效

打开 **设置 → 音频精度**，三档单选并即时保存：

| 档位 | 发往模型的编码 | 适合 |
| --- | --- | --- |
| **省流 / Data saver** | 16 kHz · 单声道 · 32 kbps MP3 | 最小请求；语音与基础语气 |
| **标准 / Standard** | 24 kHz · 单声道 · 64 kbps MP3，**默认** | 语音、音乐、音色细节均衡 |
| **高精度 / High precision** | 48 kHz · 双声道 · 128 kbps MP3 | 较短的片段；保留更多高频与立体声细节 |

所有档位都由 FFmpeg 转码，原始音频和 DSH 附件库不被覆盖。压缩结果按“附件摘要 + 精度档位”缓存在系统临时目录；切换档位后同一实例会重新编码，无需重启插件。较长录音若装不下所选档位，会自动降到能容纳的较低档位，不会悄悄超过服务商上限。

**真实切换验证**：在设置页选择“高精度”后，配置文件写入 `precision: high`；下一次真实调用生成了新的 `48 kHz / 双声道 / 128 kbps` MP3 缓存。验收后已恢复默认“标准”。

## 3. 主动清理听音上下文

音频听多了会撞上 OpenAI 每次请求 **64 MiB 解码音频** 的上限。插件先做两层保护，再给 Agent 主动控制权：

1. **统一压缩**：请求中只发送压缩副本，默认 24 kHz 单声道 64 kbps。
2. **最近优先预算**：每次请求按 60 MiB 解码预算从新到旧选择音频；放不下的较早片段临时替换为省略提示。
3. **主动清理**：Agent 可以明确让某些较早音频不再进入后续请求。

```json
clear_audio({ "names": ["intro.wav", "draft-notes.mp3"] })
```

或一次清理此前全部音频：

```json
clear_audio({ "all": true })
```

`names` 支持音频文件名或路径（取 basename，不区分大小写，单次最多 64 个）。清理会在会话里追加一个持久的 `[DSH_AUDIO_CONTEXT_CLEAR]` 标记；后续请求按标记抑制更早的对应音频，所以 PTC 回放、会话重开也成立。标记之后再次 `listen_audio` 同一文件会重新激活它。

> `clear_audio` 只清理**未来模型请求的听音上下文**。它不删除原始文件、DSH 附件库、工具结果或聊天记录，也不操作输入框里尚未发送的草稿附件。

**真实 PTC 验证**：模型加载 `spoken-code.wav` 后调用 `clear_audio({names:["spoken-code.wav"]})`；下一模型步骤收到带清理标记的合成用户消息，回答“未能确认四位访问码”。随后再次调用 `listen_audio` 读取同一文件，模型直接回答 `7429`。清理与重新加载都在真实 DSH 会话成立。

## 实测摘要

- **16 项自动化测试全部通过**：官方 `input_audio` 协议、任意 Responses 模型格式匹配、内容寻址附件校验、PTC 上下文注入、最近优先预算、三档编码与缓存隔离、长录音自动回退、`clear_audio` 标记与重新加载。
- **目标历史音频压缩**：一次真实长会话里七段素材解码量原本合计 **74.52 MB**，会超过 64 MiB 上限；统一转码后合计 **20.28 MB**，七段全部保留。
- **完整原曲压缩**：84,231,404 字节、477.5 秒的 WAV → 24 kHz 单声道 64 kbps MP3，最终内联 data URL 约 **4.86 MiB**，解码估算 **21.86 MiB**，原始文件未改。
- **真实听觉验证（参考模型 GPT-6.3 Astra）**：压缩后的 `spoken-code.wav`（实际输入 `mp3 / 24000 Hz / 1 channel / 64 kbps`）下一模型步骤直接答出 `7429`；高精度档同样直接答出 `7429`。

更详细的设计说明见 [docs/DETAIL.md](docs/DETAIL.md)，测试记录见 [docs/TESTING.md](docs/TESTING.md)。文中的 GPT-6.3 Astra 是验证参考，不是收窄支持范围。

## 安装

**前置条件**

- DeepSeek Harness Desktop `0.3.0-rc.2`（其他版本可能改变插件依赖的私有接口，需要重新验收）。
- 已配置使用兼容 Responses 音频格式的提供商，并选择具备音频理解能力的模型（例如已验证的 `openai / gpt-6.3-astra`）。
- 运行 DSH Host 的电脑 `PATH` 中有 `ffmpeg` 和 `ffprobe`（也能通过插件配置 `ffmpegPath` / `ffprobePath` 指定）。
- 当前主要在 Windows 上验证。

**安装步骤**

1. 从 GitHub 获取本仓库，或在 DSH 的 **插件 → 添加插件** 中选择本目录 / GitHub 地址安装。
2. 确认 **原生音频输入与精度** 已启用。
3. 新建会话选择任一兼容且支持音频的模型，直接让 Agent 读取本地音频，或打开 **设置 → 音频精度** 选择档位。

当前是 GitHub 源码分发，从仓库直接安装：

```bash
dsh plugin --profile web add github:CAOGGL/dsh-audio-input
```

本地开发目录也可安装：

```bash
dsh plugin --profile web add file:/absolute/path/to/dsh-audio-input
```

> Desktop 的 `desktop` profile 由桌面应用管理；如果 CLI 拒绝写入，直接在 DSH 插件页添加本地目录即可。

## 使用

直接对 Agent 说：

> 用 listen_audio 听 `C:\recordings\meeting.wav`，总结每个人的语气。

> 这通录音已经听完了，用 clear_audio 清理 `meeting.wav`，保留后面两段。

PTC 会话中由 `code_run` 程序调用对应绑定：

```ts
const loaded = await tools.listen_audio({ path: 'C:\\recordings\\meeting.wav' })
const cleared = await tools.clear_audio({ names: ['meeting.wav'] })
```

普通音频文件仍可用 DSH 附件入口发送，桥接会在到达 `openai-responses` 前把它变成原生音频。

## 工作原理

```text
DSH 附件或 listen_audio
        │
        ▼
FileBlock / durable attachment
        │  dsh-llm 投影为只读文件句柄
        ▼
插件：校验 sha256 与附件路径 → FFmpeg 按精度档压缩
        │
        ▼
pi-ai onPayload：token → { type: "input_audio", audio_url: "data:audio/mpeg;base64,..." }
        │
        ▼
当前音频理解模型在主 Agent 中直接听见
```

- **按格式泛化，不设厂商/型号白名单**：任何 `model.api === "openai-responses"` 的模型都可以走桥接；兼容 Chat Completions 或其他协议的模型沿用原行为。模型是否真的具备音频输入能力由服务商决定，不能接收音频的模型会被上游拒绝。
- **不替换适配器**：动态包装已安装 `PiAiAdapter` 的模型快照与 `onPayload`，不修改 `app.asar`，不改 DSH 会话格式。
- **不信任路径文字**：只接受真正的 DSH 内容寻址附件回执，并校验 SHA-256 与大小；`listen_audio` 的文件读取由工具执行者控制。
- **原件不可变**：压缩只发生在临时目录，所有历史仍引用原附件，之后可选任意精度重新编码。

### 已知边界

- 这是针对特定 DSH / pi-ai 版本的兼容插件；DSH 升级后内部接口可能变化，请先在测试 profile 验证。
- 音频理解由你配置的模型服务商处理；插件不提供本地转写，也不把音频发给配置之外的地址。
- OpenAI 单条录音最多 20 分钟、单个内联 data URL 最多 50 MiB、单次请求解码音频最多 64 MiB；插件使用更保守的 60 MiB 请求预算。
- 高精度更适合短录音；更长的录音会自动回退。不要同时启用其他会包装同一音频线路的插件。
- 当前没有独立播放器；压缩缓存只是模型输入缓存，可随时删除，下次按需重建。

## 开发与测试

需要 Node.js（DSH 自带运行时即可）及 `ffmpeg` / `ffprobe`：

```bash
npm test
```

测试覆盖附件识别、协议形状、PTC `additionalContexts`、预算省略、真实 FFmpeg 转码、volatile 精度实时切换、高精度自动回退和 `clear_audio` 的抑制 / 重新激活行为。

可另行测量大文件压缩：

```bash
node test/large-audio-check.mjs /path/to/recording.wav
```

关键文件：

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 插件：附件桥接、编码缓存、`listen_audio`、`clear_audio`、volatile `Config` |
| `client.js` | Web 设置页“音频精度” |
| `test/audio-input.test.mjs` | 协议、编码、预算与清理测试 |
| `cordis.patch.yml` | DSH bundle patch |
| `docs/DETAIL.md` | 架构、精度档、预算与清理语义 |

## 收录授权

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## License

[MIT](LICENSE)。欢迎提交兼容性修复、测试和针对新版 DSH 的适配。
