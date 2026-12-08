/**
 * 配置守护：宿主切模型时会把 profiles/<name>/cordis.patch.yml **整份重写**成
 * 只含模型选择的最小版（实测 19,580 B → 166 B），用户自己的 provider /
 * apiKeyEnv / 沙箱 / 审批配置全被吃掉，重启后权限档和模型列表都不对。
 *
 * 所以启动时做三件事：
 *   1) 内容一变就落快照到 $DSH_HOME/dsh-purge/config-history/<profile>/（留 20 份，先留退路）
 *   2) 体积暴跌时**按块合并修复**：当前文件的块全部保留（刚选的模型/provider 留在原位），
 *      快照里有、当前没有的 `- id:` / `- insert:` 块按快照原顺序补回去
 *   3) 合并结果先过合法性校验，不过就不写盘 —— 宁可这次少修，也不能把宿主配置写坏
 *
 * 为什么不是「整份回滚快照」：那会把用户刚切过去的模型又切回来，
 * 用户看到的现象是「我选的模型自己变回去了」。
 *
 * 全程吞异常：失败最多是这次没修好，绝不阻断插件启动。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { atomicWriteFile, findDshHome } from './core.js'

const MARKERS = ['dsh-purge', 'dsh-go-unrestricted'] // 带这两个词的 profile 属于我们这条链，优先处理
const MIN_FULL_SIZE = 2000 // 从没见过 >=2 KB 的版本就没有「正常基线」，不判暴跌
const DROP_RATIO = 0.25 // 缩到原体积 1/4 以下
const DROP_FLOOR = 600 // 再配一个绝对下限：基线很小的时候别误判
const KEEP_SNAPSHOTS = 20
const STAT_CHARS = ['[', ']', '{', '}', '"', "'"]

// ── 小工具 ────────────────────────────────────────────────────────────

function msgOf(error) {
  return String(error?.message ?? error)
}

/** home 允许调用方显式传（自检/测试用假 DSH_HOME），否则按 core 的探测链走。 */
function homeOf(home) {
  const raw = typeof home === 'string' && home.trim() !== '' ? home.trim() : ''
  if (raw) return path.normalize(raw)
  try {
    const found = findDshHome()
    if (typeof found === 'string' && found.trim() !== '') return path.normalize(found.trim())
  } catch {
    /* 探测失败就走环境变量兜底 */
  }
  const env = process.env.DSH_HOME
  if (env && String(env).trim() !== '') return path.normalize(String(env).trim())
  return path.join(os.homedir(), '.dsh')
}

/** 文件名用的时间戳：20261115-231500（不带分隔符，Windows 上随便存）。 */
function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** 允许传 profile 名、profile 目录、或者直接那条 cordis.patch.yml 路径。 */
function profileNameOf(profile) {
  const raw = String(profile ?? '').trim()
  if (raw === '') return ''
  const trimmed = raw.replace(/[\\/]+$/, '')
  if (/cordis\.patch\.yml$/i.test(trimmed)) return path.basename(path.dirname(trimmed))
  return path.basename(trimmed)
}

function historyDirFor(homeBase, profile) {
  const name = profileNameOf(profile)
  if (name === '' || name === '.' || name === '..') return ''
  return path.join(homeBase, 'dsh-purge', 'config-history', name)
}

function patchFileFor(homeBase, profile) {
  const raw = String(profile ?? '').trim()
  if (raw === '') return ''
  if (/cordis\.patch\.yml$/i.test(raw)) return path.normalize(raw)
  if (/[\\/]/.test(raw)) return path.join(path.normalize(raw.replace(/[\\/]+$/, '')), 'cordis.patch.yml')
  return path.join(homeBase, 'profiles', path.basename(raw), 'cordis.patch.yml')
}

/** 快照名解析：<yyyyMMdd-HHmmss>-<size>-<sha8>.yml */
function parseSnapName(name) {
  const m = /^(\d{8}-\d{6})-(\d+)-([0-9a-f]{8})\.yml$/i.exec(name)
  if (!m) return { at: '', size: 0, sha8: '' }
  const [, tid, size, sha8] = m
  const at = `${tid.slice(0, 4)}-${tid.slice(4, 6)}-${tid.slice(6, 8)} ${tid.slice(9, 11)}:${tid.slice(11, 13)}:${tid.slice(13, 15)}`
  return { at, size: Number(size), sha8: sha8.toLowerCase() }
}

/** 历史目录里全部快照，新→旧（文件名前缀就是时间戳，直接排序即可）。 */
function historyRows(dir) {
  if (dir === '' || !existsSync(dir)) return []
  let names = []
  try {
    names = readdirSync(dir).filter((n) => n.endsWith('.yml'))
  } catch {
    return []
  }
  return names
    .sort()
    .reverse()
    .map((name) => {
      const file = path.join(dir, name)
      const meta = parseSnapName(name)
      let size = meta.size
      let mtime = ''
      try {
        const st = statSync(file)
        if (!size) size = st.size
        mtime = new Date(st.mtimeMs).toISOString()
      } catch {
        /* 读不到就退回文件名里的信息 */
      }
      return { name, file, size, at: meta.at || mtime, sha8: meta.sha8 }
    })
}

/** 只留最近 keep 份：名字是时间戳前缀，删掉排序靠前的那些旧文件。 */
async function pruneHistory(dir, keep = KEEP_SNAPSHOTS) {
  const rows = historyRows(dir)
  const limit = Number.isFinite(keep) && keep > 0 ? Math.floor(keep) : KEEP_SNAPSHOTS
  const drop = rows.slice(limit)
  for (const row of drop) {
    try {
      await fsp.rm(row.file, { force: true })
    } catch {
      /* 删不掉就留给下一轮 */
    }
  }
  return drop.map((r) => r.name)
}

/** 落一份快照；同秒同内容会因为文件名相同而天然去重。 */
async function saveSnapshot(dir, content, keep = KEEP_SNAPSHOTS) {
  if (dir === '') return ''
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ''), 'utf8')
  const name = `${stamp()}-${buf.length}-${sha256(buf).slice(0, 8)}.yml`
  await fsp.mkdir(dir, { recursive: true })
  const file = path.join(dir, name)
  if (!existsSync(file)) await atomicWriteFile(file, buf)
  await pruneHistory(dir, keep)
  return name
}

/** 覆盖前留一份 .bak —— 落盘纪律：不删用户文件，改动都能退回去。 */
async function backupFile(target, tag) {
  try {
    if (!existsSync(target)) return ''
    const bak = `${target}.${tag}-${stamp()}.bak`
    await fsp.copyFile(target, bak)
    return bak
  } catch {
    return ''
  }
}

// ── YAML 块级切分与合并 ───────────────────────────────────────────────

function unquote(value) {
  const v = String(value ?? '').trim()
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1)
  }
  return v
}

/**
 * 顶层 entries 是一串 `- ` 起的块（`- id:` 覆盖块、`- insert:` 插入块都算）。
 * 只按「顶格 - 加内容」切块，块内缩进/注释/空行原样保留 —— 不做 YAML 解析，
 * 因为 `!!js` 表达式和模板字符串交给解析器反而更容易炸。
 */
function splitPatch(text) {
  const src = String(text ?? '')
  const eol = src.includes('\r\n') ? '\r\n' : '\n'
  const lines = src.split(/\r?\n/)
  const preamble = []
  const blocks = []
  const seen = new Map()
  for (const line of lines) {
    if (/^-\s+\S/.test(line)) {
      blocks.push({ key: blockKey(line, seen), lines: [line] })
      continue
    }
    if (blocks.length === 0) preamble.push(line)
    else blocks[blocks.length - 1].lines.push(line)
  }
  return { eol, preamble, blocks }
}

function blockKey(line, seen) {
  let key
  const idMatch = /^-\s*id:\s*(.*)$/.exec(line)
  if (idMatch) key = `id:${unquote(idMatch[1])}`
  else if (/^-\s*insert:/.test(line)) key = 'insert'
  else {
    const head = /^-\s*([A-Za-z0-9_.$-]+)\s*:/.exec(line)
    key = head ? `key:${head[1]}` : `raw:${line.trim()}`
  }
  // 同一份文件里两个 `- insert:` / 两个同名 override 是合法写法，
  // 加序号区分，否则合并时会把它们当成同一块吞掉一块。
  const n = (seen.get(key) ?? 0) + 1
  seen.set(key, n)
  return n === 1 ? key : `${key}~${n}`
}

function charStats(text) {
  const stats = Object.fromEntries(STAT_CHARS.map((c) => [c, 0]))
  for (const ch of String(text ?? '')) {
    if (ch in stats) stats[ch] += 1
  }
  return stats
}

function addStats(a, b) {
  const out = {}
  for (const c of STAT_CHARS) out[c] = (a[c] ?? 0) + (b[c] ?? 0)
  return out
}

function statsEqual(a, b) {
  return STAT_CHARS.every((c) => (a[c] ?? 0) === (b[c] ?? 0))
}

/**
 * 合并：当前文件是「新写的模型选择版」，快照是「完整版」。
 * 输出 = 当前文件的全部块（顺序不变）+ 快照里缺的块（按快照顺序插回锚点后面）。
 * @returns {{ok:true, text:string, restored:string[]} | {ok:false, reason:string}}
 */
function mergeEntries(currentText, snapshotText) {
  const cur = splitPatch(currentText)
  const full = splitPatch(snapshotText)
  if (cur.blocks.length === 0) return { ok: false, reason: 'current-no-entries' }
  if (full.blocks.length === 0) return { ok: false, reason: 'snapshot-no-entries' }

  const curMap = new Map(cur.blocks.map((b) => [b.key, b]))
  const fullMap = new Map(full.blocks.map((b) => [b.key, b]))

  // 顺序骨架先取当前文件：新选的模型 / provider 块天然留在原位
  const seq = cur.blocks.map((b) => b.key)
  const restored = []
  // 快照里多出来的块按快照原顺序插回：紧跟「快照中它前面最近的、当前也存在的那块」，
  // 没有锚点（当前文件一个快照块都不含）就追加到末尾。
  let anchorPos = -1
  for (const block of full.blocks) {
    if (curMap.has(block.key)) {
      anchorPos = seq.indexOf(block.key)
      continue
    }
    const at = anchorPos >= 0 ? anchorPos + 1 : seq.length
    seq.splice(at, 0, block.key)
    anchorPos = at
    restored.push(block.key)
  }

  const eol = cur.eol
  const outLines = []
  // 文件头注释优先用当前的（可能带用户自己的说明）；当前没有才借快照的
  const preamble = cur.preamble.some((l) => l.trim() !== '') ? cur.preamble : full.preamble
  for (const line of preamble) outLines.push(line)
  for (const key of seq) {
    const block = curMap.get(key) ?? fullMap.get(key)
    if (!block) continue
    for (const line of block.lines) outLines.push(line)
  }
  let text = outLines.join(eol)
  if (!text.endsWith(eol)) text += eol
  return { ok: true, text, restored }
}

/**
 * 写盘前的合法性校验。目标只有一条：**拼错宁可别写**。
 * 覆盖：块不丢（当前全在 / 快照全回）/ 不重复 / 行数不缩 / 缩进形状正常 /
 * 块内文本逐字未变（防止切片时把半个块拼进去）/ 括号引号计数等于「当前 + 补回」之和。
 */
function validateMerge(currentText, snapshotText, mergedText) {
  const cur = splitPatch(currentText)
  const full = splitPatch(snapshotText)
  const out = splitPatch(mergedText)
  const outKeys = new Set(out.blocks.map((b) => b.key))

  for (const b of cur.blocks) if (!outKeys.has(b.key)) return { ok: false, reason: `lost-entry:${b.key}` }
  for (const b of full.blocks) if (!outKeys.has(b.key)) return { ok: false, reason: `missing-entry:${b.key}` }
  if (outKeys.size !== out.blocks.length) return { ok: false, reason: 'duplicate-entry' }

  const curLines = String(currentText).split(/\r?\n/).length
  const outLines = String(mergedText).split(/\r?\n/).length
  if (outLines < curLines) return { ok: false, reason: `shrank:${outLines}<${curLines}` }

  for (const line of String(mergedText).split(/\r?\n/)) {
    if (line.trim() === '') continue
    if (/^\s*#/.test(line)) continue
    if (/^-\s/.test(line)) continue // 顶格 entry 起始
    if (/^\s/.test(line)) continue // 缩进续行
    const bare = line.trim()
    if (bare === '---' || bare === '...') continue
    return { ok: false, reason: `bad-indent:${bare.slice(0, 40)}` }
  }

  // 块内文本必须与来源逐字相同：合并只搬整块，绝不在块内做字符串手术
  const curText = new Map(cur.blocks.map((b) => [b.key, b.lines.join('\n')]))
  const fullText = new Map(full.blocks.map((b) => [b.key, b.lines.join('\n')]))
  for (const b of out.blocks) {
    const body = b.lines.join('\n')
    if (body !== curText.get(b.key) && body !== fullText.get(b.key)) {
      return { ok: false, reason: `mutated-entry:${b.key}` }
    }
  }

  // 引号/括号计数恒等式：输出块的计数 == 当前块 + 补回块的计数
  let expected = charStats('')
  for (const b of cur.blocks) expected = addStats(expected, charStats(b.lines.join('\n')))
  const outCurKeys = new Set(cur.blocks.map((b) => b.key))
  for (const b of full.blocks) {
    if (outCurKeys.has(b.key)) continue
    expected = addStats(expected, charStats(b.lines.join('\n')))
  }
  let actual = charStats('')
  for (const b of out.blocks) actual = addStats(actual, charStats(b.lines.join('\n')))
  if (!statsEqual(expected, actual)) return { ok: false, reason: 'unbalanced-quotes-or-brackets' }

  return { ok: true }
}

// ── 对外 API ──────────────────────────────────────────────────────────

/**
 * 列出 $DSH_HOME/profiles/* /cordis.patch.yml。
 * @returns {Array<{name:string, dir:string, patchFile:string, exists:boolean, size:number}>}
 */
export function listProfiles(home = findDshHome()) {
  const out = []
  try {
    const base = homeOf(home)
    const root = path.join(base, 'profiles')
    let ents = []
    try {
      ents = readdirSync(root, { withFileTypes: true })
    } catch {
      return out
    }
    for (const ent of ents) {
      if (!ent.isDirectory()) continue
      const dir = path.join(root, ent.name)
      const patchFile = path.join(dir, 'cordis.patch.yml')
      let exists = false
      let size = 0
      try {
        const st = statSync(patchFile)
        exists = st.isFile()
        size = exists ? st.size : 0
      } catch {
        /* 该 profile 没有 patch 层，按 exists=false 报 */
      }
      out.push({ name: ent.name, dir, patchFile, exists, size })
    }
    // 名字排序保证结果稳定；优先级排序在 guardProfileConfig 里做（要读内容）
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return out
  } catch {
    return out
  }
}

/** dsh-purge 相关 profile 排前面：内容里带 dsh-purge / dsh-go-unrestricted 的都算。 */
function rankProfiles(rows) {
  const scored = rows.map((row, index) => {
    let text = ''
    try {
      text = readFileSync(row.patchFile, 'utf8')
    } catch {
      /* 读不到就当低优先级 */
    }
    const priority = MARKERS.some((m) => text.includes(m)) ? 0 : 1
    return { row, priority, index }
  })
  scored.sort((a, b) => a.priority - b.priority || a.index - b.index)
  return scored.map((s) => s.row)
}

async function guardOne(homeBase, prof, keep) {
  const row = {
    name: prof.name,
    action: 'ok',
    sizeBefore: prof.size,
    sizeAfter: prof.size,
    snapshot: '',
    restoredEntries: [],
  }
  try {
    const patchFile = prof.patchFile
    const dir = historyDirFor(homeBase, prof.name)
    const buf = await fsp.readFile(patchFile)
    const size = buf.length
    const sha8 = sha256(buf).slice(0, 8)
    row.sizeBefore = size
    row.sizeAfter = size

    const prior = historyRows(dir)
    const newest = prior[0] ?? null
    // 判定「被吃掉」：最新快照是完整版，当前却缩到 1/4 以下（且低于绝对下限）
    const dropped = Boolean(
      newest && newest.size >= MIN_FULL_SIZE && size <= Math.max(DROP_FLOOR, Math.floor(newest.size * DROP_RATIO)),
    )

    if (dropped) {
      const curText = buf.toString('utf8')
      let fullText = ''
      try {
        fullText = await fsp.readFile(newest.file, 'utf8')
      } catch {
        return { ...row, action: 'repair-skipped', reason: 'snapshot-unreadable' }
      }
      const merged = mergeEntries(curText, fullText)
      if (!merged.ok) return { ...row, action: 'repair-skipped', reason: merged.reason }
      const verdict = validateMerge(curText, fullText, merged.text)
      if (!verdict.ok) return { ...row, action: 'repair-skipped', reason: verdict.reason }

      await backupFile(patchFile, 'pre-guard')
      await atomicWriteFile(patchFile, merged.text)
      row.action = 'merged-repair'
      row.sizeAfter = Buffer.byteLength(merged.text, 'utf8')
      row.restoredEntries = merged.restored
      row.baseline = newest.name
      // 修好之后立刻把完整版存进历史，下一轮它就是「最新快照」基线
      row.snapshot = await saveSnapshot(dir, merged.text, keep)
      return row
    }

    // 正常：只在内容真的变了才落快照（用 sha8+size 判重，免得每次启动都堆一份）
    if (dir === '') return row
    const duplicate = prior.some((s) => s.sha8 === sha8 && s.size === size)
    if (!duplicate) row.snapshot = await saveSnapshot(dir, buf, keep)
    return row
  } catch (error) {
    return { ...row, action: 'error', error: msgOf(error) }
  }
}

/**
 * 守护所有 profile 的配置。写盘只发生在「判定被吃掉且合并校验通过」时。
 * @returns {{profiles:Array<object>, repaired:boolean, wrote:boolean}}
 */
export async function guardProfileConfig(home = findDshHome(), options = {}) {
  const result = { profiles: [], repaired: false, wrote: false }
  try {
    const base = homeOf(home)
    const keep = Number.isFinite(options?.keepSnapshots) && options.keepSnapshots > 0
      ? Math.floor(options.keepSnapshots)
      : KEEP_SNAPSHOTS
    const rows = listProfiles(base).filter((p) => p.exists)
    if (rows.length === 0) return { ...result, ok: true }
    for (const prof of rankProfiles(rows)) {
      const row = await guardOne(base, prof, keep)
      result.profiles.push(row)
      if (row.action === 'merged-repair') {
        result.repaired = true
        result.wrote = true
      }
    }
    return { ...result, ok: true }
  } catch (error) {
    return { ...result, ok: false, error: msgOf(error) }
  }
}

/** 某个 profile 的历史快照，新→旧。 */
export function listHistory(profile, home = findDshHome()) {
  try {
    const dir = historyDirFor(homeOf(home), profile)
    return historyRows(dir).map((row) => ({ file: row.file, name: row.name, size: row.size, at: row.at }))
  } catch {
    return []
  }
}

/**
 * 把某份历史快照写回 profile（手工回滚用）。覆盖前先给当前文件留 .pre-restore-*.bak。
 * @returns {{ok:boolean, path?:string, size?:number, error?:string}}
 */
export async function restoreSnapshot(profile, file, home = findDshHome()) {
  try {
    const base = homeOf(home)
    const dir = historyDirFor(base, profile)
    if (dir === '') return { ok: false, error: 'bad-profile' }
    const name = path.basename(String(file ?? '').trim())
    if (!/\.yml$/i.test(name)) return { ok: false, error: 'bad-snapshot-name' }
    const src = path.join(dir, name)
    // 防目录穿越：解析后必须还在历史目录里
    if (path.dirname(path.resolve(src)) !== path.resolve(dir)) return { ok: false, error: 'outside-history' }
    const data = await fsp.readFile(src)
    const target = patchFileFor(base, profile)
    if (target === '') return { ok: false, error: 'bad-profile' }
    await backupFile(target, 'pre-restore')
    await atomicWriteFile(target, data)
    return { ok: true, path: target, size: data.length }
  } catch (error) {
    return { ok: false, error: msgOf(error) }
  }
}
