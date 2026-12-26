// ワーカーから、セッション名を変える。1 ペインのタブではタブ名を、分割したタブではそのセッション（ペイン）の題名だけを変える。
// プラグインの API には名前を変える機能がないので、orca コマンド（terminal rename と terminal set-pane-title）を呼ぶ。
import { orcaCli } from './agents/orca-cli'

/** 名前を変えるのに使う時間。呼び出し（最大 3 つ）の全体で分け合い、過ぎたら子プロセスに SIGTERM を送る */
export const RENAME_TIMEOUT_MS = 5000

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `orca terminal list --json` の出力から、ターミナルのあるタブが分割されているかを読む。
 * 同じ tabId のターミナルが 2 つ以上あれば分割している。出力が読めない、ターミナルが見つからない、のどちらかなら null
 */
export function isSplitTab(output: string, terminalId: string): boolean | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(output)
  } catch {
    return null
  }
  if (!isObject(parsed) || !isObject(parsed.result) || !Array.isArray(parsed.result.terminals)) return null
  const terminals = parsed.result.terminals.filter(isObject)
  const tabId = terminals.find((t) => t.handle === terminalId)?.tabId
  if (typeof tabId !== 'string') return null
  return terminals.filter((t) => t.tabId === tabId).length > 1
}

/**
 * セッション名を変える。title が空なら、付けた名前を消す。
 * 分割したタブで terminal rename を使うと、選んだセッションでなくアクティブなペインの行が変わるので、ペインの題名だけを変える。
 * どれかが失敗したら続きは呼ばずに失敗にする。途中まで変わっていても元に戻さない（一覧の取り直しで今の名前が出る）。
 * 名前は `--title=<値>` の 1 引数で渡す。別の引数にすると、`--json` のような名前がオプションとして読まれて失敗する。
 * やり直すのは orca が見つからないときだけ。閉じたターミナルなどの失敗は、やり直しても同じなので二度呼ばない。
 * now は今の時刻（ミリ秒）。テストで差し替える
 */
export async function renameTerminal(terminalId: string, title: string, now: () => number = Date.now): Promise<void> {
  const deadline = now() + RENAME_TIMEOUT_MS
  const run = async (args: string[]): Promise<string> => {
    const timeoutMs = deadline - now()
    if (timeoutMs <= 0) throw new Error('rename timed out')
    return orcaCli(['terminal', ...args, '--json'], { timeoutMs, retry: 'not-found' })
  }
  const setPaneTitle = (value: string) => run(['set-pane-title', '--terminal', terminalId, `--title=${value}`])

  const split = isSplitTab(await run(['list']), terminalId)
  if (split === null) throw new Error('terminal not found')
  if (split) {
    await setPaneTitle(title)
    return
  }
  await run(['rename', '--terminal', terminalId, `--title=${title}`])
  // ペインの題名はタブ名より優先され、分割をやめても残る。残っていると一覧に新しい名前が出ないので消す
  await setPaneTitle('')
}
