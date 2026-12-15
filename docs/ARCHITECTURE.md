# dsh-session-delete 架构说明

> 读者对象：准备修改本插件源码的人。文中每个行为都标了出处（`文件:行号` 或函数名），依据是仓库内 `index.js`（990 行）与 `client.js`（613 行）的当前实现。行号会随改动漂移，函数名更稳定，两者对不上时以函数名为准。

## 结论先看

插件由三个边界组成：浏览器侧 `client.js` 只管交互与发请求；DSH Host 进程内的 `index.js` 管四条回环路由和全部文件操作；真正的状态是 `DSH_HOME` 磁盘上的会话日志目录与两份缓存文件。

| 能力 | 入口 | 改动了什么 |
| --- | --- | --- |
| 删除 | `POST /plugins/dsh-session-delete/delete` → `remove()` | 工作区账目 detach → 删日志目录 → 删投影缓存 |
| 移动 | `POST .../move` → `move()` | 停回合 → rename 日志目录 → 改 header.cwd → 改两份缓存 → 先 attach 目标再 detach 源 |
| 查看影响面 | `GET .../inspect` → `describe()` | 只读，不落盘 |
| 重挂任务专用 provider | `POST .../remount` → `remount()` / `remountAll()` | 在进程内重新注册 `desk-*` 适配器 |

两个容易写错、已由源码固定的顺序：

1. **删除必须 `detachSession` 在 `rm -r` 之前**（`index.js:505-534`）。理由见「删除流程」。
2. **移动必须 attach 目标在 detach 源之前**（`index.js:713-732`），且 remount 是移动的必要环节而不是附加功能。理由见「移动事务」。

---

## 一、三段边界

```
┌──────────────────────────── 浏览器（渲染进程）────────────────────────────┐
│ client.js                                                                 │
│  · sidebar.workspaces.session.row.action 槽位 → DeleteRowAction           │
│  · ConfirmDialog（影响面 + 二次确认）                                      │
│  · document 捕获阶段的 dragstart/dragover/drop → installDragMove()        │
│  · fetch：GET /inspect、POST /delete、POST /move                          │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    │ HTTP（同源 + 回环）
┌───────────────────────────────────┴───────────────────────────────────────┐
│ DSH Host 进程                                                              │
│ index.js  apply(ctx)                                                       │
│  · ctx.webServer.register × 4（inspect / delete / move / remount）         │
│  · describe() remove() move() remount() remountAll()                       │
│  · 通过 ctx.get() 拿 sessionPersistence / sessions / agents /              │
│    workspaceRegistry —— 不自己维护会话索引                                  │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    │ fs（rename / rm / writeFile）
┌───────────────────────────────────┴───────────────────────────────────────┐
│ DSH_HOME 磁盘                                                              │
│  sessions/<projectKey(cwd)>/<sessionId>/session.v4.jsonl.zstd              │
│  storages/session_projcache/sessions/<sessionId>.json                      │
│  storages/dsh-context/overview-cache.v1.json                               │
│  profiles/<profile>/node_modules/dsh-connect-model/...（remount 时动态 import）│
└───────────────────────────────────────────────────────────────────────────┘
```

### 1.1 浏览器侧 `client.js`

- 注册方式：`window.__ModuleLoader__.load({ id: '@konglong-xiao/dsh-session-delete', factory(require) })`（`client.js:23-25`），`apply(ctx)` 里 `ctx.slots.inject('sidebar.workspaces.session.row.action', ...)`，槽位 id `dsh-session-delete`、`order: 300`（`client.js:598-611`）。
- 删除按钮：`DeleteRowAction`（`client.js:519`），四段状态 `idle → loading → confirm → busy`。点按钮先 `inspect(sessionId)` 拿影响面，成功才弹 `ConfirmDialog`（`client.js:380`）。
- 确认框：显示标题、`files + ' file(s) · ' + formatBytes(bytes)`，投影缓存存在时多一行提示（`client.js:456-460`）。Esc 取消、点遮罩取消、busy 期间两个按钮都 disabled（`client.js:381-387`、`396-398`、`477`、`495`）。
- 拖拽：`installDragMove()`（`client.js:275`）在 `document` 上以 `{ capture: true }` 注册五个监听（`client.js:359-364`），卸载函数逐个移除并清高亮（`client.js:366-373`）。
  - 为什么用捕获阶段：要在侧边栏自己的 React 处理器之前决定这次拖动归谁（源码注释 `client.js:358`）。
  - 只接管跨组：`onDragOver` 中目标分组为 null 或 `target.key === dragging.sourceKey` 时直接返回、不 `preventDefault`（`client.js:298-309`），同组排序完整留给侧边栏原逻辑。
  - 识别全靠 DOM 约定，不读 React 状态：会话行 `data-row-key="session:<id>"`、工作区行 `data-row-key="workspace:<id>"`、分组容器是唯一带 `--dsh-workspace-indent` 内联样式的元素（`client.js:207-234`、文件头注释 `client.js:16-20`）。
  - `onDrop` 里 `setTimeout(..., 0)` 延后一拍再发请求（`client.js:331-351`）：侧边栏自己的 dragend 会在 drop 之后提交一次排序，抢先摘走会话会让那次排序失败。
- 文案：`client.js` 自带 `zh`/`en` 两套字典并按 `navigator.language` 选择（`client.js:35-77`），**不走** `locale/*.json`；那两个文件只提供插件详情页的 `meta.title` / `meta.description`（`locale/zh.json:2-4`）。改按钮文案要改 `client.js`，改插件描述要改 `locale`，两处不同步。

### 1.2 Host 侧 `index.js`

- `export const inject = ['webServer']`（`index.js:423`）——插件唯一硬依赖是 WebServer，没有它不加载。
- `apply(ctx, config)`（`index.js:426`）：`home = config.home ?? process.env.DSH_HOME`，缺省直接抛 `DSH_HOME is not set`（`index.js:427-428`）；`sessionsRoot = join(home, 'sessions')`。
- 全部状态读取都走 `ctx.get()`，插件自己不建索引：`sessionPersistence`（读 header 权威副本）、`sessions`（内存会话）、`agents`（回合状态）、`workspaceRegistry`（工作区账目）。取不到时返回结构化错误而不是抛异常，例如 `move()` 里的 `workspace-registry-unavailable`、`persistence-unavailable`（`index.js:567-573`）。
- 路由注册包在 `ctx.effect(() => { ... return () => dispose() }, 'label')` 里（`index.js:752`、`778`、`911`、`967`），插件卸载时自动注销路由。
- 启动副作用：`ctx.effect` 里 `setTimeout(..., 4000)` 后调用 `remountAll()`，失败每轮间隔 8 秒、最多 3 轮（`index.js:941-965`）。

### 1.3 磁盘（`DSH_HOME`）

插件只碰以下路径，全部由 `home` 拼出，不接受调用方传路径：

| 路径 | 由谁构造 | 用途 |
| --- | --- | --- |
| `sessions/<projectKey(cwd)>/<sessionId>/` | `locateSessionDirs()` `index.js:146`、`projectKey()` `index.js:248` | 会话日志目录，删除/移动的主对象 |
| `storages/session_projcache/sessions/<sessionId>.json` | `projectionCachePath()` `index.js:161` | 投影缓存：`identity.cwd`、`workingDirectory`、`modelSelection` |
| `storages/dsh-context/overview-cache.v1.json` | `syncOverviewCache()` `index.js:199` | 会话概览（标题等），按日志路径 + 大小 + mtime 认会话 |
| `profiles/<DSH_PROFILE>/node_modules/dsh-connect-model/lib/providers/workbuddy/index.js` | `remount()` `index.js:879-880` | remount 时 `import()` 的模块 |

---

## 二、路由

前缀常量 `const ROUTE = '/plugins/dsh-session-delete'`（`index.js:50`），客户端同名常量在 `client.js:29`，两边必须逐字一致。

| 方法 | 路径 | 处理器 | 参数 | 注册位置 |
| --- | --- | --- | --- | --- |
| GET | `/inspect` | `describe(sessionId)` | query `sessionId` | `index.js:967-987` |
| POST | `/delete` | `remove(sessionId, { force })` | body `{ sessionId, force? }` | `index.js:752-776` |
| POST | `/move` | `move(sessionId, workspaceId)` | body `{ sessionId, workspaceId }` | `index.js:778-804` |
| POST | `/remount` | `remount(sessionId)` 或 `remountAll()` | body `{ sessionId? }`，空 body 表示全量 | `index.js:911-938` |

### 2.1 双层准入

四条路由都以 `auth: 'required'` 注册（`index.js:756`、`782`、`915`、`971`）。这是第一层：WebServer 只把已准入的 Peer 传给 handler，插件不重复实现凭据校验（`trustedRequest` 注释 `index.js:76-87`）。

第二层是 `trustedRequest(req, peer)`（`index.js:88`）：

```js
function trustedRequest(req, peer) {
  if (peer === undefined || peer === null) return false
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}
```

四条路由的第一行都是 `if (!trustedRequest(req, peer)) return writeJson(res, 403, { error: 'request-not-trusted' })`。

为什么两层都要（`index.js:86` 注释原文意思）：只做回环地址不够，回环地址不是身份，同机其它进程也能连上来；只做 `auth: 'required'` 也不够，那管的是凭据，不管调用方是不是本机。

### 2.2 参数校验与错误码

- `sessionId` 在 `remove()` / `move()` 内部用 `SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/`（`index.js:58`）再校验一次，不合法返回 `invalid-session-id`（`index.js:471`、`561`）；`/inspect` 在路由层就校验（`index.js:976`）。这个字符集顺便挡掉构造出的目录穿越路径（`index.js:52-57` 注释）。
- 请求体读取 `readBody(req, limit = 64 * 1024)`（`index.js:118`），超限 reject 并 `req.destroy()`；`/remount` 允许空 body（`index.js:920-922`）。
- 响应统一 `writeJson()`，带 `cache-control: no-store`（`index.js:67-74`）。
- 状态码约定：`403 request-not-trusted`、`405 method-not-allowed`、`400 invalid-json / session-id-required / workspace-id-required / invalid-session-id`、`500 xxx-failed`；业务失败走 **200 + `{ ok: false, error }`**（`index.js:769`、`797`），客户端同时检查 `response.ok` 和 `payload.ok !== true`（`client.js:121-123`、`141-146`）。

### 2.3 `describe()`：删除前后的同一把尺子

`describe(sessionId)`（`index.js:432`）返回 `{ sessionId, stored, live, status, directories, files, bytes, projectionCache }`：

- `stored` 来自 `sessionPersistence.stat(sessionId)`；
- `directories` 来自 `locateSessionDirs(sessionsRoot, sessionId)`（`index.js:146`）——**扫描** `sessions/` 下每个项目目录找同名子目录，不猜 `projectKey` 编码规则，也不接受调用方传路径（注释 `index.js:136-144`）；
- `files` / `bytes` 由 `measureDir()` 递归统计（`index.js:95`），单个文件 `stat` 失败只少算字节，不中断；
- `live` / `status` 来自 `sessions` 与 `agents`。

删除前后各调一次，所以删除响应里能给出 `files`、`bytes` 和 `stillStored`（`index.js:536-545`）。

---

## 三、删除流程

### 3.1 顺序（`remove()`，`index.js:470-546`）

```
① sessionId 校验                     index.js:471
② agent 存在且 force!==true → session-live   index.js:479
③ running 且 force===true → agent.cancel({kind:'user'}) + await whenIdle()   index.js:482-489
④ live 会话 → workspaceRegistry.archiveSession(id, { stopActivity: true })     index.js:490-498
⑤ describe() 取快照；既没落盘也没目录 → session-not-found                     index.js:500-503
⑥ 对 registry.list() 每个工作区 detachSession(id)   ← 必须在 rm 之前         index.js:505-524
⑦ 逐个 rm(dir, { recursive: true, force: true })                              index.js:526-530
⑧ 投影缓存存在则 rm(projectionCache, { force: true })                          index.js:531-534
⑨ describe() 复核，返回 removed / detachedFrom / files / bytes / stillStored  index.js:536-545
```

第 ④ 步的 `archiveSession(..., { stopActivity: true })` **只借用它派发 `workspace/session-stop` 事件**，真正的移除交给 ⑥ 的 `detachSession`（注释 `index.js:491-493`）。两者语义不同，不要合并。第 ④ 步失败被吞掉（`index.js:495-497`），因为文件才是最终真相。

### 3.2 为什么 `detachSession` 必须在 `rm -r` 之前

这是整个插件里最容易改错的一处，源码注释在 `index.js:505-512`。展开说：

1. **侧边栏列表来自 Host 的 workspace 快照，不是磁盘扫描。** 快照是推给前端的，磁盘上少了目录它不会自己重算。只有 `detachSession` 会持久化地改写工作区记录并触发 `domain/changed`，前端收到新快照，那一行才会消失。只删文件的话，UI 上会留下一条指向已删除会话的幽灵行，直到重启。
2. **`sessionIds` 是过滤后的 getter。** 它按 header 的 cwd / 磁盘存在性过滤出 id 列表。日志目录删掉之后，`includes(sessionId)` 返回 `false`，`detachSession` 内部的「若包含则移除」判断就被静默跳过——不报错、不抛异常，但工作区记录里那条 id 仍然留着（只是被过滤掉不再显示）。
3. 所以顺序反过来时，结果是**看起来删掉了，实际记录没清干净**：残留的 id 一旦哪天过滤条件变化（比如重建目录、恢复备份）就会重新冒出来。先 detach 拿到的是一次确定生效的移除。

另外 ⑥ 遍历的是 `registry.list()` 的**全部**工作区，不是只摘当前所在的那个（`index.js:516`）。同一会话在多个工作区重复出现时（例如上次移动中断留下的重复显示），一次删除能全部清掉。单个工作区失败被吞掉，不影响其余，也不回滚已删文件（`index.js:520-522`）。

### 3.3 删除的失败面

`rm` 用的是 `{ recursive: true, force: true }`：目标不存在不报错，因此 `before.directories` 里列出的目录即使在 ⑤ 与 ⑦ 之间被别的东西删掉，也不会中断流程。删除阶段本身没有回滚——删掉就是删掉，这是设计意图（「永久删除」），确认框文案也明确说不可恢复（`client.js:37`、`client.js:58`）。

### 3.4 客户端配合

`remove(sessionId)`（`client.js:114`）固定发送 `force: true`，所以浏览器侧永远走 ③ 分支：先停回合再删。`session-live` 这个错误码只有在别处（不走本客户端）以 `force: false` 调接口时才会出现，但 `client.js:341` 仍然为它准备了文案——两条路径都留着。

---

## 四、移动事务

### 4.1 前提：会话属于哪个工作区是**推**出来的

`index.js:10-27` 的文件头注释给了完整链条：

```
workspace.sessionIds -> candidateMatches(id, workspace.path)
                     -> sessionPaths.get(id) === workspace.path
                     -> realpath(session.header.cwd)
```

没有独立的映射表。所以「移动」= 把 header 的 cwd 改成目标工作区路径，并让磁盘、缓存、两边的 `sessionIds` 都跟上。只改记录不改文件，重启后会话回到旧工作区；只改文件不改记录，侧边栏不动。三处必须一起改。

### 4.2 六步（`move()`，`index.js:560-750`）

| # | 动作 | 位置 | 失败处理 |
| --- | --- | --- | --- |
| 1 | 停回合：`agent.cancel({ kind: 'user' })` + `await agent.whenIdle()` | `index.js:616-625` | 吞掉异常继续（下面会检测目标目录是否可写） |
| 2 | 活跃会话：内存 header 换成新对象 `{ ...previousLiveHeader, cwd: targetPath }` | `index.js:676-679` | 进 catch → `rollbackDisk()` |
| 3 | `rename(oldDir, newDir)` 把日志目录搬到 `sessions/<projectKey(targetPath)>/<id>` | `index.js:682-695` | 目标已存在 → `target-session-dir-exists`；进 catch → 回滚 |
| 4 | `rewriteLogCwd()` 改写新位置日志第一行的 cwd | `index.js:698` | 进 catch → 回滚 |
| 4b | `syncProjectionCache()` + `syncOverviewCache()` 跟上新路径 | `index.js:703-704` | 进 catch → 回滚 |
| 5 | 非活跃会话：`invalidateRegistryHeader()` 丢掉注册表 header 缓存 | `index.js:708-711` | 失败 → `registry-cache-unavailable` + 回滚 |
| 6 | 先 `target.attachSession()`，再 `source.detachSession()` | `index.js:713-732` | attach 失败 → `attach-failed` + 回滚；detach 失败**吞掉** |

补充说明：

- **第 2 步为何要动内存 header**：活跃会话后续的工具调用、沙箱根目录、日志追加都读 `session.header.cwd`。不先改内存，第 3 步 rename 之后仍在写的句柄会指向旧目录（注释 `index.js:553-555`）。
- **第 3 步的目录名用 `basename(oldDir)`**（`index.js:685`），即沿用持久化层编码好的 session 目录名，不自己重新编码 id。目标项目目录不存在时 `mkdir` 并记到 `createdProjectDir`，回滚时删掉（`index.js:690-693`）。
- **第 5 步只对非活跃会话做**：`registry.headers` 是私有缓存，非活跃会话读 header 会先命中它，不失效就会拿旧 cwd 去校验而拒绝挂载；活跃会话注册表优先读内存里的 `Session.header`，不需要（`index.js:406-420`、`index.js:707`）。
- **入口处的两个短路**：`currentPath === targetPath` 时（`index.js:581-614`）不搬文件，只收敛工作区账目——摘掉其它工作区里的同名 id、若目标没有则 `attachSession`，返回 `alreadyThere: true`。这条路径是给「移动被打断」准备的，见 4.3。
- **`canonical()`**（`index.js:398`）用 `realpath` 比较路径，失败退回原字符串，避免符号链接/大小写差异造成误判。

### 4.3 回滚（`rollbackDisk()`，`index.js:639-673`）

按做的顺序倒着撤，每一步各自 try/catch，一步失败不影响下一步：

1. 若改过 header：`rewriteLogCwd(join(movedDir, logName), 旧 cwd)` 写回原 cwd；
2. 若搬过目录：`rename(movedDir, dirname(artifactPath))` 搬回，再 `syncProjectionCache(旧 cwd)`、`syncOverviewCache(旧日志路径)`——缓存也要退，否则回滚后重启照样显示「未命名」；
3. 若新建过项目目录：`rm(createdProjectDir, { recursive: true, force: true })`；
4. 若改过内存 header：`liveSession.header = previousLiveHeader`。

回滚自身失败只吞掉，调用方拿到的是原始错误（注释 `index.js:645-646`、`656-657`），这种状态需要人工处理。注意 `rollbackDisk()` 在 `target-session-dir-exists` 分支也会被调用（`index.js:687`）——虽然那时还没 rename，但第 2 步可能已经改过内存 header，需要还原。

### 4.4 为什么先 attach 后 detach

源码注释 `index.js:713-715`。两种崩溃时序的后果不对称：

- **先 attach 再 detach**：进程若在两步之间退出，会话同时出现在源和目标 → 侧边栏**重复显示**。这不丢数据，而且「再移动一次即收敛」：再次 `move()` 到目标时 `currentPath === targetPath` 走短路分支（`index.js:581-614`），把源摘掉。
- **先 detach 再 attach**：同样崩在中间，会话**既不在源也不在目标** → 从侧边栏彻底消失。用户看到的是「对话丢了」，虽然日志还在磁盘上，但界面上没有入口。

所以第 6 步的 detach 失败被吞掉（`index.js:729-731`）而不是回滚：目标已经挂好，源没摘掉只会重复显示，比回滚成「两边都没有」安全。

### 4.5 拒绝覆盖

`if (existsSync(newDir)) { await rollbackDisk(); return { ok: false, error: 'target-session-dir-exists', sessionId, path: newDir } }`（`index.js:686-689`）。目标工作区里已经有同名会话目录时直接中止，**绝不覆盖**。`rename` 在 Windows 上覆盖已存在目录本身行为也不可靠，这条检查同时避开了那个问题。客户端对应文案 `errExists`（`client.js:51`、`client.js:72`、`client.js:344`）。

### 4.6 remount 是移动的必要环节

这一节不是「顺带说一句」：**没有 remount，任务专用 provider 在 DSH 重启后不会自己回来，被移动的对话在新工作区里就打不开。** 它属于移动的一部分，因为移动的产出物是「一个能在新工作区继续用的对话」，而不是「一堆挪过位置的字节」。

原因链：

1. 会话的 `modelSelection`（存在投影缓存 `record.rows.modelSelection.val.lastUsed`，`readModelSelection()` `index.js:813`）可能记着一个 `desk-*` provider。
2. `desk-*` 是 model-desk 的**任务专用**适配器，只在任务运行期间注册在进程里；任务结束或 DSH 重启后就不存在了。
3. 此时继续对话会报 `no adapter registered for provider ...`（注释 `index.js:860-866`）。
4. 移动会改 cwd、搬目录、换工作区。用户把对话拖到另一个工作区，本意是「在新地方接着用」；如果移动完一重启就报 adapter 错误，移动等于没做成。

所以 remount 与移动是**同一条链上的前后两环**：移动负责把会话安顿到新工作区，remount 负责让它在那个工作区里真的能继续对话。它不是独立功能，也不是「顺便」。

实现（`remount()`，`index.js:867-890`）：

```
① readModelSelection(sessionId) → 取不到 → no-model-selection
② provider 不是字符串或不以 'desk-' 开头 → not-task-pinned
③ findTaskJob(sessionId) → 找不到 → task-job-not-found
④ job.execution.nativeModel.account 不是字符串 → task-job-has-no-native-model
⑤ profiles/<DSH_PROFILE|'desktop'>/node_modules/dsh-connect-model/lib/providers/workbuddy/index.js
   不存在 → workbuddy-plugin-missing
⑥ 动态 import，要求导出 mountModelDeskWorkBuddy → 否则 mount-api-missing
⑦ mountModelDeskWorkBuddy(sessionId, native)，dispose 收进 remountDisposers
```

`findTaskJob()`（`index.js:830`）的路径推导：从投影缓存的 `record.identity.cwd` 拿任务 cwd（形如 `<项目>-task-workspaces/<taskId>`），去掉末尾固定后缀 `-task-workspaces` 得到项目根（项目名里可能带横杠，不能按横杠切），再拼 `<项目>/.model-desk/runs/<taskId>/dsh-desktop-job.json`，并校验 `job.sessionId === sessionId` 防止串到别的会话。

触发方式有两种，缺一不可：

- **启动后自动**：`ctx.effect` 里 `setTimeout(..., 4000)` → `remountAll()`；结果里有失败且未到第 3 轮时，等 8 秒再试，最多 3 轮（`index.js:941-965`）。等 4 秒是因为 WorkBuddy 渠道就绪需要时间（`index.js:940` 注释）。卸载时 `cancelled = true`、清定时器、逐个调用 `remountDisposers` 里的 `dispose()`。
- **手动**：`POST /remount`，带 `sessionId` 挂单个，不带则 `remountAll()`（`index.js:927-931`）。`remountAll()`（`index.js:892`）遍历 `storages/session_projcache/sessions/` 下所有 `.json`，只挑 `provider` 以 `desk-` 开头的，逐个 `remount()` 并收集结果，单个失败记成 `{ ok: false, error: 'remount-failed' }` 不影响其它。

**任务单路径必须跨移动保留。** `findTaskJob()` 原先只从 `identity.cwd` 反推任务单路径，要求上一级目录名以 `-task-workspaces` 结尾；而 `move()` 的第 4b 步会把 `identity.cwd` 改写成目标工作区的普通路径。两者相加的结果是：把任务会话移到普通工作区后 `findTaskJob()` 返回 `undefined`，remount 以 `task-job-not-found` 跳过，会话重启后仍报 `no adapter registered`——移动这个功能本身就不成立了。

现在由 `rememberTaskJob()`（`index.js:204`）解决：`move()` 在调用 `syncProjectionCache()` **之前**先把它调用一次（`index.js:751`）。它只在「`modelSelection.lastUsed.provider` 以 `desk-` 开头、且能从当前 cwd 反推出真实存在的任务单」时才动手，把任务单绝对路径写进投影缓存的 `record.identity.taskJob`。之后 `findTaskJob()` 优先用这个记住的路径（`index.js:905-908`），反推逻辑只作为没有记录时的退路（`index.js:920-922`）。

这个字段和 cwd 无关，所以回滚时不需要撤销：`syncProjectionCache()` 只改 `identity.cwd` 与 `workingDirectory` 行，`taskJob` 原样保留，退回旧路径后依然指得回任务单。

把任务会话移回任务工作区也成立：`rememberTaskJob()` 此时会因为 cwd 又满足 `-task-workspaces` 而重写同一个值。

移动本身不调用 remount：remount 由启动钩子和 `/remount` 路由负责，移动只负责让会话在磁盘和账目上落到新位置。两者的耦合点是投影缓存里的 `identity.cwd` 与 `modelSelection`——这也正是上面那条边界的来源。改代码时如果想让移动后立刻可用，需要在 `move()` 末尾补一次 `remount(sessionId)`（`remount` 已在同一作用域内，可直接调用）。

---

## 五、磁盘布局与投影缓存

### 5.1 `projectKey(cwd)`（`index.js:248-268`）

复刻 `dsh-session-persistence-jsonl/format.ts` 的目录命名规则，**必须与宿主逐字一致**，否则会话会被放到一个读不回来的目录里（注释 `index.js:239-247`）：

- `/`、`\`、`:` 压成 `-`，且连续分隔符只出一个（`separatorRun`）；
- 其余非 `[A-Za-z0-9._-]` 且非 `~` 的码元写成 `~XXXX`（四位大写十六进制码元）；
- 去掉前导 `-`，空则取 `root`；
- 最终 `'--' + slug.slice(0, 251) + '--'`。

例：`E:\proj\app` → 分隔符压缩后 `E-proj-app` → `--E-proj-app--`。

### 5.2 日志格式与 `rewriteLogCwd()`（`index.js:353-395`）

日志是若干**独立 zstd 帧首尾相接**，第一帧解压后恰好一行 header + 换行（`readFirstZstdLine` 的要求，注释 `index.js:383-385`）。

- `scanZstdFrames()`（`index.js:279`）按帧头逐字节走：魔数 `0xFD2FB528`、descriptor 的保留位/内容长度标志/单段标志/校验和标志/字典标志、块头（last / type / size），遇到残帧抛 `log ends with an incomplete frame`，保留块类型抛 `log has a reserved block type`。残帧里的数据本来就不可读，这里直接让调用方放弃移动。
- `readLogText()`（`index.js:325`）逐帧 `zstdDecompress` 后拼接；非 `.zstd` 直接按 utf8 读。
- `encodeFrame()`（`index.js:340`）单帧压缩并带 `ZSTD_c_checksumFlag`。
- `rewriteLogCwd(path, cwd, force = false)`：只碰第一行，`header.type` 必须是 `'session'` 否则抛错；旧 cwd 已等于新 cwd 且非 `force` 时直接返回。重压时只重写首帧（header + 换行），**后续事件帧保持原始字节**；若旧日志把事件也塞进了首帧，另起一帧修成 DSH 能读的格式（`index.js:386-390`）。写临时文件 `.move-tmp` 再 `rename`，避免半截文件。返回旧 cwd 供回滚使用。

### 5.3 两份缓存

**投影缓存** `storages/session_projcache/sessions/<sessionId>.json`：

- 结构上关心三处：`record.identity.cwd`、`record.rows.workingDirectory.val`、`record.rows.modelSelection.val.lastUsed`。
- `syncProjectionCache(home, sessionId, cwd)`（`index.js:172`）把前两处改成新路径；文件不存在、JSON 坏了、没有 `record` 都返回 `false` 而不抛错。写 `.move-tmp` 再 `rename`。
- 为什么必须改（注释 `index.js:165-171`）：缓存不跟着改，DSH 重启后会认为这份投影和会话对不上而弃用，侧边栏只能显示「未命名」，直到点开会话重新投影一次。

**dsh-context 概览缓存** `storages/dsh-context/overview-cache.v1.json`：

- `syncOverviewCache(home, sessionId, logPath)`（`index.js:199`）按 `entry.session.id` 找条目，只重写 `entry.identity` 的 `path` / `sizeBytes` / `mtimeMs`，标题等字段原样保留。
- 为什么必须改（注释 `index.js:193-198`）：这份缓存按「日志路径 + 大小 + mtime」认会话，路径变了条目就失效，侧边栏拿不到标题。
- 找不到条目返回 `false`（`hit` 为 false），不当作错误。

两份缓存都用「写临时文件 + rename」的原子替换，和日志改写同一套手法。

### 5.4 一次移动后的最终形态

```
移动前： sessions/--E-proj-app--/sess-1/session.v4.jsonl.zstd   header.cwd = E:\proj\app
         projcache/sessions/sess-1.json                          identity.cwd = E:\proj\app
         overview-cache.v1.json[sess-1].identity.path = 旧日志路径

移动后： sessions/--E-proj-other--/sess-1/session.v4.jsonl.zstd  header.cwd = E:\proj\other
         projcache/sessions/sess-1.json                          identity.cwd = E:\proj\other
         overview-cache.v1.json[sess-1].identity.path = 新日志路径
         workspace[target].sessionIds += sess-1
         workspace[source].sessionIds -= sess-1
```

---

## 六、已知限制

以下都是当前源码里能直接看出来的行为边界，不是待办清单的猜测。

1. **remount 依赖一个不在本仓库的插件。** `remount()` 硬编码 `dsh-connect-model/lib/providers/workbuddy/index.js` 路径并要求导出 `mountModelDeskWorkBuddy`（`index.js:879-886`），该文件缺失返回 `workbuddy-plugin-missing`。升级 DSH 或换 profile 名后这条路径可能变。
2. **remount 只认 `desk-` 前缀。** 非 `desk-` 的 provider 一律 `not-task-pinned`（`index.js:870`），换一套任务 provider 命名就要改这里。
3. **remount 依赖 `.model-desk` 目录约定。** `findTaskJob()` 假定任务 cwd 形如 `<项目>-task-workspaces/<taskId>` 且任务单在 `<项目>/.model-desk/runs/<taskId>/`（`index.js:841-850`）。不满足就返回 `task-job-not-found`，静默跳过。
4. **移动后不会立刻 remount。** `move()` 内部不调用 `remount()`；要等下次启动的 4 秒钩子，或手动 `POST /remount`（见 4.6）。
5. **任务会话移到普通工作区后 remount 找不到任务单（已在 1.2.0 修复）。** 原实现只从 `identity.cwd` 反推任务单路径，移动改写 cwd 后就断了。现在 `move()` 会在改 cwd 之前调用 `rememberTaskJob()` 把任务单路径写进 `identity.taskJob`，`findTaskJob()` 优先读它（见 4.6）。残余边界：这个字段只对**经过本插件移动**的会话存在；旧版本移动过的会话、或手工改过 cwd 的会话仍然没有记录，仍会 `task-job-not-found`。
6. **`projectKey()` 是复刻实现，不是引用。** 它与持久化层的 `format.ts` 必须逐字一致（`index.js:239-247`）。上游改编码规则时，这里不会自动跟上，且失败方式是「会话被放到读不回来的目录」，不容易第一时间发现。
7. **活跃会话移动只改内存 header 对象。** 第 2 步 `liveSession.header = { ...previousLiveHeader, cwd: targetPath }` 假定 `header` 是普通可替换字段（`index.js:553-555` 注释）。若上游把 header 改成 getter 或冻结对象，这行会静默失效，且只有活跃会话受影响。
8. **移动只处理 `.jsonl` 形态的日志。** `artifactPath` 只在 `snapshot.location.kind === 'jsonl'` 时取到（`index.js:632`）；其它形态下不搬文件、不改 header，只走第 5、6 步改账目。
9. **删除不回滚。** 删除阶段 `rm` 失败没有补偿逻辑，`force: true` 让「目录不存在」也不算错误。这是「永久删除」的设计意图。
10. **`session-live` 只有非本客户端调用时才可能触发。** `client.js` 固定发 `force: true`（`client.js:119`），所以浏览器侧永远先停回合再删；这个错误码留着是给外部调用者的。
11. **拖拽识别依赖侧边栏的 DOM 约定。** `data-row-key` 前缀、`--dsh-workspace-indent` 内联样式（`client.js:16-20`、`207-234`）。侧边栏改标记结构后，`groupOf()` 返回 `null`，表现是**拖拽静默失效**（不报错，只是不再响应），不会误删或误移。
12. **未分组（`workspace:ungrouped`）不能作为拖拽目标。** `groupOf()` 明确跳过 `ungrouped`（`client.js:229`），因为未分组不是一个真实工作区，没有 `workspaceId` 可以传给 `/move`。
13. **文案有两处来源。** 按钮与确认框文案在 `client.js:35-75` 内置字典里；`locale/zh.json` / `locale/en.json` 只供插件详情页。改一处不会同步另一处。
14. **`.move-tmp` 临时文件可能残留。** 缓存与日志改写都是「写临时文件 + rename」，进程在两步之间被杀会留下 `<path>.move-tmp`。当前没有清理逻辑，下次写同名临时文件会直接覆盖。
15. **启动钩子最多 3 轮、总时长约 20 秒。** 4 秒首次 + 8 秒 × 2 次间隔（`index.js:941-957`）。渠道就绪更慢时这一轮就放弃，只能手动 `POST /remount`。

---

## 附：文件清单

| 文件 | 行数 | 作用 |
| --- | --- | --- |
| `index.js` | 990 | Host 侧：四条路由、`describe` / `remove` / `move` / `remount` / `remountAll`、路径与 zstd 工具 |
| `client.js` | 613 | 浏览器侧：槽位注册、`DeleteRowAction`、`ConfirmDialog`、`installDragMove`、toast |
| `cordis.patch.yml` | 9 | bundle patch，`insert` 一个 id `dsh-session-delete`、name `@konglong-xiao/dsh-session-delete` 的条目 |
| `package.json` | 54 | `engines.dsh: ^0.3.0-rc.1`；`dsh.bundle.patch` 指向 patch；`dsh.client` 声明 web 平台与 sidebar 依赖 |
| `locale/zh.json` / `locale/en.json` | 6 / 6 | 插件详情页标题与描述 |
| `icon.svg` | — | 插件图标 |
| `LICENSE` | — | MIT，作者 konglong-xiao |

仓库：<https://github.com/konglong-xiao/dsh-session-delete>　版本：`1.2.0`　许可证：MIT
