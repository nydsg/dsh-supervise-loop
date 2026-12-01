/**
 * dsh-supervise-loop — a worker builds; a separate supervisor sub-agent uses
 * the result as one or more real users, then reports change suggestions and an
 * improvement plan back to the human.
 *
 * The supervisor is not a scorecard: it must actually exercise the deliverable
 * (run it, read it, click through it), and it never edits it. The worker is the
 * only agent that writes, and it rewrites from the human's brief plus the
 * supervisor's previous suggestions.
 */

import { mkdir, writeFile, appendFile, readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

const PROVIDER = 'spawn'
/** Positive number from the environment, or the fallback. */
function budget(name, fallback) {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 ? value : fallback
}
const TOOL_TIMEOUT_MS = budget('DSH_SUPERVISE_TOOL_TIMEOUT_MS', 60 * 60 * 1000)
/** One worker/supervisor call may not run longer than this. */
const AGENT_TIMEOUT_MS = budget('DSH_SUPERVISE_AGENT_TIMEOUT_MS', 20 * 60 * 1000)
/** The whole run stops starting new rounds after this, whatever the round cap says. */
const TOTAL_BUDGET_MS = budget('DSH_SUPERVISE_TOTAL_BUDGET_MS', 40 * 60 * 1000)
/** Upper bound on parallel reviewers per round. */
const MAX_JUDGES = 3

/**
 * Tool-name fragments that move the real pointer or type into the foreground
 * window. Two reviewers holding these would land each other's clicks in the
 * wrong application, so they must run one at a time.
 */
const POINTER_CONTROL_HINTS = [
  'click',
  'double_click',
  'type_text',
  'keypress',
  'press_key',
  'mouse_',
  'drag',
  'scroll',
  'keyboard_',
  'sendkeys',
]

/**
 * Tool-name fragments that only *read* the screen. A screenshot does not fight
 * for the pointer, so reviewers that only capture can still run in parallel —
 * serializing them would triple the wall clock for no safety gain.
 */
const SCREEN_READ_HINTS = [
  'screenshot',
  'snapshot',
  'accessibility_tree',
  'ocr',
  'capture',
  'read_image',
]

/**
 * Split the calling agent's screen tools into "can take over the pointer" and
 * "can only look". Names are matched loosely because the provider is pluggable:
 * a different CUA backend registers different tool names.
 */
function detectScreenControl(ctx, agent) {
  let names = []
  try {
    const definitions = ctx.tools.definitions(agent)
    names = (definitions || []).map((definition) => String(definition && definition.name || ''))
  } catch {
    return { pointer: false, readOnly: false, evidence: [], pointerTools: [], readTools: [] }
  }
  const lowered = names.map((name) => ({ name, lower: name.toLowerCase() }))
  const pointerTools = lowered
    .filter((entry) => POINTER_CONTROL_HINTS.some((hint) => entry.lower.includes(hint)))
    .map((entry) => entry.name)
  const readTools = lowered
    .filter((entry) => SCREEN_READ_HINTS.some((hint) => entry.lower.includes(hint)))
    .map((entry) => entry.name)
  return {
    // Pointer control is what actually requires serialization.
    pointer: pointerTools.length > 0,
    // Reading alone is enough to call it a screen review, but not to serialize.
    readOnly: pointerTools.length === 0 && readTools.length > 0,
    evidence: [...pointerTools, ...readTools].slice(0, 8),
    pointerTools: pointerTools.slice(0, 6),
    readTools: readTools.slice(0, 6),
  }
}

// ---------------------------------------------------------------- schemas ---

const WORKER_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    changed: {
      type: 'array',
      items: {
        type: 'object',
        properties: { path: { type: 'string' }, what: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      },
    },
    howToUse: { type: 'string' },
    unpassable: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary'],
  additionalProperties: false,
}

const SUPERVISOR_SCHEMA = {
  type: 'object',
  properties: {
    personas: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          goal: { type: 'string' },
          tried: { type: 'string' },
          worked: { type: 'boolean' },
          friction: { type: 'string' },
        },
        required: ['name', 'tried', 'worked'],
        additionalProperties: false,
      },
    },
    answers: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          answer: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['id', 'answer'],
        additionalProperties: false,
      },
    },
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          priority: { type: 'string', enum: ['blocking', 'should', 'nice'] },
          what: { type: 'string' },
          why: { type: 'string' },
          how: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['priority', 'what', 'how'],
        additionalProperties: false,
      },
    },
    improvements: { type: 'array', items: { type: 'string' } },
    blocking: { type: 'boolean' },
    summary: { type: 'string' },
  },
  required: ['suggestions', 'blocking', 'summary'],
  additionalProperties: false,
}

/** One reviewer role the brief is split into, plus the number of parallel judges. */
const JUDGE_PLAN_SCHEMA = {
  type: 'object',
  properties: {
    judges: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          role: { type: 'string' },
          focus: { type: 'string' },
        },
        required: ['role'],
        additionalProperties: false,
      },
    },
  },
  required: ['judges'],
  additionalProperties: false,
}

/** One judge's own attempt and findings. */
const JUDGE_SCHEMA = {
  type: 'object',
  properties: {
    worked: { type: 'boolean' },
    tried: { type: 'string' },
    friction: { type: 'string' },
    answers: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          answer: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['id', 'answer'],
        additionalProperties: false,
      },
    },
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          priority: { type: 'string', enum: ['blocking', 'should', 'nice'] },
          what: { type: 'string' },
          why: { type: 'string' },
          how: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['priority', 'what', 'how'],
        additionalProperties: false,
      },
    },
    improvements: { type: 'array', items: { type: 'string' } },
    blocking: { type: 'boolean' },
    summary: { type: 'string' },
  },
  required: ['suggestions', 'blocking', 'summary'],
  additionalProperties: false,
}

/** The merged verdict, after disagreement resolution. */
const AGGREGATE_SCHEMA = {
  type: 'object',
  properties: {
    answers: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          answer: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['id', 'answer'],
        additionalProperties: false,
      },
    },
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          priority: { type: 'string', enum: ['blocking', 'should', 'nice'] },
          what: { type: 'string' },
          why: { type: 'string' },
          how: { type: 'string' },
          evidence: { type: 'string' },
        },
        required: ['priority', 'what', 'how'],
        additionalProperties: false,
      },
    },
    improvements: { type: 'array', items: { type: 'string' } },
    blocking: { type: 'boolean' },
    summary: { type: 'string' },
  },
  required: ['suggestions', 'blocking', 'summary'],
  additionalProperties: false,
}

// --------------------------------------------------------------- prompts ----

function listText(lines) {
  return lines.length ? lines.map((x) => `- ${x}`).join('\n') : '- 无'
}

function workerPrompt({ goal, round, maxRounds, memory, lastSuggestions, progressPath, progressEvery, questions = [] }) {
  // The required questions decide what the deliverable must actually cover. The
  // worker has to see them verbatim: a worker that has to guess writes something
  // the reviewers cannot score, and no amount of review fixes that.
  const questionBlock = questions.length
    ? [
        '',
        '交付物必须能回答下面这些问题（评审者会逐条打分，答不上来就算不合格）：',
        ...questions.map((q) => `${q.id}. ${q.text}`),
        '',
        '这些问题的原文就在下面，不要自己改写成别的问题，也不要在产物里解释「题目没给清楚」。',
      ]
    : []
  return [
    '你是这个任务里唯一负责写代码/写产物的 worker。一个独立的监管子代理之后会以真实使用者的身份试用你的成果。',
    '',
    '用户交给你的任务（原文，逐字遵守）：',
    goal,
    ...questionBlock,
    '',
    `这是第 ${round}/${maxRounds} 轮。`,
    '',
    '之前几轮试过什么、为什么没解决（不要重复这些死路）：',
    listText(memory),
    '',
    '上一轮监管者提出的修改建议（这一轮要逐条处理；无法处理的在 unpassable 里说明）：',
    lastSuggestions || '- 无（第一轮）',
    '',
    '进度汇报（不要跳过）：',
    `每完成约 ${progressEvery} 个工具步骤，就往 \`${progressPath}\` 追加一行，四段用「 / 」隔开：`,
    '`[第N轮] 正在做… / 已完成… / 接下来… / 卡点…`',
    '用户会实时看这个文件，所以边做边写，不要攒到最后。第一条要在动手干之前写。',
    '写入时务必用 **UTF-8**（PowerShell 里用 `[IO.File]::AppendAllText($p, $t, [Text.UTF8Encoding]::new($false))` 或 `Out-File -Encoding utf8`），不要用会退化成 GBK 的重定向，否则用户看到的是乱码。',
    '',
    '要求：',
    '- 完整实现，不要占位、TODO、桩代码或假数据。做不到就写进 unpassable，不要假装完成。',
    '- 把东西写到工作目录的文件里；产物要真的能被别人打开和运行。',
    '- 在 howToUse 里写清楚：从零开始，别人要怎么一步步把它跑起来、怎么验证自己看到的是对的。',
    '- 只改任务要求的东西，不要顺手重构无关文件。',
    '',
    '按 schema 返回：summary（一句话）、changed、howToUse、unpassable。',
  ].join('\n')
}

function supervisorPrompt({ goal, brief, round, work, cwd, final, questions = [] }) {
  const questionBlock = questions.length
    ? [
        '',
        '用户点名要求逐条回答这些问题，一条都不能少（答不上也要写「无法判定」并说明）：',
        ...questions.map((q) => `${q.id}. ${q.text}`),
        '',
        '在 answers 里按 id 逐条作答。',
      ]
    : []
  return [
    '你是一个监管子代理，不是开发者。你绝对不要修改、创建、删除任何文件。',
    '你的职责：把自己当成这个产物未来的**真实使用者**，真的去用它，然后把问题和改进方案交回给用户。',
    '',
    '用户给你的监管提示词（原文，决定你扮演哪些使用者、重点看什么）：',
    brief,
    '',
    '用户交给 worker 的任务（用于判断产物是否回应了需求）：',
    goal,
    ...questionBlock,
    '',
    `当前工作目录：${cwd}`,
    final
      ? '这是一次收尾复查：worker 没有正常返回（可能超时或被中断）。它的改动通常已经写在磁盘上，请直接检查现有产物。'
      : `这是第 ${round} 轮。worker 这一轮说它做了：`,
    work,
    '',
    '做法（必须真的做，不能只看代码猜）：',
    '1. 按用户提示词里的使用者身份，逐个"扮演"他们：各自想达成什么、会怎么操作。',
    '2. 真的执行：读文件、跑命令、启动程序、按 README/说明走一遍。至少完整走通一个人的路径。',
    '3. 记录每个人的体验：试了什么、成没成、卡在哪。',
    '4. 把问题整理成修改建议，按严重程度排序：',
    '   - blocking：不修就没法用（跑不起来、核心功能缺失、说明是假的）',
    '   - should：能用但明显难受（报错不清楚、步骤绕、边界没处理）',
    '   - nice：锦上添花',
    '5. 每条建议都要有 evidence：你实际看到的输出、报错、文件内容或行号。没有证据的不要写。',
    '6. improvements 里给 2-4 条整体改进方向（不是 bug，是让它更好用）。',
    '',
    '判 blocking 的标准要严：跑不起来、核心目标没实现、文档与实际不符、明显的桩/假实现。',
    '不要因为"还能更好"就判 blocking。',
    '',
    '按 schema 返回：personas、answers（每个问题一条）、suggestions、improvements、blocking、summary。',
  ].join('\n')
}

/** Split the human's reviewer brief into parallel judge roles. */
function judgePlannerPrompt({ goal, brief }) {
  return [
    '把下面这份"监管提示词"拆成 1 到 3 个可以并行执行的评审角色。',
    '每个角色是一个独立的人：身份、在乎什么、会怎么试用。',
    '角色之间要真的不同视角（例如：完全新手 / 有经验的用户 / 负责合规或维护的人），不要重复。',
    '如果提示词只描述了一种人，就只给一个角色；不要为了凑数编造。',
    '',
    '用户任务：',
    goal,
    '',
    '监管提示词（原文）：',
    brief || '（未填写）',
    '',
    '按 schema 返回：judges[{role, focus}]。role 是这个人的身份，focus 是他重点验证什么。',
  ].join('\n')
}

/**
 * How hard the reviewers should dig. The default is `standard`: observe
 * directly, and only measure what would change the verdict. `fast` skips
 * measurement entirely; `deep` allows repeating verification.
 */
const EFFORT_BLOCKS = {
  fast: [
    '',
    '工作方式：**以直接观察为准，快**。',
    '- 看、读、跑一条最短路径就够，不要为了验证一个数字自己写脚本、批量扫描、反复复算。',
    '- 只有直接影响 blocking 判断的数值才值得单独测量，其余的写「看上去 / 目测」即可。',
    '- 一个结论有证据就停，不要为了更精确再验一遍。',
  ],
  standard: [
    '',
    '工作方式：**直接观察优先，只验会改变结论的东西**。',
    '- 先用产物自己的输出、命令回显、文件内容、屏幕画面作证据；这些够支撑结论就不要另起炉灶。',
    '- 只有当某个数字会改变 blocking 判断（例如“算不算达标”）时，才自己去测量它。',
    '- 已经能下结论的数字，不要为了更精确再算一遍；同一个数字不要复算第二次。',
    '- 但**凡是你写下的结论，必须真的验过**：说「按钮点了没反应」就要真点一次，说「文件没被改」就要真查一次。少写几条没关系，写下的每条都要站得住。',
    '- 宁可少写两条建议，也要让写出来的每一条都站得住。',
  ],
  deep: [
    '',
    '工作方式：**可以深挖**。',
    '- 允许写脚本、量像素、跑多组对照来支撑结论。',
    '- 同样地，同一个结论验到能下判断即可，不要重复验证同一件事。',
    '- 值得深挖的场合：两位评审对同一事实说法不一致，或者一个数字直接决定 blocking 与否。',
  ],
}

/**
 * Provenance rules. These cost no extra work and fix the failure that showed up
 * in practice: a number derived from CSS values was written as if it had been
 * measured, and source-code findings were mixed into "what I saw on screen".
 */
const EVIDENCE_RULE = [
  '',
  '证据规则（比速度优先，任何力度都必须遵守）：',
  '- 每个数字都要能说清来源：屏幕上看到的 / 跑命令得到的 / 读源码或按色值推算的。',
  '- 推算出来的数字必须写「约」「估算」或「按 X 推算」，绝对不要写成「实测」。',
  '- 读源码或看 CSS 得到的结论，要注明「查源码可知」，不要混进看图得到的结论里。',
  '- 你写下的每个「实测」背后都必须有一条你真跑过的命令或一次真实操作；没有就改措辞。',
]

function judgePrompt({ role, focus, goal, brief, work, cwd, questions, screenControl, pointer, serial, effort = 'standard', subject }) {
  // Without an explicit subject a reviewer will happily review the worker's own
  // report instead of the product. This block removes the ambiguity.
  const subjectBlock = [
    '',
    '评审对象（只评审这些，别评审别的）：',
    subject || '工作目录里由 worker 产出的东西（下面 worker 自述里有具体文件）。',
    '',
    '特别注意：如果目录里有 `review.md`、`REPORT.md` 这类文件，它们只是 worker 或上一个环节写的**说明文档**，不是被评审的产物本身。',
    '除非上面明确把某个报告列为评审对象，否则不要花时间评价报告写得好不好、结构该怎么改——那是另一个问题。',
  ]
  const questionBlock = questions.length
    ? [
        '',
        '用户点名要求你必须逐条回答下面的问题。这是硬性要求，不是建议：',
        ...questions.map((q) => `${q.id}. ${q.text}`),
        '',
        '每一条都必须在 answers 里给出对应 id 的回答，一条都不能少。',
        '不许改写成你自己的分析框架，不许用评分表代替逐条作答。',
        '答不上来也要写一条「无法判定」并说明为什么，但不能漏。',
        '这些问题的答案来自产物本身，不是来自对报告的讨论。',
      ]
    : []
  const screenBlock = screenControl
    ? [
        '',
        '你有操作这台电脑屏幕的工具（截图、点击、输入）。使用前必须遵守：',
        '- `background` 桌面优先：能不开在你面前的窗口就不要开。',
        '- 只操作这个工作目录里的产物；不要碰用户的其它窗口、聊天软件、邮箱、浏览器标签。',
        '- 绝对不要点击「删除」「卸载」「退出」「关机」「发送」「购买」「支付」这类不可逆动作。',
        '- 不许再派子代理，你要自己动手。',
        pointer
          ? (serial
              ? '- 本轮你和别的评审是**串行**跑的，任何时刻只有你一个人在动屏幕，放心操作。'
              : '- 注意：你有指针控制工具，本轮却按并行执行。操作时保守一些，只动你自己打开的窗口。')
          : '- 你只能看屏幕、不能操作，所以本轮评审是并行的；不要尝试点击或输入。',
        '- 操作完把你实际点了什么写进 tried，把看到的写进 evidence。',
      ].filter(Boolean)
    : []
  return [
    '你是一个监管评审子代理，不是开发者。你绝对不要修改、创建、删除任何文件。',
    `你只扮演这一个使用者：${role}`,
    focus ? `这个人的关注点：${focus}` : '',
    '',
    '用户交给 worker 的任务（判断产物有没有回应需求）：',
    goal,
    '',
    '用户写的监管提示词（供你理解背景，不要照抄成建议）：',
    brief || '（未填写）',
    ...subjectBlock,
    ...questionBlock,
    ...screenBlock,
    '',
    `当前工作目录：${cwd}`,
    `worker 说它做了：`,
    work,
    '',
    '做法（必须真的做，不能只看代码猜）：',
    '1. 以这个身份想清楚：我要用这个产物完成什么？我会先做什么？',
    '2. 真的执行：读文件、跑命令、启动程序、按说明走一遍。至少完整走通一条路径。',
    '3. 记录试了什么、成没成、卡在哪。',
    '4. 只报你这一轮亲眼看到的：每个问题都要有 evidence（输出、报错、文件内容或行号）。没证据的不要写。',
    '5. 严重程度：blocking=不修就没法用；should=能用但难受；nice=锦上添花。',
    ...EVIDENCE_RULE,
    ...(EFFORT_BLOCKS[effort] || []),
    '',
    '只代表你自己这一票，不要替别的评审者发言。',
    '用你被要求使用的语言回答（用户中文就用中文），不要中英混排。',
    questions.length
      ? '按 schema 返回：worked、tried、friction、answers（每个问题一条）、suggestions、improvements、blocking、summary。'
      : '按 schema 返回：worked、tried、friction、suggestions、improvements、blocking、summary。',
  ].filter(Boolean).join('\n')
}

/** Merge several judges' findings, resolving disagreements. */
function aggregatePrompt({ goal, rounds, questions }) {
  const questionBlock = questions.length
    ? [
        '',
        '用户点名的这些问题的最终答案也要在 answers 里给出，按 id 逐条，一条都不能少：',
        ...questions.map((q) => `${q.id}. ${q.text}`),
      ]
    : []
  return [
    '你是评审汇总者。下面是同一次交付上，几位独立评审者各自给出的结论（JSON）。',
    '',
    '用户任务：',
    goal,
    ...questionBlock,
    '',
    `评审者的原始结论：\n${rounds}`,
    '',
    '你的工作：',
    '1. 去重：同一问题的不同措辞合并成一条，保留证据最具体的那份。',
    '2. 删除没有证据支撑的条目。',
    '3. 严重程度冲突时取更严重的一档，并在 why 里注明"评审间有分歧"。',
    '4. 按 必须修 → 应该修 → 可选 排序，每条写清怎么改。',
    '5. blocking 只有在存在"不修就没法用"的问题时才为 true。',
    '6. improvements 汇总成 2-4 条整体方向，合并重复的。',
    '',
    '证据校对（不要跳过）：',
    '- 检查每条建议里的数字：推算出来的数字如果被写成了「实测」，把它改成「约」或「估算」，或直接删掉这个数字。',
    '- 把「读源码/CSS 才知道」的结论与「看图/操作才知道」的结论分开表述，不要混成一条。',
    '- 两位评审给出互相矛盾的数字时，不要随便选一个：保留双方并注明「评审间数字不一致」，或删掉该数字只保留结论。',
    '- 宁可少一条建议，也不要保留一条证据经不起查的建议。',
    '',
    '按 schema 返回：suggestions、improvements、blocking、summary（一两句话说明整体判断和分歧点）。',
  ].join('\n')
}

// --------------------------------------------------------------- helpers ----

/**
 * Normalise the caller's question list: a string array becomes Q1..Qn.
 * Ids are preserved when the caller supplies objects with an `id`.
 */
function normaliseQuestions(raw) {
  if (!Array.isArray(raw)) return []
  return raw
    .map((entry, index) => {
      if (typeof entry === 'string') {
        const text = entry.trim()
        return text ? { id: `Q${index + 1}`, text } : null
      }
      if (entry && typeof entry === 'object') {
        const text = typeof entry.text === 'string' ? entry.text.trim() : ''
        if (!text) return null
        const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `Q${index + 1}`
        return { id, text }
      }
      return null
    })
    .filter(Boolean)
}

/**
 * Which required questions a round left unanswered. A judge answers its own
 * list; the merge covers whatever the judges produced, so an answer counts when
 * either layer carries it.
 */
function missingQuestions(questions, ...answerSets) {
  if (!questions.length) return []
  const answered = new Set()
  for (const set of answerSets) {
    if (!Array.isArray(set)) continue
    for (const entry of set) {
      if (!entry || typeof entry.id !== 'string') continue
      const answer = typeof entry.answer === 'string' ? entry.answer.trim() : ''
      if (answer) answered.add(entry.id.trim())
    }
  }
  return questions.filter((q) => !answered.has(q.id))
}

function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/**
 * Tools a reviewer must never reach: anything that writes, deletes, moves or
 * rewrites the workspace. The prompt already says "never edit", but a prompt is
 * a request; a guard is a wall. Screen control stays allowed — driving the
 * product is the whole point of a reviewer — and is covered by the allowlist in
 * `cuaGuard`.
 */
const JUDGE_DENY_TOOLS = [
  'write',
  'edit',
  'apply_patch',
  'create_file',
  'delete_file',
  'move_file',
  'rename_file',
  'notebook_edit',
]

/**
 * Applications a reviewer may never touch, matched against a tool name or a
 * launch target. These are the ways a click-through reviewer could lose real
 * work: deleting it, sending it, paying for it, or closing the machine down.
 */
const JUDGE_DENY_ACTIONS = [
  'launch_app',
  'uninstall',
  'shutdown',
  'restart',
  'delete',
  'remove',
  'send_mail',
  'send_message',
  'purchase',
  'checkout',
  'pay',
]

/** Is this call one a reviewer must be stopped from making? */
function judgeDenial(toolName, args) {
  const name = String(toolName || '').toLowerCase()
  const bare = name.includes('__') ? name.slice(name.lastIndexOf('__') + 2) : name
  if (JUDGE_DENY_TOOLS.some((denied) => bare === denied || bare.endsWith(`_${denied}`))) {
    return `评审者只能读和试，不能写入或修改文件（${toolName}）`
  }
  if (JUDGE_DENY_ACTIONS.some((denied) => bare.includes(denied))) {
    return `评审者不能执行这个动作：${toolName}`
  }
  // A launch target is the other way to open something dangerous: the tool name
  // may be generic while the argument names the application.
  const target = args && typeof args === 'object'
    ? String(args.target || args.app || args.command || '').toLowerCase()
    : ''
  if (target && JUDGE_DENY_ACTIONS.some((denied) => target.includes(denied))) {
    return `评审者不能启动这个程序：${target}`
  }
  return undefined
}

/**
 * Agent ids that are currently acting as reviewers. A global guard consults this
 * set, because `ctx.tools.restrict()` only masks the calling scope and a spawned
 * child builds its own scope instead of inheriting the parent's masks.
 */
const judgeAgentIds = new Set()

/** Deterministic merge used when the aggregation agent is unavailable. */
function mergeJudges(values, personas) {
  const rank = { blocking: 3, should: 2, nice: 1 }
  const byKey = new Map()
  for (const value of values) {
    for (const suggestion of value.suggestions || []) {
      if (!suggestion || typeof suggestion.what !== 'string') continue
      const key = suggestion.what.trim().toLowerCase()
      const prev = byKey.get(key)
      if (!prev) {
        byKey.set(key, suggestion)
        continue
      }
      if ((rank[suggestion.priority] || 0) > (rank[prev.priority] || 0)) {
        byKey.set(key, { ...prev, priority: suggestion.priority, why: prev.why || suggestion.why })
      }
    }
  }
  const improvements = [...new Set(values.flatMap((value) => value.improvements || []))]
  return {
    suggestions: [...byKey.values()],
    improvements: improvements.slice(0, 4),
    blocking: values.some((value) => value.blocking === true),
    summary: values.map((value) => value.summary).filter(Boolean).join(' / '),
    personas,
  }
}

function parseJson(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    return JSON.parse(trimmed.slice(start, end + 1))
  } catch {
    return null
  }
}

/**
 * Cheap directory snapshot: path → size+mtime. A timeout can then tell "did
 * nothing" apart from "finished the work but never reported it".
 */
async function snapshotDir(dir) {
  const seen = new Map()
  const walk = async (current) => {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '__pycache__') continue
        await walk(full)
        continue
      }
      try {
        const info = await stat(full)
        seen.set(full, `${info.size}:${info.mtimeMs}`)
      } catch {
        // A file that vanished mid-scan is simply absent from the snapshot.
      }
    }
  }
  await walk(dir)
  return seen
}

/** Files that appeared or changed between two snapshots. */
function diffDir(before, after) {
  if (!before || !after) return []
  const changed = []
  for (const [file, stamp] of after) {
    if (before.get(file) !== stamp) changed.push(file)
  }
  return changed
}

async function runAgent(ctx, { parent, signal, label, prompt, schema, cwd, timeoutMs, asJudge, watchDir }) {
  const controller = new AbortController()
  const forwardAbort = () => controller.abort(signal.reason)
  signal.addEventListener('abort', forwardAbort, { once: true })
  const limit = timeoutMs ?? AGENT_TIMEOUT_MS
  let timedOut = false
  // Snapshot before the call so a timeout can tell "did nothing" from
  // "finished the work but never reported".
  const before = watchDir ? await snapshotDir(watchDir) : null

  let activation
  let timer
  try {
    activation = await ctx.subagents.startActivation({
      provider: PROVIDER,
      label,
      prompt: [{ type: 'text', text: prompt }],
      parent,
      signal: controller.signal,
      delivery: 'parent',
      maxDepth: 1,
      cwd,
      outputSchema: schema,
    })
    // Register the child as a reviewer so the global guard can refuse its writes.
    // The child id is only known after the activation starts.
    if (asJudge && activation && activation.childId) judgeAgentIds.add(activation.childId)
    // Race the child against the deadline: a child that ignores the abort must
    // not keep the round (and the whole run) waiting.
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort(new Error('agent-timeout'))
        reject(new Error('agent-timeout'))
      }, limit)
    })
    const settled = Promise.resolve(activation.result)
    settled.catch(() => {})
    const result = await Promise.race([settled, deadline])
    if (!result || result.stopReason !== 'completed') {
      // Preserve everything we can about the failure. A bare "error" three
      // letters long made judge failures undiagnosable: the diagnostic and the
      // child's partial output were dropped, so the run log could not say why.
      const diagnostic = result && result.diagnostic
      const partial = textOf(result && result.output).trim()
      return {
        value: null,
        text: partial,
        error: [diagnostic, partial.slice(0, 300)].filter(Boolean).join(' :: ') || (result && result.stopReason) || 'no result',
      }
    }
    const text = textOf(result.output)
    const value = result.structured != null ? result.structured : parseJson(text)
    return { value, text, error: value == null ? 'structured output missing' : null }
  } catch (error) {
    if (timedOut) {
      // A timeout is not proof of failure: the child may have written its
      // deliverable and simply not returned in time. Report that honestly
      // instead of pretending nothing happened.
      const after = watchDir ? await snapshotDir(watchDir) : null
      const produced = diffDir(before, after)
      return {
        value: null,
        text: '',
        error: produced.length
          ? `agent timed out after writing ${produced.length} file(s): ${produced.slice(0, 3).join(', ')}`
          : 'agent timed out and was stopped',
        timedOut: true,
        produced,
      }
    }
    return { value: null, text: '', error: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', forwardAbort)
    if (activation) {
      if (activation.childId) judgeAgentIds.delete(activation.childId)
      await activation.dispose().catch(() => {})
    }
  }
}

/**
 * Read the worker's progress log. The worker writes it with whatever tool it
 * likes, and a Windows PowerShell default is GBK, so the bytes are sniffed
 * instead of assuming UTF-8 — otherwise the log shows up as mojibake.
 */
async function readProgress(runDir) {
  try {
    const bytes = await readFile(join(runDir, 'PROGRESS.md'))
    return decodeText(bytes)
      .split('\n')
      .map((line) => line.trim())
      // Skip the file header and its goal line: only the worker's own notes count.
      .filter((line) => line && !line.startsWith('#') && !line.startsWith('goal:'))
      .slice(-40)
  } catch {
    return []
  }
}

/** Decode text bytes: UTF-8 when valid (BOM or not), GBK for legacy Windows output. */
function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes)
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3))
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    try {
      return new TextDecoder('gbk').decode(bytes)
    } catch {
      return new TextDecoder('utf-8').decode(bytes)
    }
  }
}

/** One line, no markup characters that would break a Markdown table. */
function noNewline(text) {
  return String(text || '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|')
}

/** Collapse multi-line agent prose so a Markdown list item stays one item. */
function oneLine(text, max = 600) {
  const flat = String(text || '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function slugOf(text) {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return slug || 'run'
}

function stamp() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

const PRIORITY_LABEL = { blocking: '必须修', should: '应该修', nice: '可选' }

function formatResult(value) {
  const lines = [`terminalState: ${value.terminalState}`]
  if (value.reason) lines.push(`reason: ${value.reason}`)
  if (value.runDir) lines.push(`runDir: ${value.runDir}`)
  if (value.reviewMode) {
    const mode = value.reviewMode
    const why = mode.pointerControl
      ? '（检测到指针控制工具，为免抢鼠标而串行）'
      : mode.readOnlyScreen
        ? '（只能截屏，互不干扰，保持并行）'
        : ''
    lines.push(`评审方式: ${mode.serial ? '串行' : '并行'}${why}${mode.effort ? `｜力度：${mode.effort}` : ''}`)
    if (mode.screenTools && mode.screenTools.length) {
      lines.push(`屏幕工具: ${mode.screenTools.join('、')}`)
    }
  }

  const questions = Array.isArray(value.questions) ? value.questions : []
  const answers = Array.isArray(value.answers) ? value.answers : []
  if (questions.length) {
    lines.push('', '问题逐条作答：')
    for (const q of questions) {
      const hit = answers.find((a) => a && String(a.id).trim() === q.id)
      lines.push(`  ${q.id}. ${oneLine(q.text, 120)}`)
      lines.push(hit ? `      → ${oneLine(hit.answer, 400)}` : '      → （未回答）')
    }
  }

  if (Array.isArray(value.personas) && value.personas.length) {
    lines.push('', '监管者以使用者身份试用：')
    for (const p of value.personas) {
      lines.push(`  ${p.worked ? '通过' : '受阻'} · ${p.name} — 试了：${oneLine(p.tried)}`)
      if (p.friction) lines.push(`      ${p.worked ? '备注' : '卡点'}：${oneLine(p.friction)}`)
    }
  }

  if (Array.isArray(value.suggestions) && value.suggestions.length) {
    lines.push('', '修改建议：')
    for (const s of value.suggestions) {
      lines.push(`  [${PRIORITY_LABEL[s.priority] || s.priority}] ${s.what}`)
      if (s.how) lines.push(`      怎么改：${s.how}`)
      if (s.evidence) lines.push(`      依据：${s.evidence}`)
    }
  }

  if (Array.isArray(value.improvements) && value.improvements.length) {
    lines.push('', '改进方案：')
    for (const item of value.improvements) lines.push(`  - ${item}`)
  }

  if (Array.isArray(value.rounds) && value.rounds.length) {
    lines.push('', '轮次：')
    for (const row of value.rounds) {
      lines.push(`  ${row.round}. ${row.blocking ? '仍有阻塞问题' : '无阻塞'} — ${row.note || ''}`)
    }
  }

  if (questions.length) {
    const missing = questions.filter((q) => !answers.some((a) => a && String(a.id).trim() === q.id))
    lines.push(
      '',
      missing.length
        ? `未回答的问题：${missing.map((q) => q.id).join('、')}`
        : '所有点名的问题都已作答。',
    )
  }

  if (Array.isArray(value.progress) && value.progress.length) {
    lines.push('', '进度日志（最后几条，完整见 PROGRESS.md）：')
    for (const line of value.progress.slice(-12)) lines.push(`  ${line}`)
  }

  lines.push(
    '',
    '本次监督已结束。不要再调用 supervise_loop，也不要自行再开一轮；把上面的使用者反馈、修改建议和改进方案整理成给用户的结论。',
  )

  return lines.join('\n')
}

// ------------------------------------------------------------- the loop -----

async function supervise(ctx, args, exec) {
  const goal = String(args.goal || '').trim()
  if (!goal) throw new Error('goal is required')
  const brief = String(args.supervisor || '').trim()
  const maxRounds = clamp(Number(args.maxRounds) || 3, 1, 6)
  const progressEvery = clamp(Number(args.progressEvery) || 10, 3, 50)
  /** Reviewer questions the loop must see answered before it may approve. */
  const questions = normaliseQuestions(args.questions)
  /**
   * How hard reviewers dig. `fast` and `standard` both discourage self-built
   * measurement rigs, which dominated long runs: a reviewer writing its own
   * pixel-scanning script and re-running it four times is thorough but slow.
   */
  const reviewEffort = ['fast', 'standard', 'deep'].includes(args.reviewEffort)
    ? args.reviewEffort
    : 'standard'
  /**
   * What the reviewers must evaluate. Without it they tend to review the
   * worker's own report instead of the product it describes.
   */
  const subject = String(args.subject || '').trim()
  const signal = exec.signal
  const parent = exec.agent
  if (!parent) throw new Error('supervise_loop must run inside an agent step')

  const cwd = await ctx.workingDirectory.ensure(parent, signal)
  const runDir = join(cwd, '.supervise-loop', `${stamp()}-${slugOf(goal)}`)
  await mkdir(runDir, { recursive: true })
  await writeFile(
    join(runDir, 'STATE.md'),
    `# Supervise-loop run\n\nstarted: ${new Date().toISOString()}\nterminal_state: RUNNING\nmax_rounds: ${maxRounds}\n\n## Goal\n\n${goal}\n\n## Supervisor brief\n\n${brief || '(未提供，按普通使用者视角审查)'}${questions.length ? `\n\n## Required questions\n\n${questions.map((q) => `- ${q.id}. ${q.text}`).join('\n')}` : ''}\n\n## Round log\n| round | blocking | note |\n|---|---|---|\n`,
    'utf8',
  )
  await writeFile(join(runDir, 'MEMORY.md'), '# Accumulated memory\n', 'utf8')
  const progressPath = join(runDir, 'PROGRESS.md')
  await writeFile(progressPath, `# Progress log\n\ngoal: ${goal}\n\n`, 'utf8')

  const history = []
  const memory = []
  const startedAt = Date.now()
  /** Absolute deadline for the whole run, honoured inside a round too. */
  const runDeadline = startedAt + TOTAL_BUDGET_MS

  // Screen detection has to happen before the first judge runs, and it is decided
  // once per run: installing or removing a CUA provider mid-run is not a case
  // worth chasing.
  const screen = detectScreenControl(ctx, parent)
  // Only pointer control forces serial execution. A reviewer that can merely
  // screenshot does not contend for anything, so parallel stays the default and
  // the wall clock does not triple for nothing.
  const autoSerial = args.serializeJudges !== false && screen.pointer
  const judgesInSerial = args.serializeJudges === true || autoSerial

  let lastSuggestions = ''
  let bestSuggestions = []
  let bestImprovements = []
  let bestPersonas = []
  let bestAnswers = []
  let lastSummary = ''
  let lastBlockingKey = ''
  /** Blocking count of the previous round, independent of wording. */
  let prevBlockingCount = null
  let emptyChangeStreak = 0
  /** Consecutive rounds where the worker returned nothing at all. */
  let workerFailStreak = 0
  /** Set when a guard ends the run before the round cap is reached. */
  let earlyStop = null
  /** Whether any supervisor pass ever returned a review. */
  let hadReview = false

  for (let round = 1; round <= maxRounds; round++) {
    const remaining = runDeadline - Date.now()
    if (remaining <= 60_000) {
      earlyStop = { reason: `总时长超过 ${Math.round(TOTAL_BUDGET_MS / 60000)} 分钟预算，不再开始新的一轮` }
      break
    }

    const work = await runAgent(ctx, {
      parent,
      signal,
      label: `worker r${round}`,
      cwd,
      schema: WORKER_SCHEMA,
      timeoutMs: Math.min(AGENT_TIMEOUT_MS, remaining),
      // Watch the workspace so a timeout can still tell whether work landed.
      watchDir: cwd,
      prompt: workerPrompt({ goal, round, maxRounds, memory, lastSuggestions, progressPath, progressEvery, questions }),
    })

    // A worker FAILURE is not a blocking finding: the model returned nothing, so
    // another round may well succeed. Retrying it as if it were a review result
    // makes the guard treat a transient error as a stalled project.
    if (!work.value) {
      const why = work.error || 'no result'
      const produced = Array.isArray(work.produced) ? work.produced : []
      // A timeout that still wrote files is not a dead round: the deliverable
      // exists, the run just never heard about it. Reviewing what landed is far
      // more useful than reporting a failure.
      if (work.timedOut && produced.length > 0) {
        lastSummary = `worker 超时未返回，但已写出 ${produced.length} 个文件（${produced.slice(0, 3).map((f) => f.split(/[\\/]/).pop()).join('、')}）`
        history.push({ round, blocking: false, note: `worker 超时但产物已落盘：${produced.length} 个文件` })
        await appendFile(runDir + '/STATE.md', `| ${round} | 超时有产物 | 已写出 ${produced.length} 个文件 |\n`, 'utf8')
        memory.push(`Round ${round}: worker 超时，但已经把产物写到磁盘，按已完成处理`)
        while (memory.length > 6) memory.shift()
        work.value = {
          summary: lastSummary,
          changed: produced.map((path) => ({ path })),
          howToUse: '（worker 超时未返回使用说明；请直接看产物文件）',
          unpassable: [],
        }
      } else {
        workerFailStreak += 1
        history.push({ round, blocking: true, note: `worker 失败：${why}` })
        await appendFile(runDir + '/STATE.md', `| ${round} | worker失败 | ${noNewline(why)} |\n`, 'utf8')
        memory.push(`Round ${round}: worker 没有返回结果（${why}）`)
        while (memory.length > 6) memory.shift()
        // A timeout means the task outgrew the budget: another identical round would
        // only burn the same time again, so stop and review whatever is on disk.
        if (work.timedOut) {
          earlyStop = {
            reason: `worker 在 ${Math.round(Math.min(AGENT_TIMEOUT_MS, remaining) / 60000)} 分钟时被超时终止，且没有在磁盘上留下新产物`,
          }
          break
        }
        if (workerFailStreak >= 2) {
          earlyStop = { reason: `worker 连续 ${workerFailStreak} 轮没有返回结果，已停止循环` }
          break
        }
        if (round === maxRounds) break
        continue
      }
    }
    workerFailStreak = 0

    lastSummary = work.value.summary || ''
    const workText = JSON.stringify({
      summary: work.value.summary,
      changed: work.value.changed,
      howToUse: work.value.howToUse,
      unpassable: work.value.unpassable,
    })

    // Review stage: split the brief into parallel judges, then merge their findings.
    const budgetLeft = () => Math.min(AGENT_TIMEOUT_MS, Math.max(60_000, TOTAL_BUDGET_MS - (Date.now() - startedAt)))
    const plan = await runAgent(ctx, {
      parent,
      signal,
      label: `judge planner r${round}`,
      cwd,
      schema: JUDGE_PLAN_SCHEMA,
      timeoutMs: budgetLeft(),
      prompt: judgePlannerPrompt({ goal, brief }),
    })
    const roles = (plan.value && Array.isArray(plan.value.judges) ? plan.value.judges : [])
      .filter((j) => j && typeof j.role === 'string' && j.role.trim() !== '')
      .slice(0, MAX_JUDGES)
    if (roles.length === 0) roles.push({ role: '第一次接触它的普通使用者', focus: '能不能看懂、能不能跑起来' })

    const runJudge = (role, index) => runAgent(ctx, {
      parent,
      signal,
      cwd,
      label: `judge r${round}.${index + 1}`,
      schema: JUDGE_SCHEMA,
      timeoutMs: budgetLeft(),
      asJudge: true,
      prompt: judgePrompt({
        role: role.role,
        focus: role.focus,
        goal,
        brief,
        work: workText,
        cwd,
        questions,
        // A judge that can move the real pointer must be told it owns the screen
        // alone; a judge that can only look needs the opposite advice.
        screenControl: screen.evidence.length > 0,
        pointer: screen.pointer,
        serial: judgesInSerial,
        effort: reviewEffort,
        subject,
      }),
    })

    // Screen-control tools drive one shared pointer and one foreground window. Two
    // judges clicking at once would land input in each other's applications and
    // capture each other's dialogs, so that case runs them strictly in order.
    const judgeResults = judgesInSerial
      ? await roles.reduce(async (previous, role, index) => {
          const settled = await previous
          settled.push(await runJudge(role, index))
          return settled
        }, Promise.resolve([]))
      : await Promise.all(roles.map(runJudge))
    const usableJudges = judgeResults.map((r) => r.value).filter(Boolean)

    if (usableJudges.length === 0) {
      history.push({ round, blocking: true, note: '全部评审者失败' })
      await appendFile(runDir + '/STATE.md', `| ${round} | 评审失败 | ${noNewline(judgeResults[0] && judgeResults[0].error)} |\n`, 'utf8')
      if (round === maxRounds) break
      continue
    }

    // Keep each judge paired with the role it was given: filtering out a failed
    // judge must not shift the surviving ones onto someone else's name.
    const judgeRows = judgeResults
      .map((result, index) => ({ result, role: roles[index] }))
      .filter((entry) => entry.result.value)
      .map((entry, index) => ({
        name: (entry.role && entry.role.role) || `评审者 ${index + 1}`,
        tried: entry.result.value.tried || '',
        worked: entry.result.value.worked === true,
        friction: entry.result.value.friction || '',
      }))

    const aggregate = await runAgent(ctx, {
      parent,
      signal,
      cwd,
      label: `judge merge r${round}`,
      schema: AGGREGATE_SCHEMA,
      timeoutMs: budgetLeft(),
      prompt: aggregatePrompt({ goal, rounds: JSON.stringify(usableJudges), questions }),
    })

    const review = { value: aggregate.value ? { ...aggregate.value, personas: judgeRows } : mergeJudges(usableJudges, judgeRows) }

    // The aggregation step may drop the structured answers even when the judges
    // supplied them. Carry them over so the completeness check and the written
    // report read the same data — otherwise a report can print "unanswered"
    // for questions the check already accepted.
    const judgeAnswers = usableJudges.flatMap((judge) => (Array.isArray(judge.answers) ? judge.answers : []))
    if (!Array.isArray(review.value.answers) || review.value.answers.length === 0) {
      if (judgeAnswers.length > 0) review.value = { ...review.value, answers: judgeAnswers }
    } else if (judgeAnswers.length > 0) {
      const seen = new Set(review.value.answers.map((a) => a && String(a.id).trim()))
      const extra = judgeAnswers.filter((a) => a && !seen.has(String(a.id).trim()))
      if (extra.length) review.value = { ...review.value, answers: [...review.value.answers, ...extra] }
    }

    // Required questions must actually be answered. A report that ignores them is
    // incomplete no matter how good its own structure is, so this is checked in
    // code rather than trusted to the reviewer.
    const missing = missingQuestions(
      questions,
      review.value.answers,
      ...usableJudges.map((judge) => judge.answers),
    )
    if (missing.length > 0) {
      review.value = {
        ...review.value,
        blocking: true,
        missingQuestions: missing,
        summary: `${review.value.summary || ''}（未回答的问题：${missing.map((q) => q.id).join('、')}）`,
      }
    }

    // A reviewer that could not complete its own task is a blocking signal on its
    // own, even if it happened to phrase its findings as "should". Otherwise the
    // report can claim APPROVED while a user in it was blocked.
    const blockedPersonas = judgeRows.filter((p) => !p.worked).map((p) => p.name)
    if (blockedPersonas.length > 0 && review.value.blocking !== true) {
      review.value = {
        ...review.value,
        blocking: true,
        summary: `${review.value.summary || ''}（有使用者没能走通：${blockedPersonas.join('、')}）`,
      }
    }
    hadReview = true

    const suggestions = Array.isArray(review.value.suggestions) ? review.value.suggestions : []
    const improvements = Array.isArray(review.value.improvements) ? review.value.improvements : []
    const personas = Array.isArray(review.value.personas) ? review.value.personas : []
    const answers = Array.isArray(review.value.answers) ? review.value.answers : []
    const missingQuestionsOf = Array.isArray(review.value.missingQuestions) ? review.value.missingQuestions : []
    const blocking = review.value.blocking === true

    // Progress facts used by the anti-loop guards below.
    const blockingKey = suggestions
      .filter((s) => s.priority === 'blocking')
      .map((s) => String(s.what || '').trim())
      .sort()
      .join('|')
    const changedCount = Array.isArray(work.value.changed) ? work.value.changed.length : 0
    emptyChangeStreak = changedCount === 0 ? emptyChangeStreak + 1 : 0
    const blockingCount = suggestions.filter((s) => s.priority === 'blocking').length

    history.push({
      round,
      blocking,
      note: review.value.summary || work.value.summary || '',
    })
    await appendFile(
      runDir + '/STATE.md',
      `| ${round} | ${blocking ? '有阻塞' : '无阻塞'} | ${String(review.value.summary || '').replace(/\|/g, '\\|').replace(/\n/g, ' ')} |\n`,
      'utf8',
    )

    // Keep the richest review seen; the final report favors the last blocking one.
    if (suggestions.length >= bestSuggestions.length) {
      bestSuggestions = suggestions
      bestImprovements = improvements
      bestPersonas = personas
    }
    if (answers.length >= bestAnswers.length) bestAnswers = answers

    if (!blocking) {
      const value = {
        terminalState: 'APPROVED',
        goal,
        runDir,
        rounds: history,
        personas,
        answers,
        questions,
        suggestions,
        improvements,
        workerSummary: work.value.summary || '',
        howToUse: work.value.howToUse || '',
        reviewMode: { serial: judgesInSerial, pointerControl: screen.pointer, readOnlyScreen: screen.readOnly, screenTools: screen.evidence, effort: reviewEffort },
        progress: await readProgress(runDir),
      }
      await writeReport(runDir, value)
      return value
    }

    if (round === maxRounds) break

    // Anti-loop guards: the same blocking findings twice means the worker is not
    // moving; two rounds without any file change means the same.
    if (blockingKey !== '' && blockingKey === lastBlockingKey) {
      earlyStop = { reason: '监管者连续两轮报同一批阻塞问题，worker 没有推进，已停止循环' }
      break
    }
    // Wording-independent fallback: rewording the same finding must not defeat
    // the guard, so the count alone decides convergence.
    if (prevBlockingCount !== null && blockingCount >= prevBlockingCount) {
      earlyStop = {
        reason: `阻塞问题数量两轮没有减少（${prevBlockingCount} → ${blockingCount}），已停止循环`,
      }
      break
    }
    if (emptyChangeStreak >= 2) {
      earlyStop = { reason: 'worker 连续两轮没有改动任何文件，已停止循环' }
      break
    }
    lastBlockingKey = blockingKey
    prevBlockingCount = blockingCount

    const blockingLines = suggestions
      .filter((s) => s.priority === 'blocking')
      .map((s) => `[必须修] ${s.what} — ${s.how}${s.evidence ? `（依据：${s.evidence}）` : ''}`)
    const shouldLines = suggestions
      .filter((s) => s.priority === 'should')
      .map((s) => `[应该修] ${s.what} — ${s.how}${s.evidence ? `（依据：${s.evidence}）` : ''}`)
    lastSuggestions = listText([...blockingLines, ...shouldLines])

    memory.push(`Round ${round}: worker ${work.value.summary || ''} -> 监管者仍认为有阻塞：${suggestions.filter((s) => s.priority === 'blocking').map((s) => s.what).join('; ') || '未说明'}`)
    while (memory.length > 6) memory.shift()
    await writeFile(join(runDir, 'MEMORY.md'), `# Accumulated memory\n\n${memory.map((m) => `- ${m}`).join('\n')}\n`, 'utf8')
  }

  // A run that ended before any supervisor pass (worker timeout, worker failure)
  // must still hand the human a review: inspect whatever is on disk right now.
  if (!hadReview) {
    const final = await runAgent(ctx, {
      parent,
      signal,
      cwd,
      label: 'supervisor final',
      schema: SUPERVISOR_SCHEMA,
      timeoutMs: AGENT_TIMEOUT_MS,
      prompt: supervisorPrompt({
        goal,
        brief,
        round: Math.max(1, history.length),
        work: '(worker 没有返回结果；它的改动可能已经落在磁盘上，请直接检查现有产物)',
        cwd,
        final: true,
        questions,
      }),
    })
    if (final.value) {
      bestSuggestions = Array.isArray(final.value.suggestions) ? final.value.suggestions : []
      bestImprovements = Array.isArray(final.value.improvements) ? final.value.improvements : []
      bestPersonas = Array.isArray(final.value.personas) ? final.value.personas : []
      // The final review may be the only pass that answered the required
      // questions; carry its answers so the report is not empty.
      if (Array.isArray(final.value.answers)) bestAnswers = final.value.answers
      history.push({
        round: history.length + 1,
        blocking: final.value.blocking === true,
        note: `收尾复查：${final.value.summary || ''}`,
      })
      await appendFile(
        runDir + '/STATE.md',
        `| 收尾复查 | ${final.value.blocking ? '有阻塞' : '无阻塞'} | ${String(final.value.summary || '').replace(/\|/g, '\\|').replace(/\n/g, ' ')} |\n`,
        'utf8',
      )
    } else {
      history.push({ round: history.length + 1, blocking: true, note: `收尾复查也失败：${final.error || 'no result'}` })
    }
  }

  const value = {
    terminalState: earlyStop ? 'STUCK' : 'MAX_ROUNDS_REACHED',
    reason: earlyStop
      ? earlyStop.reason
      : '到达轮次上限，监管者仍认为有阻塞问题；下面是它最后一轮的完整意见',
    goal,
    runDir,
    rounds: history,
    personas: bestPersonas,
    answers: bestAnswers,
    questions,
    suggestions: bestSuggestions,
    improvements: bestImprovements,
    workerSummary: lastSummary,
    reviewMode: { serial: judgesInSerial, pointerControl: screen.pointer, readOnlyScreen: screen.readOnly, screenTools: screen.evidence, effort: reviewEffort },
    progress: await readProgress(runDir),
  }
  await writeReport(runDir, value)
  return value
}

async function writeReport(runDir, value) {
  const answers = Array.isArray(value.answers) ? value.answers : []
  const questions = Array.isArray(value.questions) ? value.questions : []
  const answerOf = (id) => answers.find((a) => a && String(a.id).trim() === id)
  const questionLines = questions.length
    ? [
        '## 问题逐条作答',
        '',
        ...questions.flatMap((q) => {
          const hit = answerOf(q.id)
          if (!hit) return [`### ${q.id}. ${oneLine(q.text, 200)}`, '', '- **（未回答）**', '']
          return [
            `### ${q.id}. ${oneLine(q.text, 200)}`,
            '',
            oneLine(hit.answer, 800),
            '',
            ...(hit.evidence ? [`依据：${oneLine(hit.evidence, 400)}`, ''] : []),
          ]
        }),
      ]
    : []
  const lines = [
    '# 监管报告',
    '',
    `- 终态：${value.terminalState}`,
    value.reason ? `- 说明：${value.reason}` : '',
    value.reviewMode
      ? `- 评审方式：${value.reviewMode.serial ? '串行（一次一个）' : '并行'}${
          value.reviewMode.pointerControl
            ? '｜检测到指针控制工具，为避免抢鼠标而串行'
            : value.reviewMode.readOnlyScreen
              ? '｜只能截屏，互不干扰，保持并行'
              : ''
        }${value.reviewMode.effort ? `｜力度：${value.reviewMode.effort}` : ''}`
      : '',
    value.workerSummary ? `- worker 自述：${value.workerSummary}` : '',
    '',
    ...questionLines,
    ...(questions.length
      ? (() => {
          const missing = questions.filter((q) => !answerOf(q.id))
          return [
            missing.length
              ? `未回答的问题：${missing.map((q) => q.id).join('、')}`
              : '所有点名的问题都已作答。',
            '',
          ]
        })()
      : []),
    '## 使用者试用',
    ...(value.personas.length
      ? value.personas.map((p) => `- ${p.worked ? '通过' : '受阻'} · ${noNewline(p.name)}：试了 ${oneLine(p.tried)}${p.friction ? `；${p.worked ? '备注' : '卡在'} ${oneLine(p.friction)}` : ''}`)
      : ['- （无）']),
    '',
    '## 修改建议',
    ...(value.suggestions.length
      ? value.suggestions.map((s) => `- **${PRIORITY_LABEL[s.priority] || s.priority}** ${oneLine(s.what, 200)}｜怎么改：${oneLine(s.how, 300)}${s.evidence ? `｜依据：${oneLine(s.evidence, 300)}` : ''}`)
      : ['- （无）']),
    '',
    '## 改进方案',
    ...(value.improvements.length ? value.improvements.map((i) => `- ${oneLine(i, 300)}`) : ['- （无）']),
  ].filter(Boolean)
  try {
    await writeFile(join(runDir, 'REPORT.md'), lines.join('\n') + '\n', 'utf8')
    // Overwrite the header state instead of appending a second, contradictory one.
    try {
      const state = await readFile(join(runDir, 'STATE.md'), 'utf8')
      await writeFile(
        join(runDir, 'STATE.md'),
        state.replace(/^terminal_state: .*$/m, `terminal_state: ${value.terminalState}`),
        'utf8',
      )
    } catch {
      await appendFile(join(runDir, 'STATE.md'), `\nterminal_state: ${value.terminalState}\n`, 'utf8')
    }
  } catch {
    // best effort; the returned value is authoritative
  }
}

// ------------------------------------------------------------------ tool ----

function defineTool(ctx) {
  return {
    name: 'supervise_loop',
    description:
      'Build something, then let SEPARATE reviewer sub-agents use it as real end users and report change suggestions back to the human. Each round splits the reviewer brief into parallel judges (one per user role), merges their findings, and hands the merged list to the worker for the next round. The worker writes from the human brief plus the previous suggestions; reviewers only read, run, and judge — they never edit files.',
    parameters: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          description: 'The build brief handed to the worker, verbatim (what to make, where, how it must behave).',
        },
        supervisor: {
          type: 'string',
          description:
            'The reviewer brief, verbatim: which end users should test the result and what they care about. It is split into up to 3 parallel judges. Omit for a plain first-time-user review.',
        },
        maxRounds: {
          type: 'integer',
          minimum: 1,
          maximum: 6,
          description: 'How many build→review rounds at most. Default 3. Each round costs 2–5 subagents.',
        },
        progressEvery: {
          type: 'integer',
          minimum: 3,
          maximum: 50,
          description:
            'The worker appends a one-line progress note to PROGRESS.md about every N tool steps, so a long round is not silent. Default 10.',
        },
        questions: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Review questions the supervisors MUST answer, one by one. Each is answered as its own item (Q1, Q2, …); the loop checks in code that every one carries an answer and blocks otherwise, so a reviewer cannot substitute its own report structure. Use for checklist reviews such as "how many distinct elements are on screen?" or "does this look minimal?".',
        },
        serializeJudges: {
          type: 'boolean',
          description:
            'Run reviewers one after another instead of in parallel. Defaults to automatic: reviewers are serialized only when the reviewing agent holds POINTER-control tools (click, type, drag), because those fight over one pointer. Screenshot-only reviewers stay parallel.',
        },
        reviewEffort: {
          type: 'string',
          enum: ['fast', 'standard', 'deep'],
          description:
            'How hard reviewers dig. "standard" (default) prefers direct observation and only measures what would change the verdict — quality first, but no repeated verification. "fast" stops at the shortest path and skips measurement. "deep" allows scripts and pixel measurement, useful when two reviewers disagree on a fact.',
        },
        subject: {
          type: 'string',
          description:
            'What the reviewers must evaluate, e.g. "index.html rendered as screenshot.png — the page itself". Strongly recommended whenever the worker also writes a report: without it, reviewers often review the report instead of the product.',
        },
      },
      required: ['goal'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          terminalState: { type: 'string' },
          runDir: { type: 'string' },
        },
        required: ['terminalState'],
        additionalProperties: true,
      },
      render(_args, value) {
        return [{ type: 'text', text: formatResult(value) }]
      },
    },
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    execute(args, exec) {
      return supervise(ctx, args, exec)
    },
  }
}

export const inject = ['tools', 'subagents', 'workingDirectory']

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(defineTool(ctx)))

  // A reviewer that edits the deliverable is no longer a reviewer. The prompt
  // says so, but a prompt is a request: this guard is the wall. It reads the
  // executing agent's identity, so it applies to the judge's own scope rather
  // than to whoever called the tool.
  if (typeof ctx.tools.guard === 'function') {
    ctx.effect(() => ctx.tools.guard((exec) => {
      const agentId = exec && exec.agent && exec.agent.id
      if (!agentId || !judgeAgentIds.has(agentId)) return undefined
      return judgeDenial(exec.name, exec.arguments)
    }))
  }
}
