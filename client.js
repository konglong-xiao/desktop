/**
 * dsh-session-delete —— 浏览器半侧。
 *
 * 两件事：
 *   1. 侧边栏每个会话行的悬停按钮条里加一个「永久删除」按钮
 *      （sidebar.workspaces.session.row.action，和内置的 archive / pin 并排）。
 *   2. 让会话行可以**直接拖到另一个工作区分组上**，松手即移动。
 *
 * ## 拖拽为什么要自己接管
 *
 * 侧边栏本身已经有一套 HTML5 拖拽，但只用于「同一个工作区内部排序」：
 * 拖动时它把状态记成 { accountKey, sessionId }，并且只对同组行
 * （drag.active）调用 preventDefault。跨组时它什么都不做，浏览器默认不允许
 * 放置——所以我们只需要在**跨组**时补上 preventDefault 并在 drop 里接管，
 * 同组拖动仍然完整交给原来的排序逻辑。
 *
 * 识别方式全靠现有 DOM 约定，不依赖 React 内部状态：
 *   - 会话行：data-row-key="session:<sessionId>"
 *   - 工作区行：data-row-key="workspace:<workspaceId>"（未分组是 workspace:ungrouped）
 *   - 分组容器：唯一带 --dsh-workspace-indent 内联样式的元素
 */

window.__ModuleLoader__.load({
  id: '@konglong-xiao/dsh-session-delete',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROUTE = '/plugins/dsh-session-delete'

    /* ---------------------------------------------------------------- */
    /* 文案                                                              */
    /* ---------------------------------------------------------------- */

    const zh = {
      deleteTitle: '永久删除这个对话？',
      deleteBody: '这不是归档。会话日志会从磁盘上删除，删掉之后无法恢复。',
      deleteCache: '投影缓存也会一并清掉。',
      deleteCancel: '取消',
      deleteConfirm: '永久删除',
      deleteBusy: '删除中…',
      deleteButton: '永久删除对话',
      untitled: '（未命名对话）',
      moved: '已移动到「{name}」',
      moving: '正在移动…',
      alreadyThere: '这个对话已经在该工作区里',
      failed: '移动失败：{message}',
      errLive: '这个对话还有回合在跑，先停下再移动。',
      errNotFound: '这个对话已经不存在了。',
      errWorkspace: '找不到目标工作区，列表可能刚变过。',
      errExists: '目标工作区里已经有同名会话目录，已中止。',
      errAttach: '工作区记录更新失败：{message}',
      errGeneric: '移动失败：{message}',
    }

    const en = {
      deleteTitle: 'Permanently delete this conversation?',
      deleteBody: 'This is not archiving. The session log is removed from disk and the conversation cannot be restored.',
      deleteCache: 'Projection cache will be cleared too.',
      deleteCancel: 'Cancel',
      deleteConfirm: 'Delete permanently',
      deleteBusy: 'Deleting…',
      deleteButton: 'Delete conversation permanently',
      untitled: '(untitled conversation)',
      moved: 'Moved to "{name}"',
      moving: 'Moving…',
      alreadyThere: 'This conversation is already in that workspace',
      failed: 'Move failed: {message}',
      errLive: 'A turn is still running. Stop it first, then move.',
      errNotFound: 'This conversation no longer exists.',
      errWorkspace: 'That workspace is gone. The list may have just changed.',
      errExists: 'The target workspace already has a directory for this session; nothing was changed.',
      errAttach: 'Could not update the workspace record: {message}',
      errGeneric: 'Move failed: {message}',
    }

    const dict = (navigator.language || 'en').toLowerCase().startsWith('zh') ? zh : en

    /** 取一条文案并替换 {name} 之类的占位符。 */
    function t(key, values) {
      const template = dict[key] ?? en[key] ?? key
      if (values === undefined) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (values[name] === undefined ? match : String(values[name])))
    }

    /** 把字节数说成人话。 */
    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB']
      let value = bytes
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024
        unit += 1
      }
      return (value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)) + ' ' + units[unit]
    }

    /* ---------------------------------------------------------------- */
    /* 宿主接口                                                          */
    /* ---------------------------------------------------------------- */

    async function inspect(sessionId) {
      const response = await fetch(ROUTE + '/inspect?sessionId=' + encodeURIComponent(sessionId), {
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload?.error ?? 'HTTP ' + response.status)
      return payload
    }

    /** 执行删除；force 让宿主先停掉活跃回合。 */
    async function remove(sessionId) {
      const response = await fetch(ROUTE + '/delete', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, force: true }),
      })
      const payload = await response.json()
      if (!response.ok) throw new Error(payload?.error ?? 'HTTP ' + response.status)
      if (payload?.ok !== true) throw new Error(payload?.error ?? 'delete-failed')
      return payload
    }

    /** 把对话移动到目标工作区。 */
    async function moveSession(sessionId, workspaceId) {
      const response = await fetch(ROUTE + '/move', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ sessionId, workspaceId }),
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error('HTTP ' + response.status)
      }
      if (!response.ok) throw new Error(payload?.error ?? 'HTTP ' + response.status)
      if (payload?.ok !== true) {
        const error = new Error(payload?.message ?? payload?.error ?? 'move-failed')
        error.code = payload?.error
        throw error
      }
      return payload
    }

    /* ---------------------------------------------------------------- */
    /* 轻量提示条                                                        */
    /* ---------------------------------------------------------------- */

    let toastHost = null
    let toastTimer = null

    function showToast(text, kind) {
      if (toastHost === null || !toastHost.isConnected) {
        toastHost = document.createElement('div')
        toastHost.setAttribute('data-dsh-session-move-toast', '')
        Object.assign(toastHost.style, {
          position: 'fixed',
          left: '50%',
          bottom: '28px',
          transform: 'translateX(-50%)',
          zIndex: '2147483000',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '6px',
          pointerEvents: 'none',
          font: '13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif',
        })
        document.body.appendChild(toastHost)
      }
      const bubble = document.createElement('div')
      bubble.textContent = text
      Object.assign(bubble.style, {
        maxWidth: 'min(420px, 80vw)',
        padding: '8px 14px',
        borderRadius: '999px',
        background: kind === 'error' ? 'rgba(192, 57, 43, 0.95)' : 'rgba(28, 28, 30, 0.92)',
        color: '#fff',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.24)',
        transition: 'opacity 160ms ease',
        opacity: '1',
      })
      toastHost.appendChild(bubble)
      setTimeout(() => {
        bubble.style.opacity = '0'
        setTimeout(() => bubble.remove(), 200)
      }, kind === 'error' ? 5200 : 2600)
      if (toastTimer !== null) clearTimeout(toastTimer)
      toastTimer = setTimeout(() => {
        toastTimer = null
        if (toastHost !== null && toastHost.childElementCount === 0) {
          toastHost.remove()
          toastHost = null
        }
      }, 5600)
    }

    /* ---------------------------------------------------------------- */
    /* 拖拽移动                                                          */
    /* ---------------------------------------------------------------- */

    const SESSION_KEY = 'session:'
    const WORKSPACE_KEY = 'workspace:'
    const UNGROUPED = 'ungrouped'

    /** 从任意节点往上找带 data-row-key 的行。 */
    function rowOf(node) {
      return node instanceof Element ? node.closest('[data-row-key]') : null
    }

    /**
     * 找到节点所在的工作区分组。
     *
     * 分组容器是唯一带 --dsh-workspace-indent 内联样式的元素；它的第一个
     * workspace: 行就是自己的标题行（子工作区的标题在它后面）。
     */
    function groupOf(node) {
      for (let current = node; current instanceof Element; current = current.parentElement) {
        const indent = current.style?.getPropertyValue('--dsh-workspace-indent')
        if (indent === undefined || indent === '') continue
        const header = current.querySelector('[data-row-key^="' + WORKSPACE_KEY + '"]')
        if (header === null) continue
        const key = (header.getAttribute('data-row-key') ?? '').slice(WORKSPACE_KEY.length)
        if (key === '' || key === UNGROUPED) continue
        const title = (header.textContent ?? '').trim()
        return { section: current, key, title }
      }
      return null
    }

    /** 高亮/取消高亮一个分组容器。 */
    function makeHighlighter() {
      let active = null
      return {
        set(target) {
          if (active !== null && active.section === target?.section) return
          this.clear()
          if (target === null || target === undefined) return
          const section = target.section
          active = {
            section,
            outline: section.style.outline,
            outlineOffset: section.style.outlineOffset,
            borderRadius: section.style.borderRadius,
          }
          section.style.outline = '2px solid var(--dsw-alias-border-strong, #6b8cff)'
          section.style.outlineOffset = '-2px'
          section.style.borderRadius = '8px'
        },
        clear() {
          if (active === null) return
          const { section, outline, outlineOffset, borderRadius } = active
          active = null
          if (!section.isConnected) return
          section.style.outline = outline
          section.style.outlineOffset = outlineOffset
          section.style.borderRadius = borderRadius
        },
      }
    }

    /**
     * 装上文档级拖拽监听。
     *
     * 只在「会话行 → 另一个工作区分组」时接管；其它情况（同组排序、
     * 拖动工作区标题、从系统拖文件进来）一律放行给原逻辑。
     *
     * @returns 卸载函数。
     */
    function installDragMove() {
      const highlighter = makeHighlighter()
      let dragging = null // { sessionId, sourceKey }
      let busy = false

      const reset = () => {
        dragging = null
        highlighter.clear()
      }

      const onDragStart = (event) => {
        const row = rowOf(event.target)
        const key = row?.getAttribute('data-row-key') ?? ''
        if (!key.startsWith(SESSION_KEY)) {
          dragging = null
          return
        }
        const sessionId = key.slice(SESSION_KEY.length)
        if (sessionId === '') return
        const source = groupOf(row)
        dragging = { sessionId, sourceKey: source === null ? null : source.key }
      }

      const onDragOver = (event) => {
        if (dragging === null || busy) return
        const target = groupOf(event.target)
        if (target === null || target.key === dragging.sourceKey) {
          highlighter.clear()
          return
        }
        // 跨组：浏览器默认禁止放置，这里补上允许信号并接管 drop。
        event.preventDefault()
        if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
        highlighter.set(target)
      }

      const onDragLeave = (event) => {
        if (dragging === null) return
        if (event.relatedTarget !== null && event.relatedTarget instanceof Node
          && document.documentElement.contains(event.relatedTarget)) return
        highlighter.clear()
      }

      const onDrop = (event) => {
        if (dragging === null || busy) return
        const target = groupOf(event.target)
        if (target === null || target.key === dragging.sourceKey) {
          highlighter.clear()
          return
        }
        event.preventDefault()
        event.stopPropagation()
        const { sessionId } = dragging
        reset()
        busy = true
        showToast(t('moving'))
        // 延后一拍：侧边栏自己的 dragend 会在 drop 之后提交一次排序，
        // 抢在它前面把会话从原工作区摘走会让那次排序失败。让它先跑完。
        setTimeout(() => {
          moveSession(sessionId, target.key)
            .then((result) => {
              if (result?.alreadyThere === true) showToast(t('alreadyThere'))
              else showToast(t('moved', { name: target.title === '' ? target.key : target.title }))
            })
            .catch((error) => {
              const code = error?.code
              if (code === 'session-live') showToast(t('errLive'), 'error')
              else if (code === 'session-not-found') showToast(t('errNotFound'), 'error')
              else if (code === 'workspace-not-found') showToast(t('errWorkspace'), 'error')
              else if (code === 'target-session-dir-exists') showToast(t('errExists'), 'error')
              else if (code === 'attach-failed') showToast(t('errAttach', { message: error.message }), 'error')
              else showToast(t('errGeneric', { message: error?.message ?? String(error) }), 'error')
            })
            .finally(() => {
              busy = false
            })
        }, 0)
      }

      const onDragEnd = () => {
        reset()
      }

      // 捕获阶段：抢在侧边栏自己的 React 处理器之前决定这一拖归谁。
      const options = { capture: true }
      document.addEventListener('dragstart', onDragStart, options)
      document.addEventListener('dragover', onDragOver, options)
      document.addEventListener('dragleave', onDragLeave, options)
      document.addEventListener('drop', onDrop, options)
      document.addEventListener('dragend', onDragEnd, options)

      return () => {
        document.removeEventListener('dragstart', onDragStart, options)
        document.removeEventListener('dragover', onDragOver, options)
        document.removeEventListener('dragleave', onDragLeave, options)
        document.removeEventListener('drop', onDrop, options)
        document.removeEventListener('dragend', onDragEnd, options)
        highlighter.clear()
      }
    }

    /* ---------------------------------------------------------------- */
    /* 删除按钮与确认框                                                  */
    /* ---------------------------------------------------------------- */

    function ConfirmDialog({ target, detail, busy, error, onCancel, onConfirm }) {
      React.useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape' && !busy) onCancel()
        }
        document.addEventListener('keydown', onKey)
        return () => document.removeEventListener('keydown', onKey)
      }, [busy, onCancel])

      const files = detail?.files ?? 0
      const bytes = detail?.bytes ?? 0

      return h(
        'div',
        {
          role: 'presentation',
          onMouseDown: (event) => {
            if (event.target === event.currentTarget && !busy) onCancel()
          },
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 2147483000,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: 'rgba(0, 0, 0, 0.42)',
            padding: '24px',
          },
        },
        h(
          'div',
          {
            role: 'dialog',
            'aria-modal': 'true',
            'aria-labelledby': 'dsh-session-delete-title',
            style: {
              width: 'min(440px, 100%)',
              borderRadius: '12px',
              background: 'var(--dsw-alias-bg-base, #fff)',
              color: 'var(--dsw-alias-text-primary, #1a1a1a)',
              boxShadow: '0 18px 48px rgba(0, 0, 0, 0.28)',
              border: '1px solid var(--dsw-alias-border-subtle, rgba(0,0,0,0.08))',
              padding: '20px',
              font: 'inherit',
            },
          },
          h(
            'h2',
            { id: 'dsh-session-delete-title', style: { margin: '0 0 8px', fontSize: '15px', fontWeight: 600 } },
            t('deleteTitle'),
          ),
          h(
            'p',
            {
              style: {
                margin: '0 0 12px',
                fontSize: '13px',
                lineHeight: 1.55,
                color: 'var(--dsw-alias-text-secondary, #555)',
              },
            },
            t('deleteBody'),
          ),
          h(
            'div',
            {
              style: {
                margin: '0 0 16px',
                padding: '10px 12px',
                borderRadius: '8px',
                background: 'var(--dsw-alias-bg-subtle, rgba(0,0,0,0.035))',
                fontSize: '12px',
                lineHeight: 1.6,
              },
            },
            h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, target?.displayTitle || t('untitled')),
            h('div', null, files + ' file' + (files === 1 ? '' : 's') + ' · ' + formatBytes(bytes)),
            detail?.projectionCache
              ? h('div', { style: { color: 'var(--dsw-alias-text-secondary, #666)' } }, t('deleteCache'))
              : null,
          ),
          error
            ? h(
              'p',
              { role: 'alert', style: { margin: '0 0 12px', fontSize: '12px', color: 'var(--dsw-alias-text-danger, #c0392b)' } },
              error,
            )
            : null,
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
            h(
              'button',
              {
                type: 'button',
                autoFocus: true,
                disabled: busy,
                onClick: onCancel,
                style: {
                  padding: '7px 14px',
                  borderRadius: '8px',
                  border: '1px solid var(--dsw-alias-border-subtle, rgba(0,0,0,0.14))',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: '13px',
                  cursor: busy ? 'default' : 'pointer',
                  font: 'inherit',
                },
              },
              t('deleteCancel'),
            ),
            h(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: onConfirm,
                style: {
                  padding: '7px 14px',
                  borderRadius: '8px',
                  border: '1px solid transparent',
                  background: 'var(--dsw-alias-bg-danger, #c0392b)',
                  color: 'var(--dsw-alias-text-on-danger, #fff)',
                  fontSize: '13px',
                  fontWeight: 600,
                  cursor: busy ? 'default' : 'pointer',
                  opacity: busy ? 0.7 : 1,
                  font: 'inherit',
                },
              },
              busy ? t('deleteBusy') : t('deleteConfirm'),
            ),
          ),
        ),
      )
    }

    /** 会话行上的删除按钮：点击后接管确认流程。 */
    function DeleteRowAction(props) {
      const { sessionId, displayTitle } = props
      const [state, setState] = React.useState({ phase: 'idle' })

      const begin = async (event) => {
        event.preventDefault()
        event.stopPropagation()
        setState({ phase: 'loading' })
        try {
          const detail = await inspect(sessionId)
          setState({ phase: 'confirm', detail })
        } catch (error) {
          setState({ phase: 'error', message: String(error?.message ?? error) })
        }
      }

      const confirm = async () => {
        setState((current) => ({ ...current, phase: 'busy', error: undefined }))
        try {
          const result = await remove(sessionId)
          if (!result?.ok) throw new Error(result?.error ?? 'delete failed')
          setState({ phase: 'idle' })
        } catch (error) {
          setState((current) => ({ ...current, phase: 'confirm', error: String(error?.message ?? error) }))
        }
      }

      const cancel = () => setState({ phase: 'idle' })

      return h(
        React.Fragment,
        null,
        h(
          'button',
          {
            type: 'button',
            title: t('deleteButton'),
            'aria-label': t('deleteButton'),
            onClick: begin,
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: '24px',
              height: '24px',
              padding: 0,
              border: 'none',
              borderRadius: '6px',
              background: 'transparent',
              color: 'inherit',
              cursor: 'pointer',
              opacity: state.phase === 'loading' ? 0.5 : 1,
            },
          },
          h(
            'svg',
            { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': true, fill: 'none' },
            h('path', {
              d: 'M3 4.5h10M6.5 4.5V3.4c0-.5.4-.9.9-.9h1.2c.5 0 .9.4.9.9v1.1M4.6 4.5l.5 8c0 .6.5 1 1 1h3.8c.6 0 1-.5 1-1l.5-8',
              stroke: 'currentColor',
              strokeWidth: 1.3,
              strokeLinecap: 'round',
              strokeLinejoin: 'round',
            }),
          ),
        ),
        state.phase === 'confirm' || state.phase === 'busy'
          ? h(ConfirmDialog, {
            target: { sessionId, displayTitle },
            detail: state.detail,
            busy: state.phase === 'busy',
            error: state.error,
            onCancel: cancel,
            onConfirm: confirm,
          })
          : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.workspaces.session.row.action', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.row.action',
          id: 'dsh-session-delete',
          order: 300,
          label: t('deleteButton'),
        }, DeleteRowAction))

        // 拖拽是全局的：装一次，插件卸载时拆掉。
        ctx.effect(() => installDragMove(), 'dsh-session-delete: drag move')
      },
    }
  },
})