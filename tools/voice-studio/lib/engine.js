import { requestGpu } from './webgpu.js'

const devices = ['auto', 'cpu', 'cuda', 'cuda:0', 'metal', 'webgpu', 'wasm', 'web']

export function deviceName(device = 'auto') {
  if (!devices.includes(device)) throw TypeError('Invalid device. Expected ' + devices.join(', '))
  return device === 'cuda' ? 'cuda:0' : device === 'web' ? 'wasm' : device
}

function bytes(value, label) {
  if (!(value instanceof Uint8Array) || !value.length) throw TypeError(label + ' requires nonempty bytes')
  return value
}

function options({ pitch = 0, indexRate = 0.75 } = {}) {
  if (!Number.isInteger(pitch) || Math.abs(pitch) > 48) throw RangeError('pitch must be an integer from -48 to 48')
  if (!Number.isFinite(indexRate) || indexRate < 0 || indexRate > 1) throw RangeError('indexRate must be 0..1')
  return [pitch, indexRate]
}

export function wav({ samples, sampleRate }) {
  const out = new Uint8Array(44 + samples.length * 2)
  const view = new DataView(out.buffer)
  const u32 = (offset, n) => view.setUint32(offset, n, true)
  const u16 = (offset, n) => view.setUint16(offset, n, true)
  const tag = (offset, s) => out.set(new TextEncoder().encode(s), offset)
  tag(0, 'RIFF')
  u32(4, out.length - 8)
  tag(8, 'WAVEfmt ')
  u32(16, 16)
  u16(20, 1)
  u16(22, 1)
  u32(24, sampleRate)
  u32(28, sampleRate * 2)
  u16(32, 2)
  u16(34, 16)
  tag(36, 'data')
  u32(40, out.length - 44)
  samples.forEach((x, i) => view.setInt16(44 + i * 2, Math.round(32767 * Math.max(-1, Math.min(1, x))), true))
  return out
}

export function createApi({ read = bytes, native, wasm, portable, output = x => x, forceCpu = () => false, base = () => undefined }) {
  class RvcEngine {
    #engine
    #module
    #gpu
    #active = 0
    #closed = false

    constructor(config) {
      const requested = deviceName(config.device)
      const device = forceCpu() && requested !== 'wasm' ? 'cpu' : requested
      const model = name => config[name] ?? config[name + 'Bytes'] ?? config[name + 'Path'] ?? base(name)
      const index = model('index')
      const inputs = [read(model('pth'), 'pth'), read(model('hubert'), 'hubert'),
        read(model('rmvpe'), 'rmvpe'), index == null ? undefined : read(index, 'index')]
      this.ready = this.#init(device, inputs)
    }

    static async create(config) {
      const engine = new this(config)
      await engine.ready
      return engine
    }

    async #init(device, inputs) {
      const tryNative = name => {
        const mod = native?.(name)
        if (!mod) return false
        this.#engine = new mod.RvcEngine(...inputs)
        return true
      }
      if ((device === 'auto' || device === 'cuda:0') && tryNative('cuda')) return
      if ((device === 'auto' || device === 'metal') && tryNative('metal')) return
      const gpu = (device === 'auto' && globalThis.navigator?.gpu) || device === 'webgpu'
        ? await requestGpu() : undefined
      if (!gpu && device !== 'wasm' && device !== 'webgpu' && tryNative('cpu')) return
      if (!gpu && portable) {
        this.#engine = await portable(inputs)
        return
      }
      try {
        this.#module = await wasm()
        this.#engine = new this.#module.WasmRvcEngine(...inputs)
      } catch (error) {
        gpu?.close()
        throw error
      }
      if (gpu) {
        try {
          await gpu.init(this.#engine)
          this.#gpu = gpu
        } catch { gpu.close() }
      }
    }

    get device() {
      if (!this.#engine) throw Error('Await engine.ready before reading the device')
      return this.#engine.device ?? (this.#gpu && !this.#gpu.lost ? 'webgpu' : 'wasm')
    }

    get isCudaAvailable() { return this.device === 'cuda:0' }

    async reloadVoice(pth, index) {
      await this.ready
      if (this.#closed || this.#active) throw Error('Engine is closed or busy')
      await this.#engine.reloadVoice(read(pth, 'pth'), index == null ? undefined : read(index, 'index'))
    }

    async #convert(samples, rate, args, onProgress) {
      await this.ready
      if (this.#closed) throw Error('Engine is closed')
      this.#active++
      // Progress is advisory: forward only increases, and a throwing listener never breaks a conversion.
      let last = 0
      const report = fraction => {
        if (!onProgress || !(fraction > last)) return
        last = Math.min(fraction, 1)
        try { onProgress(last) } catch {}
      }
      try {
        if (this.#gpu) {
          const { PreparedAudio } = this.#module
          const input = rate ? new PreparedAudio(samples, rate) : PreparedAudio.fromWav(samples)
          // The WebGPU convolution pass is the first slice of the work; Rust reports the rest.
          const gpuShare = 0.1
          try {
            const total = this.#engine.segmentCount(input)
            for (let done = 0;;) {
              const x = this.#engine.nextInput(input)
              if (!x) break
              input.push(await this.#gpu.forward(x))
              report(gpuShare * ++done / total)
            }
          } catch {
            input.free()
            this.#gpu?.close()
            this.#gpu = undefined
          }
          if (this.#gpu) {
            const rest = fraction => report(gpuShare + (1 - gpuShare) * fraction)
            const pcm = { samples: this.#engine.finish(input, ...args, rest), sampleRate: this.#engine.sampleRate }
            report(1)
            return rate ? pcm : output(wav(pcm))
          }
        }
        // Only the WebAssembly engine reports mid-run; native engines report start and finish.
        const extra = this.#module ? [report] : []
        if (!rate) {
          const result = output(await this.#engine.convertWav(samples, ...args, ...extra))
          report(1)
          return result
        }
        const result = await this.#engine.convertPcm(samples, rate, ...args, ...extra)
        report(1)
        return this.#module ? { samples: result, sampleRate: this.#engine.sampleRate } : result
      } finally { this.#active-- }
    }

    async convertPcm(samples, rate, opts) {
      if (!(samples instanceof Float32Array)) throw TypeError('Expected Float32Array PCM')
      if (!Number.isInteger(rate) || rate < 1000 || rate > 384000) throw RangeError('Invalid sample rate')
      return this.#convert(samples, rate, options(opts), opts?.onProgress)
    }

    async convertWav(data, opts) {
      return this.#convert(bytes(data, 'WAV'), 0, options(opts), opts?.onProgress)
    }

    async speak(text, { tts, convert }) {
      await this.ready
      const audio = await tts(text)
      if (audio instanceof Uint8Array) return this.convertWav(audio, convert)
      return output(wav(await this.convertPcm(audio.samples, audio.sampleRate, convert)))
    }

    async close() {
      await this.ready
      if (this.#active) throw Error('Engine is busy')
      if (this.#closed) return
      this.#closed = true
      this.#gpu?.close()
      await this.#engine.free?.()
      this.#engine = undefined
    }
  }

  async function once(config, convert) {
    const engine = await RvcEngine.create(config)
    try { return await convert(engine) } finally { await engine.close() }
  }
  return {
    RvcEngine,
    convertPcmSamples: (samples, rate, config, opts) => once(config, e => e.convertPcm(samples, rate, opts)),
    convertWavBuffer: (data, config, opts) => once(config, e => e.convertWav(data, opts))
  }
}
