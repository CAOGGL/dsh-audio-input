# 验证记录

本页只保留可公开复现的验证摘要。验证环境为 Windows、DeepSeek Harness Desktop `0.3.0-rc.2`、`@earendil-works/pi-ai 1.9.0`、OpenAI `gpt-6.3-astra`（Responses API）。Astra 是已完成真实听音和视频观看验收的参考模型；音频运行时匹配所有 `model.api === "openai-responses"` 的音频理解模型，不设置厂商或型号白名单。视频沿用同一 Responses 格式桥接，但当前官方指南只列出 Astra 支持视频理解，线路还必须支持 Files API 与服务端 `video_read`。

## 官方协议依据

- [OpenAI Audio understanding](https://developers.openai.com/api/docs/guides/audio-understanding.md)：以 Astra 为例说明 Responses `input_audio.audio_url` 内联音频；单个 data URL 上限 50 MiB，单次请求解码后的音频上限 64 MiB，单个录音最长 20 分钟。这是默认预算的依据，其他服务商的上限需另行核对。
- [OpenAI Responses API reference](https://developers.openai.com/api/reference/resources/responses)：用户内容使用 `input_audio` 项。
- [GPT-6.3 Astra 模型页](https://developers.openai.com/api/docs/models/gpt-6.3-astra)。
- [OpenAI Video understanding](https://developers.openai.com/api/docs/guides/tools-video-understanding.md)：用 Files API（`purpose=user_data`）上传视频，Responses 用户内容使用 `input_video_reference`（`execution=server` + `file_id`），并启用 `{type:"video_read",execution:"server"}` 工具。官方指南当前写明仅 GPT-6.3 Astra 支持。

注意：较早 Chat Completions 示例使用 `input_audio: {data, format}`，本插件面向 `openai-responses`，使用 `{type:"input_audio", audio_url:"data:audio/mpeg;base64,..."}`。

## 自动化测试

运行：

```bash
npm test
```

当前 **25 tests, 25 pass, 0 fail**，覆盖：

1. DSH 内容寻址音频句柄解析、路径绑定、伪造路径拒绝。
2. 官方 `input_audio.audio_url` 形状与输入不可变。
3. 非目标文本、图片不处理。
4. `listen_audio` 经 `tools/post-execute → additionalContexts` 向父模型注入音频。
5. 绝对路径与支持扩展名校验。
6. 最新优先的 60 MiB 解码预算；旧音频省略且不再调用解析器。
7. 预算耗尽后更旧音频不再解析。
8. 真实 FFmpeg 输出 24 kHz 单声道 64 kbps 默认档。
9. volatile `precision` 实时引用与默认 `balanced`。
10. 高精度档的时长回退边界；20 分钟可选择省流或标准。
11. 同一个 resolver 依次输出 compact / high 两档并复用缓存，无需重建实例。
12. `clear_audio` 参数校验、路径归约、标记往返。
13. 按名清理后，标记之前同名音频不再注入；标记之后的重新加载保持活跃。
14. `clear_audio({all:true})` 清理此前全部音频，之后的音频保持活跃。
15. 全部音频都被清理时，模型包装器仍传递清理提示，不保留旧附件句柄。
16. 任意 `openai-responses` 模型按格式匹配，旧配置的 provider/model 固定值不再阻挡；其他 API 原样透传。
17. MP4 内容寻址附件被识别为视频令牌，不混入音频待处理表。
18. `watch_video` source 校验绝对路径、`.mp4`、大小护栏、可读文件与 MP4 `ftyp` 容器标记。
19. Files 端点从标准 `/v1`、`/v1/` 和 `/v1/responses` base URL 正确推导，非法 URL 报错。
20. 视频令牌变成 `input_video_reference`（server）并启用服务端 `video_read`；客户端函数工具在观看步骤被剔除，原参数数组不被修改。
21. `clear_video` 参数校验、独立标记，仅抑制更早视频，不误伤音频，再次加载的视频保持活跃。
22. 在模拟 Files API 下验证缓存按会话/凭证指纹/端点/SHA 复用同一 `file_id`，multipart 的 `purpose=user_data`、文件名、字节数、Bearer 头、按名清理与 DELETE，以及清理后仍活跃视频重新上传。
23. 模型包装器使用 provider 提供的自定义 fetch 上传，插入托管引用并启用视频工具，缓存与真实会话绑定。
24. 视频只在加载后的下一步 request 中生效；后续真人消息到来时旧引用自动收起，`watch_video` 再次加载仍可激活。
25. `Models.applyAuth` 的已保存 OAuth/凭证可被安全复用，上传使用同一认证视图，API Key 不出现在日志或返回值中。

测试中会启动本地 FFmpeg 转码合成的短 WAV；视频、凭证和 Files API 路径使用本地模拟响应。不会访问模型服务或消耗额度。

## 真实 DSH 会话验证

### DSH 直接工具调用

模型直接调用 `listen_audio` 读取一段语音录音。工具结果的 durable 内容包含真实 `audio` 块和简短确认，同时插件用 `additionalContexts` 添加携带 `file` 块的合成用户消息。下一模型步骤直接回答录音中的访问码 `7429`。

随后要求“不调用工具，仅凭上下文中的音频再回答一次”，模型仍直接回答 `7429`，说明音频随历史保留。

### PTC `code_run` 调用

目标会话使用 `agentPreset: direct`。模型只直接调用 `code_run`，在其程序中执行：

```ts
await tools.listen_audio({ path: '...\\spoken-code.wav' })
```

`tool/ptc-dispatch` 中有 `audio` 块，但 `code_run` 返回给父模型的主工具结果只有 canonical JSON 元数据。修复后插件额外写入的合成 `user/message` 出现在日志中，模型下一步直接回答 `7429`。PTC 历史重放也再次答对。

### 真实精度切换

在 DSH 设置页打开“音频精度”：

- 默认显示“标准”（24 kHz 单声道 64 kbps），页面保存状态正常。
- 选择“高精度”后保存成功，配置中实际写入 `precision: high`。
- 新一次真实调用 `listen_audio` 生成了新的 `48000 Hz / 2 channels / 128 kbps` MP3 缓存；旧的默认档缓存仍在，证明运行实例按新档编码。
- 验收后通过同一设置页恢复“标准”，配置写回 `precision: balanced`。

### `clear_audio` 与重新加载

真实 PTC 会话中，模型先调用 `tools.listen_audio` 读取 `spoken-code.wav`，再调用 `tools.clear_audio({names:["spoken-code.wav"]})`。

- PTC dispatch 记录 `clear_audio` 成功。
- 下一模型步骤收到持久的合成用户消息，包含 `[DSH_AUDIO_CONTEXT_CLEAR]{"names":["spoken-code.wav"],"all":false}[/DSH_AUDIO_CONTEXT_CLEAR]` 及说明。
- 模型该步回答“未能确认四位访问码”。
- 随后再次调用 `listen_audio` 读取同一文件，下一模型步骤直接回答 `7429`。

这证明清理标记会抑制旧的音频，而重新加载能让它恢复；不删除原件或历史。

## 压缩与预算实测

### 真实长会话历史

七段真实音频的计算解码总量原为 **74,520,181 字节（71.07 MiB）**，会超过 64 MiB 请求上限。改用统一的 24 kHz 单声道 64 kbps 档后：

- 七段解码合计 **20,277,600 字节（19.34 MiB）**。
- 内联 data URL 合计 **4,512,837 字节（4.30 MiB）**。
- 七段全部保留，省略 0 段。

### 完整长 WAV

84,231,404 字节、477.5 秒的原始 WAV，经 FFmpeg 转成 24 kHz 单声道 64 kbps MP3：

| 项目 | 结果 |
| --- | --- |
| 原始直接内联 | 超出 50 MiB，不允许 |
| 最终 data URL | 约 4.86 MiB |
| 解码估算 | 约 21.86 MiB |
| 首次转码 | 约 1.3 秒（本机） |
| 命中缓存 | 约 1 ms |

该压缩音频也经真实模型验证，可直接描述听到的音乐层次与情绪变化。

## 原生视频理解实机验证（2026-12-18）

测试素材为公开的 `test/video-probe.mp4`：2,404 字节、2.8 秒、H.264、320×180、10 fps，无音轨；用 FFmpeg `color` 滤镜从 0–1.4 秒纯红切换为 1.4–2.8 秒纯蓝。素材不包含用户信息。

### 链路检查

1. 新建 DSH PTC 会话，选择 `openai / gpt-6.3-astra`。
2. 模型在 `code_run` 中调用 `await tools.watch_video({path:'C:\\\\...\\\\test\\\\video-probe.mp4'})`。`tool/ptc-dispatch` 返回 durable `video` 附件 + 文本，随后 `additionalContexts` 让父模型收到含 `file` 块的合成用户消息。
3. 初次实测暴露并修复了两处真实集成问题：上传必须复用 pi-ai `applyAuth` 给出的 OAuth/API 凭证；OpenAI hosted preview 不能与 DSH 的客户端函数工具同请求，因此观看步骤只保留服务端 `video_read`，后续真人消息自动收起旧视频引用并恢复工具。
4. 最终实机请求成功，没有上传错误或 `tools` 400。模型基于托管视频回答：

   > 我确实看到了视频的实际画面，颜色顺序为：1. **0～1.4 秒：** 全屏纯红色。2. **1.4～2.8 秒：** 全屏纯蓝色。可见图形：只有铺满整个画面的矩形纯色色块，没有看到圆形、三角形、文字或其他图案。画面从红色直接切换为蓝色，没有明显的渐变过渡。

### 工具恢复与缓存管理实测

下一轮不重新加载视频，要求模型直接管理缓存：

- 外层仍可调用 `tools.code_run`，说明 DSH 工具已恢复，没有被托管视频永久锁住。
- `tools.manage_video_cache({action:'status'})` 返回当前会话 1 条：`video-probe.mp4 — ready, 2404 bytes, file_id file-BzSrGCfZzQc4EYTYmfG1LH`。
- `tools.manage_video_cache({action:'clear',names:['video-probe.mp4']})` 返回“Cleared 1 hosted video cache entry… Remote Files were deleted”。随后 `status` 返回 `No hosted video uploads are cached for this session.`
- 原始 MP4 与 DSH 附件库未被删除；测试结束后归档临时会话，没有在仓库中保存会话日志、令牌或 OAuth 凭证。

## 安全与隐私边界

- 只处理 `model.api === "openai-responses"` 的兼容格式路由，不绑定厂商、账户或型号；模型是否真的接受音频由服务商判定。
- 只识别 DSH 内容寻址附件目录中的真实文件句柄；校验完整 SHA-256 与大小。
- `listen_audio` 只读取调用者指定且 Host 可读的本地音频。
- 音频发送到用户配置的模型服务商，不发送到其他地址；插件不提供本地转写。
- `clear_audio` 仅影响未来模型请求的听音上下文，不删除附件、原件、历史或工具结果。
- 未在此公开仓库附带任何真实用户音频、会话日志、密钥或本地验证脚本。
- 视频只从调用者显式指定或用户主动附加的本地 MP4 读取，并重新校验大小与 SHA-256；凭证只由 pi-ai 解析到内存，缓存列表只返回文件元数据与远端 `file_id`，不返回 API Key、OAuth token 或授权头。
- 视频上传与删除只发往当前 Responses 配置对应的 Files 端点；托管服务端读取的临时副本与 Files 保留策略受服务商数据条款约束。`manage_video_cache clear` 删除当前会话上传的远端 Files，但原始文件、DSH 附件和会话历史保留。
