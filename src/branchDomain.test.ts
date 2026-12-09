import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  benchmarkScenarios,
  branchInvariantReport,
  buildScenario,
  createBranchLab,
  runBranchLab,
  runBranchRound,
  runScenarioRound,
  verifierTokenAt,
  PAGE_BYTES,
  type BranchSpec,
  type Scenario,
  type ScenarioId,
} from './branchDomain'
import { createInitialState, runRound } from './domain'

const ROUNDS = 20

function scenarioOf(id: ScenarioId): Scenario {
  return buildScenario(id, 0)
}

function reverseBranches(scenario: Scenario): Scenario {
  return { ...scenario, branches: scenario.branches.slice().reverse() }
}

describe('multi-branch parallel verification', () => {
  it('前缀相同场景：共享前缀合并缓存、验证次数严格少于独立运行之和', () => {
    const lab = runBranchLab('shared-prefix', ROUNDS)
    assert.deepEqual(branchInvariantReport(lab), [])
    const first = lab.rounds[0]

    // 4 + 6 = 10 个路径槽位；前 3 个 token 共享，物理只落 7 个 trie 节点。
    assert.equal(first.sumPathSlots, 10)
    assert.equal(first.physicalDraftSlots, 7)

    // 逐分支独立验证：B0 在 offset 3 拒绝需 4 次，B1 在 offset 5 拒绝需 6 次。
    assert.equal(first.independentChecks, 10)
    // 同一条验证轨迹：offset 0-4 命中（offset 3 沿 B1 的 keeps 继续），offset 5 失败，共 6 次。
    assert.equal(first.verifierChecks, 6)
    assert.equal(first.checkSavings, 4)
    assert.ok(first.verifierChecks < first.independentChecks)

    // 选中前缀更长的 B1 路径（5 个接受 token），B0 在 offset 3 出局。
    assert.equal(first.selectedBranchId, 'B1')
    assert.equal(first.acceptedPrefix, 5)
    assert.deepEqual(first.rejectedBranches, ['B0'])

    // 缓存归属之和恰为物理槽位，共享前缀没有被重复计入。
    const charged = first.footprints.reduce((sum, item) => sum + item.chargedSlots, 0)
    assert.ok(Math.abs(charged - first.physicalDraftSlots) < 1e-6)
    const shared = first.footprints.map((item) => item.sharedSlots)
    assert.deepEqual(shared, [3, 3])
    // B0 私有 1 槽、B1 私有 3 槽；共享 3 槽均摊 1.5/分支。
    const b0 = first.footprints.find((item) => item.branchId === 'B0')!
    const b1 = first.footprints.find((item) => item.branchId === 'B1')!
    assert.equal(b0.privateSlots, 1)
    assert.equal(b1.privateSlots, 3)
    assert.ok(Math.abs(b0.chargedSlots - 2.5) < 1e-6)
    assert.ok(Math.abs(b1.chargedSlots - 4.5) < 1e-6)
  })

  it('首 token 即分歧场景：无共享槽位，验证一次即终止', () => {
    const lab = runBranchLab('first-divergence', ROUNDS)
    assert.deepEqual(branchInvariantReport(lab), [])
    const first = lab.rounds[0]

    // 两条长度 4 的路径在 offset 0 就分叉，物理槽位 = 路径之和。
    assert.equal(first.sumPathSlots, 8)
    assert.equal(first.physicalDraftSlots, 8)
    assert.ok(first.footprints.every((item) => item.sharedSlots === 0))
    assert.ok(first.footprints.every((item) => item.chargedSlots === item.pathSlots))

    // 独立运行：B0 首 token 错误需 1 次，B1 offset 1 错误需 2 次，共 3 次；
    // 并行验证轨迹在 depth 0 命中 B1 的 the、depth 1 失败，共 2 次，且不超过独立之和。
    assert.equal(first.independentChecks, 3)
    assert.equal(first.verifierChecks, 2)
    assert.ok(first.verifierChecks <= first.independentChecks)

    // B0 在 offset 0 被拒，B1 接受 offset 0；选中 B1 的 1 token 前缀 + 验证替代。
    assert.equal(first.selectedBranchId, 'B1')
    assert.equal(first.acceptedPrefix, 1)
    assert.equal(first.committed, 2)
  })

  it('两种输入的工作量与吞吐对比可复现，逐轮记账保持自洽', () => {
    const [shared, divergence] = benchmarkScenarios(ROUNDS)
    assert.equal(shared.rounds, ROUNDS)
    assert.equal(divergence.rounds, ROUNDS)
    // 共享前缀节省的验证次数更多。
    assert.ok(shared.checkSavings > divergence.checkSavings)
    // 共享前缀的草稿峰值物理缓存更小（7 vs 8 槽位向上取整到页）。
    assert.ok(shared.peakDraftBytes <= divergence.peakDraftBytes)
    // 两种场景每轮并行验证次数都不超过独立运行之和。
    for (const bench of [shared, divergence]) {
      for (const record of bench.records) {
        assert.ok(record.verifierChecks <= record.independentChecks)
      }
    }
    // 确定性：同样输入两次运行结果完全一致。
    const rerun = benchmarkScenarios(ROUNDS)
    assert.deepEqual(rerun.map((item) => item.verifierChecks), [shared.verifierChecks, divergence.verifierChecks])
  })

  it('最终输出始终等于验证模型 oracle，未选中 token 绝不混入提交序列', () => {
    for (const id of ['shared-prefix', 'first-divergence'] as ScenarioId[]) {
      const lab = runBranchLab(id, ROUNDS)
      const perRound = id === 'shared-prefix' ? 6 : 2
      assert.equal(lab.committed.length, ROUNDS * perRound)
      lab.committed.forEach((token, index) => {
        assert.equal(token.position, index)
        assert.equal(token.text, verifierTokenAt(index))
      })
      // 所有提交 token 都落在活跃页上，且槽位内容就是该提交项。
      for (const page of lab.pages) {
        for (const slot of page.slots) {
          if (!slot) continue
          assert.equal(page.state, 'active')
          assert.equal(slot.text, verifierTokenAt(slot.position))
        }
      }
    }
  })

  it('改变候选顺序不改变已选提交序列（顺序无关性）', () => {
    for (const id of ['shared-prefix', 'first-divergence'] as ScenarioId[]) {
      const forward = runScenarioRound(createBranchLab(id), scenarioOf(id))
      const swapped = runScenarioRound(createBranchLab(id), reverseBranches(scenarioOf(id)))

      assert.equal(swapped.lastDetail!.selectedBranchId, forward.lastDetail!.selectedBranchId)
      assert.equal(swapped.rounds[0].acceptedPrefix, forward.rounds[0].acceptedPrefix)
      assert.deepEqual(
        swapped.committed.map((token) => [token.position, token.text]),
        forward.committed.map((token) => [token.position, token.text]),
      )
      assert.equal(swapped.rounds[0].verifierChecks, forward.rounds[0].verifierChecks)
    }
  })

  it('平局时按分支 id 决胜，与输入顺序无关', () => {
    // 两条分支都在 offset 1 出错：接受前缀都为 1，平局应稳定选择 id 较小的 B0。
    const make = (order: [string, string]): Scenario => {
      const specs: Record<string, BranchSpec> = {
        B0: { id: 'B0', label: 'A', tokens: [], wrongAt: [1] },
        B1: { id: 'B1', label: 'B', tokens: [], wrongAt: [1] },
      }
      const tokens = Array.from({ length: 4 }, (_, offset) =>
        offset === 1 ? 'WRONG' + offset : verifierTokenAt(offset),
      )
      specs.B0 = { ...specs.B0, tokens }
      specs.B1 = { ...specs.B1, tokens: tokens.slice() }
      return { id: 'first-divergence', title: 'tie', description: '', branches: order.map((key) => specs[key]) }
    }
    const r1 = runScenarioRound(createBranchLab('first-divergence'), make(['B0', 'B1']))
    const r2 = runScenarioRound(createBranchLab('first-divergence'), make(['B1', 'B0']))
    assert.equal(r1.rounds[0].selectedBranchId, 'B0')
    assert.equal(r2.rounds[0].selectedBranchId, 'B0')
    assert.deepEqual(
      r1.committed.map((token) => token.text),
      r2.committed.map((token) => token.text),
    )
  })

  it('并排验证累计次数不超过逐分支独立运行之和（20 轮全局口径）', () => {
    for (const id of ['shared-prefix', 'first-divergence'] as ScenarioId[]) {
      const lab = runBranchLab(id, ROUNDS)
      assert.ok(lab.verifierChecksTotal <= lab.independentChecksTotal)
      const expectedIndependent = lab.rounds.reduce((sum, record) => sum + record.independentChecks, 0)
      assert.equal(lab.independentChecksTotal, expectedIndependent)
    }
  })

  it('分支切换后未选中分支的草稿槽位全部释放，缓存只承载已提交 token', () => {
    const lab = runBranchLab('shared-prefix', 3)
    const liveSlotCount = lab.pages
      .filter((page) => page.state === 'active')
      .reduce((sum, page) => sum + page.used, 0)
    // 3 轮 × 6 提交 = 18 个存活 token，草稿 trie 节点不残留。
    assert.equal(liveSlotCount, lab.committed.length)
    assert.equal(lab.committed.length, 18)
    // 没有任何槽位引用分支 B0 的被拒草稿（替代 token 来自验证模型）。
    const allSlotTexts = lab.pages.flatMap((page) => page.slots.filter(Boolean).map((slot) => slot!.text))
    for (const token of lab.committed) {
      assert.ok(allSlotTexts.includes(token.text))
    }
  })

  it('与单草稿基线在相同验证 oracle 下产出同一提交序列', () => {
    // 两条完全相同的候选分支，逐 token 对照验证 oracle：错误位置写显式 wrong token。
    // 第 1 轮：位置 0..3 中位置 2 拒绝（与基线 ACCEPTANCE_PATTERN 的首个拒绝点一致）。
    const rejectAt = new Set([2])
    const tokens = Array.from({ length: 4 }, (_, offset) =>
      rejectAt.has(offset) ? 'draft-wrong-' + offset : verifierTokenAt(offset),
    )
    const scenario: Scenario = {
      id: 'shared-prefix',
      title: 'baseline parity',
      description: '',
      branches: [
        { id: 'B0', label: 'A', tokens: tokens.slice(), wrongAt: [2] },
        { id: 'B1', label: 'B', tokens: tokens.slice(), wrongAt: [2] },
      ],
    }
    const branchLab = runScenarioRound(createBranchLab('shared-prefix'), scenario)
    const baseline = runRound(createInitialState(4, 4))
    assert.deepEqual(
      branchLab.committed.map((token) => token.text),
      baseline.tokens.map((token) => token.text),
    )
    // 完全相同的两条分支：trie 物理节点等于单条路径长度，共享槽位 = 全部 4 个。
    assert.equal(branchLab.rounds[0].physicalDraftSlots, 4)
    assert.ok(branchLab.rounds[0].footprints.every((item) => item.sharedSlots === 4 && item.privateSlots === 0))

    // 第 2 轮起点为位置 3：两条分支与验证 oracle 完全一致，应全接受 4 个草稿并补 1 个 bonus。
    // 基线第二轮的草稿词表与验证词表不同，不做逐词对比，只校验 oracle 一致性与全接受语义。
    const allMatch = Array.from({ length: 4 }, (_, offset) => verifierTokenAt(3 + offset))
    const fullAccept: Scenario = {
      id: 'shared-prefix',
      title: 'full accept',
      description: '',
      branches: [
        { id: 'B0', label: 'A', tokens: allMatch.slice(), wrongAt: [] },
        { id: 'B1', label: 'B', tokens: allMatch.slice(), wrongAt: [] },
      ],
    }
    const branchLab2 = runScenarioRound(branchLab, fullAccept)
    // 第一轮提交 3 个（2 接受 + 1 替代），第二轮从下标 3 开始追加 5 个。
    assert.equal(branchLab.committed.length, 3)
    assert.deepEqual(
      branchLab2.committed.slice(3).map((token) => token.text),
      ['keeps', 'context', 'aligned', 'while', 'buffer'],
    )
    assert.deepEqual(branchInvariantReport(branchLab2), [])
    assert.equal(branchLab2.rounds[1].acceptedPrefix, 4)
    assert.equal(branchLab2.rounds[1].verifierChecks, 4)
    assert.equal(branchLab2.rounds[1].committed, 5)
    assert.equal(branchLab2.rounds[1].rejectedBranches.length, 0)
  })
})
