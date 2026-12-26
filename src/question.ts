// エージェントの最後の返答が、利用者への質問で終わっているかを見る。
// 「直近の返答を出し終えた（done）」セッションのうち、人の返事が要るものを見分けるのに使う。

/**
 * 返答の末尾の行（TAIL_LINES）でこれが見つかれば、質問とみなす。Orca の表示言語ではなく、エージェントが返答に使った言語で
 * 決まるので、どの言語の言い回しにも当てる
 */
const QUESTION_PATTERNS = [
  /[？?]/,
  // 日本語。疑問の形（「？」がなくても）
  /ますか/,
  /ですか/,
  // 「でしょうか」「しましょうか」「進めましょうか」
  /しょうか/,
  // 人の返事・判断・操作を待っている頼み方。「〜するなら〜します」のような申し出は数えない
  /(教えて|指示して|選んで|決めて|返事して|声をかけて)ください/,
  /ご?(判断|指示|承認|返事|回答|選択)(を)?(ください|くださ|お願い)/,
  /(確認|確かめ)させてください/,
  /(返事|回答|判断|指示|承認)を(お)?待って/,
  // 英語。「If you want, I can …」のような申し出は数えない
  /\blet me know\b/i,
  /\bplease (?:confirm|choose|decide|reply|tell me|approve)\b/i,
  /\b(?:waiting|wait) for your (?:approval|decision|input|reply|answer|go-ahead)\b/i,
  /\b(?:need|needs) your (?:approval|decision|input|go-ahead)\b/i,
  /\byour call\b/i
]

/**
 * 返答の終わりから何行までを見るか。空行と表の罫線だけの行は数えない。
 * 段落では区切らないので、空行をはさんだ前の段落の行も含む
 */
const TAIL_LINES = 3

/**
 * 質問の判定から外すところ。URL、インラインのコード、かぎかっこや引用符の中。
 * かぎかっこの中は「「〜しょうか」も拾う」のように、例や引用として書くことが多い
 */
const IGNORED_SPANS = /https?:\/\/\S+|`[^`]*`|「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"/g

/** 外すところの中の「?」「！」などを、文の区切りと見なさないよう一時的に置き換える */
const MASK: Record<string, string> = { '?': '\uE000', '？': '\uE001', '!': '\uE002', '！': '\uE003', '。': '\uE004' }
const UNMASK = Object.fromEntries(Object.entries(MASK).map(([k, v]) => [v, k]))

function mask(line: string): string {
  return line.replace(IGNORED_SPANS, (m) => m.replace(/[?？!！。]/g, (c) => MASK[c]))
}

function unmask(text: string): string {
  return text.replace(/[\uE000-\uE004]/g, (c) => UNMASK[c])
}

function isQuestion(sentence: string): boolean {
  // 外すところを取り除いてから、言い回しを探す
  const plain = sentence.replace(IGNORED_SPANS, ' ')
  return QUESTION_PATTERNS.some((re) => re.test(plain))
}

/**
 * 最後の返答から、質問の文（1 文）を取り出す。質問でなければ null。
 * コードブロック、URL、インラインのコード、かぎかっこや引用符の中は数えない。
 */
export function findQuestion(text: string): string | null {
  const withoutCode = text.replace(/```[\s\S]*?```/g, '')
  const lines = withoutCode
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[-|:\s]+$/.test(line))
  const tail = lines.slice(-TAIL_LINES)
  for (let i = tail.length - 1; i >= 0; i--) {
    const line = mask(tail[i].replace(/^[-*#>\s]+/, '').replace(/\*\*/g, ''))
    // 行が長いと肝心の文が切れて見えないので、当てはまる最後の 1 文を返す
    // 日本語は「。！？」、英語は文末の「.!?」のあとの空白で区切る
    const sentences = line.split(/(?<=[。！？])|(?<=[.!?])\s+/).filter((part) => part.trim() !== '')
    for (let j = sentences.length - 1; j >= 0; j--) {
      if (isQuestion(sentences[j])) return unmask(sentences[j]).trim()
    }
  }
  return null
}
