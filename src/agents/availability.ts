// 「新しく頼む」欄に出すエージェントを決める。Orca がこのマシンで起動できると検出したエージェントの一覧
// （orca agent installed）を聞き、その一覧にあるものだけを出す。Orca の設定でオフにしたものは一覧に入らず、
// 独自のコマンドを設定したものは入る。
import { orcaCli } from './orca-cli'
import type { AgentAdapter } from './types'

/** Orca が起動できると検出したエージェントの id の集合。null は「分からない」（絞らずに全部を出す） */
export type InstalledAgents = ReadonlySet<string> | null

/** 一覧を聞く関数。結果を覚えておき、覚えている間は聞き直さない */
export type InstalledAgentsLookup = () => Promise<InstalledAgents>

/** 締め切りのタイマー。ms 後に fn を呼ぶ。set が返した handle を clear に渡すと止める。テストでは差し替える */
export type DeadlineTimer = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void }

export type InstalledAgentsDeps = {
  /** orca コマンドを呼び、標準出力を返す */
  run(args: string[]): Promise<string>
  /** 今の時刻（ミリ秒） */
  now(): number
  /** 一覧の取得の締め切りに使うタイマー */
  timer: DeadlineTimer
}

/** 聞いた結果を覚えておく時間。'start.targets' はパネルを開くたびに呼ばれ、CLI の呼び出しは 1 回 0.3〜0.45 秒かかる */
export const INSTALLED_TTL_MS = 60 * 1000
/**
 * 一覧の取得の締め切り。orca コマンドの答えを待つ時間でもあり、PATH に orca がなければこの時間の残りで
 * アプリに入っているものを試す。時間切れやそのほかの失敗はやり直さず「分からない」にする。
 * 締め切りはコマンドの Promise とは別のタイマーで数えるので、子プロセスが止めても終わらなくても、
 * 一覧の取得は全体でこの時間を超えない
 */
export const INSTALLED_TIMEOUT_MS = 5000
/**
 * 時間切れのときに子プロセスへ送るシグナル。一覧の取得は締め切りを過ぎたら次の要求で取り直すので、
 * SIGTERM で終わらないコマンド（ORCA_CLI_COMMAND に指定したラッパーなど）が残ると、パネルを開き直すたびに増える。
 * SIGKILL で確実に終わらせる
 */
export const INSTALLED_KILL_SIGNAL = 'SIGKILL'
/** 一覧を聞くときに orca コマンドに渡す引数 */
export const INSTALLED_ARGS: readonly string[] = ['agent', 'installed', '--json']

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `orca agent installed --json` の出力から、エージェントの id の集合を読む。
 * JSON として読めない、ok が true でない、result がない、agents が配列でない、id が文字列でない要素がある、
 * のどれかなら null（分からない）
 */
export function parseInstalledAgents(json: string): Set<string> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(json)
  } catch {
    return null
  }
  if (!isObject(parsed) || parsed.ok !== true || !isObject(parsed.result)) return null
  const agents = parsed.result.agents
  if (!Array.isArray(agents)) return null
  const ids = new Set<string>()
  for (const agent of agents) {
    if (!isObject(agent) || typeof agent.id !== 'string') return null
    ids.add(agent.id)
  }
  return ids
}

function systemDeps(): InstalledAgentsDeps {
  return {
    run: (args) => orcaCli([...args], { timeoutMs: INSTALLED_TIMEOUT_MS, retry: 'not-found', killSignal: INSTALLED_KILL_SIGNAL }),
    now: () => Date.now(),
    timer: {
      set: (fn, ms) => setTimeout(fn, ms),
      clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
    }
  }
}

/**
 * Orca に起動できるエージェントの一覧を聞く関数を作る。読めた結果は INSTALLED_TTL_MS の間覚えておく。
 * 「分からない」（コマンドの失敗、INSTALLED_TIMEOUT_MS の締め切り、読めない結果）は覚えない。
 * 聞いている最中に重ねて呼ばれたら、同じ結果を待つ。
 * 締め切りは、コマンドの Promise が決着しなくても来る。締め切りで「分からない」を返したあとは聞いている最中の
 * 扱いを解き、次の要求でまた聞く。締め切りのあとに遅れて届いたコマンドの結果は覚えない
 */
export function createInstalledAgents(deps: InstalledAgentsDeps = systemDeps()): InstalledAgentsLookup {
  let cached: { ids: ReadonlySet<string>; at: number } | null = null
  let pending: Promise<InstalledAgents> | null = null

  const probe = async (): Promise<InstalledAgents> => {
    try {
      return parseInstalledAgents(await deps.run([...INSTALLED_ARGS]))
    } catch {
      return null
    }
  }

  /** コマンドの結果か締め切りの、先に来たほうで決着する。あとから来たほうは何もしない */
  const probeWithDeadline = (): Promise<InstalledAgents> =>
    new Promise((resolve) => {
      let settled = false
      let deadline: unknown = null
      const settle = (ids: InstalledAgents) => {
        if (settled) return
        settled = true
        deps.timer.clear(deadline)
        pending = null
        if (ids) cached = { ids, at: deps.now() }
        resolve(ids)
      }
      deadline = deps.timer.set(() => settle(null), INSTALLED_TIMEOUT_MS)
      void probe().then(settle)
    })

  return () => {
    if (cached && deps.now() - cached.at < INSTALLED_TTL_MS) return Promise.resolve(cached.ids)
    if (pending) return pending
    pending = probeWithDeadline()
    return pending
  }
}

/**
 * 「新しく頼む」欄で選べるエージェント。登録のうち、id が Orca の一覧にあるものだけを登録の順で返す。
 * 分からないとき（null）と、登録のどれも一覧にないときは、何も頼めなくならないよう登録の全部を返す
 */
export function selectableAgents(agents: readonly AgentAdapter[], installed: InstalledAgents): AgentAdapter[] {
  if (!installed) return [...agents]
  const shown = agents.filter((a) => installed.has(a.id))
  return shown.length > 0 ? shown : [...agents]
}
