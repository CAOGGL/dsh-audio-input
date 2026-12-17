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
  injectAudioPayload,
  normalizeClearAudioArgs,
  parseDshFileHandle,
  parseAudioClearMarker,
  resolvePrecision,
  supportsNativeAudioModel,
  toolAudioSource,
  tokenizeAudioHandles,
  verifyAttachmentPath,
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
