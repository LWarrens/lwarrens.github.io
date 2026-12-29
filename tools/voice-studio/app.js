import { hostedVoice } from './config.js'
import { cacheName } from './cache.js'

const $ = selector => document.querySelector(selector)
let worker // restarted by Cancel; see startWorker() below
const models = {}
const labels = { pth: 'Voice model (.pth)', index: 'Index (.index)', hubert: 'HuBERT', rmvpe: 'RMVPE' }
const baseKeys = ['hubert', 'rmvpe']
// The standard base models are the default; they are fetched once and cached.
models.hubert = hostedVoice.hubert
models.rmvpe = hostedVoice.rmvpe
let context, url, ready = false
const cachedUrls = new Set()
const restored = new Map()
// A host page can supply a local TTS callback before loading this module.
const tts = window.rvcTts
const providerLabels = { kokoro: 'Kokoro', qwen: 'Qwen3-TTS', zonos: 'ZONOS3-Mini' }
$('#host-tts').hidden = !tts

// Detect a usable WebGPU adapter (navigator.gpu alone can exist without one).
const hasWebGpu = await (async () => {
  try { return !!(navigator.gpu && await navigator.gpu.requestAdapter()) } catch { return false }
})()
if (!hasWebGpu) {
  // Kokoro is the only TTS that runs on WASM; the others need WebGPU.
  for (const value of ['zonos', 'qwen']) {
    const option = $(`#input-mode option[value="${value}"]`)
    option.disabled = true
    option.textContent += ' (requires WebGPU)'
  }
  const gpuBackend = $('#backend option[value="webgpu"]')
  gpuBackend.disabled = true
  gpuBackend.textContent += ' (unavailable)'
  $('#backend').value = 'wasm'
}
// No WebGPU: Kokoro. WebGPU: the middle TTS option (ZONOS3-Mini); Qwen3-TTS stays selectable.
$('#input-mode').value = tts ? 'host' : hasWebGpu ? 'zonos' : 'kokoro'

function updateSource() {
  const mode = $('#input-mode').value
  $('#source').hidden = mode !== 'wav'
  $('#last-audio').style.display = mode === 'wav' ? '' : 'none'
  $('#speech').hidden = mode === 'wav'
  $('#kokoro-controls').hidden = mode !== 'kokoro'
  $('#qwen-controls').hidden = mode !== 'qwen'
  $('#zonos-controls').hidden = mode !== 'zonos'
  $('#preview').hidden = !(mode in providerLabels)
  $('#tts-device').hidden = true
}
// Each source option remembers its own text and last output (see the persistence block below).
$('#input-mode').onchange = async () => {
  updateSource()
  drawFiles()
  syncLayout()
  const mode = $('#input-mode').value
  if (mode !== 'wav') {
    const before = $('#text').value
    const saved = (await kv.get('text:' + mode)) ?? ''
    if ($('#text').value === before) $('#text').value = saved // not if the user typed meanwhile
  }
  refreshIdle()
  showSavedOutput()
}
$('#text').oninput = () => {
  kv.set('text:' + $('#input-mode').value, $('#text').value)
  refreshIdle()
}
updateSource()

const deliveries = {
  conversational: { voice: 'af_heart', speed: 1 },
  gentle: { voice: 'af_bella', speed: 0.9 },
  upbeat: { voice: 'af_nova', speed: 1.15 }
}
$('#delivery').onchange = () => {
  const { voice, speed } = deliveries[$('#delivery').value]
  $('#tts-voice').value = voice
  $('#tts-speed').value = speed
}

// fraction: a number shows that progress, null shows an indeterminate bar, undefined keeps the
// current bar (so a focus-triggered refresh cannot reset a running download).
function update(message, busy = false, fraction) {
  $('#status').textContent = message
  $('#status').classList.toggle('busy', busy)
  const bar = $('#progress')
  if (!busy) {
    bar.hidden = true
    bar.removeAttribute('value')
  } else {
    const wasHidden = bar.hidden
    bar.hidden = false
    if (typeof fraction === 'number') bar.value = Math.min(1, Math.max(0, fraction))
    else if (fraction === null || wasHidden) bar.removeAttribute('value')
  }
  $('#cancel').hidden = !busy
  $('#load').disabled = busy || !models.pth || !models.hubert || !models.rmvpe
  // Never a dead button: a click on Convert explains what is missing (see run()).
  $('#convert').disabled = busy
  $('#preview').disabled = $('#input-mode').disabled = busy
  $('#hosted-voice').disabled = busy
  syncLayout()
  // Offer the hosted pair only when it isn't already selected; label it by whether it is cached.
  const usingHosted = models.hubert === hostedVoice.hubert && models.rmvpe === hostedVoice.rmvpe
  const baseCached = cachedUrls.has(hostedVoice.hubert) && cachedUrls.has(hostedVoice.rmvpe)
  $('#hosted-base').hidden = usingHosted && baseCached
  $('#hosted-base').textContent = !usingHosted ? (baseCached ? 'Use the standard cached HuBERT and RMVPE' : 'Use the standard HuBERT and RMVPE (downloads)')
    : 'Download the base models now'
  $('#hosted-base').disabled = busy
  $('#models').disabled = $('#backend').disabled = busy
}

// What the page shows depends on whether a voice model is loaded and whether the source is an audio file.
// Text sources work with no voice model (the TTS voice is spoken as-is); an audio file needs one.
function syncLayout() {
  const wav = $('#input-mode').value === 'wav'
  const badge = $('#voice-badge')
  badge.textContent = wav ? 'Required' : 'Optional'
  badge.classList.toggle('required', wav && !models.pth)
  $('#voice-help').textContent = wav
    ? 'Converting an audio file needs an RVC voice model (.pth): the speech is re-spoken in that voice.'
    : 'The speech is spoken in the source voice you chose. Add an RVC voice model (.pth) to convert it into a different voice.'
}
function drawFiles() {
  const rows = {}
  for (const [key, title] of Object.entries(labels)) {
    const row = document.createElement('div')
    const detail = document.createElement('span')
    const source = models[key]
    detail.textContent = typeof source === 'string' ? new URL(source).pathname.split('/').at(-1)
      : source?.name ?? (key === 'index' || (key === 'pth' && $('#input-mode').value !== 'wav') ? 'Optional' : 'Required')
    if (source && restored.get(key) === source) detail.textContent += ' · restored from last visit'
    if (typeof source === 'string' && baseKeys.includes(key)) {
      detail.textContent += cachedUrls.has(source) ? ' · cached' : ' · downloads on first use'
    }
    row.append(title, detail)
    if (!source && key !== 'index' && (key !== 'pth' || $('#input-mode').value === 'wav')) row.className = 'required'
    if ((key === 'index' || key === 'pth') && models[key]) {
      const clear = document.createElement('button')
      clear.textContent = 'Remove'
      clear.title = 'Forget this file, including the copy saved from your last visit'
      clear.onclick = () => { if (!$('#models').disabled) { delete models[key]; restored.delete(key); render(); persistModels() } }
      row.append(clear)
    }
    rows[key] = row
  }
  $('#files').replaceChildren(rows.pth, rows.index)
  $('#base-files').replaceChildren(...baseKeys.map(key => rows[key]))
  const hosted = models.hubert === hostedVoice.hubert && models.rmvpe === hostedVoice.rmvpe
  const cached = cachedUrls.has(hostedVoice.hubert) && cachedUrls.has(hostedVoice.rmvpe)
  $('#base-summary').textContent = 'Conversion models · ' + (!hosted ? 'custom files' : cached ? 'cached' : 'download on first use')
}
// One status line covering both halves: what the user already provided, and what is still missing.
function idleMessage() {
  const mode = $('#input-mode').value
  const file = $('#wav').files[0]
  const have = mode === 'wav' ? (file ? '✓ Audio: ' + file.name : '')
    : $('#text').value.trim() ? '✓ Text entered' : ''
  const need = []
  if (mode === 'wav' && !file) need.push('choose an audio file')
  if (mode !== 'wav' && !$('#text').value.trim()) need.push('enter some text')
  if (!models.pth) need.push('add a voice model (.pth) in step 2')
  if (models.pth && !models.hubert) need.push('add HuBERT')
  if (models.pth && !models.rmvpe) need.push('add RMVPE')
  const todo = need.length ? 'Next: ' + need.join(', then ') + '.'
    : 'Ready to convert.'
  return have ? have + '. ' + todo : todo[0].toUpperCase() + todo.slice(1)
}
let idleText
// Keep the idle hint current as the audio, text or mode changes (never overwrites errors or progress).
function refreshIdle() {
  if ($('#status').classList.contains('busy') || $('#status').textContent !== idleText) return
  update(idleText = idleMessage())
}
function render() {
  ready = false
  drawFiles()
  update(idleText = idleMessage())
}
function selectModels(files) {
  for (const file of files) {
    const name = file.name.toLowerCase()
    if (name.endsWith('.pth')) models.pth = file
    else if (name.endsWith('.index')) models.index = file
    else if (name === 'hubert_base.pt') models.hubert = file
    else if (name === 'rmvpe.pt') models.rmvpe = file
  }
  render()
  persistModels()
}
$('#models').onchange = event => {
  selectModels(event.target.files)
  event.target.value = ''
}
const drop = $('#drop')
drop.ondragover = event => {
  event.preventDefault()
  if (!$('#models').disabled) drop.classList.add('dragging')
}
drop.ondragleave = () => drop.classList.remove('dragging')
drop.ondrop = event => {
  event.preventDefault()
  drop.classList.remove('dragging')
  if (!$('#models').disabled) selectModels(event.dataTransfer.files)
}
$('#backend').onchange = render
$('#hosted-base').onclick = () => {
  models.hubert = hostedVoice.hubert
  models.rmvpe = hostedVoice.rmvpe
  render()
  persistModels()
  const missing = [hostedVoice.hubert, hostedVoice.rmvpe].filter(url => !cachedUrls.has(url))
  if (!missing.length) return
  update('Downloading HuBERT and RMVPE…', true, null)
  worker.postMessage({ prefetch: missing })
}
if (hostedVoice.pth) {
  const button = $('#hosted-voice')
  button.hidden = false
  button.textContent = 'Load ' + hostedVoice.name + ' from Hugging Face'
  button.onclick = () => {
    for (const key of Object.keys(labels)) models[key] = hostedVoice[key]
    render()
    persistModels()
    $('#load').click()
  }
}
let pendingLoad, runMode
$('#load').onclick = () => {
  update('Loading weights into memory…', true, null)
  worker.postMessage({ models, device: $('#backend').value })
}
function ensureReady() {
  if (ready) return
  return new Promise((resolve, reject) => {
    pendingLoad = { resolve, reject }
    $('#load').click()
  })
}
// Browsers never expose a file's path, so remember the last source audio itself
// (name + bytes) in IndexedDB and put it back in the picker on the next visit.
const lastAudio = {
  open: () => new Promise((resolve, reject) => {
    const request = indexedDB.open('rvc-studio', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('kv')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  }),
  async run(mode, ...args) {
    const db = await this.open()
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction('kv', mode).objectStore('kv')[args[0]](...args.slice(1))
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    } finally { db.close() }
  },
  save: file => lastAudio.run('readwrite', 'put', file, 'audio').catch(() => {}),
  load: () => lastAudio.run('readonly', 'get', 'audio').catch(() => undefined),
  clear: () => lastAudio.run('readwrite', 'delete', 'audio').catch(() => {})
}
function showLastAudio(file) {
  const note = $('#last-audio')
  note.hidden = !file
  if (!file) return
  const clear = document.createElement('button')
  clear.type = 'button'
  clear.textContent = 'Forget'
  clear.onclick = () => {
    $('#wav').value = ''
    lastAudio.clear()
    showLastAudio()
    refreshIdle()
  }
  note.replaceChildren('Restored from your last visit ', clear)
}
$('#wav').onchange = () => {
  const file = $('#wav').files[0]
  if (file) lastAudio.save(file)
  showLastAudio(file)
  refreshIdle()
}
lastAudio.load().then(file => {
  if (!file || $('#wav').files.length) return
  const transfer = new DataTransfer()
  transfer.items.add(file instanceof File ? file : new File([file], file.name ?? 'last-audio'))
  $('#wav').files = transfer.files
  showLastAudio(file)
  refreshIdle()
})

// Decode any format the browser supports (WAV, MP3, M4A/AAC, OGG, FLAC, WebM…) to mono samples.
async function decodeFile(file) {
  const bytes = await file.arrayBuffer()
  if (/^RIFF....WAVE/s.test(new TextDecoder('latin1').decode(bytes.slice(0, 12)))) {
    // Keep the engine's own WAV reader for plain WAV files.
    return new Uint8Array(bytes)
  }
  let buffer
  try { buffer = await context.decodeAudioData(bytes) } catch {
    throw Error('This browser could not decode ' + file.name + '. Try WAV, MP3, M4A, OGG or FLAC.')
  }
  const samples = new Float32Array(buffer.length)
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const channel = buffer.getChannelData(c)
    for (let i = 0; i < samples.length; i++) samples[i] += channel[i] / buffer.numberOfChannels
  }
  return { samples, sampleRate: buffer.sampleRate }
}
let convertFraction = 0
function resetProgress() { convertFraction = 0 }
// Optional model links, remembered between visits.
const links = { 'qwen-model': localStorage.getItem('rvc.qwen-model') ?? '', 'zonos-model': localStorage.getItem('rvc.zonos-model') ?? '' }
for (const id of Object.keys(links)) {
  $('#' + id).value = links[id]
  $('#' + id).onchange = () => localStorage.setItem('rvc.' + id, $('#' + id).value.trim())
}
// A local Qwen3-TTS folder becomes { "relative/path": File } for the runtime.
let qwenFiles
$('#qwen-folder').onchange = () => {
  const files = [...$('#qwen-folder').files]
  const map = {}
  for (const file of files) {
    const path = file.webkitRelativePath.split('/').slice(1).join('/')
    if (path && !path.startsWith('.') && /\.(json|safetensors|txt)$/.test(path)) map[path] = file
  }
  const note = $('#qwen-folder-note')
  if (!map['config.json'] || !map['speech_tokenizer/model.safetensors']) {
    qwenFiles = undefined
    note.textContent = 'That folder needs config.json and speech_tokenizer/model.safetensors at its top level.'
  } else {
    qwenFiles = map
    note.textContent = 'Using ' + Object.keys(map).length + ' local files. Clear the folder choice to use a link instead.'
  }
}
// The voice list comes from the model once it has loaded; keep the user's choice across visits.
function fillZonosVoices(voices) {
  const select = $('#zonos-voice')
  if (select.options.length > 1) return
  const saved = localStorage.getItem('rvc.zonos-voice')
  for (const { id, label } of voices) select.append(new Option(label, id))
  if (voices.some(v => v.id === saved)) select.value = saved
}
$('#zonos-voice').onchange = () => localStorage.setItem('rvc.zonos-voice', $('#zonos-voice').value)
// One progress/status block, shown under whichever button started the work.
function dock(selector) {
  if ($('#activity').parentElement !== $(selector)) $(selector).append($('#activity'))
}
async function run(preview) {
  aborter = new AbortController()
  try {
    const mode = runMode = $('#input-mode').value
    const text = $('#text').value.trim()
    const file = $('#wav').files[0]
    if (mode === 'wav' && !file) throw Error('Choose an audio file first.')
    if (mode !== 'wav' && !text) throw Error('Enter text to speak.')
    dock(preview ? '#speech-dock' : '#convert-dock') // progress and status appear beside the button that was pressed
    if (!preview && !models.pth) {
      $('#drop').scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      throw Error('Add a voice model (.pth) in step 2 to convert.')
    }
    if (!preview && !ready && !(models.pth && models.hubert && models.rmvpe)) {
      $('#drop').scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      throw Error(idleMessage())
    }
    if (!preview) await ensureReady()
    const opts = { pitch: $('#pitch').valueAsNumber, indexRate: $('#blend').valueAsNumber }
    update(mode === 'wav' ? 'Converting speech…' : 'Preparing speech…', true)
    context ??= new AudioContext()
    await context.resume()
    if (mode === 'kokoro' || mode === 'qwen') {
      worker.postMessage({ tts: { provider: mode, text, voice: $('#tts-voice').value,
        speed: $('#tts-speed').valueAsNumber, speaker: $('#qwen-speaker').value,
        instruction: $('#qwen-instruction').value,
        model: $('#qwen-model').value.trim() || undefined, files: qwenFiles },
        preview, opts })
      resetProgress()
      return
    }
    let audio
    if (mode === 'zonos') {
      const { synthesize } = await import('./zonos.js')
      audio = await synthesize(text, $('#zonos-emotion').value, (message, fraction) => update(message, true, fraction),
        { base: $('#zonos-model').value, signal: aborter.signal, voice: $('#zonos-voice').value, onVoices: fillZonosVoices })
    } else if (mode === 'host') {
      audio = await tts(text)
    } else {
      audio = await decodeFile(file)
    }
    resetProgress()
    worker.postMessage({ audio, opts, preview, provider: mode === 'zonos' ? mode : undefined })
  } catch (e) { console.error(e); update(e.message ?? String(e)) }
}
// Cancel stops whatever is loading or running. ZONOS runs on this page's thread and is aborted;
// everything else runs in the worker, which is simply replaced. A replaced worker loses a loaded
// voice, so the next Convert loads it again (the models are cached).
let aborter
function cancel() {
  if (!$('#status').classList.contains('busy')) return
  aborter?.abort()
  worker.terminate()
  startWorker()
  ready = false
  $('#device').textContent = 'RVC idle'
  pendingLoad?.reject(Error('Canceled.'))
  pendingLoad = undefined
  update('Canceled.')
}
$('#cancel').onclick = cancel
$('#convert').onclick = () => run(false)
$('#preview').onclick = () => run(true)
function startWorker() {
  worker = new Worker('./worker.js', { type: 'module' })
  worker.onerror = e => { console.error(e); update(e.message || 'The audio worker crashed. Reload the page and load the voice again.') }
  worker.onmessageerror = () => update('The audio worker returned unreadable data.')
  worker.onmessage = onWorkerMessage
}
async function onWorkerMessage({ data }) {
  if (data.error) {
    pendingLoad?.reject(Error(data.error))
    pendingLoad = undefined
    return update(data.error)
  }
  if (data.status) return update(data.status, true, data.fraction ?? null)
  if (data.progress !== undefined) {
    convertFraction = Math.max(convertFraction, data.progress) // never move backwards (e.g. after a GPU fallback)
    return update('Converting speech… ' + Math.round(convertFraction * 100) + '%', true, convertFraction)
  }
  if (data.prefetched) {
    await refreshCache()
    return update(models.pth ? 'HuBERT and RMVPE cached. Ready to convert.' : 'HuBERT and RMVPE cached. They are used when you add a voice model (.pth).')
  }
  if (data.device) $('#device').textContent = 'RVC on ' + data.device
  if (data.ttsDevice) {
    $('#tts-device').hidden = false
    $('#tts-device').textContent = providerLabels[data.provider] + ' on ' + (data.ttsDevice === 'webgpu' ? 'WebGPU' : 'WASM')
  }
  if (!data.wav) {
    ready = true
    pendingLoad?.resolve()
    pendingLoad = undefined
    update('Voice ready.')
    return refreshCache()
  }
  // decodeAudioData detaches its buffer, so keep a copy to store and to show later.
  const record = { wav: data.wav.slice(), preview: !!data.preview, provider: data.provider, at: Date.now() }
  kv.set((data.preview ? 'speech:' : 'output:') + runMode, record)
  update(!data.preview ? 'Conversion complete.' : models.pth ? 'Speech ready. Press Convert to hear it in your voice.' : 'Speech ready.')
  await present(data.wav, { ...record, mode: runMode }, true)
}

startWorker()
const optionLabel = mode => $(`#input-mode option[value="${mode}"]`)?.textContent ?? mode
const urls = {}
// The source speech (step 1) and the converted result (step 3) have separate players, so one never replaces the other.
async function present(wav, meta, play) {
  const panel = $(meta.preview ? '#speech-result' : '#result')
  const key = panel.id
  if (urls[key]) URL.revokeObjectURL(urls[key])
  urls[key] = URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }))
  const audio = panel.querySelector('audio')
  const link = panel.querySelector('a.save')
  link.href = audio.src = urls[key]
  link.download = meta.preview ? (meta.provider ?? meta.mode) + '-speech.wav' : 'converted.wav'
  const when = play ? '' : 'Last ' + (meta.preview ? 'speech' : 'result') + ' for “' + optionLabel(meta.mode) + '” · ' + new Date(meta.at).toLocaleString()
  panel.querySelector('.note').textContent = meta.preview ? 'Source voice, no voice model applied.' + (when ? ' ' + when : '') : when
  panel.hidden = false
  try {
    const buffer = await new OfflineAudioContext(1, 1, 44100).decodeAudioData(wav.slice().buffer)
    drawWaveform(panel.querySelector('.waveform'), buffer.getChannelData(0))
  } catch {}
  // Play through the visible <audio> element, so its controls can pause, seek and replay.
  if (play) {
    try { await audio.play() } catch { update('Press play to hear it.') }
  }
}
function drawWaveform(canvas, samples) {
  const ctx = canvas.getContext('2d')
  const { width, height } = canvas
  ctx.clearRect(0, 0, width, height)
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#6040ce'
  for (let x = 0; x < width; x += 4) {
    const start = Math.floor(x / width * samples.length)
    const end = Math.floor((x + 4) / width * samples.length)
    let peak = 0
    for (let i = start; i < end; i++) peak = Math.max(peak, Math.abs(samples[i]))
    const bar = Math.max(2, peak * height)
    ctx.fillRect(x, (height - bar) / 2, 2, bar)
  }
}
// ---- Remember the last models, text and output of each source option across visits ----
const kv = {
  get: key => lastAudio.run('readonly', 'get', key).catch(() => undefined),
  set: (key, value) => lastAudio.run('readwrite', 'put', value, key).catch(() => {}),
  del: key => lastAudio.run('readwrite', 'delete', key).catch(() => {})
}
// Files are stored as bytes; hosted (URL) selections are the default, so they are not stored.
function persistModels() {
  for (const key of Object.keys(labels)) {
    if (models[key] instanceof Blob) {
      if (restored.get(key) !== models[key]) kv.set('model:' + key, models[key]) // restored ones are already stored
    } else kv.del('model:' + key)
  }
}
async function restoreModels() {
  const open = key => !models[key] || (baseKeys.includes(key) && models[key] === hostedVoice[key])
  for (const key of Object.keys(labels)) {
    if (!open(key)) continue
    const file = await kv.get('model:' + key)
    if (!(file instanceof Blob) || !open(key)) continue // or the user picked one meanwhile
    models[key] = file
    restored.set(key, file)
  }
  drawFiles()
  update($('#status').textContent, $('#status').classList.contains('busy'))
  refreshIdle()
}
async function showSavedOutput() {
  const mode = $('#input-mode').value
  if ($('#status').classList.contains('busy')) return
  const [speech, converted] = await Promise.all([kv.get('speech:' + mode), kv.get('output:' + mode)])
  if ($('#input-mode').value !== mode) return
  for (const [record, panel, preview] of [[speech, '#speech-result', true], [converted, '#result', false]]) {
    if (!record?.wav) $(panel).hidden = true
    else await present(record.wav, { ...record, preview, mode }, false)
  }
}
async function restoreText() {
  const mode = $('#input-mode').value
  if (mode === 'wav' || $('#text').value) return
  $('#text').value = (await kv.get('text:' + mode)) ?? ''
  refreshIdle()
}
restoreModels()
restoreText()
showSavedOutput()

// Track which shared base models are in Cache Storage. Rechecked on focus and after
// each load because the browser may evict them at any time.
async function refreshCache() {
  try {
    const cache = await caches.open(cacheName)
    for (const url of [hostedVoice.hubert, hostedVoice.rmvpe]) {
      if (await cache.match(url)) cachedUrls.add(url)
      else cachedUrls.delete(url)
    }
  } catch { cachedUrls.clear() }
  const busy = $('#status').classList.contains('busy')
  drawFiles()
  // Refresh the idle hint (not errors or progress) now that the selection may have changed.
  const text = $('#status').textContent === idleText ? (idleText = idleMessage()) : $('#status').textContent
  update(text, busy)
}
addEventListener('focus', refreshCache)
document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshCache() })
render()
refreshCache()

// Only one of the two players sounds at a time.
for (const audio of document.querySelectorAll('audio')) {
  audio.addEventListener('play', () => { for (const other of document.querySelectorAll('audio')) if (other !== audio) other.pause() })
}
