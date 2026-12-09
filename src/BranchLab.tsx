import { useMemo, useState } from 'react'
import {
  Check, CirclePlay, GitBranch, RotateCcw, ShieldCheck, StepForward, X,
} from 'lucide-react'
import {
  benchmarkScenarios,
  branchInvariantReport,
  createBranchLab,
  runBranchRound,
  setScenario,
  PAGE_BYTES,
  type BranchLabState,
  type ScenarioId,
  type TrieNode,
} from './branchDomain'

const SCENARIOS: Array<{ id: ScenarioId; title: string; hint: string }> = [
  { id: 'shared-prefix', title: '前缀相同', hint: '共享前 3 token，offset 3 / 5 分歧' },
  { id: 'first-divergence', title: '首 token 即分歧', hint: 'offset 0 / 1 即分叉，无共享槽位' },
]

function formatBytes(value: number) {
  return (value / 1024).toFixed(0) + ' KiB'
}

function nodeClass(node: TrieNode, selectedId: string | null): string {
  const classes = ['trie-node']
  if (node.accepted) classes.push('accepted')
  if (node.branchIds.length > 1) classes.push('shared')
  if (!node.accepted) classes.push('rejected')
  if (node.branchIds.includes(selectedId ?? '')) classes.push('on-selected')
  return classes.join(' ')
}

function TrieView({ state }: { state: BranchLabState }) {
  const detail = state.lastDetail
  if (!detail) return <div className="empty-state">执行首轮以构建共享前缀 trie。</div>

  const levels = new Map<number, TrieNode[]>()
  const walk = (node: TrieNode) => {
    node.children.forEach((child) => {
      const list = levels.get(child.depth) ?? []
      list.push(child)
      levels.set(child.depth, list)
      walk(child)
    })
  }
  walk(detail.root)
  const maxDepth = Math.max(...levels.keys())

  return (
    <div className="trie-canvas">
      {Array.from({ length: maxDepth }, (_, index) => index + 1).map((depth) => (
        <div className="trie-level" key={depth}>
          <div className="trie-level-label">offset {depth - 1}</div>
          <div className="trie-level-nodes">
            {levels.get(depth)!.map((node) => (
              <div className={nodeClass(node, detail.selectedBranchId)} key={node.key}>
                <b>{node.text}</b>
                <small>{node.branchIds.join(' · ')}</small>
                <span className="trie-node-state">
                  {node.accepted ? <Check size={11} /> : <X size={11} />}
                  {node.branchIds.length > 1 ? <em className="shared-tag">共享</em> : <em className="private-tag">私有</em>}
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

export default function BranchLab() {
  const [state, setState] = useState<BranchLabState>(() => createBranchLab('shared-prefix'))
  const errors = useMemo(() => branchInvariantReport(state), [state])
  const latest = state.rounds.at(-1)
  const benchmarks = useMemo(() => benchmarkScenarios(20, state.pageSize), [state.pageSize])

  function step() {
    setState((current) => runBranchRound(current))
  }
  function runSeveral(count = 5) {
    setState((current) => {
      let next = current
      for (let index = 0; index < count; index += 1) next = runBranchRound(next)
      return next
    })
  }
  function reset() {
    setState((current) => createBranchLab(current.scenarioId, current.pageSize))
  }
  function changeScenario(id: ScenarioId) {
    setState((current) => setScenario(current, id))
  }

  return (
    <section className="module-view panel branch-lab">
      <div className="module-title compare-title">
        <div>
          <div className="panel-kicker">PARALLEL BRANCH VERIFICATION</div>
          <h2>多候选分支并行验证</h2>
          <p>多条草稿分支并排构建共享前缀 trie，同一条验证轨迹逐位置判定；共享 token 只占一份物理缓存，分支切换后未选中 token 全部释放。</p>
        </div>
        <div className="branch-controls">
          <div className="branch-scenario-switch">
            {SCENARIOS.map((item) => (
              <button
                key={item.id}
                className={state.scenarioId === item.id ? 'scenario-button active' : 'scenario-button'}
                onClick={() => changeScenario(item.id)}
                aria-pressed={state.scenarioId === item.id}
              >
                <strong>{item.title}</strong>
                <small>{item.hint}</small>
              </button>
            ))}
          </div>
          <div className="branch-run-controls">
            <button className="icon-button" title="单步执行" aria-label="单步执行" onClick={step}><StepForward size={16} /></button>
            <button className="run-button" onClick={() => runSeveral(5)}><CirclePlay size={16} />运行 5 轮</button>
            <button className="icon-button" title="重置实验" aria-label="重置实验" onClick={reset}><RotateCcw size={16} /></button>
          </div>
        </div>
      </div>

      <div className="branch-metric-strip">
        <div><span>已完成轮次</span><strong>{String(state.rounds.length).padStart(2, '0')}</strong></div>
        <div><span>并行验证次数（累计）</span><strong>{state.verifierChecksTotal}</strong></div>
        <div><span>独立运行之和（上界）</span><strong>{state.independentChecksTotal}</strong></div>
        <div><span>已提交 token</span><strong>{state.committed.length}</strong></div>
        <div className={errors.length ? 'metric-error' : ''}><span>不变量</span><strong>{errors.length ? '异常' : '通过'}</strong></div>
      </div>

      {latest && (
        <>
          <div className="branch-round-head">
            <div><GitBranch size={15} /><span>第 {latest.round} 轮 · 选中分支 <b>{latest.selectedBranchId ?? '—'}</b> · 接受前缀 {latest.acceptedPrefix} · 提交 {latest.committed} tokens</span></div>
            <span className="verify-budget">验证 {latest.verifierChecks} 次 ≤ 独立 {latest.independentChecks} 次（节省 {latest.checkSavings}）</span>
          </div>

          <div className="branch-grid">
            <article className="panel-inner">
              <div className="panel-inner-head"><strong>共享前缀 Trie（物理缓存视图）</strong><span>相同 (position, token) 只落一个节点</span></div>
              <TrieView state={state} />
              <div className="trie-legend">
                <span><i className="dot accepted-dot" />验证命中</span>
                <span><i className="dot shared-dot" />共享节点（多分支经过）</span>
                <span><i className="dot rejected-dot" />未命中 / 已释放</span>
              </div>
            </article>

            <article className="panel-inner">
              <div className="panel-inner-head"><strong>同一条验证轨迹</strong><span>每个位置只取一次验证结果</span></div>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>depth</th><th>位置</th><th>候选 token</th><th>验证 token</th><th>判定</th></tr></thead>
                  <tbody>
                    {state.lastDetail!.decisions.map((decision) => (
                      <tr key={decision.checkIndex}>
                        <td className="mono">{decision.depth}</td>
                        <td className="mono">{decision.position}</td>
                        <td className="mono">{decision.candidateTexts.join(' / ')}</td>
                        <td className="mono">{decision.verifierText}</td>
                        <td><span className={decision.matched ? 'decision-pill accepted-pill' : 'decision-pill rejected'}>{decision.matched ? '命中' : '终止'}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="verifier-path">
                <ShieldCheck size={14} />
                <span>验证轨迹：{state.lastDetail!.verifierPath.join(' → ')}</span>
              </div>
            </article>
          </div>

          <article className="panel-inner footprint-panel">
            <div className="panel-inner-head"><strong>逐分支缓存占用</strong><span>共享节点按经过分支数均摊，各分支 charged 之和 = 物理槽位 {latest.physicalDraftSlots}（路径之和 {latest.sumPathSlots}）</span></div>
            <div className="table-wrap">
              <table>
                <thead><tr><th>分支</th><th>路径槽位</th><th>共享槽位</th><th>私有槽位</th><th>归属槽位（charged）</th><th>归属字节</th><th>状态</th></tr></thead>
                <tbody>
                  {latest.footprints.map((item) => (
                    <tr key={item.branchId}>
                      <td className="mono">{item.branchId} <small className="branch-label">{item.label}</small></td>
                      <td>{item.pathSlots}</td>
                      <td className="accepted-text">{item.sharedSlots}</td>
                      <td>{item.privateSlots}</td>
                      <td><strong>{item.chargedSlots}</strong></td>
                      <td className="mono">{formatBytes(item.chargedBytes)}</td>
                      <td>{item.branchId === latest.selectedBranchId ? <span className="decision-pill accepted-pill">选中提交</span> : latest.rejectedBranches.includes(item.branchId) ? <span className="decision-pill rejected">已拒绝</span> : <span className="decision-pill">平局未选</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="footprint-check">
              <span>草稿 trie 峰值 {formatBytes(latest.draftPeakBytes)}（{latest.physicalDraftSlots} 物理槽位 / 页 {state.pageSize}）</span>
              <span>提交后活跃缓存 {formatBytes(latest.activeCacheBytes)}</span>
              <span>替代 / bonus token：<b className="mono">{latest.replacementToken}</b></span>
            </div>
          </article>
        </>
      )}

      <article className="panel-inner scenario-benchmark">
        <div className="panel-inner-head"><strong>两种输入 · 固定 20 轮对照</strong><span>相同验证 oracle，确定性可复现</span></div>
        <div className="scenario-grid">
          {benchmarks.map((bench) => (
            <div className={state.scenarioId === bench.scenarioId ? 'scenario-card selected' : 'scenario-card'} key={bench.scenarioId}>
              <div className="scenario-card-head"><strong>{bench.title}</strong>{state.scenarioId === bench.scenarioId && <span>当前</span>}</div>
              <div className="scenario-stats">
                <div><span>净提交</span><b>{bench.committed}</b></div>
                <div><span>并行验证</span><b>{bench.verifierChecks}</b></div>
                <div><span>独立之和</span><b>{bench.independentChecks}</b></div>
                <div><span>验证节省</span><b className="accepted-text">{(bench.savingsRatio * 100).toFixed(1)}%</b></div>
                <div><span>平均吞吐</span><b>{bench.avgThroughput.toFixed(0)}<small> tok/s</small></b></div>
                <div><span>草稿峰值缓存</span><b className="mono">{formatBytes(bench.peakDraftBytes)}</b></div>
              </div>
            </div>
          ))}
        </div>
        <div className="compare-footnote">并排验证次数始终不超过逐分支独立运行之和；改变候选分支顺序不会改变已选提交序列（由单元测试守护）。</div>
      </article>
    </section>
  )
}
