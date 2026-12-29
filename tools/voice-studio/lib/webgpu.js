// HuBERT feature extractor layers 1..6. Each 16x16 tile computes 16 frames
// by 16 channels with stride 2. The first (normalized) layer runs in Candle.
const shader = `
@group(0) @binding(0) var<storage,read> x: array<f32>;
@group(0) @binding(1) var<storage,read> w: array<f32>;
@group(0) @binding(2) var<storage,read_write> y: array<f32>;
var<workgroup> a: array<f32,256>;
var<workgroup> b: array<f32,256>;

// Abramowitz & Stegun 7.1.26 for erf(x / sqrt(2)).
fn gelu(v:f32) -> f32 {
  let z = abs(v) * 0.70710678118;
  let t = 1.0 / (1.0 + 0.3275911*z);
  let p = (((((1.061405429*t - 1.453152027)*t) + 1.421413741)*t
             - 0.284496736)*t + 0.254829592)*t;
  return 0.5*v*(1.0 + sign(v)*(1.0 - p*exp(-z*z)));
}

@compute @workgroup_size(16,16)
fn main(@builtin(global_invocation_id) id:vec3u, @builtin(local_invocation_id) lane:vec3u) {
  let i = lane.y*16u + lane.x;
  let rows = arrayLength(&y)/512u;
  let width = arrayLength(&w)/512u;
  var sum = 0.0;
  for (var k = 0u; k < width; k += 16u) {
    a[i] = x[min(id.y,rows-1u)*1024u + k + lane.x];
    b[i] = w[(k + lane.y)*512u + id.x];
    workgroupBarrier();
    for (var j = 0u; j < 16u; j++) {
      sum += a[lane.y*16u+j] * b[j*16u+lane.x];
    }
    workgroupBarrier();
  }
  if (id.y < rows) { y[id.y*512u + id.x] = gelu(sum); }
}`

export async function requestGpu() {
  let device
  try {
    const adapter = await globalThis.navigator?.gpu?.requestAdapter()
    if (!adapter) return
    device = await adapter.requestDevice()
    const module = device.createShaderModule({ code: shader })
    const pipeline = await device.createComputePipelineAsync({
      layout: 'auto', compute: { module, entryPoint: 'main' }
    })
    return new GpuConvolutions(device, pipeline)
  } catch {
    device?.destroy()
  }
}

class GpuConvolutions {
  constructor(device, pipeline) {
    this.device = device
    this.pipeline = pipeline
    this.kernels = []
    device.lost.then(() => { this.lost = true })
  }

  upload(data) {
    const buffer = this.device.createBuffer({ size: data.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
    this.device.queue.writeBuffer(buffer, 0, data)
    return buffer
  }

  async init(engine) {
    const device = this.device
    device.pushErrorScope('out-of-memory')
    device.pushErrorScope('validation')
    for (let i = 1; i <= 6; i++) this.kernels.push(this.upload(engine.kernel(i)))
    const errors = await Promise.all([device.popErrorScope(), device.popErrorScope()])
    if (errors.some(Boolean) || this.lost) throw Error('WebGPU weight upload failed')
  }

  async forward(input) {
    if (this.lost) throw Error('WebGPU device lost')
    const { device, pipeline } = this
    const buffers = []
    device.pushErrorScope('validation')
    device.pushErrorScope('out-of-memory')
    try {
      let x = this.upload(input)
      buffers.push(x)
      let frames = input.length / 512
      const command = device.createCommandEncoder()
      for (const kernel of this.kernels) {
        frames = Math.floor((frames - kernel.size / (4 * 512 * 512)) / 2) + 1
        const y = device.createBuffer({ size: frames * 512 * 4,
          usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
        buffers.push(y)
        const pass = command.beginComputePass()
        pass.setPipeline(pipeline)
        pass.setBindGroup(0, device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [x, kernel, y].map((buffer, binding) => ({ binding, resource: { buffer } }))
        }))
        pass.dispatchWorkgroups(32, Math.ceil(frames / 16))
        pass.end()
        x = y
      }
      const readback = device.createBuffer({ size: x.size,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      buffers.push(readback)
      command.copyBufferToBuffer(x, 0, readback, 0, x.size)
      device.queue.submit([command.finish()])
      await readback.mapAsync(GPUMapMode.READ)
      return new Float32Array(readback.getMappedRange().slice(0))
    } finally {
      for (const b of buffers) b.destroy()
      const errors = await Promise.all([device.popErrorScope(), device.popErrorScope()])
      if (errors.some(Boolean) || this.lost) throw Error('WebGPU inference failed')
    }
  }

  close() { this.device.destroy() }
}
