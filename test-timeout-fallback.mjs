/**
 * Offline harness for the failure paths of supervise_loop.
 *
 *   node test-timeout-fallback.mjs
 *
 * Scenario A: the worker never returns (timeout) — the run must stop, must not
 * retry, and must still produce a supervisor review from the files on disk.
 * Scenario B: every in-loop supervisor call fails — the run must still end with
 * a final review instead of an empty report.
 */
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_SUPERVISE_AGENT_TIMEOUT_MS = '300'
process.env.DSH_SUPERVISE_TOTAL_BUDGET_MS = '120000'

const mod = await import('./index.js')

const REVIEW = {
  blocking: false,
  summary: '收尾复查完成：产物可用',
  personas: [{ name: '第一次使用的新手', tried: '按说明打开文件', worked: true }],
  suggestions: [{ priority: 'should', what: '补一份 README', how: '加 3 行说明' }],
  improvements: ['把说明写得更直白'],
}

function makeCtx(dir, calls, behaviour, options = {}) {
  let toolDef
  /** Guards registered by the plugin, so the harness can drive them directly. */
  const guards = []
  const toolNames = options.toolNames || []
  /** Guard verdicts sampled while a reviewer child was live. */
  const guardProbes = []
  const probeFor = options.probeGuardFor

  const ctx = {
    effect(fn) { return fn() },
    tools: {
      register(def) { toolDef = def; return () => {} },
      guard(fn) { guards.push(fn); return () => {} },
      definitions() { return toolNames.map((name) => ({ name })) },
    },
    workingDirectory: { async ensure() { return dir } },
    subagents: {
      async startActivation(spec) {
        calls.push(spec.label)
        if (options.onActivate) options.onActivate(spec)
        const activation = behaviour(spec)
        // A reviewer's identity is registered by runAgent immediately after this
        // call resolves, so the probe has to wait one microtask turn — not for
        // the activation to settle, which happens after the identity is dropped.
        if (probeFor && spec.label === probeFor.label && activation) {
          activation.result = Promise.resolve(activation.result).then(async (settled) => {
            await new Promise((resolve) => setImmediate(resolve))
            for (const probe of probeFor.tools) {
              const denied = guards.some((guard) => Boolean(guard({
                name: probe,
                arguments: probeFor.args || {},
                agent: { id: probeFor.childId },
              })))
              guardProbes.push({ tool: probe, denied })
            }
            return settled
          })
          activation.result.catch(() => {})
        }
        return activation
      },
    },
  }
  return { ctx, getTool: () => toolDef, guards, guardProbes }
}

const completed = (structured, childId) => ({
  childId: childId || 'child-default',
  result: Promise.resolve({ stopReason: 'completed', output: [], structured }),
  dispose: async () => {},
})

const failed = (reason, childId) => ({
  childId: childId || 'child-default',
  result: Promise.resolve({ stopReason: reason, output: [], diagnostic: reason }),
  dispose: async () => {},
})

async function run(name, behaviour, expect) {  const dir = await mkdtemp(join(tmpdir(), 'supervise-'))
  const calls = []
  const { ctx, getTool, guards, guardProbes } = makeCtx(dir, calls, behaviour, expect)
  mod.apply(ctx)
  const started = Date.now()
  const value = await getTool().execute(
    {
      goal: '建一个小工具',
      supervisor: '按新手身份试用',
      maxRounds: expect.maxRounds,
      questions: expect.questions,
      serializeJudges: expect.serializeJudges,
    },
    { agent: { id: 'fake' }, signal: new AbortController().signal },
  )
  const elapsed = Date.now() - started
  // The tool's model-facing render is a separate code path from REPORT.md; a
  // crash there fails the whole call even when the run itself succeeded, so it
  // is exercised on every scenario.
  let rendered = null
  let renderError = null
  try {
    rendered = getTool().output.render({}, value)
  } catch (error) {
    renderError = error instanceof Error ? error.message : String(error)
  }
  const report = await readFile(join(value.runDir, 'REPORT.md'), 'utf8')
  const state = await readFile(join(value.runDir, 'STATE.md'), 'utf8')
  const stateLines = state.split('\n').filter((line) => line.startsWith('terminal_state:'))

  const checks = [
    ['终态符合预期', value.terminalState === expect.state],
    [`工具输出能渲染${renderError ? `（实际报错：${renderError}）` : ''}`, renderError === null && Array.isArray(rendered) && rendered.length > 0],
    ['STATE.md 只有一处 terminal_state', stateLines.length === 1],
    ['STATE.md 的终态与返回值一致', (stateLines[0] || '').trim() === `terminal_state: ${value.terminalState}`],
    ...(expect.finalReview === undefined
      ? []
      : [[
        expect.finalReview ? '跑了收尾复查' : '没有多余的收尾复查',
        calls.includes('supervisor final') === expect.finalReview,
      ]]),
    ...(expect.allowEmptySuggestions ? [] : [['建议不为空', Array.isArray(value.suggestions) && value.suggestions.length > 0]]),
    ['使用者反馈不为空', Array.isArray(value.personas) && value.personas.length > 0],
    ...(expect.finalReview
      ? [['轮次里有收尾复查', value.rounds.some((r) => String(r.note).startsWith('收尾复查'))]]
      : []),
    [`REPORT.md 含「${expect.reportText}」`, report.includes(expect.reportText)],
    ['没有卡死', elapsed < 5000],
    ...(expect.workerCalls === undefined
      ? []
      : [[`worker 只调用了 ${expect.workerCalls} 次`, calls.filter((c) => c.startsWith('worker')).length === expect.workerCalls]]),
    ...(expect.judgePersonas === undefined
      ? []
      : [[`评审者 ${expect.judgePersonas} 位`, (value.personas || []).length === expect.judgePersonas]]),
    ...(expect.judgeSuggestions === undefined
      ? []
      : [[`合并后建议 ${expect.judgeSuggestions} 条`, (value.suggestions || []).length === expect.judgeSuggestions]]),
    ...(expect.soleJudgeName === undefined
      ? []
      : [[`仅存的评审者仍叫「${expect.soleJudgeName}」`, (value.personas || [])[0]?.name === expect.soleJudgeName]]),
    ...(expect.questions === undefined
      ? []
      : [[
        `问题 ${expect.questions.length} 条都被处理`,
        Array.isArray(value.questions) && value.questions.length === expect.questions.length,
      ]]),
    ...(expect.expectSerial === undefined
      ? []
      : [[
        expect.expectSerial ? '评审已串行' : '评审仍并行',
        Boolean(value.reviewMode && value.reviewMode.serial) === expect.expectSerial,
      ]]),
    ...(expect.detectScreen === undefined
      ? []
      : [[
        expect.detectScreen ? '检测到屏幕控制工具' : '未检测到屏幕控制工具',
        Boolean(value.reviewMode && value.reviewMode.screenControl) === expect.detectScreen,
      ]]),
    ...(expect.guardProbe === undefined
      ? []
      : [[
        `评审者写文件被拦截：${expect.guardProbe.denyTool}`,
        guardProbes.some((p) => p.tool === expect.guardProbe.denyTool && p.denied),
      ], [
        `评审者仍可读：${expect.guardProbe.allowTool}`,
        guardProbes.some((p) => p.tool === expect.guardProbe.allowTool && !p.denied),
      ]]),
  ]

  console.log(`\n[${name}] calls: ${calls.join(' -> ')} | elapsed ${elapsed}ms`)
  if (guardProbes.length) console.log('  guardProbes:', JSON.stringify(guardProbes))
  let failedChecks = 0
  for (const [label, ok] of checks) {
    if (!ok) failedChecks += 1
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`)
  }
  return failedChecks
}

const failures = []

failures.push(await run(
  'A 超时',
  (spec) => (spec.label.startsWith('worker')
    ? { result: new Promise(() => {}), dispose: async () => {} }
    : completed(REVIEW)),
  {
    maxRounds: 3,
    state: 'STUCK',
    workerCalls: 1,
    finalReview: true,
    reportText: '补一份 README',
  },
))

failures.push(await run(
  'B 评审失败',
  (spec) => (spec.label === 'supervisor final' ? completed(REVIEW) : spec.label.startsWith('worker') ? completed({ summary: '建好了' }) : failed('error')),
  { maxRounds: 1, state: 'MAX_ROUNDS_REACHED', finalReview: true, reportText: '补一份 README' },
))

failures.push(await run(
  'C 并行评审',
  (spec) => {
    const label = spec.label
    if (label.startsWith('worker')) return completed({ summary: '建好了 note.txt', changed: [{ path: 'note.txt' }] })
    if (label.startsWith('judge planner')) return completed({ judges: [{ role: '新手', focus: '能不能打开' }, { role: '同事', focus: '说明够不够' }] })
    if (label === 'judge r1.1') return completed({
      worked: true, tried: '双击打开', friction: '说明太短',
      suggestions: [{ priority: 'should', what: '补两句说明', how: '加两行', evidence: '第 1 行' }],
      improvements: [], blocking: false, summary: '新手可用',
    })
    if (label === 'judge r1.2') return completed({
      worked: true, tried: '照着复用', friction: '路径写死',
      suggestions: [{ priority: 'should', what: '路径改成相对', how: '用 .\\' }],
      improvements: [], blocking: false, summary: '同事可用',
    })
    if (label.startsWith('judge merge')) return completed({
      blocking: false, summary: '两位评审都通过，两条建议已合并',
      suggestions: [
        { priority: 'should', what: '补两句说明', how: '加两行', evidence: '第 1 行' },
        { priority: 'should', what: '路径改成相对', how: '用 .\\' },
      ],
      improvements: ['统一说明风格'],
    })
    return failed('unexpected label')
  },
  { maxRounds: 1, state: 'APPROVED', workerCalls: 1, judgePersonas: 2, judgeSuggestions: 2, finalReview: false, reportText: '补两句说明' },
))

failures.push(await run(
  'D 使用者受阻但汇总说通过',
  (spec) => {
    const label = spec.label
    if (label.startsWith('worker')) return completed({ summary: '建好了 note.txt', changed: [{ path: 'note.txt' }] })
    if (label.startsWith('judge planner')) return completed({ judges: [{ role: '新手', focus: '能不能打开' }] })
    if (label === 'judge r1.1') return completed({
      worked: false, tried: '按说明打开', friction: '说明是错的，打不开',
      suggestions: [{ priority: 'should', what: '修说明', how: '改成正确命令' }],
      improvements: [], blocking: false, summary: '新手没能走通',
    })
    if (label.startsWith('judge merge')) return completed({
      blocking: false, summary: '评审认为只是文档瑕疵',
      suggestions: [{ priority: 'should', what: '修说明', how: '改成正确命令' }],
      improvements: [],
    })
    return failed('unexpected label')
  },
  { maxRounds: 1, state: 'MAX_ROUNDS_REACHED', workerCalls: 1, finalReview: false, reportText: '修说明' },
))

failures.push(await run(
  'E 一位评审失败后角色不串位',
  (spec) => {
    const label = spec.label
    if (label.startsWith('worker')) return completed({ summary: '建好了 note.txt', changed: [{ path: 'note.txt' }] })
    if (label.startsWith('judge planner')) return completed({ judges: [{ role: '新手', focus: '能不能打开' }, { role: '同事', focus: '说明够不够' }] })
    if (label === 'judge r1.1') return failed('error')
    if (label === 'judge r1.2') return completed({
      worked: true, tried: '照着复用', friction: '无',
      suggestions: [], improvements: [], blocking: false, summary: '同事可用',
    })
    if (label.startsWith('judge merge')) return completed({
      blocking: false, summary: '只有一位评审返回', suggestions: [], improvements: [],
    })
    return failed('unexpected label')
  },
  { maxRounds: 1, state: 'APPROVED', workerCalls: 1, soleJudgeName: '同事', finalReview: false, reportText: '# 监管报告', allowEmptySuggestions: true },
))

failures.push(await run(
  'F 漏答点名问题被判阻塞',
  (spec) => {
    const label = spec.label
    if (label.startsWith('worker')) return completed({ summary: '做完了', changed: [{ path: 'a.txt' }] })
    if (label.startsWith('judge planner')) return completed({ judges: [{ role: '审阅者', focus: '按清单作答' }] })
    if (label === 'judge r1.1') return completed({
      worked: true, tried: '看图', friction: '无',
      // Answers Q1 only; Q2 is silently dropped, which the loop must catch.
      answers: [{ id: 'Q1', answer: '看到 18 个元素' }],
      suggestions: [{ priority: 'nice', what: '微调间距', how: '改成 8px' }],
      improvements: [], blocking: false, summary: '基本可用',
    })
    if (label.startsWith('judge merge')) return completed({
      blocking: false, summary: '评审认为没问题',
      answers: [{ id: 'Q1', answer: '看到 18 个元素' }],
      suggestions: [], improvements: [],
    })
    return failed('unexpected label')
  },
  {
    maxRounds: 1,
    state: 'MAX_ROUNDS_REACHED',
    workerCalls: 1,
    finalReview: false,
    reportText: '未回答的问题：Q2',
    questions: ['屏幕上有几个独立元素？', '这个界面算不算简约？'],
    allowEmptySuggestions: true,
  },
))

failures.push(await run(
  'G 有屏幕控制工具时自动串行评审',
  (spec) => {
    const label = spec.label
    if (label.startsWith('worker')) return completed({ summary: '建好了页面', changed: [{ path: 'index.html' }] })
    if (label.startsWith('judge planner')) return completed({ judges: [{ role: '新手', focus: '看得懂吗' }, { role: '审阅者', focus: '简约吗' }] })
    if (label === 'judge r1.1') return completed({
      worked: true, tried: '点了开始按钮', friction: '无',
      suggestions: [{ priority: 'nice', what: '按钮太多', how: '收起次要操作' }],
      improvements: [], blocking: false, summary: '能用',
    }, 'child-a')
    if (label === 'judge r1.2') return completed({
      worked: true, tried: '量了间距', friction: '无',
      suggestions: [{ priority: 'nice', what: '间距太紧', how: '改成 8px' }],
      improvements: [], blocking: false, summary: '可用',
    }, 'child-b')
    if (label.startsWith('judge merge')) return completed({
      blocking: false, summary: '两位都通过',
      suggestions: [
        { priority: 'nice', what: '按钮太多', how: '收起次要操作' },
        { priority: 'nice', what: '间距太紧', how: '改成 8px' },
      ],
      improvements: [],
    })
    return failed('unexpected label')
  },
  {
    maxRounds: 1,
    state: 'APPROVED',
    workerCalls: 1,
    finalReview: false,
    reportText: '按钮太多',
    toolNames: ['mcp__wincu__windows_computer_use_click', 'read_image'],
    expectSerial: true,
    detectScreen: true,
  },
))

failures.push(await run(
  'H 无屏幕控制工具时保持并行',
  (spec) => {
    const label = spec.label
    if (label.startsWith('worker')) return completed({ summary: '建好了脚本', changed: [{ path: 'a.py' }] })
    if (label.startsWith('judge planner')) return completed({ judges: [{ role: '新手', focus: '跑得起来吗' }] })
    if (label === 'judge r1.1') return completed({
      worked: true, tried: '跑了脚本', friction: '无',
      suggestions: [{ priority: 'nice', what: '加个说明', how: '补 README' }],
      improvements: [], blocking: false, summary: '能跑',
    }, 'child-c')
    if (label.startsWith('judge merge')) return completed({
      blocking: false, summary: '通过',
      suggestions: [{ priority: 'nice', what: '加个说明', how: '补 README' }],
      improvements: [],
    })
    return failed('unexpected label')
  },
  {
    maxRounds: 1,
    state: 'APPROVED',
    workerCalls: 1,
    finalReview: false,
    reportText: '加个说明',
    toolNames: ['read', 'pwsh', 'read_image'],
    expectSerial: false,
    detectScreen: false,
  },
))

failures.push(await run(
  'I 评审者写文件被硬拦截',
  (spec) => {
    const label = spec.label
    if (label.startsWith('worker')) return completed({ summary: '建好了', changed: [{ path: 'a.txt' }] })
    if (label.startsWith('judge planner')) return completed({ judges: [{ role: '新手', focus: '能不能用' }] })
    if (label === 'judge r1.1') return completed({
      worked: true, tried: '看了一眼', friction: '无',
      suggestions: [{ priority: 'nice', what: '微调', how: '改一行' }],
      improvements: [], blocking: false, summary: '可用',
    }, 'judge-child-1')
    if (label.startsWith('judge merge')) return completed({
      blocking: false, summary: '通过',
      suggestions: [{ priority: 'nice', what: '微调', how: '改一行' }],
      improvements: [],
    })
    return failed('unexpected label')
  },
  {
    maxRounds: 1,
    state: 'APPROVED',
    workerCalls: 1,
    finalReview: false,
    reportText: '微调',
    // The reviewer must not be able to write, but must be able to read and drive.
    probeGuardFor: { label: 'judge r1.1', childId: 'judge-child-1', tools: ['write', 'read', 'pwsh'] },
    guardProbe: { denyTool: 'write', allowTool: 'read' },
  },
))

const total = failures.reduce((sum, n) => sum + n, 0)
process.exitCode = total ? 1 : 0
