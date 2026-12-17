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

export const LIMITS = Object.freeze({
  inlineDataUrlBytes: 50 * 1024 * 1024,
  decodedRequestBytes: 64 * 1024 * 1024,
  // Keep headroom below OpenAI's hard per-request decoded-audio limit. Both
  // single-clip adaptation and history replay use this same budget, so every
  // admitted recording remains usable even when it is the only audio present.
  contextAudioBudgetBytes: 60 * 1024 * 1024,
  uploadBytes: 100 * 1024 * 1024,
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
  const mediaType = AUDIO_TYPES.get(extension)
  if (mediaType === undefined) return undefined
  return { ...handle, filePath: resolved, sha256, mediaType, extension }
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

/** Durable, model-visible marker emitted by clear_audio. */
export function audioClearMarkerText(names, all) {
  return `${AUDIO_CLEAR_MARKER_PREFIX}${JSON.stringify({ names, all })}${AUDIO_CLEAR_MARKER_SUFFIX}`
}

export function parseAudioClearMarker(text) {
  if (typeof text !== 'string' || !text.startsWith(AUDIO_CLEAR_MARKER_PREFIX)) return undefined
  const end = text.indexOf(AUDIO_CLEAR_MARKER_SUFFIX, AUDIO_CLEAR_MARKER_PREFIX.length)
  if (end < 0) return undefined
  try {
    const value = JSON.parse(text.slice(AUDIO_CLEAR_MARKER_PREFIX.length, end))
    if (typeof value?.all !== 'boolean' || !Array.isArray(value.names) || !value.names.every(name => typeof name === 'string')) return undefined
    return { names: value.names, all: value.all }
  } catch {
    return undefined
  }
}

const normalizedAudioName = name => name.toLowerCase()

/** Validate clear_audio arguments into a bounded canonical selection. */
export function normalizeClearAudioArgs(args = {}) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('clear_audio expects an object with optional names or all')
  if (args.all !== undefined && typeof args.all !== 'boolean') throw new Error('clear_audio all must be a boolean')
  if (args.names !== undefined && !Array.isArray(args.names)) throw new Error('clear_audio names must be an array of audio file names')
  const names = []
  const seen = new Set()
  for (const raw of args.names ?? []) {
    if (typeof raw !== 'string') throw new Error('clear_audio names must contain only strings')
    const trimmed = raw.trim().replace(/[\\/]+$/, '')
    const name = trimmed.split(/[\\/]/).at(-1) ?? ''
    if (name.length === 0 || name.length > 255 || name === '.' || name === '..') throw new Error(`clear_audio received an invalid audio name: ${JSON.stringify(raw)}`)
    if (!AUDIO_TYPES.has(path.extname(name).toLowerCase())) throw new Error(`clear_audio only accepts audio file names (${[...AUDIO_TYPES.keys()].join(', ')}): ${JSON.stringify(raw)}`)
    const normalized = normalizedAudioName(name)
    if (seen.has(normalized)) continue
    seen.add(normalized)
    names.push(name)
  }
  if (names.length > 64) throw new Error('clear_audio accepts at most 64 distinct names per call')
  const all = args.all === true
  if (!all && names.length === 0) throw new Error('clear_audio requires at least one audio file name, or all: true')
  return { names, all }
}

/**
 * Replace a DSH attachment handle inside a pi-ai context with an
 * unguessable ASCII token. Tokens survive pi-ai's transcript conversion and
 * are replaced by native input_audio items in onPayload before HTTP dispatch.
 *
 * Durable clear_audio markers suppress matching older occurrences in outgoing
 * requests only. A later occurrence (for example a new listen_audio load) is
 * newer than the marker and becomes active again without extra state.
 */
export function tokenizeAudioHandles(context, env = process.env) {
  let clearAllAt = -1
  const clearNameAt = new Map()
  let hasClearMarkers = false
  context.messages.forEach((message, messageIndex) => {
    if (!message || message.role !== 'user' || !Array.isArray(message.content)) return
    for (const item of message.content) {
      if (!item || item.type !== 'text' || typeof item.text !== 'string') continue
      const marker = parseAudioClearMarker(item.text)
      if (marker === undefined) continue
      hasClearMarkers = true
      if (marker.all) clearAllAt = Math.max(clearAllAt, messageIndex)
      for (const name of marker.names) {
        const normalized = normalizedAudioName(name)
        clearNameAt.set(normalized, Math.max(clearNameAt.get(normalized) ?? -1, messageIndex))
      }
    }
  })
  const pending = new Map()
  let changed = false
  const messages = context.messages.map((message, messageIndex) => {
    if (!message || message.role !== 'user' || !Array.isArray(message.content)) return message
    let messageChanged = false
    const content = message.content.map((item) => {
      if (!item || item.type !== 'text' || typeof item.text !== 'string') return item
      const source = verifyAttachmentPath(parseDshFileHandle(item.text), env)
      if (source === undefined) return item
      if (hasClearMarkers) {
        const clearedAt = Math.max(clearAllAt, clearNameAt.get(normalizedAudioName(source.name)) ?? -1)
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
  return { context: changed ? { ...context, messages } : context, pending }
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

export function wrapModels(originalModels, config, resolveAudio, env = process.env) {
  return new Proxy(originalModels, {
    get(target, property, receiver) {
      if (property === 'streamSimple') {
        return (model, context, options) => {
          if (!supportsNativeAudioModel(model)) {
            return Reflect.apply(target.streamSimple, target, [model, context, options])
          }
          const { context: nextContext, pending } = tokenizeAudioHandles(context, env)
          if (pending.size === 0) return Reflect.apply(target.streamSimple, target, [model, nextContext, options])
          const earlierOnPayload = options?.onPayload
          const onPayload = async (params, selectedModel) => {
            let nextParams = await injectAudioPayload(params, pending, resolveAudio)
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
  const wrappedSnapshots = new WeakMap()
  const wrappedCurrent = function currentWithAudioInput() {
    const snapshot = originalCurrent.call(this)
    if (!snapshot || typeof snapshot !== 'object' || !snapshot.models) return snapshot
    let wrapped = wrappedSnapshots.get(snapshot)
    if (wrapped === undefined) {
      wrapped = { ...snapshot, models: wrapModels(snapshot.models, config, resolveAudio) }
      wrappedSnapshots.set(snapshot, wrapped)
    }
    return wrapped
  }
  const state = {
    disposeTool: undefined,
    disposeClearTool: undefined,
    disposePost: undefined,
    dispose() {
      if (typeof state.disposePost === 'function') state.disposePost()
      state.disposePost = undefined
      if (typeof state.disposeTool === 'function') state.disposeTool()
      state.disposeTool = undefined
      if (typeof state.disposeClearTool === 'function') state.disposeClearTool()
      state.disposeClearTool = undefined
      if (proto.current === wrappedCurrent) proto.current = originalCurrent
      if (proto[PATCH] === state) delete proto[PATCH]
      resolveAudio.clear()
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
