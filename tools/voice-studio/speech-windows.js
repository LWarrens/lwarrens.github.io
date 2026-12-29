const sentenceSegments = new Intl.Segmenter('en', { granularity: 'sentence' })

// Bound each synthesis request. Split an unusually long sentence at a word
// boundary and retain one preceding sentence as optional delivery context.
export function speechWindows(text, limit = 240) {
  const windows = []
  let current = ''
  let previous = ''
  let context = ''
  for (const { segment } of sentenceSegments.segment(text)) {
    const words = segment.trim().split(/\s+/u)
    const segmentLength = segment.trim().length
    if (current && current.length + segmentLength + 1 > limit) {
      windows.push({ text: current, context })
      context = previous.slice(-160)
      current = ''
    }
    let sentence = ''
    for (const word of words) {
      if (!word) continue
      const piece = current ? ' ' + word : word
      if (current && current.length + piece.length > limit) {
        windows.push({ text: current, context })
        context = (sentence || previous).slice(-160)
        current = ''
      }
      current += current ? ' ' + word : word
      sentence += sentence ? ' ' + word : word
    }
    previous = sentence
  }
  if (current) windows.push({ text: current, context })
  return windows
}

export function joinSpeech(parts, sampleRate) {
  const pause = Math.round(sampleRate * 0.08)
  const length = parts.reduce((n, part) => n + part.length, 0) + (parts.length - 1) * pause
  const samples = new Float32Array(length)
  let at = 0
  for (const part of parts) {
    samples.set(part, at)
    at += part.length + pause
  }
  return { samples, sampleRate }
}
