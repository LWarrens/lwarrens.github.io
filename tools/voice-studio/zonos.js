import { joinSpeech, speechWindows } from './speech-windows.js'

export const defaultBase = 'https://huggingface.co/Zyphra/ZONOS3-Mini/resolve/main/web/'
let runtime, runtimeBase, loading, instances = 0

// Accepts the folder that holds voices/, backbone/ and zac/ (see NOTICE in zonos-engine/).
// A Hugging Face "tree" page is converted to its "resolve" form; http is allowed for local servers.
export function normalizeBase(value) {
  const text = (value ?? '').trim()
  if (!text) return defaultBase
  let url
  try { url = new URL(text) } catch { throw Error('Enter the model folder as a full http(s) link.') }
  if (!/^https?:$/.test(url.protocol)) throw Error('The model link must start with https:// (or http:// for a local server).')
  url.pathname = url.pathname.replace('/tree/', '/resolve/')
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href
}

// Stop both engine workers (and so any download in progress). The next request starts a fresh engine.
function teardown() {
  try { (runtime ?? loading)?.terminate?.() } catch {}
  runtime = loading = undefined
}

export async function synthesize(text, emotion, status, { base, signal, voice, onVoices } = {}) {
  if (!navigator.gpu) throw Error('ZONOS3-Mini requires WebGPU.')
  const wanted = normalizeBase(base)
  if (signal?.aborted) throw Error('Canceled.')
  // The engine workers are stuck waiting on a download that cannot be interrupted, so cancelling
  // stops them outright; whichever await is pending then rejects through this promise.
  const canceled = new Promise((_, reject) => signal?.addEventListener('abort', () => {
    teardown()
    reject(Error('Canceled.'))
  }, { once: true }))
  canceled.catch(() => {})
  const guard = promise => signal ? Promise.race([promise, canceled]) : promise

  if (runtime && runtimeBase !== wanted) teardown() // a different model link needs a new engine
  if (!runtime) {
    status('Loading ZONOS3-Mini…', null)
    // A new module instance per engine, because the engine keeps its workers in module state.
    const module = await guard(import('./zonos-engine/engine.js?engine=' + ++instances))
    loading = module
    await guard(module.engine.init(({ loaded, total }) => {
      if (total) status('Downloading ZONOS3-Mini… ' + (loaded / 1048576).toFixed(0) + ' of ' + (total / 1048576).toFixed(0) + ' MB', loaded / total)
    }, { base: wanted }))
    runtime = module
    runtimeBase = wanted
    loading = undefined
  }
  // The model needs a speaker to condition on; without one it generates silence. The engine lists
  // the voices bundled with the model (id + label such as "Imogen en British F 1").
  const speakersResponse = await guard(runtime.localFetch('/v2/speakers'))
  const listed = speakersResponse.ok ? await guard(speakersResponse.json()) : {}
  const speakers = (Array.isArray(listed) ? listed : listed.speakers ?? [])
    .filter(s => !s.speaker_modes || s.speaker_modes.includes('embedding'))
  onVoices?.(speakers.map(({ id, label }) => ({ id, label: label ?? id })))
  const speaker = speakers.find(s => s.id === voice) ?? speakers.find(s => /\ben\b/i.test(s.label ?? ''))
    ?? speakers.find(s => s.is_default) ?? speakers[0]
  if (!speaker) throw Error('This ZONOS model folder has no voices (voices/voices.json).')
  const sampleRate = 44100
  const decoder = new OfflineAudioContext(1, 1, sampleRate)
  const windows = speechWindows(text)
  const parts = []
  for (const [i, window] of windows.entries()) {
    status('Synthesizing with ZONOS3-Mini · ' + (i + 1) + ' of ' + windows.length)
    const controls = emotion ? { ['emotions.' + emotion]: 2 } : undefined
    const response = await guard(runtime.localFetch('/v2/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: window.text, language: 'en_us', format: 'wav', stream: false, controls,
        speaker_mode: 'embedding', speaker_embedding_id: speaker.id })
    }))
    if (!response.ok) throw Error('ZONOS3-Mini returned ' + response.status + '. ' + (await response.text()).slice(0, 250))
    const part = await guard(decoder.decodeAudioData(await guard(response.arrayBuffer())))
    parts.push(part.getChannelData(0))
  }
  return joinSpeech(parts, sampleRate)
}
