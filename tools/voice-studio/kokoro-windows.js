const contextTokens = 32
const targetTokens = 192

export function planWindows(tokens, sentenceStops, space) {
  const windows = []
  for (let start = 0; start < tokens.length;) {
    let end = tokens.length
    if (end - start > targetTokens + contextTokens) {
      const target = start + targetTokens
      const min = target - contextTokens
      const max = target + contextTokens
      end = target
      for (const accept of [id => sentenceStops.has(id), id => id === space]) {
        let best
        for (let i = min; i < max; i++) {
          if (accept(tokens[i]) && (best === undefined || Math.abs(i + 1 - target) < Math.abs(best - target))) {
            best = i + 1
          }
        }
        if (best !== undefined) { end = best; break }
      }
    }
    const from = Math.max(0, start - contextTokens)
    const to = Math.min(tokens.length, end + contextTokens)
    windows.push({ from, start, end, to })
    start = end
  }
  return windows
}

export function retainedAudio(samples, durations, window) {
  const { from, start, end, to } = window
  const count = to - from + 2
  if (durations.length !== count || durations.some(n => !Number.isFinite(n) || n <= 0)) {
    throw Error('Kokoro returned invalid phoneme durations.')
  }
  let total = 0
  const edges = [total]
  for (const frames of durations) {
    total += frames
    edges.push(total)
  }
  const begin = from === start ? 0 : edges[1 + start - from]
  const finish = end === to ? total : edges[1 + end - from]
  const part = samples.slice(Math.round(samples.length * begin / total), Math.round(samples.length * finish / total))
  // Taper the splice over 3 ms to suppress clicks without removing any time.
  const fade = Math.min(72, Math.floor(part.length / 2))
  for (let i = 0; i < fade; i++) {
    if (from !== start) part[i] *= i / fade
    if (end !== to) part[part.length - 1 - i] *= i / fade
  }
  return part
}
