# Native audio input for Responses-format models

This local Host + Web plugin adds native audio understanding to any audio-capable model using
the installed DSH 0.3.0-rc.2 OpenAI Responses wire format (`model.api === 'openai-responses'`).
It does not replace the installed model adapter or rewrite session history. GPT-6.3 Astra is the
reference model used for live verification; there is no hardcoded provider or model allowlist.

Attach a supported audio file (`.wav`, `.mp3`, `.m4a`, `.webm`, or `.ogg`) to a message using
the normal file upload control while an audio-capable Responses-format model is selected.
Whether a particular model accepts audio is a provider capability; the plugin selects the wire
format, not the list of models.

The plugin recognises DSH's read-only attachment handle before the model request is sent,
verifies the content-addressed attachment, and replaces the handle in the outgoing Responses
payload with an official `input_audio` item. Every recording sent for native listening is
transcoded with FFmpeg to a lightweight MP3, carried inline as an `audio_url` data URL. The
original attachment is never modified; compressed copies are cached under the system temporary
directory by attachment digest and precision profile. FFmpeg and FFprobe are therefore required
even for small WAV files.

### Precision settings

The plugin owns one volatile Host config field, `precision`, and contributes a localized
**Settings → Audio precision** page with three choices:

| Value | Label | Encoding | Typical use |
| --- | --- | --- | --- |
| `compact` | 省流 / Data saver | 16 kHz mono, 32 kbps MP3 | Smallest requests; speech and basic tone |
| `balanced` | 标准 / Standard | 24 kHz mono, 64 kbps MP3 | Default; balanced speech and music detail |
| `high` | 高精度 / High precision | 48 kHz stereo, 128 kbps MP3 | Short clips where treble and stereo detail matter |

The settings page uses DSH's shared configuration forms, so the choice is saved in the profile by
DSH rather than rewritten by this plugin. The Host reads the live field on every request and the
resolver cache key includes the precision, so the next audio request uses the new profile even
when a form of that audio was already encoded at another precision. No plugin restart is needed.

All tiers must fit the same 60 MiB decoded-context budget. At 20 minutes only `compact` and
`balanced` fit; the encoder automatically steps down from the selected tier until the recording
fits. For example, `high` handles recordings up to about 5.3 minutes and falls back to `balanced`
for the full 7m57s soundtrack. It never silently exceeds the provider limit.

### History replay budget

The durable session keeps every original attachment and audio message, but the provider counts
all audio included in one request and rejects more than 64 MiB decoded audio. The bridge therefore
serializes only the newest audio that fits its **60 MiB** per-request budget. Earlier audio parts
are replaced transiently in the outgoing payload by a text notice naming the omitted recording
and explaining that `listen_audio` can load it again. This does not mutate the session history.
Every admitted recording is already compressed to the effective precision tier before this
budget is applied.

## `listen_audio` tool

When an audio-capable Responses-format model is active, the Agent can call
`listen_audio({ "path": "C:\\absolute\\path\\to\\recording.wav" })` on its own. The tool supports
the same audio types and limits as attachments. It validates and probes the file, creates the
compressed listening copy, stores a verbatim original through DSH's attachment service, and returns a durable `audio` content
block with a short acknowledgement.

Its `tools/post-execute` hook uses the supported `additionalContexts` channel to add a synthetic
next-step user message to the same Agent. The message contains DSH's durable `file` block for the
stored audio; on the next model request dsh-llm projects that block to an attachment handle and the
plugin's pi-ai bridge replaces the handle with the native `input_audio` item. This `additionalContexts`
route is required because a PTC `code_run` program receives only the canonical JSON return value of
a nested tool call; an `audio` block placed only in that nested tool result stays in the PTC log
and never reaches the parent model. The bridge handles both Native and PTC calls.

This is real in-context audio for the calling model, not a second-model summary or local speech-to-text.
The synthetic user message is durable, so later Agent steps and turns replay the audio from history
without calling the tool again, subject to the newest-first per-request budget above. If an earlier
recording appears as an omission notice, call `listen_audio` with its path again to append it as
the newest audio.

## `clear_audio` tool

The Agent can explicitly prune its active listening context:

```json
clear_audio({ "names": ["phrase0.mp3", "listen_surge.mp3"] })
clear_audio({ "all": true })
```

`names` accepts up to 64 file names (or paths, reduced to their base name) and matches
case-insensitively. `all: true` targets every audio occurrence before the call. At least one
valid selector is required.

The tool itself is read-only with respect to stored files. Its `tools/post-execute` hook appends
a durable synthetic user message containing a `[DSH_AUDIO_CONTEXT_CLEAR]` marker and JSON
selection. On every request the audio bridge finds the latest clear marker for each recording
name (and the latest clear-all marker). Matching attachment occurrences before that marker are
transiently replaced by a cleared notice and are not resolved or sent as `input_audio`. Because
the marker lives in the conversation, the cleanup survives process restarts and PTC replay.

A later `listen_audio` occurrence is positioned after the marker, so it is active again in future
requests. The tool does not delete the original file, DSH's stored attachment, the
durable tool result, or prior messages; the UI transcript still shows what was heard earlier.
It affects what the model will hear in future requests from this session.

The `path` argument must be absolute. The tool reads files available to the DSH Host process;
whether the Agent can call it is controlled by the same profile/tool availability as other tools.

The default limits follow the verified OpenAI audio understanding guide: inline data URL at most 50 MiB, decoded
audio at most 64 MiB per request, and at most 20 minutes per recording. The plugin keeps a
60 MiB decoded-audio budget for headroom; other providers exposing the same format may set
different limits, so verify against their documentation before importing long recordings.
Compression requires `ffmpeg` and `ffprobe` on the
Host PATH (or `ffmpegPath` / `ffprobePath` in config).

This is a local compatibility plugin, not part of the signed DSH distribution. A future DSH
release with native audio blocks may supersede it.
