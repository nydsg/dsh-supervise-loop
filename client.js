/**
 * Client half of dsh-supervise-loop.
 *
 * A compact "监管" control sits at the bottom-right of the composer. It opens a
 * panel (below the composer) where the human writes the reviewer brief — the
 * end users the supervisor sub-agent should act as. Pressing 运行 takes the
 * text currently typed in the main composer as the worker's goal and submits
 * one instruction, so the agent calls supervise_loop with both briefs.
 *
 * Plain ModuleLoader module: no build step, React from the browser module table.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-supervise-loop',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const DEFAULT_BRIEF =
      '请扮演这个产物未来的真实使用者，至少两类：\n' +
      '1. 第一次接触它的新手：只按说明操作，看能不能顺利跑起来。\n' +
      '2. 有明确任务的老手：拿一个真实场景去用它，看结果对不对。\n' +
      '分别记录试了什么、卡在哪，然后给出按严重程度排序的修改建议。'

    // One shared, session-scoped panel state: the button lives in the composer
    // row, the editor lives in the dock below it.
    const store = {
      open: false,
      brief: DEFAULT_BRIEF,
      status: '',
      sessionId: '',
      listeners: new Set(),
    }

    function notify() {
      for (const listener of store.listeners) listener()
    }

    function patch(next) {
      Object.assign(store, next)
      notify()
    }

    function briefKey(sessionId) {
      return 'dsh.supervise-loop.brief:' + (sessionId || 'global')
    }

    function loadBrief(sessionId) {
      try {
        const saved = window.localStorage.getItem(briefKey(sessionId))
        if (saved !== null) return saved
      } catch {
        // ignore storage failure
      }
      return DEFAULT_BRIEF
    }

    function saveBrief(sessionId, brief) {
      try {
        window.localStorage.setItem(briefKey(sessionId), brief)
      } catch {
        // ignore storage failure
      }
    }

    function useStore() {
      const [, force] = React.useState(0)
      React.useEffect(() => {
        const listener = () => force((value) => value + 1)
        store.listeners.add(listener)
        return () => { store.listeners.delete(listener) }
      }, [])
      return store
    }

    const styles = {
      button: (active) => ({
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        padding: '4px 9px',
        borderRadius: '999px',
        border: '1px solid ' + (active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'),
        background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
        color: active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
        font: 'inherit',
        fontSize: '12px',
        lineHeight: 1.2,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      }),
      dot: (active) => ({
        width: '6px',
        height: '6px',
        borderRadius: '50%',
        background: active ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l2)',
      }),
      panel: {
        position: 'absolute',
        right: '0',
        bottom: 'calc(100% + 8px)',
        zIndex: 30,
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
        width: '420px',
        maxWidth: 'calc(100vw - 48px)',
        padding: '10px 12px',
        borderRadius: '10px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-1)',
        boxShadow: '0 12px 32px rgba(0, 0, 0, 0.28)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '13px',
        boxSizing: 'border-box',
      },
      head: { display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap' },
      title: { fontWeight: 600, fontSize: '13px' },
      hint: { color: 'var(--dsw-alias-label-secondary)', fontSize: '11px', lineHeight: 1.4 },
      textarea: {
        width: '100%',
        minHeight: '96px',
        resize: 'vertical',
        padding: '8px 10px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        lineHeight: 1.5,
        outline: 'none',
        boxSizing: 'border-box',
      },
      foot: { display: 'flex', alignItems: 'center', gap: '8px' },
      primary: {
        padding: '6px 14px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-brand-primary)',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
        font: 'inherit',
        fontWeight: 600,
        cursor: 'pointer',
      },
      ghost: {
        padding: '6px 12px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        font: 'inherit',
        cursor: 'pointer',
      },
      status: { color: 'var(--dsw-alias-label-secondary)', fontSize: '11px' },
    }

    /** The composer-row control. */
    function SuperviseButton(props) {
      const state = useStore()
      const sessionId = props.sessionId
      const active = state.open
      return h(
        'button',
        {
          type: 'button',
          title: '监管：让一个独立的子代理扮演使用者试用成品',
          'aria-expanded': active,
          style: styles.button(active),
          onClick: () => {
            const nextOpen = !state.open
            patch({
              open: nextOpen,
              sessionId: sessionId || '',
              brief: loadBrief(sessionId),
              status: '',
            })
          },
        },
        h('span', { style: styles.dot(active) }),
        '监管',
      )
    }

    /** The editor panel, rendered under the composer so nothing clips it. */
    function SupervisePanel(props) {
      const state = useStore()
      const { useInput, inputActions, sessionId } = props
      const draft = useInput ? useInput((value) => value.draft) : ''
      if (!state.open) return null

      const run = () => {
        const goal = String(draft || '').trim()
        if (goal === '') {
          patch({ status: '先在主输入框里写工作任务，再点运行' })
          return
        }
        if (!inputActions) {
          patch({ status: '当前会话没有输入框' })
          return
        }
        const brief = String(state.brief || '').trim()
        saveBrief(sessionId, state.brief)
        const text = [
          '用 supervise_loop 运行一次，中途不要问我。',
          '跑完就把结果整理给我；不管它有没有阻塞问题，都不要自己再调用一次。',
          '',
          '参数：',
          'goal = 下面的【工作任务】原文（来自主输入框）；',
          'supervisor = 下面的【监管提示词】原文，不要改写。',
          '',
          '【工作任务】',
          goal,
          '',
          '【监管提示词】',
          brief === '' ? '（未填写：请按第一次接触它的普通使用者来试用并给出建议）' : brief,
        ].join('\n')
        patch({ status: '已提交' })
        inputActions.setDraft(text)
        setTimeout(() => {
          try {
            inputActions.submit()
          } catch (error) {
            patch({ status: '提交失败：' + (error instanceof Error ? error.message : String(error)) })
          }
        }, 60)
      }

      return h(
        'div',
        { style: styles.panel, 'data-supervise-panel': '' },
        h(
          'div',
          { style: styles.head },
          h('span', { style: styles.title }, '监管子代理'),
          h('span', { style: styles.hint }, '它会扮演你指定的使用者去试用成品，把问题和改法交回来；主输入框的内容交给干活的那个子代理。'),
        ),
        h('textarea', {
          style: styles.textarea,
          value: state.brief,
          spellCheck: false,
          'aria-label': '监管提示词',
          placeholder: '写下要让哪些使用者、按什么路径去试用成品',
          onChange: (event) => patch({ brief: event.target.value, status: '' }),
        }),
        h(
          'div',
          { style: styles.foot },
          h('button', { type: 'button', style: styles.primary, onClick: run }, '运行'),
          h(
            'button',
            {
              type: 'button',
              style: styles.ghost,
              onClick: () => { saveBrief(sessionId, state.brief); patch({ open: false, status: '' }) },
            },
            '收起',
          ),
          h('span', { style: styles.status, role: 'status' }, state.status),
        ),
      )
    }

    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
        name: 'conversation.input.right',
        id: 'supervise-loop',
        order: 6,
      }, SuperviseButton)), 'supervise-loop: composer button')

      ctx.effect(() => ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
        name: 'conversation.input.overlay',
        id: 'supervise-loop',
        order: 6,
      }, SupervisePanel)), 'supervise-loop: composer panel')
    }

    return {
      inject: ['slots'],
      apply,
    }
  },
})
