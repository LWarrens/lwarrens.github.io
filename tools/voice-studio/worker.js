import { RvcEngine } from './web.js'
import { wav as encodeWav } from './lib/engine.js'
import { cacheName } from './cache.js'

let engine, base
// The shared HuBERT and RMVPE weights are large and identical for every voice,
// so keep them in Cache Storage (bucket name lives in cache.js).
async function openCache() {
  try { return await globalThis.caches?.open(cacheName) } catch {}
}
const megabytes = n => (n / 1048576).toFixed(n < 10485760 ? 1 : 0)
// Stream the body so the page can show real progress. Content-Length may describe a compressed
// transfer, so progress is capped just below 100% until the stream actually ends.
async function download(url, name, status) {
  status('Downloading ' + name + '…', 0)
  const response = await fetch(url)
  if (!response.ok) throw Error('Model download failed (' + response.status + ')')
  const total = Number(response.headers.get('content-length')) || 0
  if (!response.body) return new Uint8Array(await response.arrayBuffer())
  const chunks = []
  let loaded = 0, shown = -1
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.length
    const percent = total ? Math.min(99, Math.floor(loaded / total * 100)) : Math.floor(loaded / 1048576)
    if (percent !== shown) { // one message per percent (or per MB when the size is unknown)
      shown = percent
      status('Downloading ' + name + '… ' + megabytes(loaded) + (total ? ' of ' + megabytes(total) : '') + ' MB',
        total ? Math.min(0.99, loaded / total) : null)
    }
  }
  const data = new Uint8Array(loaded)
  let at = 0
  for (const chunk of chunks) { data.set(chunk, at); at += chunk.length }
  return data
}
async function bytes(source, status, cached = false, warm = false) {
  if (!source) return
  if (typeof source !== 'string') return new Uint8Array(await source.arrayBuffer())
  const url = new URL(source)
  if (url.origin !== 'https://huggingface.co') throw Error('Use a public Hugging Face model URL.')
  const name = url.pathname.split('/').at(-1)
  const cache = cached ? await openCache() : undefined
  const key = url.href
  if (cache) {
    try {
      const hit = await cache.match(key)
      if (hit) {
        if (warm) return
        status('Loading ' + name + ' from cache…')
        return new Uint8Array(await hit.arrayBuffer())
      }
    } catch {}
  }
  const data = await download(url, name, status)
  // Only a complete, successful download is stored; a quota error just skips caching.
  if (cache) try { await cache.put(key, new Response(data, { headers: { 'content-length': String(data.length) } })) } catch {}
  return data
}

self.onmessage = async ({ data }) => {
  let lastStatus
  const status = (message, fraction) => {
    if (message !== lastStatus) postMessage({ status: message, fraction })
    lastStatus = message
  }
  try {
    if (data.prefetch) {
      // Download and cache the shared base models without loading a voice.
      for (const url of data.prefetch) await bytes(url, status, true, true)
      postMessage({ prefetched: true })
    } else if (data.models) {
      const { pth, hubert, rmvpe, index } = data.models
      const read = source => bytes(source, status)
      const key = [data.device, hubert, rmvpe].map(f =>
        typeof f === 'string' ? f : [f.name, f.size, f.lastModified].join('/')).join('|')
      if (engine && base === key) {
        await engine.reloadVoice(await read(pth), await read(index))
      } else {
        await engine?.close()
        engine = undefined
        const config = { device: data.device, pth: await read(pth), hubert: await bytes(hubert, status, true),
          rmvpe: await bytes(rmvpe, status, true), index: await read(index) }
        status('Loading RVC weights into memory…')
        engine = await RvcEngine.create(config)
        base = key
      }
      postMessage({ device: engine.device })
    } else {
      let speech
      if (data.tts) {
        const provider = data.tts.provider === 'qwen' ? await import('./qwen.js') : await import('./kokoro.js')
        speech = await provider.synthesize(data.tts, status)
      }
      const audio = speech ? speech.audio : data.audio
      if (!data.preview) status('Converting speech…')
      const wav = data.preview ? (audio instanceof Uint8Array ? audio : encodeWav(audio))
        : await engine.speak('', { tts: async () => audio,
          convert: { ...data.opts, onProgress: progress => postMessage({ progress }) } })
      postMessage({ device: engine?.device, ttsDevice: speech?.device ?? (data.provider && 'webgpu'),
        provider: data.tts?.provider ?? data.provider,
        wav, preview: data.preview }, [wav.buffer])
    }
  } catch (error) { postMessage({ error: error.message ?? String(error) }) }
}
