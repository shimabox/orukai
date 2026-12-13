// 会話記録の末尾だけを読む。どのエージェントのアダプタからも使う。
import { open, stat } from 'node:fs/promises'

/** 記録の末尾から読む量。返答 1 つ分には十分で、大きな記録でも重くならない */
export const TAIL_BYTES = 512 * 1024

const cache = new Map<string, { mtimeMs: number; value: unknown }>()

/**
 * ファイルの末尾を読んで parse に渡す。ファイルが変わっていなければ、前の結果を返す。
 * 読めなければ null
 */
export async function readTail<T>(file: string, parse: (text: string) => T): Promise<T | null> {
  try {
    const { size, mtimeMs } = await stat(file)
    const cached = cache.get(file)
    if (cached && cached.mtimeMs === mtimeMs) return cached.value as T
    const length = Math.min(size, TAIL_BYTES)
    const handle = await open(file, 'r')
    try {
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, size - length)
      const value = parse(buffer.toString('utf8'))
      cache.set(file, { mtimeMs, value })
      return value
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}
