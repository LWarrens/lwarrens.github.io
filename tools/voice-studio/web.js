import init, * as bindings from './pkg-web/rvc_wasm.js'
import { createApi } from './lib/engine.js'
export { default, initSync, WasmRvcEngine } from './pkg-web/rvc_wasm.js'

let initializing
export const { RvcEngine, convertPcmSamples, convertWavBuffer } = createApi({
  async wasm() {
    initializing ??= init().catch(error => { initializing = undefined; throw error })
    await initializing
    return bindings
  }
})
