// Claude Code のアダプタ。会話記録（~/.claude/projects/<作業場所>/<sessionId>.jsonl）から、最後の返答を読む。
import { existsSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readTail } from './tail'
import type { AgentAdapter, TranscriptState } from './types'

function projectsRoot(): string {
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  return join(configDir, 'projects')
}

/** Claude Code は作業場所のパスの英数字以外を「-」にしてフォルダ名にする */
export function encodeProjectDir(path: string): string {
  return path.replace(/[^A-Za-z0-9]/g, '-')
}

const fileCache = new Map<string, string>()

async function findTranscript(sessionId: string, workspacePath: string): Promise<string | null> {
  const cached = fileCache.get(sessionId)
  if (cached && existsSync(cached)) return cached
  const root = projectsRoot()
  const name = `${sessionId}.jsonl`
  // ふつうはワークスペースの直下で起動しているので、まずそこを見る
  const direct = join(root, encodeProjectDir(workspacePath), name)
  if (existsSync(direct)) {
    fileCache.set(sessionId, direct)
    return direct
  }
  // サブフォルダで起動したセッションは、フォルダを順に探す
  let dirs: string[] = []
  try {
    dirs = await readdir(root)
  } catch {
    return null
  }
  for (const dir of dirs) {
    const candidate = join(root, dir, name)
    if (existsSync(candidate)) {
      fileCache.set(sessionId, candidate)
      return candidate
    }
  }
  return null
}

type Entry = { type?: string; subtype?: string; isSidechain?: boolean; timestamp?: string; message?: { content?: unknown } }

function textOf(entry: Entry): string {
  const content = entry.message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is { type: 'text'; text: string } => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

/**
 * jsonl の文字列から、最後の返答と、最後のターンが終わっているかを読む。
 * Claude Code は返答を出し終えると、system の turn_duration を書く。そのあとに利用者の発言
 * （裏で動かしたコマンドの知らせも含む）が来ていれば、まだ終わっていない
 */
export function readState(jsonl: string): TranscriptState {
  const lines = jsonl.split('\n')
  let lastReply: string | null = null
  let turnEnded: boolean | null = null
  let turnEndedAt: number | null = null
  for (let i = lines.length - 1; i >= 0 && (lastReply === null || turnEnded === null); i--) {
    const line = lines[i].trim()
    if (!line) continue
    let entry: Entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue // 末尾から読んだので、先頭の行は途中で切れている
    }
    if (entry.isSidechain) continue
    if (turnEnded === null) {
      if (entry.type === 'system' && entry.subtype === 'turn_duration') {
        turnEnded = true
        const at = entry.timestamp ? Date.parse(entry.timestamp) : NaN
        turnEndedAt = Number.isNaN(at) ? null : at
      } else if (entry.type === 'user' || entry.type === 'assistant') turnEnded = false
    }
    if (lastReply === null && entry.type === 'assistant') {
      const text = textOf(entry)
      if (text) lastReply = text
    }
  }
  return { lastReply, turnEnded: turnEnded ?? false, turnEndedAt }
}

export const claude: AgentAdapter = {
  id: 'claude',
  label: 'Claude',
  async readTranscript(sessionId, workspacePath) {
    const file = await findTranscript(sessionId, workspacePath)
    return file ? readTail(file, readState) : null
  }
}
