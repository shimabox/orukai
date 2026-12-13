// エージェントごとの違いを閉じ込める取り決め。対応するエージェントを足すときは、
// この型を満たすアダプタを書いて src/agents/registry.ts に登録する。
export {}

/** 会話記録から読み取ること */
export type TranscriptState = {
  /** 本筋（サブエージェントを除く）の最後の返答の文 */
  lastReply: string | null
  /** 最後のターンが終わっているか（返答を出し終えたか） */
  turnEnded: boolean
  /** 最後のターンが終わった時刻（ミリ秒）。終わっていない、または分からなければ null */
  turnEndedAt: number | null
}

export type AgentAdapter = {
  /** Orca がこのエージェントを呼ぶ名前。agents.list の agent と、agent.launch に渡す agent */
  id: string
  /** 画面に出す名前 */
  label: string
  /**
   * 会話記録を読む。記録が見つからなければ null。
   * 省くと、Orca が返す状態だけで並べる（質問で終わったかは見ない）
   */
  readTranscript?(sessionId: string, workspacePath: string): Promise<TranscriptState | null>
}
