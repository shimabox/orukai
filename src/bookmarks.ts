// セッションのブックマーク（印）の決まり。Orca に依存しない関数だけを置き、保存と表示は src/panel.tsx が受け持つ。
// 印はターミナルに付く。sessionId は、別のターミナルで再開したセッションへ印を引っ越すことと、
// 印を外すときに同じセッションの古い印を一緒に消すことにだけ使う
import type { Task } from './protocol'

/** 1 件の印。保存するのはこの 2 つだけで、題名などの中身は保存しない */
export type Bookmark = { terminalId: string; sessionId: string | null }

/** 印の決まりに要る、セッションの一部 */
type Session = Pick<Task, 'terminalId' | 'sessionId' | 'stateStartedAt'>

/** 印を付けるときに、一覧にない古い印を捨て始める件数 */
export const BOOKMARK_MAX = 200

/** 保存された値を読む。どんな値でも例外を投げず、形の違うものは捨てる */
export function parseBookmarks(raw: unknown): Bookmark[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const bookmarks: Bookmark[] = []
  for (const item of raw as unknown[]) {
    if (!item || typeof item !== 'object') continue
    const { terminalId, sessionId } = item as Record<string, unknown>
    if (typeof terminalId !== 'string' || !terminalId || seen.has(terminalId)) continue
    seen.add(terminalId)
    bookmarks.push({ terminalId, sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null })
  }
  return bookmarks
}

/** 印が付いているか。terminalId の一致だけで決める */
export function isBookmarked(bookmarks: readonly Bookmark[], session: Pick<Session, 'terminalId'>): boolean {
  return bookmarks.some((b) => b.terminalId === session.terminalId)
}

/** 一覧にあるターミナルの id */
function terminalsOf(sessions: readonly Session[]): Set<string | null> {
  return new Set(sessions.map((s) => s.terminalId))
}

/**
 * 印を末尾に付ける。ターミナルのないセッションには付けない。
 * 上限に達していたら、一覧（sessions）にない印を先頭から捨てる。一覧にある印は、上限を超えても捨てない
 */
export function addBookmark(bookmarks: Bookmark[], session: Session, sessions: readonly Session[]): Bookmark[] {
  if (!session.terminalId || isBookmarked(bookmarks, session)) return bookmarks
  const listed = terminalsOf(sessions)
  let excess = bookmarks.length - BOOKMARK_MAX + 1
  const kept = bookmarks.filter((b) => listed.has(b.terminalId) || excess-- <= 0)
  return [...kept, { terminalId: session.terminalId, sessionId: session.sessionId || null }]
}

/**
 * 印を外す。同じ sessionId の印のうち、一覧（sessions）に行のないものも一緒に消す。
 * 残すと、次の取り直しでその印が引っ越してきて、外した印が戻ってしまうため。
 * 一覧に行のある別のターミナルの印は、同じ sessionId でも消さない
 */
export function removeBookmark(bookmarks: Bookmark[], session: Session, sessions: readonly Session[]): Bookmark[] {
  const listed = terminalsOf(sessions)
  const own = bookmarks.find((b) => b.terminalId === session.terminalId)
  const ids = [session.sessionId, own?.sessionId].filter(Boolean)
  return bookmarks.filter((b) => b !== own && (listed.has(b.terminalId) || !ids.includes(b.sessionId)))
}

/**
 * 取り直した一覧と印を突き合わせる。変化がなければ同じ配列を返す。
 * - 同じターミナルのセッションがあれば、印の sessionId を新しくする（null では上書きしない）
 * - なければ、同じ sessionId のセッションのターミナルへ印を引っ越す。配列の位置は変えない。
 *   読み取りに欠けがある（complete でない）ときは、元のターミナルが読めなかっただけかもしれないので、しない
 * - どちらでもない印は残す。セッションが一覧に戻れば、また当たる
 */
export function reconcileBookmarks(
  bookmarks: Bookmark[],
  sessions: readonly Session[],
  { complete }: { complete: boolean }
): Bookmark[] {
  const byTerminal = new Map(sessions.map((s) => [s.terminalId, s]))
  // どれかの印が当たっているターミナル。引っ越し先にはしない
  const taken = new Set(bookmarks.map((b) => b.terminalId).filter((id) => byTerminal.has(id)))
  let changed = false
  const next = bookmarks.map((bookmark) => {
    const { terminalId, sessionId } = bookmark
    const session = byTerminal.get(terminalId)
    if (session) {
      if (!session.sessionId || session.sessionId === sessionId) return bookmark
      changed = true
      return { terminalId, sessionId: session.sessionId }
    }
    if (!complete || !sessionId) return bookmark
    const to = sessions
      .flatMap((s) => (s.terminalId && s.sessionId === sessionId && !taken.has(s.terminalId) ? [{ id: s.terminalId, at: s.stateStartedAt }] : []))
      .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1))
      .at(0)
    if (!to) return bookmark
    taken.add(to.id)
    changed = true
    return { terminalId: to.id, sessionId }
  })
  return changed ? next : bookmarks
}

/** 印の付いたセッションを印の順に、残りを元の順のまま返す */
export function splitBookmarked<T extends Pick<Session, 'terminalId'>>(
  bookmarks: readonly Bookmark[],
  sessions: readonly T[]
): { marked: T[]; rest: T[] } {
  return {
    marked: bookmarks.flatMap((b) => sessions.find((s) => s.terminalId === b.terminalId) ?? []),
    rest: sessions.filter((s) => !isBookmarked(bookmarks, s))
  }
}

/** 行の場所。status は状態の欄、bookmark は「ブックマーク」の欄 */
export type Place = 'status' | 'bookmark'

/**
 * 星・鉛筆・名前の入力欄を出す場所。覚えた場所にその行が出ていればそこ、出ていなければ出ているほう。
 * 状態の欄に出るのは、印がないか返事が要るとき。「ブックマーク」の欄に出るのは、印があるとき
 */
export function placeOf(remembered: Place, bookmarked: boolean, needsReply: boolean): Place {
  if (!bookmarked) return 'status'
  return needsReply ? remembered : 'bookmark'
}
