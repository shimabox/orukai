// 重ねて出した要求のうち、いちばん新しく出したものの応答だけを使うための包み。
// 先に出した要求の応答があとから届いても、新しい応答を古い応答で上書きしないようにする。
// パネル（src/start.tsx）から使うが、Orca に依存しないので素の Node でテストできる。

/** 応答と、それがいちばん新しく出した要求の応答か */
export type LatestResult<T> = { latest: boolean; value: T }

/**
 * fn を呼ぶたびに番号を付け、応答が届いた時点で、その呼び出しがいちばん新しいかを添えて返す。
 * 失敗はそのまま reject する（いちばん新しいかに関わらず）
 */
export function latestOnly<T>(fn: () => Promise<T>): () => Promise<LatestResult<T>> {
  let latestId = 0
  return async () => {
    const id = ++latestId
    const value = await fn()
    return { latest: id === latestId, value }
  }
}
