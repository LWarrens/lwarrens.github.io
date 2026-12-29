import { joinSpeech, speechWindows } from './speech-windows.js'

const runtime = 'https://cdn.jsdelivr.net/gh/dariumi/Vox@v0.19.5/docs/vox.mjs'
export const defaultModel = 'hf:Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice'
let model, loadedKey

const megabytes = n => (n / 1048576).toFixed(0)

// The runtime reports weight downloads in a few large steps, which looks like a stall on a slow
// link. Count the bytes as they actually arrive so progress moves continuously. Restored afterwards.
function countingFetch(onBytes) {
  const original = globalThis.fetch
  globalThis.fetch = async (...args) => {
    const response = await original(...args)
    if (!response.body) return response
    const body = response.body.pipeThrough(new TransformStream({
      transform(chunk, controller) { onBytes(chunk.byteLength); controller.enqueue(chunk) }
    }))
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }
  return () => { globalThis.fetch = original }
}

// `link`: a Hugging Face repo (URL, hf:org/name or org/name) or a direct checkpoint link.
// `files`: a local model folder as { "config.json": File, "speech_tokenizer/model.safetensors": File, … }.
export async function synthesize({ text, speaker, instruction, model: link, files }, status) {
  if (!navigator.gpu) throw Error('Qwen3-TTS 1.7B requires WebGPU in this demo.')
  const source = files ? { files } : (link?.trim() || defaultModel)
  const key = files ? 'folder:' + Object.keys(files).sort().join(',') : source
  if (model && loadedKey !== key) model = undefined
  if (!model) {
    status('Loading Qwen3-TTS 1.7B…', null)
    const { Vox } = await import(runtime)
    let total = 0, reported = 0, counted = 0, last = 0
    const emit = () => {
      const now = performance.now()
      if (!total || now - last < 250) return
      last = now
      const loaded = Math.min(total, Math.max(reported, counted))
      status('Downloading Qwen3-TTS… ' + megabytes(loaded) + ' of ' + megabytes(total) + ' MB', loaded / total)
    }
    const restore = countingFetch(bytes => { counted += bytes; emit() })
    try {
      model = await Vox.load(source, {
        backend: 'webgpu', dtype: 'bf16', quant: 'q8',
        onProgress(fraction, loaded, size, label) {
          if (label === 'convert') { // converting the checkpoint in the browser reports a fraction only
            status('Converting Qwen3-TTS weights… ' + Math.round(fraction * 100) + '%', fraction)
          } else if (size && label === 'weights') {
            total = size; reported = loaded; emit()
          } else if (size) { // a single file download
            status('Downloading ' + (label || 'model file') + '… ' + megabytes(loaded) + ' of ' + megabytes(size) + ' MB', loaded / size)
          }
        }
      })
    } finally { restore() }
    loadedKey = key
  }
  const windows = speechWindows(text)
  const parts = []
  for (const [i, window] of windows.entries()) {
    status('Synthesizing with Qwen3-TTS · ' + (i + 1) + ' of ' + windows.length)
    const context = window.context && 'Continue the delivery from this previous line without repeating it: ' + window.context
    const direction = [instruction, context].filter(Boolean).join('\n')
    const voice = model.speakerVoice(speaker, direction, { language: 'english' })
    const { pcm } = await model.synthesize(window.text, { voice, decoder_context_frames: 72, max_frames: 768 })
    if (!pcm.length) throw Error('Qwen3-TTS returned empty audio.')
    parts.push(pcm)
  }
  return { audio: joinSpeech(parts, model.sampleRate), device: 'webgpu' }
}
