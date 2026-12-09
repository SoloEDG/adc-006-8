// 多候选分支并行推测解码领域模型。
// 每轮并排运行多条草稿分支，构建共享前缀 trie，由同一条验证轨迹逐位置判定；
// 共享前缀在分页 KV Cache 中只占一份物理槽位，分支切换时未选中的 token 全部释放，
// 绝不混入最终提交序列。

export const PAGE_BYTES = 4096

// 验证模型的确定性词表（与 baseline domain.ts 的 TARGET_WORDS 对齐）。
export const VERIFIER_WORDS = [
  'the', 'model', 'runtime', 'keeps', 'context', 'aligned',
  'while', 'buffer', 'move', 'ahead', 'through', 'sequence',
]
// 分歧 token 词表：与验证词表无交集，保证 wrongAt 位置一定被拒绝。
const WRONG_WORDS = [
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta',
  'eta', 'theta', 'iota', 'kappa', 'lambda', 'mu',
]

export type ScenarioId = 'shared-prefix' | 'first-divergence'

export type BranchSpec = {
  id: string
  label: string
  /** 该分支本轮提议的 token 序列 */
  tokens: string[]
  /** 显式声明的分歧 offset（与验证模型不一致的位置），其余位置与验证模型完全一致 */
  wrongAt: number[]
}

export type Scenario = {
  id: ScenarioId
  title: string
  description: string
  branches: BranchSpec[]
}

export type TrieNode = {
  key: string
  text: string
  position: number
  /** 在本轮草稿中的深度，offset + 1 */
  depth: number
  pageId: string
  /** 经过该物理节点的分支 id（去重，长度 > 1 即共享前缀节点） */
  branchIds: string[]
  children: Map<string, TrieNode>
  accepted: boolean
}

export type CommittedToken = {
  key: string
  position: number
  text: string
  origin: 'draft' | 'verifier'
  /** 由哪条分支的接受前缀提交，验证替代 token 记 null */
  branchId: string | null
  round: number
  pageId: string
}

export type CacheEntry = TrieNode | CommittedToken
export type BranchPage = {
  id: string
  slots: Array<CacheEntry | null>
  used: number
  state: 'active' | 'free'
}

export type BranchCacheFootprint = {
  branchId: string
  label: string
  /** 分支路径上的槽位总数（若独立建缓存需要的槽位） */
  pathSlots: number
  /** 与其它分支共享、物理上只存一份的槽位 */
  sharedSlots: number
  /** 仅该分支经过的私有槽位 */
  privateSlots: number
  /**
   * 归属该分支的缓存槽位：共享节点按经过分支数均摊，私有节点全额计入。
   * 所有分支 chargedSlots 之和严格等于物理节点数，共享前缀不会被重复计入。
   */
  chargedSlots: number
  chargedBytes: number
}

export type VerifyDecision = {
  depth: number
  position: number
  verifierText: string
  candidateTexts: string[]
  matched: boolean
  checkIndex: number
}

export type BranchRoundRecord = {
  round: number
  scenarioId: ScenarioId
  startPosition: number
  proposedPerBranch: Record<string, number>
  /** 并行验证：同一条验证轨迹上的验证次数（每个位置只验证一次） */
  verifierChecks: number
  /** 逐分支独立运行时的验证次数之和，作为并行验证的上界 */
  independentChecks: number
  checkSavings: number
  selectedBranchId: string | null
  acceptedPrefix: number
  rejectedBranches: string[]
  committed: number
  replacementToken: string
  /** trie 物理草稿节点数：共享前缀合并后只占一份 */
  physicalDraftSlots: number
  /** 各分支路径槽位之和（naive 独立缓存口径） */
  sumPathSlots: number
  footprints: BranchCacheFootprint[]
  /** 本轮草稿 trie 峰值物理占用（字节） */
  draftPeakBytes: number
  /** 提交完成后整体活跃缓存占用（字节） */
  activeCacheBytes: number
  elapsedMs: number
  throughput: number
}

export type RoundDetail = {
  root: TrieNode
  branches: BranchSpec[]
  decisions: VerifyDecision[]
  acceptedLength: Record<string, number>
  selectedBranchId: string | null
  verifierPath: string[]
  committedThisRound: CommittedToken[]
}

export type BranchLabState = {
  scenarioId: ScenarioId
  pageSize: number
  rounds: BranchRoundRecord[]
  committed: CommittedToken[]
  pages: BranchPage[]
  lastDetail: RoundDetail | null
  nextPageId: number
  nextEntryKey: number
  verifierChecksTotal: number
  independentChecksTotal: number
}

// 确定性模拟计时（相对演示数据，不代表真实 GPU 耗时）。
const VERIFY_COST_MS = 0.4
const ROUND_FIXED_MS = 0.05
const WRITE_COST_MS = 0.02

export function verifierTokenAt(position: number): string {
  return VERIFIER_WORDS[position % VERIFIER_WORDS.length]
}

function wrongTokenAt(position: number): string {
  return WRONG_WORDS[position % WRONG_WORDS.length]
}

/**
 * 构造一轮的确定性候选场景。
 * shared-prefix：两条分支前缀相同，在 offset 3 / 5 才分歧；
 * first-divergence：首 token 即分歧，B0 在 offset 0 错误，B1 在 offset 1 错误。
 */
export function buildScenario(id: ScenarioId, startPosition: number): Scenario {
  const makeTokens = (length: number, wrongAt: number[]): string[] =>
    Array.from({ length }, (_, offset) => {
      const position = startPosition + offset
      return wrongAt.includes(offset) ? wrongTokenAt(position) : verifierTokenAt(position)
    })

  if (id === 'shared-prefix') {
    return {
      id,
      title: '前缀相同',
      description: '两条分支共享前 3 个 token，分别在 offset 3 与 offset 5 分歧。',
      branches: [
        { id: 'B0', label: '分支 A · 长度 4', tokens: makeTokens(4, [3]), wrongAt: [3] },
        { id: 'B1', label: '分支 B · 长度 6', tokens: makeTokens(6, [5]), wrongAt: [5] },
      ],
    }
  }
  return {
    id,
    title: '首 token 即分歧',
    description: '两条分支在第一个 token 就不一致，B0 offset 0 错误、B1 offset 1 错误。',
    branches: [
      { id: 'B0', label: '分支 A · 长度 4', tokens: makeTokens(4, [0]), wrongAt: [0] },
      { id: 'B1', label: '分支 B · 长度 4', tokens: makeTokens(4, [1]), wrongAt: [1] },
    ],
  }
}

export function createBranchLab(scenarioId: ScenarioId = 'shared-prefix', pageSize = 4): BranchLabState {
  return {
    scenarioId,
    pageSize,
    rounds: [],
    committed: [],
    pages: [],
    lastDetail: null,
    nextPageId: 1,
    nextEntryKey: 1,
    verifierChecksTotal: 0,
    independentChecksTotal: 0,
  }
}

function clonePages(pages: BranchPage[], pageSize: number): BranchPage[] {
  return pages.map((page) => ({ ...page, slots: page.slots.slice(), id: page.id, used: page.used, state: page.state }))
}

function allocateSlot(state: BranchLabState): { page: BranchPage; slot: number } {
  let page = state.pages.find((item) => item.state === 'active' && item.used < state.pageSize)
  if (!page) {
    const free = state.pages.find((item) => item.state === 'free')
    if (free) {
      free.slots = Array.from({ length: state.pageSize }, () => null)
      free.used = 0
      free.state = 'active'
      page = free
    } else {
      page = {
        id: 'BP' + String(state.nextPageId).padStart(2, '0'),
        slots: Array.from({ length: state.pageSize }, () => null),
        used: 0,
        state: 'active',
      }
      state.nextPageId += 1
      state.pages.push(page)
    }
  }
  const slot = page.slots.findIndex((item) => item === null)
  return { page, slot }
}

function placeEntry<T extends CacheEntry>(state: BranchLabState, entry: T): T {
  const { page, slot } = allocateSlot(state)
  entry.pageId = page.id
  page.slots[slot] = entry
  page.used += 1
  return entry
}

function releaseEntry(state: BranchLabState, entry: CacheEntry) {
  const page = state.pages.find((item) => item.id === entry.pageId)
  if (!page) return
  const slot = page.slots.findIndex((item) => item && (item as TrieNode).key === entry.key)
  if (slot < 0) return
  page.slots[slot] = null
  page.used -= 1
  if (page.used === 0) page.state = 'free'
}

function nextKey(state: BranchLabState): string {
  const key = 'T' + String(state.nextEntryKey).padStart(4, '0')
  state.nextEntryKey += 1
  return key
}

/** 由全部候选分支构建共享前缀 trie；相同 (position, text) 只落一个物理节点。 */
function buildTrie(state: BranchLabState, scenario: Scenario, startPosition: number): TrieNode {
  const root: TrieNode = {
    key: 'root',
    text: '',
    position: startPosition - 1,
    depth: 0,
    pageId: '',
    branchIds: [],
    children: new Map(),
    accepted: false,
  }
  for (const branch of scenario.branches) {
    let cursor = root
    branch.tokens.forEach((text, offset) => {
      const existing = cursor.children.get(text)
      if (existing) {
        if (!existing.branchIds.includes(branch.id)) existing.branchIds.push(branch.id)
        cursor = existing
        return
      }
      const node = placeEntry(state, {
        key: nextKey(state),
        text,
        position: startPosition + offset,
        depth: offset + 1,
        pageId: '',
        branchIds: [branch.id],
        children: new Map(),
        accepted: false,
      })
      cursor.children.set(text, node)
      cursor = node
    })
  }
  return root
}

function collectNodes(root: TrieNode): TrieNode[] {
  const out: TrieNode[] = []
  const walk = (node: TrieNode) => {
    node.children.forEach((child) => {
      out.push(child)
      walk(child)
    })
  }
  walk(root)
  return out
}

/** 逐分支独立验证口径：每个分支单独跑时需要的验证次数。 */
function independentChecksFor(branch: BranchSpec): number {
  const firstWrong = branch.tokens.findIndex((_, offset) => branch.wrongAt.includes(offset))
  return firstWrong < 0 ? branch.tokens.length : firstWrong + 1
}

function pathOf(root: TrieNode, branch: BranchSpec): TrieNode[] {
  const path: TrieNode[] = []
  let cursor = root
  for (const text of branch.tokens) {
    const next = cursor.children.get(text)
    if (!next) break
    path.push(next)
    cursor = next
  }
  return path
}

/**
 * 运行一轮多分支并行验证。
 * 同一条验证轨迹按深度推进，每个位置只向验证模型取一次结果，
 * 该位置的所有候选 token 共用这次判定。
 */
export function runBranchRound(previous: BranchLabState): BranchLabState {
  const startPosition = previous.committed.length
  const scenario = buildScenario(previous.scenarioId, startPosition)
  return runScenarioRound(previous, scenario)
}

/** 对显式给定的候选场景执行一轮（用于顺序互换等受控实验）。 */
export function runScenarioRound(previous: BranchLabState, scenario: Scenario): BranchLabState {
  const state: BranchLabState = {
    ...previous,
    scenarioId: scenario.id,
    rounds: previous.rounds.slice(),
    committed: previous.committed.slice(),
    pages: clonePages(previous.pages, previous.pageSize),
  }
  const round = state.rounds.length + 1
  const startPosition = state.committed.length

  const root = buildTrie(state, scenario, startPosition)
  const allDraftNodes = collectNodes(root)
  const physicalDraftSlots = allDraftNodes.length
  const sumPathSlots = scenario.branches.reduce((sum, branch) => sum + branch.tokens.length, 0)
  const draftPeakBytes = Math.ceil(physicalDraftSlots / state.pageSize) * PAGE_BYTES

  // 同一条验证轨迹：从 trie 根沿命中节点逐层推进，每个位置只向验证模型取一次结果。
  // 未命中即终止，不再深入任何兄弟分支；命中节点的子树就是验证模型跟随的候选路径。
  const decisions: VerifyDecision[] = []
  let cursor: TrieNode = root
  let depth = 0
  while (cursor.children.size > 0) {
    const position = startPosition + depth
    const verifierText = verifierTokenAt(position)
    const levelNodes = Array.from(cursor.children.values())
    const candidateTexts = levelNodes.map((node) => node.text)
    const matched = levelNodes.find((node) => node.text === verifierText) ?? null
    decisions.push({
      depth,
      position,
      verifierText,
      candidateTexts,
      matched: Boolean(matched),
      checkIndex: decisions.length + 1,
    })
    if (!matched) break
    matched.accepted = true
    cursor = matched
    depth += 1
  }
  const verifierChecks = decisions.length

  // 沿验证轨迹实际命中的物理节点（同一条轨迹、每个位置至多一个）。
  const acceptedNodes = collectNodes(root).filter((node) => node.accepted)
  const acceptedKeySet = new Set(acceptedNodes.map((node) => node.key))

  // 每条分支的已接受前缀：其路径上属于验证命中集合的连续节点数。
  // 注意不能用 min(路径长, 验证次数)：在共享前缀就分叉的分支并不经过命中节点。
  const acceptedLength: Record<string, number> = {}
  for (const branch of scenario.branches) {
    let accepted = 0
    for (const node of pathOf(root, branch)) {
      if (acceptedKeySet.has(node.key)) accepted += 1
      else break
    }
    acceptedLength[branch.id] = accepted
  }

  // 选择最长已接受前缀；平局按分支 id 字典序，保证与候选输入顺序无关。
  const selectedBranch = scenario.branches.reduce((best, branch) => {
    if (!best) return branch
    const a = acceptedLength[branch.id]
    const b = acceptedLength[best.id]
    if (a > b || (a === b && branch.id < best.id)) return branch
    return best
  }, null as BranchSpec | null)
  const selectedBranchId = selectedBranch?.id ?? null
  const acceptedPrefix = selectedBranch ? acceptedLength[selectedBranch.id] : 0
  // 只有接受前缀严格短于选中分支的才算被拒绝；平局未选中的分支同样通过了验证轨迹，不计拒绝。
  const rejectedBranches = scenario.branches
    .filter((branch) => branch.id !== selectedBranchId && acceptedLength[branch.id] < acceptedPrefix)
    .map((branch) => branch.id)

  // 验证模型替代 token（拒绝位置或全接受后的 bonus token）。
  const replacePosition = startPosition + acceptedPrefix
  const replacementToken = verifierTokenAt(replacePosition)

  // 缓存归属：共享节点按经过分支数均摊，私有节点全额；总和恰为物理节点数。
  const footprints: BranchCacheFootprint[] = scenario.branches.map((branch) => {
    const path = pathOf(root, branch)
    let sharedSlots = 0
    let privateSlots = 0
    let chargedSlots = 0
    for (const node of path) {
      if (node.branchIds.length > 1) {
        sharedSlots += 1
        chargedSlots += 1 / node.branchIds.length
      } else {
        privateSlots += 1
        chargedSlots += 1
      }
    }
    return {
      branchId: branch.id,
      label: branch.label,
      pathSlots: path.length,
      sharedSlots,
      privateSlots,
      chargedSlots: Number(chargedSlots.toFixed(4)),
      chargedBytes: Number((chargedSlots * (PAGE_BYTES / state.pageSize)).toFixed(2)),
    }
  })

  // 分支切换：只保留选中分支的已接受前缀节点，其余草稿节点全部释放，
  // 未选中 token 不会进入已提交缓存。
  const keepKeys = new Set<string>()
  if (selectedBranch) {
    for (const node of pathOf(root, selectedBranch).slice(0, acceptedPrefix)) keepKeys.add(node.key)
  }
  const committedThisRound: CommittedToken[] = []
  for (const node of allDraftNodes) {
    if (keepKeys.has(node.key)) {
      const token = placeEntry(state, {
        key: nextKey(state),
        position: node.position,
        text: node.text,
        origin: 'draft' as const,
        branchId: selectedBranchId,
        round,
        pageId: '',
      })
      state.committed.push(token)
      committedThisRound.push(token)
    }
    // 无论保留与否，草稿 trie 节点的物理槽位都要从草稿区释放；
    // 保留的 token 以提交项重新落槽，未选中的 token 仅释放、不重放。
    releaseEntry(state, node)
  }

  // 验证替代 / bonus token 提交。
  const replacement = placeEntry(state, {
    key: nextKey(state),
    position: replacePosition,
    text: replacementToken,
    origin: 'verifier' as const,
    branchId: null,
    round,
    pageId: '',
  })
  state.committed.push(replacement)
  committedThisRound.push(replacement)

  const independentChecks = scenario.branches.reduce((sum, branch) => sum + independentChecksFor(branch), 0)
  const activeCacheBytes = state.pages.filter((page) => page.state === 'active').length * PAGE_BYTES
  const elapsedMs = ROUND_FIXED_MS + verifierChecks * VERIFY_COST_MS + committedThisRound.length * WRITE_COST_MS
  const record: BranchRoundRecord = {
    round,
    scenarioId: state.scenarioId,
    startPosition,
    proposedPerBranch: Object.fromEntries(scenario.branches.map((branch) => [branch.id, branch.tokens.length])),
    verifierChecks,
    independentChecks,
    checkSavings: independentChecks - verifierChecks,
    selectedBranchId,
    acceptedPrefix,
    rejectedBranches,
    committed: committedThisRound.length,
    replacementToken,
    physicalDraftSlots,
    sumPathSlots,
    footprints,
    draftPeakBytes,
    activeCacheBytes,
    elapsedMs,
    throughput: (committedThisRound.length / elapsedMs) * 1000,
  }
  state.rounds.push(record)
  state.verifierChecksTotal += verifierChecks
  state.independentChecksTotal += independentChecks
  state.lastDetail = {
    root,
    branches: scenario.branches,
    decisions,
    acceptedLength,
    selectedBranchId,
    verifierPath: decisions.map((item) => item.verifierText),
    committedThisRound,
  }
  return state
}

export function runBranchLab(scenarioId: ScenarioId, rounds: number, pageSize = 4): BranchLabState {
  let state = createBranchLab(scenarioId, pageSize)
  for (let index = 0; index < rounds; index += 1) state = runBranchRound(state)
  return state
}

export function setScenario(state: BranchLabState, scenarioId: ScenarioId): BranchLabState {
  return createBranchLab(scenarioId, state.pageSize)
}

export function setBranchPageSize(state: BranchLabState, pageSize: number): BranchLabState {
  const size = Math.min(16, Math.max(2, Math.round(pageSize)))
  return createBranchLab(state.scenarioId, size)
}

/** 整体不变量：位置连续、提交序列与验证模型 oracle 完全一致、缓存槽位记账自洽。 */
export function branchInvariantReport(state: BranchLabState): string[] {
  const errors: string[] = []
  state.committed.forEach((token, index) => {
    if (token.position !== index) errors.push('提交位置 ' + token.position + ' 与连续下标 ' + index + ' 不一致')
    if (token.text !== verifierTokenAt(token.position)) errors.push('位置 ' + token.position + ' 的提交 token 混入了非验证序列内容')
  })
  for (const page of state.pages) {
    const filled = page.slots.filter(Boolean).length
    if (page.state === 'active' && filled !== page.used) errors.push(page.id + ' used 与槽位填充数不一致')
    if (page.state === 'free' && (filled !== 0 || page.used !== 0)) errors.push(page.id + ' 空闲页仍残留槽位')
  }
  const activeIds = new Set(state.pages.filter((page) => page.state === 'active').map((page) => page.id))
  if (state.committed.some((token) => !activeIds.has(token.pageId))) errors.push('已提交 token 指向非活跃页')
  for (const record of state.rounds) {
    if (record.verifierChecks > record.independentChecks) {
      errors.push('R' + record.round + ' 并行验证次数超过逐分支独立运行之和')
    }
    const chargedTotal = record.footprints.reduce((sum, item) => sum + item.chargedSlots, 0)
    if (Math.abs(chargedTotal - record.physicalDraftSlots) > 0.01) {
      errors.push('R' + record.round + ' 逐分支缓存归属之和不等于物理槽位，共享前缀被重复计入')
    }
    if (record.physicalDraftSlots > record.sumPathSlots) {
      errors.push('R' + record.round + ' 物理槽位超过各分支路径之和')
    }
  }
  return errors
}

export type ScenarioBenchmark = {
  scenarioId: ScenarioId
  title: string
  rounds: number
  committed: number
  verifierChecks: number
  independentChecks: number
  checkSavings: number
  savingsRatio: number
  avgThroughput: number
  peakDraftBytes: number
  finalActiveBytes: number
  records: BranchRoundRecord[]
}

export function benchmarkScenarios(rounds = 20, pageSize = 4): ScenarioBenchmark[] {
  return (['shared-prefix', 'first-divergence'] as ScenarioId[]).map((scenarioId) => {
    const final = runBranchLab(scenarioId, rounds, pageSize)
    const records = final.rounds
    const elapsed = records.reduce((sum, record) => sum + record.elapsedMs, 0)
    const committed = records.reduce((sum, record) => sum + record.committed, 0)
    const verifierChecks = records.reduce((sum, record) => sum + record.verifierChecks, 0)
    const independentChecks = records.reduce((sum, record) => sum + record.independentChecks, 0)
    return {
      scenarioId,
      title: buildScenario(scenarioId, 0).title,
      rounds,
      committed,
      verifierChecks,
      independentChecks,
      checkSavings: independentChecks - verifierChecks,
      savingsRatio: independentChecks ? (independentChecks - verifierChecks) / independentChecks : 0,
      avgThroughput: elapsed ? (committed / elapsed) * 1000 : 0,
      peakDraftBytes: Math.max(...records.map((record) => record.draftPeakBytes)),
      finalActiveBytes: final.pages.filter((page) => page.state === 'active').length * PAGE_BYTES,
      records,
    }
  })
}
