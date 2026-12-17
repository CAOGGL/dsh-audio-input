import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  AUDIO_PRECISIONS,
  audioClearMarkerText,
  chooseCompressedFormat,
  createAudioResolver,
  createVideoUploadCache,
  filesEndpoint,
  injectAudioPayload,
  injectVideoPayload,
  normalizeClearAudioArgs,
  normalizeClearVideoArgs,
  parseDshFileHandle,
  parseAudioClearMarker,
  parseVideoClearMarker,
  resolvePrecision,
  supportsNativeAudioModel,
  toolAudioSource,
  toolVideoSource,
  tokenizeAudioHandles,
  verifyAttachmentPath,
  videoClearMarkerText,
  wrapModels,
} from '../index.js'

function makeWav({ seconds, sampleRate = 16000, channels = 1, bits = 16, fill = 0x11 }) {
  const dataBytes = Math.floor(seconds * sampleRate * channels * (bits / 8))
  const buffer = Buffer.alloc(44 + dataBytes, fill)
  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + dataBytes, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(channels, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate * channels * (bits / 8), 28)
  buffer.writeUInt16LE(channels * (bits / 8), 32)
  buffer.writeUInt16LE(bits, 34)
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(dataBytes, 40)
  return buffer
}

function makeMp4(tag = 0x22, bytes = 128) {
  const buffer = Buffer.alloc(Math.max(16, bytes), tag)
  buffer.writeUInt32BE(buffer.length, 0)
  buffer.write('ftyp', 4, 'ascii')
  buffer.write('isom', 8, 'ascii')
  return buffer
}

async function fixture(bytes, name = 'voice.wav') {
  const home = await mkdtemp(path.join(tmpdir(), 'dsh-audio-input-test-'))
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const filePath = path.join(home, 'attachments', 'v1', 'files', sha256.slice(0, 2), sha256, name)
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, bytes)
  const handleText = `[File ${JSON.stringify(name)} (${bytes.length} bytes, sha256:${sha256.slice(0, 8)}): verbatim read-only copy saved at ${JSON.stringify(filePath)}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]`
  return { home, sha256, filePath, handleText, env: { ...process.env, DSH_HOME: home } }
}

async function additionalAudio(f, bytes, name) {
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const filePath = path.join(f.home, 'attachments', 'v1', 'files', sha256.slice(0, 2), sha256, name)
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, bytes)
  return `[File ${JSON.stringify(name)} (${bytes.length} bytes, sha256:${sha256.slice(0, 8)}): verbatim read-only copy saved at ${JSON.stringify(filePath)}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]`
}

test('audio handle is parsed and bound to the immutable attachment directory', async () => {
  const bytes = makeWav({ seconds: 0.1 })
  const f = await fixture(bytes)
  const handle = parseDshFileHandle(f.handleText)
  assert.equal(handle.name, 'voice.wav')
  assert.equal(handle.filePath, f.filePath)
  assert.equal(verifyAttachmentPath(handle, f.env).sha256, f.sha256)

  const forged = { ...handle, filePath: path.join(f.home, 'attachments', 'v1', 'files', f.sha256.slice(0, 2), f.sha256, '..', '..', '..', 'secret.wav') }
  assert.equal(verifyAttachmentPath(forged, f.env), undefined)
  assert.equal(verifyAttachmentPath({ ...handle, filePath: handle.filePath.replace('.wav', '.txt') }, f.env), undefined)
})

test('small WAV becomes an official Responses input_audio data URL', async () => {
  const bytes = makeWav({ seconds: 0.25 })
  const f = await fixture(bytes)
  const context = {
    systemPrompt: 'test',
    messages: [{ role: 'user', content: [{ type: 'text', text: f.handleText }, { type: 'text', text: 'What did you hear?' }] }],
  }
  const { context: converted, pending } = tokenizeAudioHandles(context, f.env)
  assert.equal(pending.size, 1)
  const token = converted.messages[0].content[0].text
  assert.match(token, /^AUDIO_ATTACHMENT_[0-9a-f]{32}$/)
  assert.equal(converted.messages[0].content[1].text, 'What did you hear?')

  // This is the shape produced by pi-ai's Responses converter before onPayload.
  const params = {
    model: 'gpt-6.3-astra',
    input: [{ role: 'user', content: [{ type: 'input_text', text: token }, { type: 'input_text', text: 'What did you hear?' }] }],
    stream: true,
    store: false,
  }
  const resolver = async (source) => {
    assert.equal(source.sha256, f.sha256)
    return {
      item: { type: 'input_audio', audio_url: `data:audio/wav;base64,${bytes.toString('base64')}` },
      decodedBytes: bytes.length,
    }
  }
  const output = await injectAudioPayload(params, pending, resolver)
  assert.notEqual(output, params)
  assert.deepEqual(output.input[0].content[0], {
    type: 'input_audio',
    audio_url: `data:audio/wav;base64,${bytes.toString('base64')}`,
  })
  assert.deepEqual(output.input[0].content[1], { type: 'input_text', text: 'What did you hear?' })
  assert.equal(params.input[0].content[0].type, 'input_text', 'input params are not mutated')
})

test('ordinary text, images, and non-target text are not rewritten', async () => {
  const context = {
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'literal [File "fake.wav" (1 bytes, sha256:00000000): verbatim read-only copy saved at "C:/secret.wav".' },
        { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      ],
    }],
  }
  const result = tokenizeAudioHandles(context, { DSH_HOME: tmpdir() })
  assert.equal(result.pending.size, 0)
  assert.equal(result.context, context)
  const params = { input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }] }
  assert.equal(await injectAudioPayload(params, new Map(), async () => { throw new Error('must not resolve') }), params)
})

test('listen_audio additionalContext becomes native audio in the parent model context', async () => {
  const bytes = makeWav({ seconds: 0.2 })
  const f = await fixture(bytes)
  // dsh-llm projects the tool result's FileBlock to this handle text before the
  // pi-ai adapter runs. This synthetic user message is what the tools
  // post-execute hook adds for the parent model, including when the call was
  // made inside a PTC code_run program.
  const context = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Listen to this recording.' }] },
      {
        role: 'toolResult',
        toolCallId: 'call-listen',
        toolName: 'code_run',
        content: [{ type: 'text', text: "{ attachment: { attachmentId: 'sha256:...', name: 'voice.wav' } }" }],
        isError: false,
        timestamp: 0,
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'The listen_audio tool loaded the audio recording "voice.wav" into the model context.' },
          { type: 'text', text: f.handleText },
        ],
        timestamp: 0,
      },
    ],
  }
  const converted = tokenizeAudioHandles(context, f.env)
  assert.equal(converted.pending.size, 1)
  assert.equal(converted.context.messages.length, 3, 'the original message order is preserved')
  assert.equal(converted.context.messages[1].role, 'toolResult')
  assert.match(converted.context.messages[1].content[0].text, /attachmentId/)
  assert.equal(converted.context.messages[2].role, 'user')
  assert.match(converted.context.messages[2].content[0].text, /loaded the audio recording/)
  const token = converted.context.messages[2].content[1].text
  assert.match(token, /^AUDIO_ATTACHMENT_[0-9a-f]{32}$/)
  const params = {
    model: 'gpt-6.3-astra',
    input: [
      { role: 'user', content: [{ type: 'input_text', text: 'Listen to this recording.' }] },
      { type: 'function_call_output', call_id: 'call-code-run', output: converted.context.messages[1].content[0].text },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: converted.context.messages[2].content[0].text },
          { type: 'input_text', text: token },
        ],
      },
    ],
    stream: true,
    store: false,
  }
  const output = await injectAudioPayload(params, converted.pending, async () => ({
    item: { type: 'input_audio', audio_url: `data:audio/wav;base64,${bytes.toString('base64')}` },
    decodedBytes: bytes.length,
  }))
  assert.equal(output.input[1].type, 'function_call_output')
  assert.equal(output.input[2].role, 'user')
  assert.equal(output.input[2].content[0].type, 'input_text')
  assert.equal(output.input[2].content[1].type, 'input_audio')
  assert.match(output.input[2].content[1].audio_url, /^data:audio\/wav;base64,/)
})

test('listen_audio source validation accepts a real absolute WAV and rejects unsafe paths', async () => {
  const bytes = makeWav({ seconds: 0.05 })
  const f = await fixture(bytes)
  const source = await toolAudioSource(f.filePath)
  assert.equal(source.bytes, bytes.length)
  assert.equal(source.sha256, f.sha256)
  assert.equal(source.mediaType, 'audio/wav')
  assert.deepEqual(source.data, bytes)
  await assert.rejects(() => toolAudioSource('relative.wav'), /absolute local audio file path/)
  await assert.rejects(() => toolAudioSource(f.handleText), /absolute local audio file path/)
  await assert.rejects(() => toolAudioSource(f.filePath.replace('.wav', '.txt')), /does not support/)
})

test('audio replay keeps the newest recordings within the request budget and omits older ones', async () => {
  const pending = new Map([
    ['AUDIO_ATTACHMENT_old', { name: 'old.wav', sha256: 'a' }],
    ['AUDIO_ATTACHMENT_mid', { name: 'mid.wav', sha256: 'b' }],
    ['AUDIO_ATTACHMENT_new', { name: 'new.wav', sha256: 'c' }],
  ])
  const params = {
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'old context' },
          { type: 'input_text', text: 'AUDIO_ATTACHMENT_old' },
          { type: 'input_text', text: 'keep me' },
        ],
      },
      { type: 'function_call_output', call_id: 'call-code-run', output: 'metadata only' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'AUDIO_ATTACHMENT_mid' },
          { type: 'input_text', text: 'AUDIO_ATTACHMENT_new' },
        ],
      },
    ],
  }
  const sizes = { 'old.wav': 70, 'mid.wav': 40, 'new.wav': 25 }
  const resolved = []
  const output = await injectAudioPayload(params, pending, async (source) => {
    resolved.push(source.name)
    return {
      decodedBytes: sizes[source.name],
      item: { type: 'input_audio', audio_url: `data:audio/wav;base64,${source.name}` },
    }
  }, 100)

  assert.deepEqual(resolved, ['new.wav', 'mid.wav', 'old.wav'], 'audio is considered newest first')
  assert.deepEqual(output.input[2].content, [
    { type: 'input_audio', audio_url: 'data:audio/wav;base64,mid.wav' },
    { type: 'input_audio', audio_url: 'data:audio/wav;base64,new.wav' },
  ])
  assert.equal(output.input[0].content[0].text, 'old context')
  assert.equal(output.input[0].content[1].type, 'input_text')
  assert.match(output.input[0].content[1].text, /"old\.wav".*omitted.*Call listen_audio.*hear it again/)
  assert.equal(output.input[0].content[2].text, 'keep me')
  assert.equal(output.input[1].type, 'function_call_output')
  assert.equal(params.input[0].content[1].text, 'AUDIO_ATTACHMENT_old', 'input params are not mutated')
  assert.equal(output.input.flatMap(item => item.content ?? []).filter(part => part.type === 'input_audio').length, 2)
})

test('older audio is not resolved once the newest recordings exhaust the request budget', async () => {
  const pending = new Map([
    ['AUDIO_ATTACHMENT_old', { name: 'old.wav', sha256: 'a' }],
    ['AUDIO_ATTACHMENT_new', { name: 'new.wav', sha256: 'b' }],
  ])
  const params = {
    input: [{
      role: 'user',
      content: [
        { type: 'input_text', text: 'AUDIO_ATTACHMENT_old' },
        { type: 'input_text', text: 'AUDIO_ATTACHMENT_new' },
      ],
    }],
  }
  let oldResolved = false
  const output = await injectAudioPayload(params, pending, async (source) => {
    if (source.name === 'old.wav') oldResolved = true
    return {
      decodedBytes: 50,
      item: { type: 'input_audio', audio_url: `data:audio/wav;base64,${source.name}` },
    }
  }, 50)
  assert.equal(oldResolved, false)
  assert.match(output.input[0].content[0].text, /"old\.wav".*omitted/)
  assert.equal(output.input[0].content[1].type, 'input_audio')
})

test('even a small WAV is transcoded to the lightweight 24 kHz mono MP3 profile', async () => {
  const bytes = makeWav({ seconds: 0.25 })
  const f = await fixture(bytes)
  const source = await toolAudioSource(f.filePath)
  const resolveAudio = createAudioResolver({
    ffmpegPath: process.env.DSH_FFMPEG_PATH || 'ffmpeg',
    ffprobePath: process.env.DSH_FFPROBE_PATH || 'ffprobe',
  })
  try {
    const audio = await resolveAudio(source)
    assert.equal(audio.transcoded, true)
    assert.equal(audio.mediaType, 'audio/mpeg')
    assert.equal(audio.sampleRate, 24000)
    assert.equal(audio.channels, 1)
    assert.equal(audio.decodedBytes, 0.25 * 24000 * 2)
    assert.match(audio.item.audio_url, /^data:audio\/mpeg;base64,/)
    assert.notEqual(audio.item.audio_url, `data:audio/wav;base64,${bytes.toString('base64')}`)
  } finally {
    resolveAudio.clear()
  }
})

test('precision defaults to balanced and follows a live volatile config reference', () => {
  assert.equal(resolvePrecision({}).id, 'balanced')
  assert.equal(resolvePrecision({ precision: 'unknown' }).id, 'balanced')
  let liveValue = 'compact'
  const precision = { get: () => liveValue }
  assert.equal(resolvePrecision({ precision }).id, 'compact')
  liveValue = 'high'
  assert.equal(resolvePrecision({ precision }).id, 'high')
  assert.deepEqual(AUDIO_PRECISIONS.high, {
    id: 'high', sampleRate: 48000, channels: 2, bitrate: '128k', mediaType: 'audio/mpeg',
  })
})

test('high precision falls back only when a recording cannot fit the decoded-audio budget', () => {
  assert.equal(chooseCompressedFormat(300, AUDIO_PRECISIONS.high).id, 'high')
  assert.equal(chooseCompressedFormat(330, AUDIO_PRECISIONS.high).id, 'balanced')
  assert.equal(chooseCompressedFormat(1200, AUDIO_PRECISIONS.high).id, 'balanced')
  assert.equal(chooseCompressedFormat(1200, AUDIO_PRECISIONS.balanced).id, 'balanced')
  assert.equal(chooseCompressedFormat(1200, AUDIO_PRECISIONS.compact).id, 'compact')
  assert.equal(chooseCompressedFormat(1200, AUDIO_PRECISIONS.compact).sampleRate, 16000)
  assert.throws(() => chooseCompressedFormat(1201, AUDIO_PRECISIONS.high), /accepts at most 1200 seconds/)
})

test('the existing resolver re-encodes when the live precision changes, without recreation', async () => {
  const bytes = makeWav({ seconds: 0.25 })
  const f = await fixture(bytes)
  const source = await toolAudioSource(f.filePath)
  let liveValue = 'compact'
  const resolveAudio = createAudioResolver({
    precision: { get: () => liveValue },
    ffmpegPath: process.env.DSH_FFMPEG_PATH || 'ffmpeg',
    ffprobePath: process.env.DSH_FFPROBE_PATH || 'ffprobe',
  })
  try {
    const compact = await resolveAudio(source)
    assert.equal(compact.precision, 'compact')
    assert.equal(compact.sampleRate, 16000)
    assert.equal(compact.channels, 1)
    assert.equal(compact.bitrate, '32k')
    assert.equal(compact.decodedBytes, 0.25 * 16000 * 2)

    liveValue = 'high'
    const high = await resolveAudio(source)
    assert.equal(high.precision, 'high')
    assert.equal(high.sampleRate, 48000)
    assert.equal(high.channels, 2)
    assert.equal(high.bitrate, '128k')
    assert.equal(high.decodedBytes, 0.25 * 48000 * 2 * 2)
    assert.notEqual(high.item.audio_url, compact.item.audio_url)

    liveValue = 'compact'
    const cached = await resolveAudio(source)
    assert.equal(cached.item.audio_url, compact.item.audio_url)
  } finally {
    resolveAudio.clear()
  }
})

test('clear_audio validates names or all, reduces paths to base names, and round-trips its marker', () => {
  assert.deepEqual(normalizeClearAudioArgs({ names: ['C:\\Music\\Phrase0.MP3', 'phrase0.mp3', 'voice.wav'] }), {
    names: ['Phrase0.MP3', 'voice.wav'], all: false,
  })
  assert.deepEqual(normalizeClearAudioArgs({ all: true }), { names: [], all: true })
  assert.throws(() => normalizeClearAudioArgs({}), /requires at least one audio file name/)
  assert.throws(() => normalizeClearAudioArgs({ names: [] }), /requires at least one audio file name/)
  assert.throws(() => normalizeClearAudioArgs({ names: ['notes.txt'] }), /only accepts audio file names/)
  assert.throws(() => normalizeClearAudioArgs({ names: 'voice.wav' }), /must be an array/)
  assert.throws(() => normalizeClearAudioArgs({ all: 'yes' }), /must be a boolean/)
  const text = `${audioClearMarkerText(['Phrase0.MP3', 'voice.wav'], false)}\nCleared recordings.`
  assert.deepEqual(parseAudioClearMarker(text), { names: ['Phrase0.MP3', 'voice.wav'], all: false })
  assert.equal(parseAudioClearMarker('[DSH_AUDIO_CONTEXT_CLEAR]not json[/DSH_AUDIO_CONTEXT_CLEAR]'), undefined)
  assert.equal(parseAudioClearMarker('ordinary text'), undefined)
})

test('clear_audio suppresses older audio by name while a later listen_audio occurrence stays active', async () => {
  const f = await fixture(makeWav({ seconds: 0.1, fill: 0x22 }), 'first.wav')
  const secondHandle = await additionalAudio(f, makeWav({ seconds: 0.12, fill: 0x33, sampleRate: 8000 }), 'second.wav')
  const context = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: f.handleText }] },
      { role: 'user', content: [{ type: 'text', text: `${audioClearMarkerText(['FIRST.WAV'], false)}\nCleared older first.wav.` }] },
      { role: 'user', content: [{ type: 'text', text: f.handleText }] },
      { role: 'user', content: [{ type: 'text', text: secondHandle }] },
    ],
  }
  const converted = tokenizeAudioHandles(context, f.env)
  assert.equal(converted.pending.size, 2, 'only the re-listen and the different recording remain active')
  assert.deepEqual([...converted.pending.values()].map(source => source.name), ['first.wav', 'second.wav'])
  assert.match(converted.context.messages[0].content[0].text, /"first\.wav" was cleared from the active listening context/)
  assert.match(converted.context.messages[2].content[0].text, /^AUDIO_ATTACHMENT_[0-9a-f]{32}$/)
  assert.match(converted.context.messages[3].content[0].text, /^AUDIO_ATTACHMENT_[0-9a-f]{32}$/)

  const params = {
    input: converted.context.messages.map(message => ({
      role: 'user', content: [{ type: 'input_text', text: message.content[0].text }],
    })),
  }
  const output = await injectAudioPayload(params, converted.pending, async source => ({
    decodedBytes: 1,
    item: { type: 'input_audio', audio_url: `data:audio/mpeg;base64,${source.name}` },
  }), 100)
  assert.equal(output.input[0].content[0].type, 'input_text')
  assert.match(output.input[0].content[0].text, /cleared from the active listening context/)
  assert.equal(output.input[2].content[0].type, 'input_audio')
  assert.equal(output.input[3].content[0].type, 'input_audio')
})

test('clear_audio all suppresses every earlier recording but not audio loaded after the clear', async () => {
  const f = await fixture(makeWav({ seconds: 0.1, fill: 0x44 }), 'first.wav')
  const secondHandle = await additionalAudio(f, makeWav({ seconds: 0.12, fill: 0x55, sampleRate: 8000 }), 'second.wav')
  const context = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: f.handleText }] },
      { role: 'user', content: [{ type: 'text', text: secondHandle }] },
      { role: 'user', content: [{ type: 'text', text: `${audioClearMarkerText([], true)}\nCleared all earlier audio.` }] },
      { role: 'user', content: [{ type: 'text', text: secondHandle }] },
    ],
  }
  const converted = tokenizeAudioHandles(context, f.env)
  assert.equal(converted.pending.size, 1)
  assert.equal([...converted.pending.values()][0].name, 'second.wav')
  assert.match(converted.context.messages[0].content[0].text, /was cleared from the active listening context/)
  assert.match(converted.context.messages[1].content[0].text, /was cleared from the active listening context/)
  assert.match(converted.context.messages[3].content[0].text, /^AUDIO_ATTACHMENT_[0-9a-f]{32}$/)
})

test('the model wrapper forwards cleared notices even when no audio remains to encode', () => {
  return fixture(makeWav({ seconds: 0.1 }), 'voice.wav').then((actual) => {
    let captured
    const wrapped = wrapModels({
      streamSimple(model, context, options) {
        captured = { model, context, options }
        return 'stream-result'
      },
    }, {}, async () => {
      throw new Error('cleared audio must not be resolved')
    }, actual.env)
    const context = {
      messages: [
        { role: 'user', content: [{ type: 'text', text: actual.handleText }] },
        { role: 'user', content: [{ type: 'text', text: `${audioClearMarkerText([], true)}\nCleared all earlier audio.` }] },
      ],
    }
    const result = wrapped.streamSimple(
      { id: 'gpt-6.3-astra', provider: 'openai', api: 'openai-responses' },
      context,
      {},
    )
    assert.equal(result, 'stream-result')
    assert.notEqual(captured.context, context)
    assert.match(captured.context.messages[0].content[0].text, /was cleared from the active listening context/)
    assert.equal(captured.options.onPayload, undefined, 'no audio encoding hook is installed when nothing remains')
  })
})

test('any Responses-format model matches by capability format, not by hardcoded provider or model ID', () => {
  assert.equal(supportsNativeAudioModel({ id: 'future-audio-model', provider: 'another-provider', api: 'openai-responses' }), true)
  assert.equal(supportsNativeAudioModel({ id: 'gpt-6.3-astra', provider: 'openai', api: 'openai-responses' }), true)
  assert.equal(supportsNativeAudioModel({ id: 'gpt-6.3-astra', provider: 'openai', api: 'openai-completions' }), false)
  assert.equal(supportsNativeAudioModel({ id: 'text-only', provider: 'openai', api: 'openai-responses' }), true, 'capability itself is enforced by the provider; the route only selects the wire format')
  assert.equal(supportsNativeAudioModel(undefined), false)
  return fixture(makeWav({ seconds: 0.1 }), 'voice.wav').then(async (actual) => {
    const calls = []
    const wrapped = wrapModels({
      streamSimple(model, context, options) {
        calls.push({ model, context, options })
        return 'ok'
      },
    }, { providers: ['openai'], models: ['gpt-6.3-astra'] }, async () => {
      throw new Error('onPayload is only installed here, not invoked')
    }, actual.env)
    const context = { messages: [{ role: 'user', content: [{ type: 'text', text: actual.handleText }] }] }
    wrapped.streamSimple({ id: 'future-audio-model', provider: 'another-provider', api: 'openai-responses' }, context, {})
    assert.equal(typeof calls[0].options.onPayload, 'function', 'legacy config provider/model pins do not block another Responses model')
    wrapped.streamSimple({ id: 'chat-only', provider: 'another-provider', api: 'openai-completions' }, context, {})
    assert.equal(calls[1].context, context)
    assert.equal(calls[1].options.onPayload, undefined, 'non-Responses APIs pass through untouched')
  })
})

test('MP4 attachment handles become video tokens without entering the audio pending map', async () => {
  const audioBytes = makeWav({ seconds: 0.1 })
  const f = await fixture(audioBytes, 'voice.wav')
  const videoHandle = await additionalAudio(f, makeMp4(), 'clip.mp4')
  const context = {
    messages: [{ role: 'user', content: [{ type: 'text', text: f.handleText }, { type: 'text', text: videoHandle }] }],
  }
  const converted = tokenizeAudioHandles(context, f.env)
  assert.equal(converted.pending.size, 1)
  assert.equal(converted.pendingVideo.size, 1)
  assert.equal([...converted.pending.values()][0].name, 'voice.wav')
  const videoSource = [...converted.pendingVideo.values()][0]
  assert.equal(videoSource.name, 'clip.mp4')
  assert.equal(videoSource.mediaKind, 'video')
  assert.equal(videoSource.mediaType, 'video/mp4')
  assert.match(converted.context.messages[0].content[0].text, /^AUDIO_ATTACHMENT_/)
  assert.match(converted.context.messages[0].content[1].text, /^VIDEO_ATTACHMENT_/)
})

test('watch_video source validation requires an absolute real MP4 and enforces its local limit', async () => {
  const f = await fixture(makeMp4(), 'clip.mp4')
  const source = await toolVideoSource(f.filePath)
  assert.equal(source.name, 'clip.mp4')
  assert.equal(source.bytes, 128)
  assert.equal(source.sha256, f.sha256)
  assert.equal(source.mediaType, 'video/mp4')
  await assert.rejects(() => toolVideoSource('relative.mp4'), /absolute local MP4/)
  await assert.rejects(() => toolVideoSource(f.filePath.replace('.mp4', '.wav')), /does not support/)
  await assert.rejects(() => toolVideoSource(f.filePath, undefined, 100), /local video upload limit/)
  const fake = await fixture(Buffer.from('not an mp4 container at all'), 'fake.mp4')
  await assert.rejects(() => toolVideoSource(fake.filePath), /valid MP4 container/)
})

test('Files endpoint derives from standard Responses base URLs', () => {
  assert.equal(filesEndpoint('https://api.openai.com/v1'), 'https://api.openai.com/v1/files')
  assert.equal(filesEndpoint('https://gateway.example/openai/v1/'), 'https://gateway.example/openai/v1/files')
  assert.equal(filesEndpoint('https://gateway.example/v1/responses'), 'https://gateway.example/v1/files')
  assert.throws(() => filesEndpoint(''), /does not expose a base URL/)
  assert.throws(() => filesEndpoint('not a url'), /invalid base URL/)
})

test('video references use hosted Files execution and enable the server video_read tool', async () => {
  const source = await toolVideoSource((await fixture(makeMp4(), 'clip.mp4')).filePath)
  const pendingVideo = new Map([['VIDEO_ATTACHMENT_demo', source]])
  const transport = { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', sessionId: 'session-demo' }
  const seen = []
  const original = {
    model: 'gpt-6.3-astra',
    tools: [{ type: 'function', name: 'existing_tool' }],
    input: [{
      role: 'user',
      content: [
        { type: 'input_text', text: 'VIDEO_ATTACHMENT_demo' },
        { type: 'input_text', text: 'What happens in the clip?' },
      ],
    }],
    stream: true,
  }
  const output = await injectVideoPayload(original, pendingVideo, async (videoSource, gotTransport) => {
    seen.push({ videoSource, gotTransport })
    return { fileId: 'file-hosted-123' }
  }, transport)
  assert.equal(output.input[0].content[0].type, 'input_video_reference')
  assert.deepEqual(output.input[0].content[0], {
    type: 'input_video_reference', execution: 'server', file_id: 'file-hosted-123',
  })
  assert.equal(output.input[0].content[1].text, 'What happens in the clip?')
  assert.deepEqual(output.tools, [{ type: 'video_read', execution: 'server' }])
  assert.equal(original.input[0].content[0].type, 'input_text', 'input params are not mutated')
  assert.equal(original.tools.length, 1, 'existing tools array is not mutated')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].gotTransport, transport)

  const alreadyHasTool = await injectVideoPayload({
    tools: [{ type: 'video_read', execution: 'server' }],
    input: [{ role: 'user', content: [{ type: 'input_text', text: 'VIDEO_ATTACHMENT_demo' }] }],
  }, pendingVideo, async () => ({ fileId: 'file-2' }), transport)
  assert.deepEqual(alreadyHasTool.tools, [{ type: 'video_read', execution: 'server' }])
})

test('hosted video is active for the next model step only, then DSH tools can run and watch_video can reload it', async () => {
  const f = await fixture(makeMp4(), 'clip.mp4')
  const firstTurn = {
    messages: [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Please inspect the clip.' }] },
      {
        role: 'user', source: { kind: 'listen-audio', form: 'notice' },
        content: [{ type: 'text', text: 'The watch_video tool loaded clip.mp4.' }, { type: 'text', text: f.handleText }],
      },
    ],
  }
  const viewing = tokenizeAudioHandles(firstTurn, f.env)
  assert.equal(viewing.pendingVideo.size, 1, 'the freshly loaded video is native in this step')
  assert.match(viewing.context.messages[1].content[1].text, /^VIDEO_ATTACHMENT_/)

  const laterTurn = {
    messages: [
      ...firstTurn.messages,
      { role: 'assistant', content: [{ type: 'text', text: 'The clip shows red then blue.' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Thanks. Run a tool now.' }] },
    ],
  }
  const restored = tokenizeAudioHandles(laterTurn, f.env)
  assert.equal(restored.pendingVideo.size, 0, 'older video must not force hosted preview with client tools')
  assert.match(restored.context.messages[1].content[1].text, /omitted from this later step so DSH tools can run again/)

  // Clear markers are explicit durable user-visible changes, so verify the
  // automatic one-shot notice in a context that still needs rewritten content.
  const cleared = {
    messages: [
      ...laterTurn.messages,
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `${videoClearMarkerText(['clip.mp4'], false)}\nDone viewing.` }] },
    ],
  }
  const rewritten = tokenizeAudioHandles(cleared, f.env)
  assert.match(rewritten.context.messages[1].content[1].text, /cleared from the active viewing context by clear_video/)

  const reloaded = {
    messages: [
      ...laterTurn.messages,
      { role: 'assistant', content: [{ type: 'tool-call', name: 'code_run' }] },
      {
        role: 'user', source: { kind: 'listen-audio', form: 'notice' },
        content: [{ type: 'text', text: 'The watch_video tool loaded clip.mp4 again.' }, { type: 'text', text: f.handleText }],
      },
    ],
  }
  const again = tokenizeAudioHandles(reloaded, f.env)
  assert.equal(again.pendingVideo.size, 1, 'a later watch_video load becomes active again')
  assert.match(again.context.messages[5].content[1].text, /^VIDEO_ATTACHMENT_/)
})

test('video clear markers only suppress older video, and a later watch_video occurrence stays active', async () => {
  const f = await fixture(makeWav({ seconds: 0.1 }), 'voice.wav')
  const clipHandle = await additionalAudio(f, makeMp4(), 'clip.mp4')
  const context = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: f.handleText }, { type: 'text', text: clipHandle }] },
      { role: 'user', content: [{ type: 'text', text: `${videoClearMarkerText(['CLIP.MP4'], false)}\nOlder clip cleared from viewing context.` }] },
      { role: 'user', content: [{ type: 'text', text: clipHandle }] },
    ],
  }
  const converted = tokenizeAudioHandles(context, f.env)
  assert.equal(converted.pending.size, 1, 'audio is untouched by clear_video')
  assert.equal([...converted.pending.values()][0].name, 'voice.wav')
  assert.equal(converted.pendingVideo.size, 1, 'later video occurrence is active again')
  assert.match(converted.context.messages[0].content[0].text, /^AUDIO_ATTACHMENT_/)
  assert.match(converted.context.messages[0].content[1].text, /cleared from the active viewing context by clear_video/)
  assert.match(converted.context.messages[2].content[0].text, /^VIDEO_ATTACHMENT_/)
  assert.deepEqual(parseVideoClearMarker(`${videoClearMarkerText(['clip.mp4'], false)}\nnotice`), { names: ['clip.mp4'], all: false })
  assert.equal(parseVideoClearMarker(audioClearMarkerText([], true)), undefined)
  assert.deepEqual(normalizeClearVideoArgs({ names: ['C:\\Videos\\CLIP.MP4', 'clip.mp4'] }), { names: ['CLIP.MP4'], all: false })
  assert.throws(() => normalizeClearVideoArgs({ names: ['voice.wav'] }), /only accepts video file names/)
  assert.throws(() => normalizeClearVideoArgs({}), /requires at least one video file name/)
})

test('hosted video cache uploads once per session and deletes remote Files on explicit clear', async () => {
  const f = await fixture(makeMp4(), 'clip.mp4')
  const source = await toolVideoSource(f.filePath)
  const calls = []
  let uploads = 0
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: new Headers(init.headers), body: init.body })
    if (init.method === 'POST') {
      uploads++
      return { ok: true, status: 200, async json() { return { id: `file-uploaded-${uploads}`, bytes: source.bytes, created_at: 1700000000 } } }
    }
    if (init.method === 'DELETE') return { ok: true, status: 204 }
    throw new Error(`unexpected method ${init.method}`)
  }
  const cache = createVideoUploadCache({ fetchImpl })
  const transport = { baseUrl: 'https://api.openai.com/v1/responses', apiKey: 'sk-test-secret', sessionId: 'session-video', headers: { 'x-provider-test': 'yes' } }
  try {
    const first = await cache.resolve(source, transport)
    const second = await cache.resolve(source, transport)
    assert.equal(first.fileId, 'file-uploaded-1')
    assert.equal(second.fileId, 'file-uploaded-1')
    assert.equal(uploads, 1, 'same session/account/endpoint/content reuses the uploaded file ID')
    const post = calls.find(call => call.method === 'POST')
    assert.equal(post.url, 'https://api.openai.com/v1/files')
    assert.equal(post.headers.get('authorization'), 'Bearer sk-test-secret')
    assert.equal(post.headers.get('x-provider-test'), 'yes')
    assert.equal(post.headers.has('content-type'), false, 'fetch supplies multipart boundary')
    assert.ok(post.body instanceof FormData)
    assert.equal(post.body.get('purpose'), 'user_data')
    assert.equal(post.body.get('file').name, 'clip.mp4')
    assert.equal(post.body.get('file').size, source.bytes)

    const listed = cache.list('session-video')
    assert.equal(listed.length, 1)
    assert.equal(listed[0].name, 'clip.mp4')
    assert.equal(listed[0].fileId, 'file-uploaded-1')
    assert.equal(listed[0].status, 'ready')
    assert.equal(cache.list('another-session').length, 0)
    assert.deepEqual(await cache.clear('another-session', { all: true }), { cleared: 0, failures: [] })

    const cleared = await cache.clear('session-video', { names: ['CLIP.MP4'], all: false })
    assert.deepEqual(cleared, { cleared: 1, failures: [] })
    assert.equal(cache.list('session-video').length, 0)
    const deleteCall = calls.find(call => call.method === 'DELETE')
    assert.equal(deleteCall.url, 'https://api.openai.com/v1/files/file-uploaded-1')
    assert.equal(deleteCall.headers.get('authorization'), 'Bearer sk-test-secret')

    const again = await cache.resolve(source, transport)
    assert.equal(again.fileId, 'file-uploaded-2', 'a cleared still-active video is re-uploaded on the next request')
    assert.equal(uploads, 2)
  } finally {
    await cache.dispose()
  }
  assert.equal(calls.filter(call => call.method === 'DELETE').length, 2, 'explicit clear and dispose delete remote uploads')
})

test('model wrapper uploads video from the active stream transport and injects the hosted reference', async () => {
  const f = await fixture(makeMp4(), 'clip.mp4')
  let captured
  let fetchCount = 0
  const providerFetch = async (url, init) => {
    fetchCount++
    if (init.method === 'DELETE') return { ok: true, status: 204 }
    assert.match(String(url), /\/v1\/files$/)
    assert.equal(init.method, 'POST')
    return { ok: true, status: 200, async json() { return { id: 'file-wrapper-video', bytes: 128, created_at: 1700000000 } } }
  }
  const cache = createVideoUploadCache({
    fetchImpl: async () => {
      throw new Error('the provider-supplied fetch transport must be used for Files API calls')
    },
  })
  try {
    const wrapped = wrapModels({
      streamSimple(model, context, options) {
        captured = { model, context, options }
        return 'stream-result'
      },
    }, {}, async () => { throw new Error('no audio here') }, f.env, cache)
    const model = { id: 'gpt-6.3-astra', provider: 'openai', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' }
    const context = { messages: [{ role: 'user', content: [{ type: 'text', text: f.handleText }] }] }
    assert.equal(wrapped.streamSimple(model, context, { apiKey: 'sk-wrapper-test', sessionId: 'session-wrapper', fetch: providerFetch }), 'stream-result')
    assert.equal(typeof captured.options.onPayload, 'function')
    assert.match(captured.context.messages[0].content[0].text, /^VIDEO_ATTACHMENT_/)
    const payload = {
      input: [{ role: 'user', content: [{ type: 'input_text', text: captured.context.messages[0].content[0].text }] }],
    }
    const output = await captured.options.onPayload(payload, model)
    assert.deepEqual(output.input[0].content[0], { type: 'input_video_reference', execution: 'server', file_id: 'file-wrapper-video' })
    assert.deepEqual(output.tools, [{ type: 'video_read', execution: 'server' }])
    assert.equal(fetchCount, 1)
    assert.equal(cache.list('session-wrapper')[0].fileId, 'file-wrapper-video')
  } finally {
    await cache.dispose()
  }
})

test('model wrapper resolves pi-ai stored OAuth credentials for the hosted video upload', async () => {
  const f = await fixture(makeMp4(), 'oauth-clip.mp4')
  let captured
  let authCalls = 0
  let uploads = 0
  let seenAuthorization
  const providerFetch = async (url, init) => {
    if (init.method === 'DELETE') return { ok: true, status: 204 }
    uploads++
    seenAuthorization = new Headers(init.headers).get('authorization')
    assert.match(String(url), /\/v1\/files$/)
    return { ok: true, status: 200, async json() { return { id: 'file-oauth-video', bytes: sourceBytes, created_at: 1700000000 } } }
  }
  const sourceBytes = 128
  const cache = createVideoUploadCache({
    fetchImpl: async () => { throw new Error('must use the authenticated transport from pi-ai') },
  })
  try {
    const target = {
      async applyAuth(model) {
        authCalls++
        return {
          requestModel: { ...model, baseUrl: 'https://api.openai.com/v1' },
          requestOptions: { apiKey: 'stored-oauth-access-token', headers: { authorization: 'Bearer stored-oauth-access-token' }, fetch: providerFetch },
        }
      },
      streamSimple(_model, _context, options) {
        captured = { ...options, context: _context }
        return 'oauth-stream-result'
      },
    }
    const wrapped = wrapModels(target, {}, async () => { throw new Error('no audio here') }, f.env, cache)
    const model = { id: 'gpt-6.3-astra', provider: 'openai', api: 'openai-responses', baseUrl: 'https://api.openai.com/v1' }
    const context = { messages: [{ role: 'user', content: [{ type: 'text', text: f.handleText }] }] }
    assert.equal(wrapped.streamSimple(model, context, { reasoning: 'low', sessionId: 'session-oauth' }), 'oauth-stream-result')
    const token = captured.context.messages[0].content[0].text
    assert.match(token, /^VIDEO_ATTACHMENT_/)
    assert.equal(authCalls, 0, 'credential resolution is lazy until a video payload is actually built')
    const output = await captured.onPayload({
      input: [{ role: 'user', content: [{ type: 'input_text', text: token }] }],
      tools: [{ type: 'function', name: 'code_run' }],
    }, model)
    assert.equal(authCalls, 1)
    assert.equal(uploads, 1)
    assert.equal(seenAuthorization, 'Bearer stored-oauth-access-token')
    assert.deepEqual(output.input[0].content[0], { type: 'input_video_reference', execution: 'server', file_id: 'file-oauth-video' })
    assert.deepEqual(output.tools, [{ type: 'video_read', execution: 'server' }])
    assert.equal(cache.list('session-oauth')[0].fileId, 'file-oauth-video')
  } finally {
    await cache.dispose()
  }
})
