import { appendFileSync, closeSync, openSync, readSync, statSync, writeFileSync } from 'node:fs'

export function appendJsonlBounded(path, record, { maxBytes = 0 } = {}) {
  const line = Buffer.from(JSON.stringify(record) + '\n')
  appendFileSync(path, line)
  if (!(maxBytes > 0)) return
  const size = statSync(path).size
  if (size <= maxBytes) return

  // Keep complete UTF-8 records, including an oversized newest record.
  const length = Math.max(line.length, Math.floor(maxBytes * 0.75))
  if (length >= size) return
  const tail = Buffer.alloc(length + 1)
  const fd = openSync(path, 'r')
  try {
    if (readSync(fd, tail, 0, tail.length, size - tail.length) !== tail.length) return
  } finally {
    closeSync(fd)
  }
  if (statSync(path).size === size) writeFileSync(path, tail.subarray(tail.indexOf(10) + 1))
}
