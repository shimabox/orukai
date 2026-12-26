// Codex のアダプタ。会話記録（~/.codex/sessions/<年>/<月>/<日>/rollout-<開始時刻>-<セッションの id>.jsonl）から、
// 最後の返答と、最後のターンが終わったかを読む。
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readTail } from './tail'
import type { AgentAdapter, TranscriptState } from './types'

/** 会話記録の根のフォルダ。CODEX_HOME があればその下、なければホームの .codex の下 */
export function codexSessionsRoot(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  return join(env.CODEX_HOME || join(home, '.codex'), 'sessions')
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/**
 * rollout-<開始時刻>-<UUID>.jsonl。開始時刻は 2026-12-13T15-11-16 の形。
 * 開始時刻の形でない名前（rollout-backup-<UUID>.jsonl など）と、圧縮した .jsonl.zst は読まないので当てない
 */
const ROLLOUT = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i

/** 見つからなかった id を探し直さない時間。一覧は 30 秒ごとと状態が変わるたびに取り直すので、毎回は探さない */
export const NOT_FOUND_TTL_MS = 5 * 60 * 1000

const fileCache = new Map<string, string>()
const notFoundAt = new Map<string, number>()

async function listDesc(dir: string, pattern: RegExp): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((name) => pattern.test(name)).sort().reverse()
  } catch {
    return []
  }
}

/**
 * セッションの id から、会話記録のファイルを探す。年、月、日のフォルダを新しい順にたどり、
 * ファイル名の末尾の UUID が id と完全に一致するものを選ぶ。見つからなければ null
 */
export async function findRollout(sessionId: string, sessionsRoot: string, now: number = Date.now()): Promise<string | null> {
  if (!UUID.test(sessionId)) return null
  const id = sessionId.toLowerCase()
  const key = `${sessionsRoot}\n${id}`
  const cached = fileCache.get(key)
  if (cached) {
    if (existsSync(cached)) return cached
    fileCache.delete(key)
  }
  const missedAt = notFoundAt.get(key)
  if (missedAt !== undefined && now - missedAt < NOT_FOUND_TTL_MS) return null
  for (const year of await listDesc(sessionsRoot, /^\d{4}$/)) {
    for (const month of await listDesc(join(sessionsRoot, year), /^\d{2}$/)) {
      for (const day of await listDesc(join(sessionsRoot, year, month), /^\d{2}$/)) {
        const dir = join(sessionsRoot, year, month, day)
        let names: string[] = []
        try {
          names = await readdir(dir)
        } catch {
          continue
        }
        const name = names.find((n) => ROLLOUT.exec(n)?.[1].toLowerCase() === id)
        if (name) {
          const file = join(dir, name)
          fileCache.set(key, file)
          notFoundAt.delete(key)
          return file
        }
      }
    }
  }
  notFoundAt.set(key, now)
  return null
}

type Payload = Record<string, unknown>

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** assistant の発言の output_text をつないだ文 */
function outputText(payload: Payload): string {
  const content = payload.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type: 'output_text'; text: string } => isObject(b) && b.type === 'output_text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

/**
 * jsonl の文字列から、最後の返答と、最後のターンが終わっているかを読む。
 * Codex はターンの始まりに task_started、終わりに task_complete を書く。
 * 返答は最後のターン（最後の task_started か利用者の発言より後ろ）の中だけから取り、前のターンにはさかのぼらない。
 * 利用者がもう答えた質問を、返事が要るものとして拾わないため
 */
export function readCodexState(jsonl: string): TranscriptState {
  return scanCodex(jsonl).state
}

/**
 * readCodexState の中身。判定に使う行（task_started、task_complete、利用者か assistant の発言）が
 * 1 つでもあったかも返す
 */
function scanCodex(jsonl: string): { state: TranscriptState; recognized: boolean } {
  const lines = jsonl.split('\n')
  let recognized = false
  let turnEnded: boolean | null = null
  let turnEndedAt: number | null = null
  let finalMessage: string | null = null
  let assistantText: string | null = null
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i].trim()
    if (!text) continue
    let entry: unknown
    try {
      entry = JSON.parse(text)
    } catch {
      continue // 末尾から読んだので、先頭の行は途中で切れている
    }
    if (!isObject(entry) || !isObject(entry.payload)) continue
    const payload = entry.payload
    if (entry.type === 'event_msg' && payload.type === 'task_complete') {
      recognized = true
      if (turnEnded === null) {
        turnEnded = true
        const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN
        turnEndedAt = Number.isNaN(at) ? null : at
      }
      const message = typeof payload.last_agent_message === 'string' ? payload.last_agent_message.trim() : ''
      if (message) {
        finalMessage = message
        break // 最後のターンの返答が決まった
      }
    } else if (
      (entry.type === 'event_msg' && payload.type === 'task_started') ||
      (entry.type === 'response_item' && payload.type === 'message' && payload.role === 'user')
    ) {
      recognized = true
      if (turnEnded === null) turnEnded = false
      break // ここより前は前のターン
    } else if (entry.type === 'response_item' && payload.type === 'message' && payload.role === 'assistant') {
      recognized = true
      if (assistantText === null) {
        const reply = outputText(payload)
        if (reply) assistantText = reply
      }
    }
  }
  return { state: { lastReply: finalMessage ?? assistantText, turnEnded: turnEnded ?? false, turnEndedAt }, recognized }
}

/** 読んだ範囲に判定に使う行が 1 つもなければ、記録の形が違うとみなして null */
function readCodexTranscript(jsonl: string): TranscriptState | null {
  const { state, recognized } = scanCodex(jsonl)
  return recognized ? state : null
}

export const codex: AgentAdapter = {
  id: 'codex',
  label: 'Codex',
  // Codex は作業場所ではなく日付ごとにフォルダを分けるので、workspacePath は使わない
  async readTranscript(sessionId) {
    const file = await findRollout(sessionId, codexSessionsRoot())
    return file ? readTail(file, readCodexTranscript) : null
  }
}
