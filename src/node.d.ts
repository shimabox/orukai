// ワーカー（src/agents/ と src/open-panel.ts）とテストが使う Node の API だけの型。@types/node を入れずに型を確かめるため。
declare module 'node:fs' {
  export function existsSync(path: string): boolean
}
declare module 'node:fs/promises' {
  export function readdir(path: string): Promise<string[]>
  export function stat(path: string): Promise<{ size: number; mtimeMs: number }>
  export function open(
    path: string,
    flags: string
  ): Promise<{
    read(buffer: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }>
    close(): Promise<void>
  }>
  // src/logic.test.ts が一時フォルダに会話記録を置くのに使う
  export function mkdtemp(prefix: string): Promise<string>
  export function mkdir(path: string, options: { recursive: true }): Promise<unknown>
  export function writeFile(path: string, data: string): Promise<void>
  export function rm(path: string, options: { recursive: true; force: true }): Promise<void>
  // src/logic.test.ts がフォルダの列挙を数えるために差し替える
  const fsPromises: { readdir: typeof readdir }
  export default fsPromises
}
declare module 'node:module' {
  export function syncBuiltinESMExports(): void
}
declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}
declare module 'node:path' {
  export function join(...parts: string[]): string
}
declare const process: { env: Record<string, string | undefined> }
declare const Buffer: { alloc(size: number): Uint8Array & { toString(encoding: 'utf8'): string } }
// src/logic.test.ts が使う、Node のテストの API
declare module 'node:test' {
  export function test(name: string, fn: () => void | Promise<void>): void
}
declare module 'node:assert/strict' {
  const assert: {
    equal(actual: unknown, expected: unknown, message?: string): void
    deepEqual(actual: unknown, expected: unknown, message?: string): void
    ok(value: unknown, message?: string): void
    rejects(promise: Promise<unknown>, expected?: Record<string, unknown>, message?: string): Promise<void>
  }
  export default assert
}
declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: string[],
    options: { timeout?: number; killSignal?: string },
    callback: (error: Error | null, stdout: string | Uint8Array) => void
  ): void
}
