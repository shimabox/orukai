// パネルとワーカーの取り決め。src/panel.tsx と src/worker.ts の両方が読む。
export {}

export type TaskState = 'working' | 'blocked' | 'waiting' | 'done'

/** 対応するエージェント。id は Orca が呼ぶ名前、label は画面に出す名前 */
export type AgentInfo = { id: string; label: string }

export type Task = {
  /** 一覧の行の key。terminalId があればそれ、なければワークスペースと題名から作る */
  key: string
  /** セッションのエージェント。AgentInfo の id */
  agent: string
  terminalId: string | null
  /** エージェントのセッションの id。会話記録を探すのに使う */
  sessionId: string | null
  workspaceId: string
  workspaceName: string
  project: string | null
  branch: string | null
  /** セッションの題名。題名がなければ空文字（表示する側で「題名なし」と訳す） */
  title: string
  state: TaskState
  stateStartedAt: number
  /** 返答を出し終えた（done）セッションで、最後の返答が質問で終わっていれば、その文 */
  question: string | null
  /** その場で名前を変えられるか。ターミナルがあり、タスク名が付いていないセッションだけ true */
  renamable: boolean
}

/** 人の返事が要るセッションか。Orca が止まっていると言っているか、最後の返答が質問で終わっている */
export function needsReply(task: Pick<Task, 'state' | 'question'>): boolean {
  return task.state === 'blocked' || task.state === 'waiting' || task.question !== null
}

/** セッション名の長さの上限（String.length で数える） */
export const RENAME_TITLE_MAX = 200

/**
 * セッション名を整える。改行・タブを含む制御文字の並びを空白 1 つにしてから、前後の空白を落とす。
 * 途中の空白の並びはそのまま残す。NUL が残っているとコマンドの引数に渡せないので、ここで除く
 */
export function normalizeTitle(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
}

/** 新しく頼むときに選べる場所 */
export type StartTargets = {
  /** 起動できるエージェント。先頭が既定 */
  agents: AgentInfo[]
  workspaces: { id: string; label: string }[]
  /** 新しい worktree を作れるプロジェクト（Git のものだけ） */
  projects: { id: string; label: string; hostId: string | null }[]
  /** 今フォーカスしているワークスペース。workspaces の id で、見つからなければ null */
  focusedWorkspaceId: string | null
}

export type StartInput =
  | { mode: 'workspace'; agent: string; workspaceId: string; prompt: string }
  | { mode: 'new'; agent: string; projectId: string; hostId: string | null; name?: string; prompt: string }

declare module 'orca' {
  interface PluginRequests {
    /** Orca の表示言語をワーカーに伝える。ワーカーには言語が渡されないので、下の帯の文に使う */
    'locale.set': { input: { locale: string }; output: { ok: true } }
    /** 新しく頼むときに選べる場所 */
    'start.targets': { output: StartTargets }
    /** エージェントを起動して最初の依頼を送る。タブへは移らない */
    'start.run': { input: StartInput; output: { workspaceId: string; terminalId: string | null } }
    /** すべてのワークスペースの、対応するエージェントのセッション。truncated は、ワークスペースの一覧が途中で打ち切られたときだけ true で付く */
    'tasks.list': { output: { tasks: Task[]; agents: AgentInfo[]; failedWorkspaces: number; truncated?: boolean } }
    /** セッションのタブへ移る。ターミナルに移れなければワークスペースを開く */
    'tasks.focus': {
      input: { terminalId: string | null; workspaceId: string }
      output: { focused: 'terminal' | 'workspace' }
    }
    /** セッション名を変える。1 ペインのタブではタブ名を、分割したタブではそのセッション（ペイン）の題名だけを変える。title が空なら付けた名前を消して元に戻す。答えの title は付けた名前で、空にしたときは null */
    'tasks.rename': { input: { terminalId: string; title: string }; output: { title: string | null } }
  }
}
