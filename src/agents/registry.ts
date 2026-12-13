// 対応するエージェントの一覧。足すときは、アダプタを書いてここに並べる。
// 並べた順が、「新しく頼む」欄で選ぶときの順になる（先頭が既定）。
import { claude } from './claude'
import { codex } from './codex'
import type { AgentAdapter } from './types'

export const AGENTS: readonly AgentAdapter[] = [claude, codex]

/** Orca が呼ぶ名前からアダプタを引く。対応していないエージェントは null */
export function findAgent(id: string | null | undefined, agents: readonly AgentAdapter[] = AGENTS): AgentAdapter | null {
  return agents.find((a) => a.id === id) ?? null
}
