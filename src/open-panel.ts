// ワーカーから、このプラグインのパネルを右のサイドバーに開く。
// プラグインの API には自分のパネルを開く機能がないので、orca コマンド（plugin open）を呼ぶ。
import { orcaCli } from './agents/orca-cli'

/** orca-plugin.json の id。plugin-key は「<publisher>.<id>」 */
const PLUGIN_ID = 'orukai'
/** orca-plugin.json のパネルの id */
const PANEL_ID = 'orukai'

/** 動いているこのプラグインの key。手元のフォルダから入れたものとリポジトリから入れたもので違う */
export function findPluginKey(listJson: string): string | null {
  const parsed = JSON.parse(listJson) as { result?: { plugins?: { pluginKey?: string; status?: string }[] } | { pluginKey?: string; status?: string }[] }
  const result = parsed.result
  const plugins = Array.isArray(result) ? result : (result?.plugins ?? [])
  const mine = plugins.filter((p) => p.pluginKey?.endsWith(`.${PLUGIN_ID}`))
  return (mine.find((p) => p.status === 'running') ?? mine[0])?.pluginKey ?? null
}

/**
 * このプラグインの key。CLI の呼び出しは1回0.3〜0.45秒かかるので、ワーカーが起動したときに
 * 調べて覚えておき、押したときは plugin open の1回だけで済ませる
 */
let cachedKey: Promise<string | null> | null = null

async function lookupKey(): Promise<string | null> {
  try {
    return findPluginKey(await orcaCli(['plugin', 'list', '--json']))
  } catch {
    return null
  }
}

/** key を前もって調べておく。ワーカーの起動時に呼ぶ */
export function warmPluginKey(): void {
  cachedKey ??= lookupKey()
}

/** パネルを開けたら true */
export async function openOwnPanel(): Promise<boolean> {
  warmPluginKey()
  for (let attempt = 0; attempt < 2; attempt++) {
    const key = await cachedKey
    if (key) {
      try {
        await orcaCli(['plugin', 'open', key, '--panel', PANEL_ID, '--json'])
        return true
      } catch {
        // 入れ直しで key が変わったなど。調べ直して、もう1回だけ試す
      }
    }
    cachedKey = lookupKey()
  }
  return false
}
