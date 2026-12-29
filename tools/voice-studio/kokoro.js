import { planWindows, retainedAudio } from './kokoro-windows.js'

const modelId = 'shawnahmed/Kokoro-82M-v1.0-ONNX-timestamped'
const moduleUrl = 'https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js'
// Kokoro runs on WASM (q8) only. This model export produces broken audio on WebGPU (a click, then
// low-level noise; confirmed from a browser capture, Whisper hears no words), while WASM q8 and
// fp32-on-CPU both transcribe correctly on long multi-window text.
let model
const voiceStyles = new Map()

async function loadModel(status) {
  status('Loading Kokoro runtime…', null)
  const { KokoroTTS } = await import(moduleUrl)
  const files = new Map()
  return KokoroTTS.from_pretrained(modelId, {
    dtype: 'q8',
    device: 'wasm',
    // transformers.js reports each file; the .onnx weights are almost all of the download.
    progress_callback: ({ status: state, file, loaded, total }) => {
      if (state !== 'progress' || !total || !file?.endsWith('.onnx')) return
      files.set(file, [loaded, total])
      const [done, size] = [...files.values()].reduce(([a, b], [x, y]) => [a + x, b + y], [0, 0])
      status('Downloading Kokoro model… ' + (done / 1048576).toFixed(0) + ' of ' + (size / 1048576).toFixed(0) + ' MB', done / size)
    }
  })
}

export async function synthesize({ text, voice, speed }, status) {
  if (!text.trim()) throw Error('Enter text to speak.')
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw Error('Set speech speed between 0.5 and 2.')
  model ??= await loadModel(status)
  status('Synthesizing speech on WASM…')
  const samples = await synthesizeWindows(model, text, voice, speed, status)
  return { audio: { samples, sampleRate: 24000 }, device: 'wasm' }
}

async function synthesizeWindows(kokoro, text, voice, speed, status) {
  // Reuse the pinned SDK's phonemizer without running or truncating inference.
  // Its generate() calls this.tokenizer, then this.generate_from_ids.
  const phonemes = await kokoro.generate.call({
    _validate_voice: kokoro._validate_voice.bind(kokoro),
    tokenizer: input => ({ input_ids: input }),
    generate_from_ids: input => input
  }, text, { voice, speed })
  const encoded = kokoro.tokenizer(phonemes, { truncation: false }).input_ids
  const tokens = encoded.data.slice(1, -1)
  if (!tokens.length) throw Error('Kokoro found no speakable text.')
  const punctuation = [...kokoro.tokenizer('.!?', { truncation: false }).input_ids.data.slice(1, -1)]
  const space = kokoro.tokenizer('a a', { truncation: false }).input_ids.data[2]
  let styles = voiceStyles.get(voice)
  if (!styles) {
    const url = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/' + voice + '.bin'
    const response = await fetch(url)
    if (!response.ok) throw Error('Kokoro voice download failed (' + response.status + ').')
    styles = new Float32Array(await response.arrayBuffer())
    voiceStyles.set(voice, styles)
  }
  const windows = planWindows(tokens, new Set(punctuation), space)
  const Tensor = encoded.constructor
  // Keep speaker conditioning fixed through the utterance.
  const styleOffset = 256 * Math.min(tokens.length, 509)
  const style = new Tensor('float32', styles.slice(styleOffset, styleOffset + 256), [1, 256])
  const rate = new Tensor('float32', [speed], [1])
  const parts = []
  let size = 0
  for (const [i, window] of windows.entries()) {
    status('Synthesizing with Kokoro · ' + (i + 1) + ' of ' + windows.length)
    const ids = new BigInt64Array(window.to - window.from + 2)
    ids.set(tokens.subarray(window.from, window.to), 1)
    const input_ids = new Tensor('int64', ids, [1, ids.length])
    const { waveform, pred_dur } = await kokoro.model({ input_ids, style, speed: rate })
    if (!pred_dur) throw Error('Kokoro model does not provide phoneme timing.')
    const part = retainedAudio(waveform.data, pred_dur.data, window)
    parts.push(part)
    size += part.length
  }
  const samples = new Float32Array(size)
  let offset = 0
  for (const part of parts) {
    samples.set(part, offset)
    offset += part.length
  }
  return samples
}
