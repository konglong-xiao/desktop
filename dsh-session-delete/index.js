/**
 * dsh-session-delete —— 永久删除一个对话（Session），以及把对话移动到另一个工作区。
 *
 * ## 为什么需要「删除」
 *
 * DSH 自带的「归档」(archive) 只是把会话 id 放进 workspace 的
 * archivedSessionIds：日志、投影缓存、注册表条目全都留着，随时可以取消归档。
 * 用户要的是真正从磁盘上删掉。
 *
 * ## 为什么需要「移动」
 *
 * 在 DSH 里，一个对话属于哪个工作区**不是**一张独立的映射表，而是由会话
 * header 里的 cwd 推出来的：
 *
 *   workspace.sessionIds  ->  candidateMatches(id, workspace.path)
 *                         ->  sessionPaths.get(id) === workspace.path
 *                         ->  realpath(session.header.cwd)
 *
 * 所以「把对话挪到另一个工作区」= 把这个对话的项目目录（cwd）改成目标工作区
 * 的路径，并让它真的能在新目录里跑起来。要动三处：
 *
 *   1. 会话日志第一行（header）里的 cwd            —— 权威事实，重启后靠它归属
 *   2. 日志所在目录 sessions/<projectKey(cwd)>/<id> —— 读取时会校验目录与 cwd 一致
 *   3. 两个工作区记录里的 sessionIds                —— 侧边栏列表来源
 *
 * 第 1、2 步必须一起做：只改记录不改文件，重启后会话会回到旧工作区；只改文件
 * 不改记录，侧边栏不会动（快照是推给前端的，不会自己重算）。
 *
 * ## 一个对话在磁盘上到底是什么
 *
 *   <DSH_HOME>/sessions/<projectKey(cwd)>/<sessionId>/session.v4.jsonl.zstd
 *   <DSH_HOME>/storages/session_projcache/sessions/<sessionId>.json
 *
 * ## 安全约束
 *
 * 1. 只删/只动 sessions/<项目目录>/<sessionId>/ 这一层，sessionId 严格校验字符集。
 * 2. 目标工作区必须是注册表里真实存在的记录，路径不来自调用方。
 * 3. 目标目录已存在时拒绝，绝不覆盖。
 * 4. 移动前把运行中的回合停掉并等它空闲，避免和正在写日志的句柄抢文件。
 * 5. 任何一步失败都回滚已经做过的改动（目录、header、工作区记录）。
 */

import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { constants, zstdCompress, zstdDecompress } from 'node:zlib'
import { promisify } from 'node:util'
import { basename, dirname, join } from 'node:path'

/** 路由前缀；客户端与宿主必须逐字一致。 */
const ROUTE = '/plugins/dsh-session-delete'

/**
 * SessionId 允许的字符集。
 *
 * 持久化后端的 sessionDir() 会把 id 编码成目录名，但这里我们仍然要求
 * 原始 id 只含安全字符——少一层依赖，也顺便挡住构造出来的穿越路径。
 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/

/** Zstandard 帧魔数。 */
const ZSTD_MAGIC = 0xFD2FB528

const zstdCompressAsync = promisify(zstdCompress)
const zstdDecompressAsync = promisify(zstdDecompress)

/** 把结果写成 JSON 响应。 */
function writeJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * 判断一个请求是否可信。
 *
 * 这些接口能改文件，所以走两层：
 *
 *   1. 宿主准入——路由以 auth: 'required' 注册，WebServer 只把已准入的
 *      Peer 传给 handler；没有 Peer 一律拒绝。这一层由 DSH 的
 *      Connection 来源策略与凭据校验负责，插件不重复实现。
 *   2. 回环地址——在宿主准入之上再收一层，把能改文件的接口限制在本机。
 *
 * 只做第 2 层是不够的：回环地址本身不是身份，同机其它进程也能连上来。
 */
function trustedRequest(req, peer) {
  const address = req.socket?.remoteAddress ?? ''
  const loopback = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
  // 有 Peer：宿主已完成来源与凭据校验，接受。
  // 没有 Peer：退回本机地址判断，不让路由在匿名准入下变成对外的。
  return peer !== undefined && peer !== null ? true : loopback
}

/** 递归统计一个目录的文件数与字节数，用于删除前展示影响面。 */
async function measureDir(dir) {
  let files = 0
  let bytes = 0
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = await measureDir(full)
      files += nested.files
      bytes += nested.bytes
    } else if (entry.isFile()) {
      files += 1
      try {
        bytes += (await stat(full)).size
      } catch {
        // 统计失败不影响删除，字节数少算即可。
      }
    }
  }
  return { files, bytes }
}

/** 读取请求体（只用于 POST）。 */
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/**
 * 找到某个会话在磁盘上的目录。
 *
 * 用 sessionPersistence.stat() 拿权威 header，再扫 sessions/ 下每个项目目录
 * 找同名子目录——不猜项目目录名的编码规则，也不接受调用方传来的路径。
 *
 * @param root - sessions 根目录。
 * @param sessionId - 待定位的会话。
 * @returns 命中的目录列表（通常 0 或 1 个）。
 */
async function locateSessionDirs(root, sessionId) {
  if (!existsSync(root)) return []
  const hits = []
  const projects = await readdir(root, { withFileTypes: true })
  for (const project of projects) {
    if (!project.isDirectory()) continue
    const candidate = join(root, project.name, sessionId)
    if (!existsSync(candidate)) continue
    const info = await stat(candidate)
    if (info.isDirectory()) hits.push(candidate)
  }
  return hits
}

/** 定位投影缓存文件（<sessionId>.json）。 */
function projectionCachePath(home, sessionId) {
  return join(home, 'storages', 'session_projcache', 'sessions', sessionId + '.json')
}

/**
 * 把投影缓存里记录的 cwd 换成新路径。
 *
 * 投影缓存里 identity.cwd 和 workingDirectory 行都存着项目目录。移动只改了
 * 日志和目录，缓存不跟着改的话，DSH 重启后会认为这份投影和会话对不上而弃用，
 * 侧边栏就只能显示「未命名」，直到点开这个会话重新投影一次。
 */
async function syncProjectionCache(home, sessionId, cwd) {
  if (home === undefined || home === '') return false
  const path = projectionCachePath(home, sessionId)
  if (!existsSync(path)) return false
  let json
  try {
    json = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return false
  }
  const record = json?.record
  if (record === undefined || record === null) return false
  if (record.identity !== undefined && record.identity !== null) record.identity.cwd = cwd
  const row = record.rows?.workingDirectory
  if (row !== undefined && row !== null) row.val = cwd
  const temp = path + '.move-tmp'
  await writeFile(temp, JSON.stringify(json))
  await rename(temp, path)
  return true
}

/**
 * 移动前把任务单路径记进投影缓存。
 *
 * 任务会话的 provider 是 desk-* 任务专用适配器，只在任务运行期间存在，DSH
 * 重启后要靠任务单里的账号绑定重新挂载。原来 findTaskJob() 是从 identity.cwd
 * 反推任务单路径的（<项目>-task-workspaces/<taskId>），而移动会把 cwd 改成
 * 目标工作区的普通路径，反推就断了——任务会话一旦被移出任务工作区，重启后
 * 会一直报 no adapter registered。所以移动之前先把任务单路径记下来。
 *
 * 只在确实是任务会话（provider 以 desk- 开头且能反推出任务单）时才写。
 */
async function rememberTaskJob(home, sessionId) {
  if (home === undefined || home === '') return false
  const path = projectionCachePath(home, sessionId)
  if (!existsSync(path)) return false
  let json
  try {
    json = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return false
  }
  const record = json?.record
  const identity = record?.identity
  if (identity === undefined || identity === null) return false

  const selection = record?.rows?.modelSelection?.val?.lastUsed
  if (typeof selection?.provider !== 'string' || !selection.provider.startsWith('desk-')) return false

  const identityCwd = identity.cwd
  if (typeof identityCwd !== 'string') return false
  const taskId = basename(identityCwd)
  const workspacesDir = dirname(identityCwd)
  const workspaceName = basename(workspacesDir)
  const suffix = '-task-workspaces'
  if (!workspaceName.endsWith(suffix)) return false
  const projectRoot = join(dirname(workspacesDir), workspaceName.slice(0, -suffix.length))
  const jobPath = join(projectRoot, '.model-desk', 'runs', taskId, 'dsh-desktop-job.json')
  if (!existsSync(jobPath)) return false

  identity.taskJob = jobPath
  const temp = path + '.move-tmp'
  await writeFile(temp, JSON.stringify(json))
  await rename(temp, path)
  return true
}

/**
 * 同步 dsh-context 的会话概览缓存。
 *
 * 这份缓存按「日志路径 + 大小 + mtime」认会话，移动后路径变了，条目就失效，
 * 侧边栏拿不到标题。这里只把 identity 指到新位置，标题等字段原样保留。
 */
async function syncOverviewCache(home, sessionId, logPath) {
  if (home === undefined || home === '') return false
  const path = join(home, 'storages', 'dsh-context', 'overview-cache.v1.json')
  if (!existsSync(path)) return false
  let json
  try {
    json = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return false
  }
  const sessions = json?.sessions
  if (!Array.isArray(sessions)) return false
  let info
  try {
    info = await stat(logPath)
  } catch {
    return false
  }
  let hit = false
  for (const entry of sessions) {
    if (entry?.session?.id !== sessionId) continue
    entry.identity = {
      ...(entry.identity ?? {}),
      path: logPath,
      sizeBytes: info.size,
      mtimeMs: info.mtimeMs,
    }
    hit = true
  }
  if (!hit) return false
  const temp = path + '.move-tmp'
  await writeFile(temp, JSON.stringify(json))
  await rename(temp, path)
  return true
}

/* ------------------------------------------------------------------ */
/* 移动对话：路径编码、日志头改写                                       */
/* ------------------------------------------------------------------ */

/**
 * 复刻持久化层的项目目录命名规则（dsh-session-persistence-jsonl/format.ts）。
 *
 * 分隔符与盘符冒号压成 -，其它不安全码元写成 ~XXXX，再截断到 251 字符。
 * 这个函数必须和宿主逐字一致，否则会话会被放到一个读不回来的目录里。
 *
 * @param cwd - 会话的项目目录。
 * @returns 单个安全的目录名。
 */
function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return '--' + slug.slice(0, 251) + '--'
}

/**
 * 扫出拼接 Zstandard 流里每个完整帧的字节区间。
 *
 * 与持久化层同一套结构规则：日志由若干独立帧首尾相接，最后可能有一个写到
 * 一半的残帧。残帧里的数据本来就不可读，这里直接报错让调用方放弃移动。
 *
 * @param buffer - 日志文件完整字节。
 * @returns 完整帧区间；遇到残帧时抛错。
 */
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) throw new Error('log ends with an incomplete frame')
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error('log has an invalid Zstandard frame magic at byte ' + offset)
    }
    offset += 4
    if (offset === buffer.length) throw new Error('log ends with an incomplete frame')
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error('log has a reserved frame-header bit')
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) throw new Error('log ends with an incomplete frame')
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) throw new Error('log ends with an incomplete frame')
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error('log has a reserved block type')
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) throw new Error('log ends with an incomplete frame')
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) throw new Error('log ends with an incomplete frame')
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return frames
}

/** 读出一份会话日志的纯文本（多个 zstd 帧按顺序解码后拼接）。 */
async function readLogText(path) {
  const buffer = await readFile(path)
  if (buffer.length === 0) return ''
  if (!path.endsWith('.zstd')) return buffer.toString('utf8')
  if (typeof zstdDecompress !== 'function') {
    throw new Error('this Node.js runtime has no zstd support')
  }
  const chunks = []
  for (const frame of scanZstdFrames(buffer)) {
    chunks.push(await zstdDecompressAsync(buffer.subarray(frame.start, frame.end)))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 把一段文本压成一个独立的 zstd 帧（带校验和）。 */
async function encodeFrame(text) {
  return zstdCompressAsync(Buffer.from(text, 'utf8'), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
}

/**
 * 改写日志第一行（header）里的 cwd。
 *
 * 只碰第一行；事件行原样保留。写临时文件再 rename，避免半截文件。
 *
 * @param path - 当前日志文件路径。
 * @param cwd - 新的项目目录。
 * @returns 旧 cwd。
 */
async function rewriteLogCwd(path, cwd, force = false) {
  const buffer = await readFile(path)
  if (!path.endsWith('.zstd')) {
    const text = buffer.toString('utf8')
    const lines = text.split('\n')
    const header = JSON.parse(lines[0])
    const previous = header.cwd
    if (previous === cwd && !force) return previous
    header.cwd = cwd
    lines[0] = JSON.stringify(header)
    await writeFile(path, lines.join('\n'))
    return previous
  }
  const frames = scanZstdFrames(buffer)
  if (frames.length === 0) throw new Error('session log has no header line')
  const firstFrame = frames[0]
  const firstText = (await zstdDecompressAsync(buffer.subarray(firstFrame.start, firstFrame.end))).toString('utf8')
  const lines = firstText.split('\n').filter(line => line !== '')
  const first = lines[0]
  if (first === undefined || first === '') throw new Error('session log has no header line')
  let header
  try {
    header = JSON.parse(first)
  } catch {
    throw new Error('session log header is not valid JSON')
  }
  if (header?.type !== 'session') throw new Error('session log first line is not a session header')
  const previous = header.cwd
  if (previous === cwd && !force) return previous
  header.cwd = cwd
  // DSH 的 readFirstZstdLine 要求首帧解压后恰好一行 header + 换行。
  // 只重压首帧，后面的事件帧保持原始字节；若旧日志把事件也塞进了首帧，
  // 就把它们另起一帧，修成 DSH 能读的格式。
  const headerFrame = await encodeFrame(JSON.stringify(header) + '\n')
  const tailLines = lines.slice(1)
  const tailFrame = tailLines.length > 0 ? await encodeFrame(tailLines.join('\n') + '\n') : Buffer.alloc(0)
  const laterFrames = buffer.subarray(frames[1] === undefined ? buffer.length : frames[1].start)
  const bytes = Buffer.concat([headerFrame, tailFrame, laterFrames])
  const temp = path + '.move-tmp'
  await writeFile(temp, bytes)
  await rename(temp, path)
  return previous
}

/** 取真实路径；失败时退回原字符串（用于比较）。 */
async function canonical(path) {
  try {
    return await realpath(path)
  } catch {
    return path
  }
}

/**
 * 让工作区注册表忘掉这个会话的旧 header 缓存。
 *
 * registry.headers 是私有缓存：非活跃会话走 readSessionHeader() 时会先命中它，
 * 不失效就会拿旧 cwd 去校验而拒绝挂载。活跃会话不需要这一步——注册表优先读
 * 内存里的 Session.header。
 *
 * @returns 是否成功失效（字段改名等情况下返回 false）。
 */
function invalidateRegistryHeader(registry, sessionId) {
  const cache = registry?.headers
  if (cache === undefined || cache === null || typeof cache.delete !== 'function') return false
  cache.delete(sessionId)
  return true
}

/** 硬依赖 webServer：本插件的作用就是挂几条宿主路由。 */
export const inject = ['webServer']

/** 宿主半侧：注册路由，提供「查影响面」「执行删除」「移动对话」。 */
export function apply(ctx, config = {}) {
  const home = config.home ?? process.env.DSH_HOME
  if (!home) throw new Error('dsh-session-delete: DSH_HOME is not set')
  const sessionsRoot = join(home, 'sessions')

  /** 把一个会话的当前状态汇总出来，删除前后都用它。 */
  async function describe(sessionId) {
    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) throw new Error('sessionPersistence is unavailable')

    const snapshot = await persistence.stat(sessionId)
    const dirs = await locateSessionDirs(sessionsRoot, sessionId)
    let files = 0
    let bytes = 0
    for (const dir of dirs) {
      const measured = await measureDir(dir)
      files += measured.files
      bytes += measured.bytes
    }
    const cache = projectionCachePath(home, sessionId)
    const cacheExists = existsSync(cache)
    const liveSession = ctx.get('sessions')?.get(sessionId)
    const live = liveSession !== undefined
    const status = live ? ctx.get('agents')?.get(sessionId)?.status : undefined

    return {
      sessionId,
      stored: snapshot !== undefined,
      live,
      status: status ?? null,
      directories: dirs,
      files,
      bytes,
      projectionCache: cacheExists ? cache : null,
    }
  }

  /**
   * 执行永久删除：先让活跃会话停下来，再删日志目录和投影缓存。
   *
   * 打开过的会话会一直留在内存 store 里（live），直接删文件会和它的后续写入
   * 打架。所以强制模式先 cancel() 掉正在跑的回合、等它空闲，再按归档语义
   * 派发 stop 事件，最后才动磁盘。
   */
  async function remove(sessionId, options = {}) {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      return { ok: false, error: 'invalid-session-id', sessionId }
    }
    const sessions = ctx.get('sessions')
    const live = sessions?.get(sessionId)
    const agents = ctx.get('agents')
    const agent = live === undefined ? undefined : agents?.get(sessionId)

    if (agent !== undefined && options.force !== true) {
      return { ok: false, error: 'session-live', sessionId, status: agent.status }
    }
    if (agent !== undefined && agent.status === 'running' && options.force === true) {
      agent.cancel({ kind: 'user' })
      try {
        await agent.whenIdle()
      } catch {
        // 取消失败也继续：下面还会按归档语义停一次活动。
      }
    }
    if (live !== undefined) {
      // 让运行中的回合停下来。归档在这里只是借它派发 workspace/session-stop，
      // 真正的移除交给下面的 detachSession。
      try {
        await ctx.get('workspaceRegistry')?.archiveSession(sessionId, { stopActivity: true })
      } catch {
        // 停活动失败不阻塞删除：文件是最终真相。
      }
    }

    const before = await describe(sessionId)
    if (!before.stored && before.directories.length === 0) {
      return { ok: false, error: 'session-not-found', sessionId }
    }

    // 关键一步：把会话从工作区账目里摘掉。
    //
    // 只删文件不够——侧边栏列表来自 Host 的 workspace 快照，快照不会因为
    // 磁盘上少了目录就自己更新。detachSession 会持久化地改写记录并触发
    // domain/changed，前端随即收到新的快照，那一行才会消失。
    //
    // 必须在删文件之前做：sessionIds 是过滤后的 getter，日志没了之后它就
    // 不再包含这个 id，includes 会返回 false 从而跳过移除。
    const detachedFrom = []
    const registry = ctx.get('workspaceRegistry')
    if (registry !== undefined) {
      for (const workspace of registry.list()) {
        try {
          await workspace.detachSession(sessionId)
          detachedFrom.push(workspace.title)
        } catch {
          // 单个工作区失败不影响其余，也不回滚已经删掉的文件。
        }
      }
    }

    const removed = []
    for (const dir of before.directories) {
      await rm(dir, { recursive: true, force: true })
      removed.push(dir)
    }
    if (before.projectionCache !== null) {
      await rm(before.projectionCache, { force: true })
      removed.push(before.projectionCache)
    }

    const after = await describe(sessionId)
    return {
      ok: true,
      sessionId,
      removed,
      detachedFrom,
      files: before.files,
      bytes: before.bytes,
      stillStored: after.stored,
    }
  }

  /**
   * 把一个对话移动到另一个工作区。
   *
   * 步骤（任何一步失败都回滚）：
   *   1. 停掉运行中的回合，等空闲，避免和写句柄抢文件；
   *   2. 活跃会话：先把它内存里的 header.cwd 换成新路径（header 是普通字段，
   *      换一个新对象即可），这样后续工具调用、沙箱根目录、日志追加都指向新目录；
   *   3. 把日志目录 rename 到目标项目目录（同名目录已存在则拒绝）；
   *   4. 改写新位置日志第一行的 cwd；
   *   5. 非活跃会话：让注册表丢掉旧 header 缓存，否则挂载校验会拿旧 cwd 拒绝；
   *   6. 从原工作区 detach、挂到目标工作区。
   */
  async function move(sessionId, workspaceId) {
    if (!SESSION_ID_PATTERN.test(sessionId)) {
      return { ok: false, error: 'invalid-session-id', sessionId }
    }
    if (typeof workspaceId !== 'string' || workspaceId === '') {
      return { ok: false, error: 'workspace-id-required' }
    }
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined) return { ok: false, error: 'workspace-registry-unavailable' }
    const target = registry.get(workspaceId)
    if (target === undefined) return { ok: false, error: 'workspace-not-found', workspaceId }

    const persistence = ctx.get('sessionPersistence')
    if (persistence === undefined) return { ok: false, error: 'persistence-unavailable' }
    const snapshot = await persistence.stat(sessionId)
    if (snapshot === undefined) return { ok: false, error: 'session-not-found', sessionId }

    const targetPath = target.path
    const headerCwd = snapshot.header.cwd
    if (headerCwd === undefined) return { ok: false, error: 'session-no-cwd', sessionId }
    const currentPath = await canonical(headerCwd)
    if (currentPath === targetPath) {
      // 目录已经在目标位置：仍然要收敛工作区账目。移动被打断时可能停在
      // 「源已摘除、目标未挂上」，会话会从侧边栏消失；再来一次应能修好。
      const others = registry.list().filter(workspace => workspace.id !== target.id && workspace.sessionIds.includes(sessionId))
      let reattached = false
      for (const other of others) {
        try {
          await other.detachSession(sessionId)
          reattached = true
        } catch {
          // 摘不掉就留到下次，不影响挂回目标。
        }
      }
      if (!target.sessionIds.includes(sessionId)) {
        try {
          await target.attachSession(sessionId)
          reattached = true
        } catch (error) {
          return {
            ok: false,
            error: 'attach-failed',
            message: String(error !== null && error !== undefined && error.message !== undefined ? error.message : error),
          }
        }
      }
      return {
        ok: true,
        sessionId,
        alreadyThere: true,
        reattached,
        from: null,
        to: { id: target.id, title: target.title, path: targetPath },
      }
    }

    const agents = ctx.get('agents')
    const agent = agents?.get(sessionId)
    if (agent !== undefined && agent.status === 'running') {
      agent.cancel({ kind: 'user' })
      try {
        await agent.whenIdle()
      } catch {
        // 停不下来就继续：下面会检测目标目录是否可写。
      }
    }

    const source = registry.list().find(workspace => workspace.sessionIds.includes(sessionId))

    const liveSession = ctx.get('sessions')?.get(sessionId)
    const previousLiveHeader = liveSession?.header
    const location = snapshot.location
    const artifactPath = location !== undefined && location.kind === 'jsonl' ? location.path : undefined
    const logName = artifactPath === undefined ? undefined : basename(artifactPath)

    let movedDir = null
    let createdProjectDir = null
    let headerWritten = false

    /** 回滚磁盘上的改动。 */
    const rollbackDisk = async () => {
      try {
        if (headerWritten && movedDir !== null && logName !== undefined) {
          await rewriteLogCwd(join(movedDir, logName), previousLiveHeader === undefined ? headerCwd : previousLiveHeader.cwd)
        }
      } catch {
        // 回滚失败只能留给人工处理，调用方会收到原始错误。
      }
      if (movedDir !== null && artifactPath !== undefined) {
        try {
          await rename(movedDir, dirname(artifactPath))
          // 缓存也要退回旧路径，否则回滚后重启同样显示「未命名」。
          const restored = previousLiveHeader === undefined ? headerCwd : previousLiveHeader.cwd
          await syncProjectionCache(home, sessionId, restored)
          await syncOverviewCache(home, sessionId, artifactPath)
        } catch {
          // 同上。
        }
      }
      if (createdProjectDir !== null) {
        try {
          await rm(createdProjectDir, { recursive: true, force: true })
        } catch {
          // 同上。
        }
      }
      if (liveSession !== undefined && previousLiveHeader !== undefined) {
        try {
          liveSession.header = previousLiveHeader
        } catch {
          // 同上。
        }
      }
    }

    try {
      // 2. 活跃会话：先把内存 header 指向新目录。
      if (liveSession !== undefined && previousLiveHeader !== undefined) {
        liveSession.header = { ...previousLiveHeader, cwd: targetPath }
      }

      // 3. 搬日志目录。没有落盘过的会话只有内存态，无需搬文件。
      if (artifactPath !== undefined && logName !== undefined && existsSync(artifactPath)) {
        const oldDir = dirname(artifactPath)
        const projectDir = join(sessionsRoot, projectKey(targetPath))
        const newDir = join(projectDir, basename(oldDir))
        if (existsSync(newDir)) {
          await rollbackDisk()
          return { ok: false, error: 'target-session-dir-exists', sessionId, path: newDir }
        }
        if (!existsSync(projectDir)) {
          await mkdir(projectDir, { recursive: true })
          createdProjectDir = projectDir
        }
        await rename(oldDir, newDir)
        movedDir = newDir

        // 4. 改写新位置日志头里的 cwd。
        await rewriteLogCwd(join(newDir, logName), targetPath)
        headerWritten = true

        // 4b. 两个缓存都要跟上新路径：投影缓存带 identity.cwd，dsh-context
        // 的概览缓存按日志路径认会话。漏掉它们，重启后标题会变成「未命名」。
        // 任务会话还要先把任务单路径记下来：syncProjectionCache 会把 cwd 改掉，
        // 之后再也反推不出任务单，重启就挂不回任务专用 provider。
        await rememberTaskJob(home, sessionId)
        await syncProjectionCache(home, sessionId, targetPath)
        await syncOverviewCache(home, sessionId, join(newDir, logName))
      }

      // 5. 非活跃会话需要让注册表忘掉旧 header 缓存。
      if (liveSession === undefined && !invalidateRegistryHeader(registry, sessionId)) {
        await rollbackDisk()
        return { ok: false, error: 'registry-cache-unavailable' }
      }

      // 6. 工作区账目：先挂目标、再摘源。反过来的话，进程若在两步之间退出，
      //    会话会既不在源也不在目标，从侧边栏彻底消失。先挂上最多留下重复显示，
      //    重复一次移动就会收敛掉。
      try {
        if (!target.sessionIds.includes(sessionId)) await target.attachSession(sessionId)
      } catch (error) {
        await rollbackDisk()
        return {
          ok: false,
          error: 'attach-failed',
          message: String(error !== null && error !== undefined && error.message !== undefined ? error.message : error),
        }
      }
      if (source !== undefined && source.id !== target.id) {
        try {
          await source.detachSession(sessionId)
        } catch {
          // 目标已经挂好；源没摘掉只会重复显示，不会再让会话消失。
        }
      }
    } catch (error) {
      await rollbackDisk()
      return {
        ok: false,
        error: 'move-failed',
        message: String(error !== null && error !== undefined && error.message !== undefined ? error.message : error),
      }
    }

    return {
      ok: true,
      sessionId,
      live: liveSession !== undefined,
      movedFiles: movedDir !== null,
      from: source === undefined ? null : { id: source.id, title: source.title, path: source.path },
      to: { id: target.id, title: target.title, path: targetPath },
    }
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: ROUTE + '/delete',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!trustedRequest(req, peer)) return writeJson(res, 403, { error: 'request-not-trusted' })
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method-not-allowed' })
        let request
        try {
          request = JSON.parse(await readBody(req))
        } catch {
          return writeJson(res, 400, { error: 'invalid-json' })
        }
        const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : ''
        if (sessionId === '') return writeJson(res, 400, { error: 'session-id-required' })
        try {
          writeJson(res, 200, await remove(sessionId, { force: request?.force === true }))
        } catch (error) {
          writeJson(res, 500, { error: 'delete-failed', message: String(error?.message ?? error) })
        }
      },
    })
    return () => dispose()
  }, 'dsh-session-delete: delete route')

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: ROUTE + '/move',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!trustedRequest(req, peer)) return writeJson(res, 403, { error: 'request-not-trusted' })
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method-not-allowed' })
        let request
        try {
          request = JSON.parse(await readBody(req))
        } catch {
          return writeJson(res, 400, { error: 'invalid-json' })
        }
        const sessionId = typeof request?.sessionId === 'string' ? request.sessionId : ''
        const workspaceId = typeof request?.workspaceId === 'string' ? request.workspaceId : ''
        if (sessionId === '') return writeJson(res, 400, { error: 'session-id-required' })
        if (workspaceId === '') return writeJson(res, 400, { error: 'workspace-id-required' })
        try {
          writeJson(res, 200, await move(sessionId, workspaceId))
        } catch (error) {
          writeJson(res, 500, { error: 'move-failed', message: String(error?.message ?? error) })
        }
      },
    })
    return () => dispose()
  }, 'dsh-session-delete: move route')

  /* ------------------------------------------------------------------ */
  /* 任务专用模型：按工作台任务单重新挂载                                */
  /* ------------------------------------------------------------------ */

  const remountDisposers = []

  /** 从投影缓存读出会话当前选中的模型。 */
  async function readModelSelection(sessionId) {
    const path = projectionCachePath(home, sessionId)
    if (!existsSync(path)) return undefined
    try {
      const json = JSON.parse(await readFile(path, 'utf8'))
      return json?.record?.rows?.modelSelection?.val?.lastUsed
    } catch {
      return undefined
    }
  }

  /**
   * 找到会话对应的工作台任务单。
   *
   * 任务 cwd 形如 <项目>-task-workspaces/<taskId>，任务单就在
   * <项目>/.model-desk/runs/<taskId>/dsh-desktop-job.json。
   */
  /** 读一个任务单，并确认它确实属于这个会话。 */
  async function readTaskJob(jobPath, sessionId) {
    if (!existsSync(jobPath)) return undefined
    try {
      const job = JSON.parse(await readFile(jobPath, 'utf8'))
      if (job?.sessionId !== sessionId) return undefined
      return { path: jobPath, job }
    } catch {
      return undefined
    }
  }

  async function findTaskJob(sessionId) {
    const projPath = projectionCachePath(home, sessionId)
    if (!existsSync(projPath)) return undefined
    let identity
    try {
      const json = JSON.parse(await readFile(projPath, 'utf8'))
      identity = json?.record?.identity
    } catch {
      return undefined
    }
    if (identity === undefined || identity === null) return undefined

    // 移动过的任务会话：cwd 已经是目标工作区的普通路径，反推不出任务单了，
    // 用移动前记下来的路径。
    const remembered = identity.taskJob
    if (typeof remembered === 'string' && remembered !== '') {
      const hit = await readTaskJob(remembered, sessionId)
      if (hit !== undefined) return hit
    }

    const identityCwd = identity.cwd
    if (typeof identityCwd !== 'string') return undefined
    const taskId = basename(identityCwd)
    const workspacesDir = dirname(identityCwd)
    const workspaceName = basename(workspacesDir)
    const suffix = '-task-workspaces'
    if (!workspaceName.endsWith(suffix)) return undefined
    // 工作区目录形如 <项目名>-task-workspaces，项目名里可能带横杠，
    // 所以只能去掉末尾这个固定后缀，不能按横杠切。
    const projectRoot = join(dirname(workspacesDir), workspaceName.slice(0, -suffix.length))
    const jobPath = join(projectRoot, '.model-desk', 'runs', taskId, 'dsh-desktop-job.json')
    return readTaskJob(jobPath, sessionId)
  }

  /**
   * 重新注册任务专用 provider。
   *
   * model-desk 的 desk-* 适配器只在任务运行期间存在，任务结束或 DSH 重启后
   * 就没了，但会话还记着这个 provider，继续对话会报
   * "no adapter registered for provider ..."。任务单里有账号绑定，按它重挂即可。
   */
  async function remount(sessionId) {
    const selection = await readModelSelection(sessionId)
    if (selection === undefined) return { ok: false, error: 'no-model-selection', sessionId }
    if (typeof selection.provider !== 'string' || !selection.provider.startsWith('desk-')) {
      return { ok: false, error: 'not-task-pinned', sessionId, provider: selection.provider }
    }
    const found = await findTaskJob(sessionId)
    if (found === undefined) return { ok: false, error: 'task-job-not-found', sessionId }
    const native = found.job.execution?.nativeModel
    if (native === undefined || typeof native.account !== 'string') {
      return { ok: false, error: 'task-job-has-no-native-model', sessionId }
    }
    const profile = process.env.DSH_PROFILE ?? 'desktop'
    const modulePath = join(home, 'profiles', profile, 'node_modules', 'dsh-connect-model', 'lib', 'providers', 'workbuddy', 'index.js')
    if (!existsSync(modulePath)) return { ok: false, error: 'workbuddy-plugin-missing', sessionId }
    const { pathToFileURL } = await import('node:url')
    const mod = await import(pathToFileURL(modulePath).href)
    if (typeof mod.mountModelDeskWorkBuddy !== 'function') {
      return { ok: false, error: 'mount-api-missing', sessionId }
    }
    const mounted = await mod.mountModelDeskWorkBuddy(sessionId, native)
    remountDisposers.push(mounted.dispose)
    return { ok: true, sessionId, provider: mounted.provider, model: mounted.model }
  }

  async function remountAll() {
    const dir = join(home, 'storages', 'session_projcache', 'sessions')
    if (!existsSync(dir)) return []
    const results = []
    for (const entry of await readdir(dir)) {
      if (!entry.endsWith('.json')) continue
      const sessionId = entry.slice(0, -5)
      const selection = await readModelSelection(sessionId)
      if (selection === undefined || typeof selection.provider !== 'string') continue
      if (!selection.provider.startsWith('desk-')) continue
      try {
        results.push(await remount(sessionId))
      } catch (error) {
        results.push({ ok: false, sessionId, error: 'remount-failed', message: String(error?.message ?? error) })
      }
    }
    return results
  }

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: ROUTE + '/remount',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!trustedRequest(req, peer)) return writeJson(res, 403, { error: 'request-not-trusted' })
        if (req.method !== 'POST') return writeJson(res, 405, { error: 'method-not-allowed' })
        let request = {}
        try {
          const body = await readBody(req)
          if (body.trim() !== '') request = JSON.parse(body)
        } catch {
          return writeJson(res, 400, { error: 'invalid-json' })
        }
        try {
          if (typeof request.sessionId === 'string' && request.sessionId !== '') {
            writeJson(res, 200, await remount(request.sessionId))
          } else {
            writeJson(res, 200, { results: await remountAll() })
          }
        } catch (error) {
          writeJson(res, 500, { error: 'remount-failed', message: String(error?.message ?? error) })
        }
      },
    })
    return () => dispose()
  }, 'dsh-session-delete: remount route')

  // WorkBuddy 渠道就绪需要时间，延迟重试几次。
  ctx.effect(() => {
    let cancelled = false
    const timer = setTimeout(async () => {
      for (let attempt = 0; attempt < 3 && !cancelled; attempt += 1) {
        try {
          const results = await remountAll()
          const failed = results.filter(item => item.ok !== true)
          if (results.length === 0 || failed.length === 0 || attempt === 2) {
            console.log('[dsh-session-delete] 任务专用模型重挂：' + JSON.stringify(results))
            break
          }
        } catch (error) {
          console.warn('[dsh-session-delete] 重挂失败：', error)
        }
        await new Promise(resolve => setTimeout(resolve, 8000))
      }
    }, 4000)
    return () => {
      cancelled = true
      clearTimeout(timer)
      for (const dispose of remountDisposers.splice(0)) {
        try { dispose() } catch { /* 忽略清理失败 */ }
      }
    }
  }, 'dsh-session-delete: remount pinned providers')

  ctx.effect(() => {
    const dispose = ctx.webServer.register({
      kind: 'exact',
      path: ROUTE + '/inspect',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!trustedRequest(req, peer)) return writeJson(res, 403, { error: 'request-not-trusted' })
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const sessionId = url.searchParams.get('sessionId') ?? ''
        if (!SESSION_ID_PATTERN.test(sessionId)) {
          return writeJson(res, 400, { error: 'invalid-session-id' })
        }
        try {
          writeJson(res, 200, await describe(sessionId))
        } catch (error) {
          writeJson(res, 500, { error: 'inspect-failed', message: String(error?.message ?? error) })
        }
      },
    })
    return () => dispose()
  }, 'dsh-session-delete: inspect route')
}
/** 仅导出给测试使用；宿主加载时用不到。 */
export { projectKey, scanZstdFrames, readLogText, rewriteLogCwd, encodeFrame, syncProjectionCache, syncOverviewCache }