# 验证记录

本页只保留可公开复现的验证摘要。验证环境为 Windows、DeepSeek Harness Desktop `0.3.0-rc.2`、`@earendil-works/pi-ai 1.9.0`、OpenAI `gpt-6.3-astra`（Responses API）。Astra 是已完成真实听音验收的参考模型；运行时匹配所有 `model.api === "openai-responses"` 的音频理解模型，不设置厂商或型号白名单。

## 官方协议依据

- [OpenAI Audio understanding](https://developers.openai.com/api/docs/guides/audio-understanding.md)：以 Astra 为例说明 Responses `input_audio.audio_url` 内联音频；单个 data URL 上限 50 MiB，单次请求解码后的音频上限 64 MiB，单个录音最长 20 分钟。这是默认预算的依据，其他服务商的上限需另行核对。
- [OpenAI Responses API reference](https://developers.openai.com/api/reference/resources/responses)：用户内容使用 `input_audio` 项。
- [GPT-6.3 Astra 模型页](https://developers.openai.com/api/docs/models/gpt-6.3-astra)。

注意：较早 Chat Completions 示例使用 `input_audio: {data, format}`，本插件面向 `openai-responses`，使用 `{type:"input_audio", audio_url:"data:audio/mpeg;base64,..."}`。

## 自动化测试

运行：

```bash
npm test
```

当前 **16 tests, 16 pass, 0 fail**，覆盖：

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

测试中会启动本地 FFmpeg 转码合成的短 WAV；不会访问模型服务或消耗额度。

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

## 安全与隐私边界

- 只处理 `model.api === "openai-responses"` 的兼容格式路由，不绑定厂商、账户或型号；模型是否真的接受音频由服务商判定。
- 只识别 DSH 内容寻址附件目录中的真实文件句柄；校验完整 SHA-256 与大小。
- `listen_audio` 只读取调用者指定且 Host 可读的本地音频。
- 音频发送到用户配置的模型服务商，不发送到其他地址；插件不提供本地转写。
- `clear_audio` 仅影响未来模型请求的听音上下文，不删除附件、原件、历史或工具结果。
- 未在此公开仓库附带任何真实用户音频、会话日志、密钥或本地验证脚本。
