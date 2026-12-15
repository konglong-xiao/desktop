# dsh-session-delete

DSH（DeepSeek Harness）插件：**删除对话**，或者把对话**拖到另一个工作区**。

![删除或移动对话](docs/preview.svg)

## 功能

### 删除对话

侧边栏的每个对话行上会多一个删除按钮。点击后先看到影响面——将移除多少文件、多少体积——确认后才执行。

- 永久删除会话日志目录与投影缓存，**不可恢复**（不是归档）
- 对话正在运行时，先取消当前回合并等它停下，再动磁盘

### 拖拽移动对话

把侧边栏的一条对话拖到另一个工作区的分组上，它就搬到那边。

- 移动是一次事务：日志目录、对话记录的工作目录、投影缓存一起更新，任何一步失败都回滚
- 目标工作区已有同 id 的对话时直接拒绝，不覆盖
- 只接管跨工作区的拖动，同组内排序仍由侧边栏自己处理

**移动之后对话还能继续。** 有些对话（`desk-*` 任务会话）用的是任务运行期间才存在的模型适配器，DSH 重启后会报 `no adapter registered for provider ...`。插件会在移动前记下该对话的任务单路径，DSH 启动 4 秒后按任务单里的账号绑定重新挂载（最多 3 次，每次间隔 8 秒），也可以在需要时手动触发 `POST /plugins/dsh-session-delete/remount`。没有这一步，把任务对话移到别的工作区之后就无法继续对话。

## 安装

**本地目录**：在 DSH 的**插件**页点**添加插件**，填这个仓库的绝对路径。

**npm**（发布后）：

```bash
dsh plugin --profile desktop add @konglong-xiao/dsh-session-delete
```

**Git 地址**：在同一个输入框填仓库 URL。

装完在**插件**页确认已启用。改了本地代码后，在插件页对它的那一行再执行一次启用，DSH 会在下一次重组合时重载，不用重启。

## 兼容性

需要 DSH `^0.3.0-rc.1`（`package.json` 的 `engines.dsh`，安装时会校验）。

## 安全

- 路由都在 `/plugins/dsh-session-delete/` 下，以 `auth: 'required'` 注册，由 DSH 宿主完成准入；另加回环地址限制
- `sessionId` 必须匹配 `/^[A-Za-z0-9._-]+$/`
- 插件不联网、不收集数据

## 开发

| 文件 | 作用 |
|---|---|
| `index.js` | 宿主侧：路由、删除、移动、remount |
| `client.js` | 浏览器侧：按钮、确认框、拖拽 |
| `cordis.patch.yml` | 把两半插进 DSH 的组合 |

实现细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 许可证

[MIT](LICENSE)
