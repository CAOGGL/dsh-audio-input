import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, mkdir, mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createAudioResolver, injectAudioPayload, parseDshFileHandle, tokenizeAudioHandles, verifyAttachmentPath } from '../index.js'

const input = process.argv[2]
assert.ok(input, 'pass an audio file to exercise the compression path')
const bytes = await readFile(input)
const sha256 = createHash('sha256').update(bytes).digest('hex')
const home = await mkdtemp(path.join(tmpdir(), 'dsh-audio-input-large-'))
const leaf = path.basename(input)
const stored = path.join(home, 'attachments', 'v1', 'files', sha256.slice(0, 2), sha256, leaf)
await mkdir(path.dirname(stored), { recursive: true })
await link(input, stored)
const handle = `[File ${JSON.stringify(leaf)} (${bytes.length} bytes, sha256:${sha256.slice(0, 8)}): verbatim read-only copy saved at ${JSON.stringify(stored)}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it.]`
const env = { ...process.env, DSH_HOME: home }
const context = { messages: [{ role: 'user', content: [{ type: 'text', text: handle }, { type: 'text', text: 'Describe the music.' }] }] }
const converted = tokenizeAudioHandles(context, env)
const source = converted.pending.values().next().value
assert.equal(source.sha256, sha256)
const original = verifyAttachmentPath(parseDshFileHandle(handle), env)
assert.ok(original)
const started = Date.now()
const resolveAudio = createAudioResolver({
  ffmpegPath: 'ffmpeg',
  ffprobePath: 'ffprobe',
})
const encoded = await resolveAudio(source)
const elapsed = Date.now() - started
const audio = encoded.item
assert.equal(audio.type, 'input_audio')
assert.ok(audio.audio_url.startsWith('data:audio/mpeg;base64,'))
assert.ok(Buffer.byteLength(audio.audio_url) <= 50 * 1024 * 1024)
assert.ok(encoded.decodedBytes <= 64 * 1024 * 1024)
assert.ok(encoded.duration <= 20 * 60)
const params = {
  input: [{
    role: 'user',
    content: [
      { type: 'input_text', text: [...converted.pending.keys()][0] },
      { type: 'input_text', text: 'Describe the music.' },
    ],
  }],
}
const output = await injectAudioPayload(params, converted.pending, resolveAudio)
assert.equal(output.input[0].content[0].type, 'input_audio')
assert.equal(output.input[0].content[0].audio_url.length, audio.audio_url.length)
const cachedStarted = Date.now()
await resolveAudio(source)
console.log(JSON.stringify({
  originalBytes: bytes.length,
  originalFitsInline: bytes.length <= 50 * 1024 * 1024,
  transcoded: encoded.transcoded,
  mediaType: encoded.mediaType,
  sampleRate: encoded.sampleRate,
  channels: encoded.channels,
  durationSeconds: encoded.duration,
  decodedMiB: +(encoded.decodedBytes / 1024 / 1024).toFixed(2),
  inlineMiB: +(Buffer.byteLength(audio.audio_url) / 1024 / 1024).toFixed(2),
  firstPassMs: elapsed,
  cachedPassMs: Date.now() - cachedStarted,
}, null, 2))
