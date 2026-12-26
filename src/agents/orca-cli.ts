// ワーカーから orca コマンドを呼ぶ。プラグインの API にない操作（パネルを開く、起動できるエージェントを聞く、セッション名を変える）に使う。
import { execFile } from 'node:child_process'

/** PATH に orca がないときに試す場所（macOS のアプリに入っているもの） */
export const FALLBACK_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca'
/** 答えを待つ時間の既定 */
const DEFAULT_TIMEOUT_MS = 10000

export type OrcaCliOptions = {
  /** 答えを待つ時間。'not-found' のやり直しは、この時間の残りで行う */
  timeoutMs?: number
  /**
   * 最初のコマンドが失敗したときに、アプリに入っている orca でやり直す条件。
   * 'any-failure'（既定）はどんな失敗でもやり直し、やり直しにも timeoutMs をまるごと使う。
   * 'not-found' は実行ファイルが見つからない（ENOENT）ときだけ、timeoutMs の残りでやり直す。
   * 時間切れやそのほかの失敗はやり直さない。全体で timeoutMs を超えない
   */
  retry?: 'any-failure' | 'not-found'
  /**
   * 時間切れのときに子プロセスへ送るシグナル。省くと SIGTERM（execFile の既定）。
   * SIGTERM を受けても終わらないコマンド（ORCA_CLI_COMMAND に指定したラッパーなど）が残らないようにするには SIGKILL
   */
  killSignal?: KillSignal
}

/** 時間切れのときに子プロセスへ送るシグナル */
export type KillSignal = 'SIGTERM' | 'SIGKILL'

/**
 * コマンドを実行して標準出力を返す。失敗（見つからない、終了コードが 0 でない、時間切れ）は reject する。
 * killSignal は時間切れのときに子プロセスへ送るシグナル。undefined なら既定（SIGTERM）
 */
export type CommandRunner = (cli: string, args: string[], timeoutMs: number, killSignal?: KillSignal) => Promise<string>

export type OrcaCliDeps = {
  run: CommandRunner
  /** 今の時刻（ミリ秒） */
  now(): number
  /** ORCA_CLI_COMMAND を読む環境変数 */
  env: Record<string, string | undefined>
}

const execFileRunner: CommandRunner = (cli, args, timeoutMs, killSignal) =>
  new Promise((resolve, reject) => {
    execFile(cli, args, { timeout: timeoutMs, killSignal }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))))
  })

function systemDeps(): OrcaCliDeps {
  return { run: execFileRunner, now: () => Date.now(), env: process.env }
}

/** 実行ファイルが見つからなかった失敗か。execFile は code に 'ENOENT' を入れる */
function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * orca コマンドを呼ぶ関数を作る。ORCA_CLI_COMMAND があればそれ、なければ PATH の orca を使い、
 * 失敗したら options.retry の条件で macOS のアプリに入っているものを試す。どちらもだめなら、あとの失敗で reject する
 */
export function createOrcaCli(deps: OrcaCliDeps): (args: string[], options?: OrcaCliOptions) => Promise<string> {
  return async (args, options = {}) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const { killSignal } = options
    const cli = deps.env.ORCA_CLI_COMMAND || 'orca'
    const started = deps.now()
    try {
      return await deps.run(cli, args, timeoutMs, killSignal)
    } catch (error) {
      if (cli === FALLBACK_CLI) throw error
      if (options.retry !== 'not-found') return deps.run(FALLBACK_CLI, args, timeoutMs, killSignal)
      if (!isNotFound(error)) throw error
      const remaining = timeoutMs - (deps.now() - started)
      if (remaining <= 0) throw error
      return deps.run(FALLBACK_CLI, args, remaining, killSignal)
    }
  }
}

let current = createOrcaCli(systemDeps())

/** orca コマンドを呼び、標準出力を返す。くわしくは createOrcaCli */
export function orcaCli(args: string[], options: OrcaCliOptions = {}): Promise<string> {
  return current(args, options)
}

/**
 * コマンドの実行を差し替える。テストで、本物の orca コマンドを起動せずに済ませるため。
 * null で元に戻す
 */
export function replaceCommandRunner(run: CommandRunner | null): void {
  current = createOrcaCli(run ? { ...systemDeps(), run } : systemDeps())
}
