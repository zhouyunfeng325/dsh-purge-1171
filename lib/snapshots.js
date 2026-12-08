/**
 * 快照：把 targetFiles() 里**真实存在**的宿主文件整体复制一份到
 * $DSH_HOME/dsh-purge/snapshots/<id>/files/...，附 manifest.json（含 sha256）。
 *
 * 为什么不用 fs.symlink / 不好好走 fs.cp：Windows 上 junction 和 reparse point
 * 会让递归复制炸栈或复制出环；这里一个文件一个文件地复制，慢一点但不会出事。
 *
 * 纪律：任何一步失败都只返回 { ok:false, error }，绝不抛 —— 快照是附加能力，
 * 不允许影响补丁本身，也不允许影响插件启动；覆盖前一律留 .pre-restore-*.bak。
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { atomicWriteFile, findDshHome, targetFiles } from './core.js'

const MAX_FILE_BYTES = 8 * 1024 * 1024 // 单文件超过 8 MB 不进快照（快照是"能回退"，不是"全量备份"）
const KEEP_DEFAULT = 10

function msgOf(error) {
  return String(error?.message ?? error)
}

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

/** 快照 id 用的时间戳：20261115-231500（中间带 - 是历史命名习惯，别改） */
function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** reason 只留安全字符：它会成为目录名的一部分。 */
function slugReason(reason) {
  const raw = String(reason ?? '').trim().toLowerCase()
  const safe = raw.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
  return safe || 'manual'
}

/**
 * 相对包路径。base 内的文件按相对路径存；base 外的（profile 层、桌面 shell 等）
 * 用 `_external/<盘符>/<原路径>` 存，保证还原时能从 manifest 的 abs 字段找回原位。
 */
function relOf(base, abs, sep) {
  const rel = path.relative(base, abs)
  if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join(sep)
  }
  const root = path.parse(abs).root // 'D:\' / '/' —— 盘符或根挂载点
  const tail = path.relative(root, abs).split(path.sep).filter((s) => s !== '' && s !== '.' && s !== '..')
  const tag = root.replace(/[^A-Za-z0-9]/g, '') || 'root'
  return ['_external', tag, ...tail].join(sep)
}

/** targetFiles 的值可能是字符串，也可能是字符串数组（allExisting）。 */
function pathsOf(map) {
  const out = []
  for (const value of Object.values(map ?? {})) {
    if (Array.isArray(value)) {
      for (const item of value) if (typeof item === 'string' && item !== '') out.push(item)
    } else if (typeof value === 'string' && value !== '') {
      out.push(value)
    }
  }
  // 同一路径可能被两个键登记（nested / 多布局），去重后再复制
  return [...new Set(out.map((fp) => path.normalize(fp)))]
}

/** 快照根目录：$DSH_HOME/dsh-purge/snapshots */
export function snapshotsRoot(home = findDshHome()) {
  return path.join(homeOf(home), 'dsh-purge', 'snapshots')
}

/** 同一秒同 reason 连打两次会撞 id：加 -2/-3 后缀，绝不覆盖前一份。 */
function uniqueId(root, wanted) {
  let id = wanted
  let n = 1
  while (existsSync(path.join(root, id))) {
    n += 1
    id = `${wanted}-${n}`
  }
  return id
}

/**
 * 打一份快照。
 * @param {string} aiBase findAiBase() 的返回值（宿主根或 @deepseek-ai 目录本身）
 * @param {string} reason 用途标记，如 'manual' / 'apply' / 'smoke'
 * @returns {Promise<{ok:boolean, id?:string, dir?:string, files?:number, bytes?:number, error?:string}>}
 */
export async function createSnapshot(aiBase, reason = 'manual', home = findDshHome()) {
  const wanted = `${stamp()}-${slugReason(reason)}`
  try {
    const base = String(aiBase ?? '').trim()
    if (base === '') return { ok: false, id: wanted, error: 'no-ai-base' }
    const root = snapshotsRoot(home)
    await fsp.mkdir(root, { recursive: true })
    const id = uniqueId(root, wanted)
    const dir = path.join(root, id)
    await fsp.mkdir(dir, { recursive: true })

    let targets = []
    try {
      targets = pathsOf(targetFiles(base, homeOf(home)))
    } catch (error) {
      return { ok: false, id, error: `target-files:${msgOf(error)}` }
    }

    const files = []
    const skipped = []
    const errors = []
    let bytes = 0
    for (const abs of targets) {
      const rel = relOf(base, abs, '/')
      let st = null
      try {
        st = await fsp.stat(abs)
      } catch {
        // targetFiles 已经过滤过存在性，这里拿不到多半是权限/竞态，记为跳过
        skipped.push({ rel, reason: 'unreadable' })
        continue
      }
      if (!st.isFile()) continue
      if (st.size > MAX_FILE_BYTES) {
        skipped.push({ rel, size: st.size, reason: 'too-large' })
        continue
      }
      try {
        const buf = await fsp.readFile(abs)
        // 快照内一律用 / 拼路径，manifest 跨平台可读；写盘时再按本机分隔符拆开
        const to = path.join(dir, 'files', ...rel.split('/'))
        await fsp.mkdir(path.dirname(to), { recursive: true })
        await atomicWriteFile(to, buf)
        files.push({ rel, size: buf.length, sha256: sha256(buf), abs })
        bytes += buf.length
      } catch (error) {
        errors.push({ rel, error: msgOf(error) })
      }
    }

    const manifest = {
      id,
      reason: slugReason(reason),
      at: new Date().toISOString(),
      host: os.hostname(),
      aiBase: base,
      files,
      skipped,
      errors,
    }
    await atomicWriteFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
    // 保留最新 10 份：宿主文件很大，堆太多会把磁盘吃满
    pruneSnapshots(KEEP_DEFAULT, home)
    return { ok: true, id, dir, files: files.length, bytes }
  } catch (error) {
    return { ok: false, id: wanted, error: msgOf(error) }
  }
}

/**
 * 列出快照（新的在前）。
 * @returns {Array<{id:string, at:string, reason:string, files:number, bytes:number}>}
 */
export function listSnapshots(home = findDshHome(), limit = 20) {
  const out = []
  try {
    const root = snapshotsRoot(home)
    let names = []
    try {
      names = readdirSync(root, { withFileTypes: true })
        .filter((ent) => ent.isDirectory())
        .map((ent) => ent.name)
    } catch {
      return out
    }
    names.sort().reverse()
    const cap = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 20
    for (const name of names) {
      const dir = path.join(root, name)
      let manifest = null
      try {
        manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
      } catch {
        // 没 manifest 的半成品也列出来，至少用户看得见它存在
      }
      const entries = Array.isArray(manifest?.files) ? manifest.files : []
      out.push({
        id: name,
        dir,
        at: typeof manifest?.at === 'string' ? manifest.at : '',
        reason: typeof manifest?.reason === 'string' ? manifest.reason : '',
        files: entries.length,
        bytes: entries.reduce((sum, f) => sum + (Number.isFinite(f?.size) ? f.size : 0), 0),
        skipped: Array.isArray(manifest?.skipped) ? manifest.skipped.length : 0,
      })
      if (cap > 0 && out.length >= cap) break
    }
    return out
  } catch {
    return out
  }
}

/**
 * 从 manifest 推出还原目标：优先按「当前 aiBase + rel」重算（装到别的盘也能用），
 * rel 是 _external/ 的（不在 base 内）才退回快照时记下的绝对路径。
 */
function destOf(aiBase, entry) {
  const base = String(aiBase ?? '').trim()
  const rel = String(entry?.rel ?? '').replace(/\\/g, '/')
  if (base !== '' && rel !== '' && !rel.startsWith('_external/') && !rel.split('/').includes('..')) {
    return path.join(base, ...rel.split('/'))
  }
  const abs = typeof entry?.abs === 'string' ? entry.abs : ''
  if (abs !== '' && path.isAbsolute(abs)) return abs
  return ''
}

/**
 * 按 manifest 还原：先校验 sha256，再写回原位；原目录不存在的跳过并记录（不重建半棵树）。
 * @returns {Promise<{ok:boolean, restored:number, skipped:number, errors:Array<object>}>}
 */
export async function restoreSnapshot(id, aiBase, home = findDshHome()) {
  const out = { ok: false, restored: 0, skipped: 0, errors: [] }
  try {
    const root = snapshotsRoot(home)
    const rawId = String(id ?? '').trim()
    // id 契约就是一层目录名：带分隔符或 .. 的一律拒绝，穿越从入口就掐掉
    if (rawId === '' || rawId === '.' || rawId === '..' || /[\\/]/.test(rawId) || rawId.includes('..')) {
      return { ...out, error: 'bad-id' }
    }
    const name = rawId
    const dir = path.join(root, name)
    // 防目录穿越：解析后必须还在快照根目录里
    if (path.dirname(path.resolve(dir)) !== path.resolve(root)) return { ...out, error: 'outside-snapshots' }

    let manifest = null
    try {
      manifest = JSON.parse(await fsp.readFile(path.join(dir, 'manifest.json'), 'utf8'))
    } catch (error) {
      return { ...out, error: `manifest:${msgOf(error)}` }
    }
    const entries = Array.isArray(manifest?.files) ? manifest.files : []
    const stampNow = stamp()
    for (const entry of entries) {
      const rel = String(entry?.rel ?? '')
      const src = path.join(dir, 'files', ...rel.split('/'))
      const dest = destOf(aiBase, entry)
      if (dest === '') {
        out.skipped += 1
        out.errors.push({ rel, error: 'no-destination' })
        continue
      }
      let buf = null
      try {
        buf = await fsp.readFile(src)
      } catch (error) {
        out.skipped += 1
        out.errors.push({ rel, error: `missing-snapshot-file:${msgOf(error)}` })
        continue
      }
      if (typeof entry.sha256 === 'string' && entry.sha256 !== '' && sha256(buf) !== entry.sha256) {
        out.errors.push({ rel, error: 'sha256-mismatch' })
        continue
      }
      // 原目录不在就跳过：宁可少还原一个文件，也不要在错的位置重建半棵树
      try {
        const st = await fsp.stat(path.dirname(dest))
        if (!st.isDirectory()) throw new Error('not-dir')
      } catch {
        out.skipped += 1
        out.errors.push({ rel, error: 'missing-dir' })
        continue
      }
      try {
        if (existsSync(dest)) await fsp.copyFile(dest, `${dest}.pre-restore-${stampNow}.bak`)
        await atomicWriteFile(dest, buf)
        out.restored += 1
      } catch (error) {
        out.errors.push({ rel, error: msgOf(error) })
      }
    }
    return { ...out, ok: out.errors.length === 0 }
  } catch (error) {
    return { ...out, error: msgOf(error) }
  }
}

/**
 * 只留最近 keep 份，删更旧的。返回删掉的 id 列表（删不掉的下一轮再试）。
 * @returns {{removed:string[]}}
 */
export function pruneSnapshots(keep = KEEP_DEFAULT, home = findDshHome()) {
  const removed = []
  try {
    const rows = listSnapshots(home, 0)
    const limit = Number.isFinite(keep) && keep > 0 ? Math.floor(keep) : KEEP_DEFAULT
    for (const row of rows.slice(limit)) {
      // 只删我们自己建的目录（有 manifest 才算快照），不碰同目录下的其它东西
      if (!row.dir || !existsSync(path.join(row.dir, 'manifest.json'))) continue
      try {
        rmSync(row.dir, { recursive: true, force: true })
        removed.push(row.id)
      } catch {
        /* 删不掉就留给下一轮 */
      }
    }
  } catch {
    /* 快照清理是附加能力，失败不影响主流程 */
  }
  return { removed }
}
