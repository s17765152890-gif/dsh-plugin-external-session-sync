/**
 * Codex compresses rollouts in place once they are old or archived, and the
 * archive directory contains nothing but `*.jsonl.zst`. Reading those as text
 * yields binary noise, so every reader that may touch a rollout has to look at
 * the extension before it decides what the bytes mean.
 *
 * `node:zlib` gained `zstdDecompressSync` in Node 22.15, and DSH requires
 * Node >= 22.13, so it is present on every host we support in practice. When a
 * host lacks it the caller gets a clear error instead of a silent empty
 * session.
 */

import * as zlib from 'node:zlib'

const ZSTD_MAGIC = 0x28b52ffd

/** True when the file name says the payload is zstd-compressed. */
export function isCompressed(filePath) {
  return /\.zst$/i.test(String(filePath ?? ''))
}

/** Whether a buffer actually starts with the zstd frame magic. */
export function looksCompressed(bytes) {
  if (!bytes || bytes.length < 4) return false
  // The frame magic is written big-endian on disk (28 b5 2f fd); reading it as
  // little-endian gives fd 2f b5 28 and would reject every real frame.
  return bytes.readUInt32BE(0) === ZSTD_MAGIC
}

/**
 * Decompress a zstd buffer, or return it unchanged when it is not compressed.
 * `maxBytes` guards against a pathological frame: a scan must never be the
 * reason a plugin allocates a gigabyte.
 */
export function decompressIfNeeded(bytes, { maxBytes = 64 * 1024 * 1024, label = '' } = {}) {
  const input = Buffer.from(bytes ?? [])
  if (!looksCompressed(input)) return input
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error(
      `cannot decompress ${label || 'a compressed session'}: this Node build has no zstd support ` +
      '(need Node >= 22.15). Uncompress the file, or run DSH on a newer Node.',
    )
  }
  return Buffer.from(zlib.zstdDecompressSync(input, { maxOutputLength: maxBytes }))
}

/**
 * Read a whole session file as text, decompressing when needed.
 * Returns `{ text, size }` where `size` is the length of the TEXT, so callers
 * compare offsets against a consistent unit.
 */
export async function readSessionText(transport, file, options = {}) {
  const bytes = await transport.read(file, 0)
  const buffer = decompressIfNeeded(bytes, { ...options, label: file })
  return { text: buffer.toString('utf8'), size: buffer.length }
}
