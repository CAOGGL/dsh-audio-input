import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, stat, unlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

export const name = 'dsh-audio-input'
export const inject = ['tools']

const execFileAsync = promisify(execFile)
const PATCH = Symbol.for('@local/dsh-audio-input/adapter-patch')
const AUDIO_TYPES = new Map([
  ['.wav', 'audio/wav'],
  ['.mp3', 'audio/mpeg'],
  ['.m4a', 'audio/mp4'],
  ['.webm', 'audio/webm'],
  ['.ogg', 'audio/ogg'],
])
const VIDEO_TYPES = new Map([
  ['.mp4', 'video/mp4'],
])

export const LIMITS = Object.freeze({
  inlineDataUrlBytes: 50 * 1024 * 1024,
  decodedRequestBytes: 64 * 1024 * 1024,
  // Keep headroom below OpenAI's hard per-request decoded-audio limit. Both
  // single-clip adaptation and history replay use this same budget, so every
  // admitted recording remains usable even when it is the only audio present.
  contextAudioBudgetBytes: 60 * 1024 * 1024,
  uploadBytes: 100 * 1024 * 1024,
  // Conservative local upload limit for hosted native-video Files. The
  // provider remains authoritative for duration/size limits.
  videoUploadBytes: 256 * 1024 * 1024,
  secondsPerRecording: 20 * 60,
})

// Native listening never sends music-production masters. Each precision is a
// compressed MP3 profile with the same durable-original guarantee. The default
// stays the previously verified 24 kHz mono 64 kbps setting.
export const AUDIO_PRECISIONS = Object.freeze({
  compact: Object.freeze({ id: 'compact', sampleRate: 16000, channels: 1, bitrate: '32k', mediaType: 'audio/mpeg' }),
  balanced: Object.freeze({ id: 'balanced', sampleRate: 24000, channels: 1, bitrate: '64k', mediaType: 'audio/mpeg' }),
  high: Object.freeze({ id: 'high', sampleRate: 48000, channels: 2, bitrate: '128k', mediaType: 'audio/mpeg' }),
})
export const DEFAULT_PRECISION = 'balanced'
export const COMPRESSED_AUDIO = AUDIO_PRECISIONS[DEFAULT_PRECISION]

const DEFAULT_CONFIG = Object.freeze({
  ffmpegPath: process.env.DSH_FFMPEG_PATH || 'ffmpeg',
  ffprobePath: process.env.DSH_FFPROBE_PATH || 'ffprobe',
})

const dataUrlSize = (prefix, bytes) => Buffer.byteLength(prefix, 'utf8') + Math.ceil(bytes / 3) * 4

/** Read a live volatile config field (or a plain test/config value). */
function readConfigValue(field, fallback) {
  if (field !== undefined && field !== null && typeof field === 'object' && typeof field.get === 'function') {
    return field.get() ?? fallback
  }
  return field ?? fallback
}

/** Resolve the precision requested for the next encoded recording. */
export function resolvePrecision(config = {}) {
  const requested = readConfigValue(config.precision, DEFAULT_PRECISION)
  return AUDIO_PRECISIONS[requested] ?? AUDIO_PRECISIONS[DEFAULT_PRECISION]
}

/**
 * Parse the exact read-only file handle DSH emits for a generic FileBlock.
 * Only the handle header is trusted for identity; the resolved path is later
 * checked against DSH's content-addressed attachment directory.
 */
export function parseDshFileHandle(text) {
  if (typeof text !== 'string' || !text.startsWith('[File ')) return undefined
  const match = /^\[File ("(?:[^"\\]|\\.)*") \((\d+) bytes, sha256:([0-9a-f]{8})\): verbatim read-only copy saved at ("(?:[^"\\]|\\.)*")\./.exec(text)
  if (!match) return undefined
  try {
    return {
      name: JSON.parse(match[1]),
      bytes: Number(match[2]),
      digestShort: match[3],
      filePath: JSON.parse(match[4]),
    }
  } catch {
    return undefined
  }
}

function attachmentHome(env = process.env) {
  return path.resolve(env.DSH_HOME || path.join(homedir(), '.dsh'))
}

/**
 * Accept only immutable files below DSH_HOME/attachments/v1/files. The full
 * digest directory must agree with the handle's first eight hex characters.
 */
export function verifyAttachmentPath(handle, env = process.env) {
  if (handle === undefined || typeof handle.filePath !== 'string') return undefined
  const resolved = path.resolve(handle.filePath)
  const root = path.join(attachmentHome(env), 'attachments', 'v1', 'files')
  const relative = path.relative(root, resolved)
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return undefined
  const parts = relative.split(path.sep)
  if (parts.length !== 3) return undefined
  const [prefix, sha256, leaf] = parts
  if (!/^[0-9a-f]{2}$/.test(prefix) || !/^[0-9a-f]{64}$/.test(sha256)) return undefined
  if (sha256.slice(0, 2) !== prefix || !sha256.startsWith(handle.digestShort)) return undefined
  if (leaf !== handle.name || leaf !== path.basename(resolved)) return undefined
  const extension = path.extname(leaf).toLowerCase()
  const audioType = AUDIO_TYPES.get(extension)
  const videoType = VIDEO_TYPES.get(extension)
  if (audioType === undefined && videoType === undefined) return undefined
  return {
    ...handle,
    filePath: resolved,
    sha256,
    mediaType: audioType ?? videoType,
    extension,
    mediaKind: audioType === undefined ? 'video' : 'audio',
  }
}

function parseWav(buffer) {
  if (buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return undefined
  let offset = 12
  let format
  let dataBytes
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    if (id === 'fmt ' && size >= 16 && offset + 24 <= buffer.length) {
      format = {
        audioFormat: buffer.readUInt16LE(offset + 8),
        channels: buffer.readUInt16LE(offset + 10),
        sampleRate: buffer.readUInt32LE(offset + 12),
        bitsPerSample: buffer.readUInt16LE(offset + 22),
      }
    } else if (id === 'data') {
      dataBytes = Math.min(size, buffer.length - (offset + 8))
      break
    }
    offset += 8 + size + (size % 2)
  }
  if (format === undefined || dataBytes === undefined || format.channels === 0 || format.sampleRate === 0 || format.bitsPerSample === 0) return undefined
  const duration = dataBytes / (format.sampleRate * format.channels * (format.bitsPerSample / 8))
  return { ...format, dataBytes, duration }
}

async function probeAudio(filePath, wav, ffprobePath) {
  if (wav !== undefined) {
    return { duration: wav.duration, sampleRate: wav.sampleRate, channels: wav.channels, codec: 'pcm' }
  }
  try {
    const { stdout } = await execFileAsync(ffprobePath, [
      '-v', 'error', '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name,sample_rate,channels,duration:format=duration',
      '-of', 'json', filePath,
    ], { windowsHide: true, maxBuffer: 2 * 1024 * 1024 })
    const parsed = JSON.parse(stdout)
    const stream = parsed.streams?.[0]
    const duration = Number(stream?.duration ?? parsed.format?.duration)
    if (!Number.isFinite(duration) || duration <= 0) return undefined
    return {
      duration,
      sampleRate: Number(stream?.sample_rate) || 0,
      channels: Number(stream?.channels) || 0,
      codec: stream?.codec_name,
    }
  } catch {
    return undefined
  }
}

async function ensureFfmpegResult(source, details, config, cacheDir) {
  const filename = `${source.sha256}-${details.channels}ch-${details.sampleRate}hz-${details.bitrate}.mp3`
  const destination = path.join(cacheDir, filename)
  try {
    const existing = await stat(destination)
    if (existing.size > 0) return destination
  } catch {}
  const temporary = `${destination}.${process.pid}.${randomUUID()}.tmp`
  try {
    await execFileAsync(config.ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-i', source.filePath, '-vn', '-map_metadata', '-1',
      '-ac', String(details.channels), '-ar', String(details.sampleRate),
      '-c:a', 'libmp3lame', '-b:a', details.bitrate, '-f', 'mp3', temporary,
    ], { windowsHide: true, timeout: 10 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 })
    try {
      await rename(temporary, destination)
    } catch (error) {
      if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error
      await unlink(temporary).catch(() => {})
    }
    return destination
  } catch (error) {
    await unlink(temporary).catch(() => {})
    if (error?.code === 'ENOENT') {
      throw new Error(`Audio attachment "${source.name}" must be compressed before it can be heard natively, and FFmpeg was not found at "${config.ffmpegPath}". Install FFmpeg or configure its path.`)
    }
    const detail = String(error?.stderr || error?.message || error).trim().slice(0, 800)
    throw new Error(`FFmpeg could not adapt audio attachment "${source.name}" for native audio input: ${detail}`)
  }
}

export function chooseCompressedFormat(duration, requested = COMPRESSED_AUDIO) {
  if (duration > LIMITS.secondsPerRecording) {
    throw new Error(`Audio attachment is ${Math.round(duration)} seconds long; native audio input accepts at most ${LIMITS.secondsPerRecording} seconds per recording.`)
  }
  const order = ['compact', 'balanced', 'high']
  const requestedIndex = Math.max(0, order.indexOf(requested.id))
  const safeBudget = LIMITS.contextAudioBudgetBytes - 1024 * 1024
  for (let index = requestedIndex; index >= 0; index--) {
    const profile = AUDIO_PRECISIONS[order[index]]
    const decoded = Math.ceil(duration * profile.sampleRate * profile.channels * 2)
    if (decoded <= safeBudget) return profile
  }
  throw new Error('Audio attachment is too long to fit the decoded-audio budget even at the compact precision.')
}

async function encodeAudio(source, config, cacheDir, requested = resolvePrecision(config)) {
  let data
  try {
    const fileStat = await stat(source.filePath)
    if (fileStat.size !== source.bytes) {
      throw new Error(`Audio attachment "${source.name}" has changed size since it was admitted.`)
    }
    data = await readFile(source.filePath)
  } catch (error) {
    if (error?.message?.includes('changed size')) throw error
    throw new Error(`The stored audio attachment "${source.name}" could not be read: ${error?.message || error}`)
  }
  const actualDigest = createHash('sha256').update(data).digest('hex')
  if (actualDigest !== source.sha256) {
    throw new Error(`Audio attachment "${source.name}" failed its content-addressed integrity check.`)
  }
  const wav = parseWav(data)
  const probed = await probeAudio(source.filePath, wav, config.ffprobePath)
  const details = {
    duration: probed?.duration,
    sampleRate: probed?.sampleRate || 0,
    channels: probed?.channels || 0,
    codec: probed?.codec,
    bitsPerSample: wav?.bitsPerSample,
  }
  if (details.duration !== undefined && details.duration > LIMITS.secondsPerRecording) {
    throw new Error(`Audio attachment "${source.name}" is ${Math.round(details.duration)} seconds long; native audio input accepts at most ${LIMITS.secondsPerRecording} seconds per recording.`)
  }
  if (details.duration === undefined) {
    throw new Error(`Audio attachment "${source.name}" could not be probed for compression. Install ffprobe or configure its path.`)
  }
  const compressed = chooseCompressedFormat(details.duration, requested)
  await mkdir(cacheDir, { recursive: true })
  const output = await ensureFfmpegResult(source, compressed, config, cacheDir)
  const outputData = await readFile(output)
  const outputPrefix = `data:${compressed.mediaType};base64,`
  const outputUrlBytes = dataUrlSize(outputPrefix, outputData.length)
  const outputDecoded = Math.ceil(details.duration * compressed.sampleRate * compressed.channels * 2)
  if (outputUrlBytes > LIMITS.inlineDataUrlBytes || outputDecoded > LIMITS.contextAudioBudgetBytes) {
    throw new Error(`Compressed audio for "${source.name}" still exceeds the plugin's inline or context-audio budget.`)
  }
  return {
    item: { type: 'input_audio', audio_url: `${outputPrefix}${outputData.toString('base64')}` },
    decodedBytes: outputDecoded,
    mediaType: compressed.mediaType,
    transcoded: true,
    duration: details.duration,
    sampleRate: compressed.sampleRate,
    channels: compressed.channels,
    bitrate: compressed.bitrate,
    requestedPrecision: requested.id,
    precision: compressed.id,
  }
}

export function createAudioResolver(config) {
  const cache = new Map()
  const cacheDir = path.join(tmpdir(), 'dsh-audio-input')
  const maxCacheEntries = 16
  function remember(cacheKey, pending) {
    cache.delete(cacheKey)
    cache.set(cacheKey, pending)
    while (cache.size > maxCacheEntries) cache.delete(cache.keys().next().value)
  }
  async function resolve(source) {
    const requested = resolvePrecision(config)
    const cacheKey = `${source.sha256}:${requested.id}`
    let pending = cache.get(cacheKey)
    if (pending === undefined) {
      pending = encodeAudio(source, config, cacheDir, requested)
    }
    remember(cacheKey, pending)
    try {
      return await pending
    } catch (error) {
      if (cache.get(cacheKey) === pending) cache.delete(cacheKey)
      throw error
    }
  }
  resolve.clear = () => cache.clear()
  return resolve
}

/** Validate one explicit local audio path passed to the listen_audio tool. */
export async function toolAudioSource(inputPath, signal) {
  if (typeof inputPath !== 'string' || path.isAbsolute(inputPath) === false) {
    throw new Error('listen_audio requires an absolute local audio file path')
  }
  const filePath = path.resolve(inputPath)
  const extension = path.extname(filePath).toLowerCase()
  const mediaType = AUDIO_TYPES.get(extension)
  if (mediaType === undefined) {
    throw new Error(`listen_audio does not support "${extension || '(no extension)'}"; supported audio types are ${[...AUDIO_TYPES.keys()].join(', ')}`)
  }
  const fileStat = await stat(filePath)
  if (!fileStat.isFile()) throw new Error(`listen_audio path is not a regular file: ${filePath}`)
  if (fileStat.size === 0) throw new Error(`listen_audio file is empty: ${filePath}`)
  if (fileStat.size > LIMITS.uploadBytes) {
    throw new Error(`listen_audio file is ${fileStat.size} bytes; the source limit is ${LIMITS.uploadBytes} bytes. Convert it to a shorter/compressed recording first.`)
  }
  const data = await readFile(filePath, signal === undefined ? undefined : { signal })
  const sha256 = createHash('sha256').update(data).digest('hex')
  return { filePath, name: path.basename(filePath), bytes: data.length, sha256, mediaType, extension, data }
}

export const AUDIO_CLEAR_MARKER_PREFIX = '[DSH_AUDIO_CONTEXT_CLEAR]'
export const AUDIO_CLEAR_MARKER_SUFFIX = '[/DSH_AUDIO_CONTEXT_CLEAR]'
export const VIDEO_CLEAR_MARKER_PREFIX = '[DSH_VIDEO_CONTEXT_CLEAR]'
export const VIDEO_CLEAR_MARKER_SUFFIX = '[/DSH_VIDEO_CONTEXT_CLEAR]'

/** Durable, model-visible marker emitted by clear_audio. */
export function audioClearMarkerText(names, all) {
  return `${AUDIO_CLEAR_MARKER_PREFIX}${JSON.stringify({ names, all })}${AUDIO_CLEAR_MARKER_SUFFIX}`
}

/** Durable, model-visible marker emitted by clear_video. */
export function videoClearMarkerText(names, all) {
  return `${VIDEO_CLEAR_MARKER_PREFIX}${JSON.stringify({ names, all })}${VIDEO_CLEAR_MARKER_SUFFIX}`
}

function parseClearMarker(text, prefix, suffix) {
  if (typeof text !== 'string' || !text.startsWith(prefix)) return undefined
  const end = text.indexOf(suffix, prefix.length)
  if (end < 0) return undefined
  try {
    const value = JSON.parse(text.slice(prefix.length, end))
    if (typeof value?.all !== 'boolean' || !Array.isArray(value.names) || !value.names.every(name => typeof name === 'string')) return undefined
    return { names: value.names, all: value.all }
  } catch {
    return undefined
  }
}

export function parseAudioClearMarker(text) {
  return parseClearMarker(text, AUDIO_CLEAR_MARKER_PREFIX, AUDIO_CLEAR_MARKER_SUFFIX)
}

export function parseVideoClearMarker(text) {
  return parseClearMarker(text, VIDEO_CLEAR_MARKER_PREFIX, VIDEO_CLEAR_MARKER_SUFFIX)
}

const normalizedAudioName = name => name.toLowerCase()

function normalizeClearMediaArgs(command, args, types, kind) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error(`${command} expects an object with optional names or all`)
  if (args.all !== undefined && typeof args.all !== 'boolean') throw new Error(`${command} all must be a boolean`)
  if (args.names !== undefined && !Array.isArray(args.names)) throw new Error(`${command} names must be an array of ${kind} file names`)
  const names = []
  const seen = new Set()
  for (const raw of args.names ?? []) {
    if (typeof raw !== 'string') throw new Error(`${command} names must contain only strings`)
    const trimmed = raw.trim().replace(/[\\/]+$/, '')
    const name = trimmed.split(/[\\/]/).at(-1) ?? ''
    if (name.length === 0 || name.length > 255 || name === '.' || name === '..') throw new Error(`${command} received an invalid ${kind} name: ${JSON.stringify(raw)}`)
    if (!types.has(path.extname(name).toLowerCase())) throw new Error(`${command} only accepts ${kind} file names (${[...types.keys()].join(', ')}): ${JSON.stringify(raw)}`)
    const normalized = normalizedAudioName(name)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    names.push(name)
  }
  if (names.length > 64) throw new Error(`${command} accepts at most 64 distinct names per call`)
  const all = args.all === true
  if (!all && names.length === 0) throw new Error(`${command} requires at least one ${kind} file name, or all: true`)
  return { names, all }
}

/** Validate clear_audio arguments into a bounded canonical selection. */
export function normalizeClearAudioArgs(args = {}) {
  return normalizeClearMediaArgs('clear_audio', args, AUDIO_TYPES, 'audio')
}

/** Validate clear_video arguments into a bounded canonical selection. */
export function normalizeClearVideoArgs(args = {}) {
  return normalizeClearMediaArgs('clear_video', args, VIDEO_TYPES, 'video')
}

/**
 * Replace DSH audio/video attachment handles inside a pi-ai context with
 * unguessable ASCII tokens. Tokens survive pi-ai's transcript conversion and
 * become Responses `input_audio` / `input_video_reference` items in onPayload.
 *
 * Durable clear_audio / clear_video markers suppress matching older
 * occurrences in outgoing requests only. A later occurrence is newer than the
 * marker and becomes active again without extra state.
 */
export function tokenizeAudioHandles(context, env = process.env) {
  let audioClearAllAt = -1
  let videoClearAllAt = -1
  const audioClearNameAt = new Map()
  const videoClearNameAt = new Map()
  let hasAudioMarkers = false
  let hasVideoMarkers = false
  // Responses rejects hosted video previews mixed with client-handoff tools
  // such as DSH's code_run. The native video preview is therefore valid only
  // in the step after it was loaded during the latest human turn. Once a new
  // human message arrives, older video handles are transiently replaced by a
  // notice and DSH's regular tool list is restored; watch_video can load the
  // MP4 again. Durable files and history are never changed.
  let latestHumanMessageAt = -1
  context.messages.forEach((message, messageIndex) => {
    if (message?.role === 'user' && (message.source?.kind === undefined || message.source.kind === 'user')) {
      latestHumanMessageAt = Math.max(latestHumanMessageAt, messageIndex)
    }
  })
  const collect = (marker, allRef, names) => {
    if (marker.all) allRef.value = Math.max(allRef.value, marker.at)
    for (const name of marker.names) {
      const normalized = normalizedAudioName(name)
      names.set(normalized, Math.max(names.get(normalized) ?? -1, marker.at))
    }
  }
  context.messages.forEach((message, messageIndex) => {
    if (!message || message.role !== 'user' || !Array.isArray(message.content)) return
    for (const item of message.content) {
      if (!item || item.type !== 'text' || typeof item.text !== 'string') continue
      const audioMarker = parseAudioClearMarker(item.text)
      if (audioMarker !== undefined) {
        hasAudioMarkers = true
        const allRef = { value: audioClearAllAt }
        collect({ ...audioMarker, at: messageIndex }, allRef, audioClearNameAt)
        audioClearAllAt = allRef.value
      }
      const videoMarker = parseVideoClearMarker(item.text)
      if (videoMarker !== undefined) {
        hasVideoMarkers = true
        const allRef = { value: videoClearAllAt }
        collect({ ...videoMarker, at: messageIndex }, allRef, videoClearNameAt)
        videoClearAllAt = allRef.value
      }
    }
  })
  const pending = new Map()
  const pendingVideo = new Map()
  let changed = false
  const messages = context.messages.map((message, messageIndex) => {
    if (!message || message.role !== 'user' || !Array.isArray(message.content)) return message
    let messageChanged = false
    const content = message.content.map((item) => {
      if (!item || item.type !== 'text' || typeof item.text !== 'string') return item
      const source = verifyAttachmentPath(parseDshFileHandle(item.text), env)
      if (source === undefined) return item
      if (source.mediaKind === 'video') {
        if (hasVideoMarkers) {
          const clearedAt = Math.max(videoClearAllAt, videoClearNameAt.get(normalizedAudioName(source.name)) ?? -1)
          if (messageIndex < clearedAt) {
            changed = true
            messageChanged = true
            return {
              ...item,
              text: `[Video recording ${JSON.stringify(source.name)} was cleared from the active viewing context by clear_video. It is not sent to the model unless loaded again with watch_video.]`,
            }
          }
        }
        if (messageIndex < latestHumanMessageAt) {
          changed = true
          messageChanged = true
          return {
            ...item,
            text: `[Earlier video recording ${JSON.stringify(source.name)} was shown during a previous native-video step. It is omitted from this later step so DSH tools can run again; call watch_video with its absolute path if you need to view it again.]`,
          }
        }
        const token = `VIDEO_ATTACHMENT_${randomUUID().replaceAll('-', '')}`
        pendingVideo.set(token, source)
        changed = true
        messageChanged = true
        return { ...item, text: token }
      }
      if (hasAudioMarkers) {
        const clearedAt = Math.max(audioClearAllAt, audioClearNameAt.get(normalizedAudioName(source.name)) ?? -1)
        if (messageIndex < clearedAt) {
          changed = true
          messageChanged = true
          return {
            ...item,
            text: `[Audio recording ${JSON.stringify(source.name)} was cleared from the active listening context by clear_audio. It is not sent to the model unless loaded again with listen_audio.]`,
          }
        }
      }
      const token = `AUDIO_ATTACHMENT_${randomUUID().replaceAll('-', '')}`
      pending.set(token, source)
      changed = true
      messageChanged = true
      return { ...item, text: token }
    })
    return messageChanged ? { ...message, content } : message
  })
  return { context: changed ? { ...context, messages } : context, pending, pendingVideo }
}

/**
 * Replace token input_text parts with official Responses input_audio items.
 * This is installed as pi-ai's onPayload hook, after its protocol conversion
 * and immediately before the OpenAI client serializes the HTTP request.
 *
 * The transcript keeps every attachment durably, but only the newest audio
 * that fits the per-request budget is serialized as input_audio. Older audio
 * is replaced transiently by a text notice so long listening sessions do not
 * become permanently unusable after exceeding the provider's request limit.
 */
export async function injectAudioPayload(params, pending, resolveAudio, budgetBytes = LIMITS.contextAudioBudgetBytes) {
  if (pending.size === 0 || !Array.isArray(params?.input)) return params
  const occurrences = []
  for (let itemIndex = 0; itemIndex < params.input.length; itemIndex++) {
    const item = params.input[itemIndex]
    if (!item || item.role !== 'user' || !Array.isArray(item.content)) continue
    for (let partIndex = 0; partIndex < item.content.length; partIndex++) {
      const part = item.content[partIndex]
      const source = part?.type === 'input_text' && typeof part.text === 'string' ? pending.get(part.text) : undefined
      if (source !== undefined) occurrences.push({ itemIndex, partIndex, source })
    }
  }
  if (occurrences.length === 0) return params

  let remaining = Math.max(0, Number.isFinite(budgetBytes) ? budgetBytes : LIMITS.contextAudioBudgetBytes)
  const replacements = new Map()
  const keyOf = occurrence => `${occurrence.itemIndex}:${occurrence.partIndex}`
  function omit(occurrence, text) {
    replacements.set(keyOf(occurrence), { type: 'input_text', text })
  }
  for (let index = occurrences.length - 1; index >= 0; index--) {
    const occurrence = occurrences[index]
    const { source } = occurrence
    if (remaining === 0) {
      omit(occurrence, `[Earlier audio recording ${JSON.stringify(source.name)} was omitted from this request to stay within the model's decoded-audio budget. Call listen_audio with its absolute path again if you need to hear it again.]`)
      continue
    }
    let audio
    try {
      audio = await resolveAudio(source)
    } catch (error) {
      // A stale or unreadable historical attachment must not make every later
      // turn fail. The newest recording was already resolved by listen_audio.
      omit(occurrence, `[Earlier audio recording ${JSON.stringify(source.name)} could not be replayed in this request: ${error?.message || error}. Call listen_audio with its absolute path again if you need to hear it again.]`)
      continue
    }
    const decodedBytes = Number(audio?.decodedBytes)
    if (Number.isFinite(decodedBytes) && decodedBytes > 0 && decodedBytes <= remaining && audio.item !== undefined) {
      replacements.set(keyOf(occurrence), audio.item)
      remaining -= decodedBytes
    } else {
      omit(occurrence, `[Earlier audio recording ${JSON.stringify(source.name)} was omitted from this request to stay within the model's decoded-audio budget. Call listen_audio with its absolute path again if you need to hear it again.]`)
    }
  }

  let changed = false
  const input = params.input.map((item, itemIndex) => {
    if (!item || item.role !== 'user' || !Array.isArray(item.content)) return item
    let itemChanged = false
    const content = item.content.map((part, partIndex) => {
      const replacement = replacements.get(`${itemIndex}:${partIndex}`)
      if (replacement === undefined) return part
      changed = true
      itemChanged = true
      return replacement
    })
    return itemChanged ? { ...item, content } : item
  })
  return changed ? { ...params, input } : params
}

/** Validate one explicit local MP4 path passed to the watch_video tool. */
export async function toolVideoSource(inputPath, signal, maxBytes = LIMITS.videoUploadBytes) {
  if (typeof inputPath !== 'string' || path.isAbsolute(inputPath) === false) {
    throw new Error('watch_video requires an absolute local MP4 file path')
  }
  const filePath = path.resolve(inputPath)
  const extension = path.extname(filePath).toLowerCase()
  const mediaType = VIDEO_TYPES.get(extension)
  if (mediaType === undefined) {
    throw new Error(`watch_video does not support "${extension || '(no extension)'}"; supported video type is .mp4`)
  }
  const fileStat = await stat(filePath)
  if (!fileStat.isFile()) throw new Error(`watch_video path is not a regular file: ${filePath}`)
  if (fileStat.size === 0) throw new Error(`watch_video file is empty: ${filePath}`)
  if (fileStat.size > maxBytes) {
    throw new Error(`watch_video file is ${fileStat.size} bytes; the local video upload limit is ${maxBytes} bytes.`)
  }
  const data = await readFile(filePath, signal === undefined ? undefined : { signal })
  if (data.length < 12 || data.toString('ascii', 4, 8) !== 'ftyp') {
    throw new Error(`watch_video requires a valid MP4 container: ${filePath}`)
  }
  const sha256 = createHash('sha256').update(data).digest('hex')
  return { filePath, name: path.basename(filePath), bytes: data.length, sha256, mediaType, extension, mediaKind: 'video', data }
}

/** Derive the Files API endpoint from a pi-ai Responses base URL. */
export function filesEndpoint(baseUrl) {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') throw new Error('The active Responses provider does not expose a base URL for hosted video uploads.')
  let url
  try {
    url = new URL(baseUrl)
  } catch {
    throw new Error('The active Responses provider has an invalid base URL for hosted video uploads.')
  }
  let pathname = url.pathname.replace(/\/+$/, '')
  if (/\/responses$/i.test(pathname)) pathname = pathname.replace(/\/responses$/i, '/files')
  else pathname = `${pathname}/files`
  url.pathname = pathname
  url.search = ''
  url.hash = ''
  return url.toString()
}

function hostedVideoHeaders(configured, apiKey) {
  const headers = new Headers(configured ?? {})
  headers.delete('content-type')
  headers.delete('content-length')
  headers.set('accept', 'application/json')
  if (typeof apiKey === 'string' && apiKey.length > 0 && !headers.has('authorization') && !headers.has('api-key')) {
    headers.set('authorization', `Bearer ${apiKey}`)
  }
  return headers
}

async function readVerifiedVideo(source) {
  const fileStat = await stat(source.filePath)
  if (fileStat.size !== source.bytes) throw new Error(`Video recording "${source.name}" has changed size since it was admitted.`)
  const data = await readFile(source.filePath)
  const sha256 = createHash('sha256').update(data).digest('hex')
  if (sha256 !== source.sha256) throw new Error(`Video recording "${source.name}" failed its integrity check.`)
  return data
}

async function uploadHostedVideo(source, entry, fetchImpl) {
  const data = await readVerifiedVideo(source)
  const form = new FormData()
  form.append('purpose', 'user_data')
  form.append('file', new Blob([data], { type: source.mediaType || 'video/mp4' }), source.name)
  let response
  try {
    response = await fetchImpl(`${entry.endpoint}`, {
      method: 'POST',
      headers: hostedVideoHeaders(entry.headers, entry.apiKey),
      body: form,
      signal: AbortSignal.timeout(10 * 60 * 1000),
    })
  } catch (error) {
    throw new Error(`Hosted video upload for "${source.name}" failed: ${error?.message || error}`)
  }
  if (!response?.ok) {
    let detail = ''
    try { detail = (await response.text()).slice(0, 500) } catch {}
    throw new Error(`Hosted video upload for "${source.name}" failed (HTTP ${response?.status ?? 'unknown'})${detail ? `: ${detail}` : ''}`)
  }
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new Error(`Hosted video upload for "${source.name}" returned an invalid Files API response.`)
  }
  if (typeof payload?.id !== 'string' || payload.id.length === 0) {
    throw new Error(`Hosted video upload for "${source.name}" did not return a file_id.`)
  }
  return {
    fileId: payload.id,
    bytes: Number(payload.bytes) || source.bytes,
    remoteCreatedAt: Number.isFinite(Number(payload.created_at)) ? Number(payload.created_at) * 1000 : Date.now(),
  }
}

/**
 * Per-Host cache of uploaded hosted-video Files. Keys include session, account
 * credential fingerprint, Files endpoint and content SHA-256. Raw credentials
 * stay in memory only and are never returned by listing tools.
 */
export function createVideoUploadCache(options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const now = options.now ?? Date.now
  const entries = new Map()
  const fingerprint = value => createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, 16)
  function describeTransport(transport) {
    const endpoint = filesEndpoint(transport?.baseUrl)
    return {
      endpoint,
      sessionId: transport?.sessionId === undefined ? 'global' : String(transport.sessionId),
      apiKey: typeof transport?.apiKey === 'string' ? transport.apiKey : undefined,
      headers: transport?.headers && typeof transport.headers === 'object' ? { ...transport.headers } : {},
      apiKeyHash: fingerprint(transport?.apiKey),
    }
  }
  function keyFor(source, described) {
    return `${described.sessionId}|${described.endpoint}|${described.apiKeyHash}|${source.sha256}`
  }
  async function deleteRemote(entry, fileId) {
    const requestFetch = entry.fetchImpl ?? fetchImpl
    if (typeof requestFetch !== 'function') throw new Error('Files API fetch is unavailable')
    const response = await requestFetch(`${entry.endpoint}/${encodeURIComponent(fileId)}`, {
      method: 'DELETE',
      headers: hostedVideoHeaders(entry.headers, entry.apiKey),
      signal: AbortSignal.timeout(2 * 60 * 1000),
    })
    if (response?.status === 404) return
    if (!response?.ok) throw new Error(`Files API delete failed with HTTP ${response?.status ?? 'unknown'}`)
  }
  async function resolve(source, transport) {
    const requestFetch = typeof transport?.fetch === 'function' ? transport.fetch : fetchImpl
    if (typeof requestFetch !== 'function') throw new Error('Hosted video upload requires fetch support in this DSH Host.')
    const described = describeTransport(transport)
    const key = keyFor(source, described)
    let entry = entries.get(key)
    if (entry === undefined) {
      entry = {
        key, sessionId: described.sessionId, endpoint: described.endpoint,
        apiKey: described.apiKey, headers: described.headers, apiKeyHash: described.apiKeyHash,
        fetchImpl: requestFetch,
        sha256: source.sha256, name: source.name, sourceBytes: source.bytes,
        status: 'uploading', fileId: undefined, bytes: source.bytes,
        createdAt: now(), lastUsedAt: now(),
      }
      entries.set(key, entry)
      entry.promise = uploadHostedVideo(source, entry, requestFetch).then(async result => {
        entry.fileId = result.fileId
        entry.bytes = result.bytes
        entry.remoteCreatedAt = result.remoteCreatedAt
        entry.status = 'ready'
        entry.lastUsedAt = now()
        if (entries.get(key) !== entry) {
          // The cache was cleared while the upload was in flight: do not leave
          // the newly uploaded remote file orphaned.
          await deleteRemote(entry, result.fileId).catch(() => {})
        }
        return result
      }, error => {
        if (entries.get(key) === entry) entries.delete(key)
        throw error
      })
    }
    entry.lastUsedAt = now()
    return await entry.promise
  }
  function list(sessionId) {
    const wanted = String(sessionId ?? 'global')
    return [...entries.values()]
      .filter(entry => entry.sessionId === wanted)
      .sort((left, right) => right.lastUsedAt - left.lastUsedAt)
      .map(entry => ({
        name: entry.name, bytes: entry.bytes, fileId: entry.fileId ?? null, status: entry.status,
        uploadedAt: new Date(entry.remoteCreatedAt ?? entry.createdAt).toISOString(), lastUsedAt: new Date(entry.lastUsedAt).toISOString(),
      }))
  }
  async function clear(sessionId, selection = {}) {
    const wanted = String(sessionId ?? 'global')
    const names = new Set((selection.names ?? []).map(name => normalizedAudioName(name)))
    const targets = [...entries.values()].filter(entry => entry.sessionId === wanted
      && (selection.all === true || names.has(normalizedAudioName(entry.name))))
    const failures = []
    let cleared = 0
    for (const entry of targets) {
      if (entry.status !== 'ready' || typeof entry.fileId !== 'string') {
        entries.delete(entry.key)
        cleared++
        continue
      }
      try {
        await deleteRemote(entry, entry.fileId)
        if (entries.get(entry.key) === entry) entries.delete(entry.key)
        cleared++
      } catch (error) {
        failures.push({ name: entry.name, error: error?.message || String(error) })
      }
    }
    return { cleared, failures }
  }
  async function dispose() {
    const targets = [...entries.values()]
    entries.clear()
    await Promise.allSettled(targets.filter(entry => entry.status === 'ready' && typeof entry.fileId === 'string')
      .map(entry => deleteRemote(entry, entry.fileId)))
  }
  return { resolve, list, clear, dispose, keyFor: (source, transport) => keyFor(source, describeTransport(transport)) }
}

/** Replace video tokens with hosted Files references and enable server video_read. */
export async function injectVideoPayload(params, pendingVideo, resolveVideo, transport) {
  if (pendingVideo.size === 0 || !Array.isArray(params?.input)) return params
  const occurrences = []
  for (let itemIndex = 0; itemIndex < params.input.length; itemIndex++) {
    const item = params.input[itemIndex]
    if (!item || item.role !== 'user' || !Array.isArray(item.content)) continue
    for (let partIndex = 0; partIndex < item.content.length; partIndex++) {
      const part = item.content[partIndex]
      const source = part?.type === 'input_text' && typeof part.text === 'string' ? pendingVideo.get(part.text) : undefined
      if (source !== undefined) occurrences.push({ itemIndex, partIndex, source })
    }
  }
  if (occurrences.length === 0) return params
  const bySha = new Map()
  for (const { source } of occurrences) {
    if (!bySha.has(source.sha256)) bySha.set(source.sha256, source)
  }
  const uploaded = new Map()
  for (const [sha256, source] of bySha) {
    const result = await resolveVideo(source, transport)
    if (typeof result?.fileId !== 'string' || result.fileId.length === 0) throw new Error(`Hosted video upload for "${source.name}" did not return a usable file_id.`)
    uploaded.set(sha256, result.fileId)
  }
  let changed = false
  const input = params.input.map((item, itemIndex) => {
    if (!item || item.role !== 'user' || !Array.isArray(item.content)) return item
    let itemChanged = false
    const content = item.content.map((part, partIndex) => {
      const occurrence = occurrences.find(candidate => candidate.itemIndex === itemIndex && candidate.partIndex === partIndex)
      if (occurrence === undefined) return part
      changed = true
      itemChanged = true
      return { type: 'input_video_reference', execution: 'server', file_id: uploaded.get(occurrence.source.sha256) }
    })
    return itemChanged ? { ...item, content } : item
  })
  if (!changed) return params
  // The hosted native-video preview cannot be combined with tools that need a
  // client handoff. Keep only existing server-executed tools (if any), add the
  // official server video_read tool, and omit forced client tool choices for
  // this one native-video step. DSH restores its normal tools on the next step.
  const tools = (Array.isArray(params.tools) ? params.tools : [])
    .filter(tool => tool?.execution === 'server' && tool?.type !== 'video_read')
  tools.push({ type: 'video_read', execution: 'server' })
  const nextParams = { ...params, input, tools }
  if (nextParams.tool_choice !== undefined) delete nextParams.tool_choice
  return nextParams
}

/**
 * Capability routing is by wire format, not by a vendor/model allowlist.
 * Any audio-capable model whose route uses OpenAI Responses can receive the
 * official `input_audio.audio_url` item. Models on other APIs pass through.
 * The provider remains responsible for rejecting audio on a model that does
 * not actually accept it.
 */
export function supportsNativeAudioModel(model) {
  return model?.api === 'openai-responses'
}

export function wrapModels(originalModels, config, resolveAudio, env = process.env, videoCache = createVideoUploadCache()) {
  return new Proxy(originalModels, {
    get(target, property, receiver) {
      if (property === 'streamSimple') {
        return (model, context, options) => {
          if (!supportsNativeAudioModel(model)) {
            return Reflect.apply(target.streamSimple, target, [model, context, options])
          }
          const { context: nextContext, pending, pendingVideo } = tokenizeAudioHandles(context, env)
          if (pending.size === 0 && pendingVideo.size === 0) return Reflect.apply(target.streamSimple, target, [model, nextContext, options])
          const baseVideoTransport = {
            baseUrl: model?.baseUrl,
            apiKey: options?.apiKey,
            headers: { ...(model?.headers ?? {}), ...(options?.headers ?? {}) },
            sessionId: options?.sessionId,
            fetch: options?.fetch,
          }
          // DSH supplies explicit API keys in options. For credential stores
          // (including pi-ai OAuth sign-in), the Models layer applies them
          // later in streamSimple, so resolve the same auth view for uploads.
          const resolveVideoTransport = async () => {
            if (typeof target.applyAuth !== 'function') return baseVideoTransport
            let resolved
            try {
              resolved = await target.applyAuth(model, options ?? {})
            } catch (error) {
              throw new Error(`Could not resolve provider credentials for hosted video upload: ${error?.message || error}`)
            }
            const requestOptions = resolved?.requestOptions ?? {}
            const requestModel = resolved?.requestModel ?? model
            return {
              baseUrl: requestModel?.baseUrl ?? model?.baseUrl,
              apiKey: requestOptions.apiKey ?? options?.apiKey,
              headers: {
                ...(model?.headers ?? {}),
                ...(requestModel?.headers ?? {}),
                ...(options?.headers ?? {}),
                ...(requestOptions.headers ?? {}),
              },
              sessionId: options?.sessionId,
              fetch: requestOptions.fetch ?? options?.fetch,
            }
          }
          const earlierOnPayload = options?.onPayload
          const onPayload = async (params, selectedModel) => {
            let nextParams = params
            if (pending.size > 0) nextParams = await injectAudioPayload(nextParams, pending, resolveAudio)
            if (pendingVideo.size > 0) {
              const videoTransport = await resolveVideoTransport()
              nextParams = await injectVideoPayload(nextParams, pendingVideo, (source, transport) => videoCache.resolve(source, transport), videoTransport)
            }
            if (earlierOnPayload !== undefined) {
              const overridden = await earlierOnPayload(nextParams, selectedModel)
              if (overridden !== undefined) nextParams = overridden
            }
            return nextParams
          }
          return Reflect.apply(target.streamSimple, target, [model, nextContext, { ...options, onPayload }])
        }
      }
      const value = Reflect.get(target, property, receiver)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

function adapterModulePath(config) {
  if (typeof config.adapterModulePath === 'string' && config.adapterModulePath.length > 0) {
    return config.adapterModulePath
  }
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(path.join(path.dirname(process.env.DSH_INSTALL_DIR), 'dsh-llm-pi-ai', 'lib', 'index.js'))
  }
  // The Desktop Host process is launched with its asar entry script in argv,
  // while the profile plugin runs without the launcher's DSH_* environment.
  for (const argument of process.argv.slice(1)) {
    if (typeof argument !== 'string' || !argument.includes('@deepseek-ai')) continue
    const marker = `${path.sep}node_modules${path.sep}`
    const index = argument.lastIndexOf(marker)
    if (index > 0) candidates.push(path.join(argument.slice(0, index), 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js'))
  }
  if (typeof process.resourcesPath === 'string') {
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-llm-pi-ai', 'lib', 'index.js'))
  }
  const found = candidates.find(candidate => existsSync(candidate))
  if (found !== undefined) return found
  throw new Error(`dsh-audio-input: cannot locate the installed pi-ai adapter; tried ${candidates.join(', ') || 'no candidate paths'}`)
}

function toolsModulePath(adapterPath) {
  // .../@deepseek-ai/dsh-llm-pi-ai/lib/index.js -> .../@deepseek-ai/dsh-tools/lib/index.js
  const scopeDirectory = path.dirname(path.dirname(path.dirname(adapterPath)))
  const candidate = path.join(scopeDirectory, 'dsh-tools', 'lib', 'index.js')
  if (!existsSync(candidate)) throw new Error(`dsh-audio-input: cannot locate dsh-tools beside the installed adapter at ${candidate}`)
  return candidate
}

function llmModulePath(adapterPath) {
  const scopeDirectory = path.dirname(path.dirname(path.dirname(adapterPath)))
  const candidate = path.join(scopeDirectory, 'dsh-llm', 'lib', 'index.js')
  if (!existsSync(candidate)) throw new Error(`dsh-audio-input: cannot locate dsh-llm beside the installed adapter at ${candidate}`)
  return candidate
}

function schemasteryModulePath(adapterPath) {
  const scopeDirectory = path.dirname(path.dirname(path.dirname(adapterPath)))
  const candidate = path.join(scopeDirectory, 'schemastery', 'lib', 'index.mjs')
  if (!existsSync(candidate)) throw new Error(`dsh-audio-input: cannot locate schemastery beside the installed adapter at ${candidate}`)
  return candidate
}

// Plain-Node unit tests have no installed DSH tree to resolve the schema from;
// the Electron Host does. Exporting no Config there only disables the Host
// settings form, while the pure encoding helpers remain directly testable.
async function loadConfigSchema() {
  const module = await import(pathToFileURL(schemasteryModulePath(adapterModulePath(DEFAULT_CONFIG))).href)
  const z = module.default ?? module
  if (typeof z?.object !== 'function') throw new Error('dsh-audio-input: schemastery did not export a schema builder')
  return z.object({
    precision: z.union(['compact', 'balanced', 'high']).default(DEFAULT_PRECISION).volatile().description('Audio fidelity sent to audio-capable Responses models for native listening. Long recordings automatically fall back to a tier that fits the decoded-audio budget.'),
  })
}

export const Config = await loadConfigSchema().catch(() => undefined)

export async function apply(ctx, input = {}) {
  const config = {
    ...DEFAULT_CONFIG,
    ...input,
  }
  const adapterPath = adapterModulePath(config)
  const installed = await import(pathToFileURL(adapterPath).href)
  const toolsModule = await import(pathToFileURL(toolsModulePath(adapterPath)).href)
  const defineTool = toolsModule.defineTool
  if (typeof defineTool !== 'function') throw new Error('dsh-audio-input: the installed dsh-tools does not export defineTool')
  const llmModule = await import(pathToFileURL(llmModulePath(adapterPath)).href)
  const createUserMessage = llmModule.createUserMessage
  if (typeof createUserMessage !== 'function') throw new Error('dsh-audio-input: the installed dsh-llm does not export createUserMessage')
  const proto = installed.PiAiAdapter?.prototype
  if (!proto || typeof proto.current !== 'function') {
    throw new Error('dsh-audio-input: the installed PiAiAdapter does not expose the expected snapshot seam')
  }
  if (proto[PATCH] !== undefined) proto[PATCH].dispose()
  const originalCurrent = proto.current
  const resolveAudio = createAudioResolver(config)
  const videoCache = createVideoUploadCache()
  const wrappedSnapshots = new WeakMap()
  const wrappedCurrent = function currentWithAudioInput() {
    const snapshot = originalCurrent.call(this)
    if (!snapshot || typeof snapshot !== 'object' || !snapshot.models) return snapshot
    let wrapped = wrappedSnapshots.get(snapshot)
    if (wrapped === undefined) {
      wrapped = { ...snapshot, models: wrapModels(snapshot.models, config, resolveAudio, process.env, videoCache) }
      wrappedSnapshots.set(snapshot, wrapped)
    }
    return wrapped
  }
  const state = {
    disposeTool: undefined,
    disposeClearTool: undefined,
    disposeVideoTool: undefined,
    disposeClearVideoTool: undefined,
    disposeManageVideoTool: undefined,
    disposePost: undefined,
    videoCache,
    dispose() {
      if (typeof state.disposePost === 'function') state.disposePost()
      state.disposePost = undefined
      if (typeof state.disposeTool === 'function') state.disposeTool()
      state.disposeTool = undefined
      if (typeof state.disposeClearTool === 'function') state.disposeClearTool()
      state.disposeClearTool = undefined
      if (typeof state.disposeVideoTool === 'function') state.disposeVideoTool()
      state.disposeVideoTool = undefined
      if (typeof state.disposeClearVideoTool === 'function') state.disposeClearVideoTool()
      state.disposeClearVideoTool = undefined
      if (typeof state.disposeManageVideoTool === 'function') state.disposeManageVideoTool()
      state.disposeManageVideoTool = undefined
      if (proto.current === wrappedCurrent) proto.current = originalCurrent
      if (proto[PATCH] === state) delete proto[PATCH]
      resolveAudio.clear()
      if (state.videoCache !== undefined) {
        const cache = state.videoCache
        state.videoCache = undefined
        void cache.dispose().catch(() => {})
      }
    },
  }
  proto[PATCH] = state
  proto.current = wrappedCurrent
  try {
    const registration = ctx.tools.register(defineTool({
      name: 'listen_audio',
      description: 'Add a local audio recording to your conversation context as a native audio block so that you can hear it directly in your next step when the active model accepts Responses-format audio input. Use this when the user asks you to listen to, transcribe, identify music/sounds in, or analyze an audio file on disk. The tool returns an audio attachment, not a transcript; do not use local speech-to-text as a substitute. Recent recordings are replayed on later turns within the native-audio decoded budget; older recordings may appear as omission notices and can be loaded again by calling listen_audio with their path.',
      parameters: {
        path: { type: 'string', required: true, description: 'Absolute path to a supported local audio file: .wav, .mp3, .m4a, .webm, or .ogg.' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            attachment: {
              type: 'object',
              properties: {
                attachmentId: { type: 'string', required: true },
                name: { type: 'string', required: true },
                bytes: { type: 'number', required: true },
              },
              additionalProperties: false,
              required: true,
            },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [
          // A real durable audio block for this tool result. The model-facing
          // audio delivery uses additionalContexts below, because PTC programs
          // forward only a canonical JSON value from a nested tool result.
          { type: 'audio', attachment: value.attachment },
          { type: 'text', text: `Audio recording ${JSON.stringify(value.attachment.name)} was loaded into the model context. Listen to it directly before answering.` },
        ],
      },
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        const source = await toolAudioSource(args.path, exec.signal)
        // Validate, adapt if needed, and populate the request cache before
        // publishing the attachment. This turns an unreadable/invalid file
        // into a normal tool error instead of a later failed model step.
        await resolveAudio(source)
        const attachments = ctx.get?.('attachments') ?? ctx.attachments
        if (typeof attachments?.saveFile !== 'function') throw new Error('listen_audio requires the DSH attachment service')
        const attachment = await attachments.saveFile({ data: source.data, name: source.name })
        return { attachment }
      },
    }))
    if (typeof registration === 'function') state.disposeTool = registration
    else if (registration && typeof registration.dispose === 'function') state.disposeTool = () => registration.dispose()
    const clearRegistration = ctx.tools.register(defineTool({
      name: 'clear_audio',
      description: 'Remove some or all previously loaded audio recordings from the active listening context of this session. Provide names as reported by listen_audio (for example ["phrase0.mp3"]) to clear matching older audio, and/or all: true to clear every older audio recording. This only removes audio from future model requests; it does not delete original files, stored attachments, or conversation history. Audio loaded again after this call becomes active.',
      parameters: {
        names: { type: 'array', items: { type: 'string' }, description: 'Audio file names from listen_audio results. Paths are reduced to their base name; names are matched case-insensitively.' },
        all: { type: 'boolean', description: 'Clear every audio recording that appeared in the context before this call. Later listen_audio calls are active again.' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            names: { type: 'array', items: { type: 'string' }, required: true },
            all: { type: 'boolean', required: true },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.all
            ? `Cleared all earlier audio recordings from the active listening context${value.names?.length ? `, including ${value.names.map(name => JSON.stringify(name)).join(', ')}` : ''}. Originals and history remain saved.`
            : `Cleared earlier audio recordings from the active listening context: ${value.names.map(name => JSON.stringify(name)).join(', ')}. Originals and history remain saved.`,
        }],
      },
      async execute(args) {
        return normalizeClearAudioArgs(args)
      },
    }))
    if (typeof clearRegistration === 'function') state.disposeClearTool = clearRegistration
    else if (clearRegistration && typeof clearRegistration.dispose === 'function') state.disposeClearTool = () => clearRegistration.dispose()
    const watchVideoRegistration = ctx.tools.register(defineTool({
      name: 'watch_video',
      description: 'Load a local MP4 recording for native video understanding in your next step. The plugin uploads the original MP4 to the active Responses provider\'s Files API and sends a hosted input_video_reference with the server-side video_read tool. Use this when the user asks you to watch, inspect, identify sounds/scenes in, or analyze a local video. The tool returns a durable video attachment, not a transcript; the active model and provider must support Responses video understanding.',
      parameters: {
        path: { type: 'string', required: true, description: 'Absolute path to a local .mp4 video file.' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            attachment: {
              type: 'object',
              properties: {
                attachmentId: { type: 'string', required: true },
                name: { type: 'string', required: true },
                bytes: { type: 'number', required: true },
              },
              additionalProperties: false,
              required: true,
            },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [
          { type: 'video', attachment: value.attachment },
          { type: 'text', text: `Video recording ${JSON.stringify(value.attachment.name)} was loaded for native viewing. The next model request uploads it as a hosted video reference when hosted video understanding is available.` },
        ],
      },
      async execute(args, exec) {
        exec.signal?.throwIfAborted()
        const source = await toolVideoSource(args.path, exec.signal)
        const attachments = ctx.get?.('attachments') ?? ctx.attachments
        if (typeof attachments?.saveFile !== 'function') throw new Error('watch_video requires the DSH attachment service')
        const attachment = await attachments.saveFile({ data: source.data, name: source.name })
        return { attachment }
      },
    }))
    if (typeof watchVideoRegistration === 'function') state.disposeVideoTool = watchVideoRegistration
    else if (watchVideoRegistration && typeof watchVideoRegistration.dispose === 'function') state.disposeVideoTool = () => watchVideoRegistration.dispose()
    const clearVideoRegistration = ctx.tools.register(defineTool({
      name: 'clear_video',
      description: 'Remove some or all previously loaded video recordings from the active native-video context of this session. Provide names as reported by watch_video (for example ["clip.mp4"]) and/or all: true. Older matching video references stop being sent in future model requests. This does not delete local originals, DSH attachments, hosted Files cache entries, or conversation history; use manage_video_cache to delete cached hosted uploads.',
      parameters: {
        names: { type: 'array', items: { type: 'string' }, description: 'MP4 file names from watch_video results. Paths are reduced to their base name; names are matched case-insensitively.' },
        all: { type: 'boolean', description: 'Clear every video recording that appeared in the context before this call. Later watch_video calls are active again.' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            names: { type: 'array', items: { type: 'string' }, required: true },
            all: { type: 'boolean', required: true },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [{
          type: 'text',
          text: value.all
            ? `Cleared all earlier video recordings from the active viewing context${value.names?.length ? `, including ${value.names.map(name => JSON.stringify(name)).join(', ')}` : ''}. Originals and history remain saved; hosted upload cache is separate.`
            : `Cleared earlier video recordings from the active viewing context: ${value.names.map(name => JSON.stringify(name)).join(', ')}. Originals and history remain saved; hosted upload cache is separate.`,
        }],
      },
      async execute(args) {
        return normalizeClearVideoArgs(args)
      },
    }))
    if (typeof clearVideoRegistration === 'function') state.disposeClearVideoTool = clearVideoRegistration
    else if (clearVideoRegistration && typeof clearVideoRegistration.dispose === 'function') state.disposeClearVideoTool = () => clearVideoRegistration.dispose()
    const manageVideoRegistration = ctx.tools.register(defineTool({
      name: 'manage_video_cache',
      description: 'Inspect or clear this session\'s cache of hosted video uploads. The plugin uploads each MP4 to the provider Files API once per session/account/endpoint/content hash and reuses its file_id. action "status" lists cached uploads; action "clear" deletes selected names or all cached remote Files for this session and removes them from the cache. Run clear_video first when you also want older videos removed from the conversation: clearing only the cache may cause a still-active reference to be uploaded again on the next request.',
      parameters: {
        action: { type: 'string', required: true, enum: ['status', 'clear'], description: 'status lists hosted video uploads for this session; clear deletes cached remote Files and removes cache entries.' },
        names: { type: 'array', items: { type: 'string' }, description: 'For action "clear": MP4 file names to remove. Case-insensitive; paths are reduced to base names.' },
        all: { type: 'boolean', description: 'For action "clear": delete all hosted video cache entries for this session.' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            action: { type: 'string', required: true },
            count: { type: 'number', required: true },
            message: { type: 'string', required: true },
          },
          additionalProperties: false,
        },
        render: (_args, value) => [{ type: 'text', text: value.message }],
      },
      async execute(args, exec) {
        const sessionId = exec.agent?.session?.id ?? exec.sessionId ?? 'global'
        if (args.action === 'status') {
          const entries = state.videoCache.list(sessionId)
          const message = entries.length === 0
            ? 'No hosted video uploads are cached for this session.'
            : `Hosted video upload cache for this session (${entries.length}):\n` + entries.map((entry, index) =>
              `${index + 1}. ${entry.name} — ${entry.status}, ${entry.bytes} bytes, file_id ${entry.fileId ?? '(upload pending)'}, last used ${entry.lastUsedAt}`).join('\n')
          return { action: 'status', count: entries.length, message }
        }
        if (args.action !== 'clear') throw new Error('manage_video_cache action must be "status" or "clear"')
        const selection = normalizeClearVideoArgs({ names: args.names, all: args.all })
        const result = await state.videoCache.clear(sessionId, selection)
        const failures = result.failures.map(failure => `${failure.name}: ${failure.error}`)
        const message = `Cleared ${result.cleared} hosted video cache entr${result.cleared === 1 ? 'y' : 'ies'} for this session.`
          + (failures.length > 0 ? ` Failed to delete ${failures.length}: ${failures.join('; ')}` : ' Remote Files were deleted; original local MP4 files and conversation history were not changed.')
        return { action: 'clear', count: result.cleared, message }
      },
    }))
    if (typeof manageVideoRegistration === 'function') state.disposeManageVideoTool = manageVideoRegistration
    else if (manageVideoRegistration && typeof manageVideoRegistration.dispose === 'function') state.disposeManageVideoTool = () => manageVideoRegistration.dispose()
    // PTC's nested tool result is delivered to the program as a canonical JSON
    // value, not as content blocks to the parent model. `additionalContexts`
    // is the supported channel for a tool to add a real user message to the
    // parent's next model step in both Native and PTC roots.
    state.disposePost = ctx.on('tools/post-execute', async (exec, result, next) => {
      const downstream = await next()
      if (result.isError || downstream.kind !== 'accept') return downstream
      if (exec.name === 'clear_audio') {
        const value = result.value
        if (typeof value?.all !== 'boolean' || !Array.isArray(value.names)) return downstream
        const marker = audioClearMarkerText(value.names, value.all)
        const notice = value.all
          ? 'The clear_audio tool removed all audio recordings already in this conversation from the active listening context before this point. They remain saved in the transcript, but are not sent as audio again unless you load them with listen_audio.'
          : `The clear_audio tool removed the following earlier audio recordings from the active listening context: ${value.names.map(name => JSON.stringify(name)).join(', ')}. They remain saved in the transcript, but are not sent as audio again unless you load them with listen_audio.`
        const context = createUserMessage({
          content: [{ type: 'text', text: `${marker}\n${notice}` }],
          source: { kind: 'listen-audio', form: 'notice', summary: 'Audio cleared from active listening context' },
        })
        return {
          ...downstream,
          additionalContexts: [...(downstream.additionalContexts ?? []), context],
        }
      }
      if (exec.name === 'clear_video') {
        const value = result.value
        if (typeof value?.all !== 'boolean' || !Array.isArray(value.names)) return downstream
        const marker = videoClearMarkerText(value.names, value.all)
        const notice = value.all
          ? 'The clear_video tool removed all video recordings already in this conversation from the active native-video context before this point. Local originals and history remain saved, but these older video references are not sent to the model again unless you load them with watch_video. Hosted File cache is managed separately with manage_video_cache.'
          : `The clear_video tool removed the following earlier video recordings from the active native-video context: ${value.names.map(name => JSON.stringify(name)).join(', ')}. Local originals and history remain saved, but these older video references are not sent to the model again unless you load them with watch_video. Hosted File cache is managed separately with manage_video_cache.`
        const context = createUserMessage({
          content: [{ type: 'text', text: `${marker}\n${notice}` }],
          source: { kind: 'listen-audio', form: 'notice', summary: 'Video cleared from active native-video context' },
        })
        return {
          ...downstream,
          additionalContexts: [...(downstream.additionalContexts ?? []), context],
        }
      }
      if (exec.name === 'watch_video') {
        const attachment = result.value?.attachment
        if (attachment === undefined || typeof attachment.attachmentId !== 'string') return downstream
        const context = createUserMessage({
          content: [
            { type: 'text', text: `The watch_video tool loaded the video recording ${JSON.stringify(attachment.name)} for native video understanding. Watch the attached recording directly before answering.` },
            { type: 'file', attachment },
          ],
          source: { kind: 'listen-audio', form: 'notice', summary: 'Video loaded for native understanding' },
        })
        return {
          ...downstream,
          additionalContexts: [...(downstream.additionalContexts ?? []), context],
        }
      }
      if (exec.name !== 'listen_audio') return downstream
      const attachment = result.value?.attachment
      if (attachment === undefined || typeof attachment.attachmentId !== 'string') return downstream
      const context = createUserMessage({
        content: [
          { type: 'text', text: `The listen_audio tool loaded the audio recording ${JSON.stringify(attachment.name)} into the model context. Listen to the attached recording directly before answering.` },
          // dsh-llm projects this durable file block to its attachment handle;
          // the audio bridge replaces that handle with native input_audio.
          { type: 'file', attachment },
        ],
        source: { kind: 'listen-audio', form: 'notice', summary: 'Audio loaded into model context' },
      })
      return {
        ...downstream,
        additionalContexts: [...(downstream.additionalContexts ?? []), context],
      }
    })
  } catch (error) {
    state.dispose()
    throw error
  }
  return () => state.dispose()
}
