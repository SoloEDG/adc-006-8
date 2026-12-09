# ADC-006 Spec Decode Lab

推测解码与分页 KV Cache 的确定性浏览器模拟器。每轮生成草稿候选，由验证模型逐 token 判定；遇到拒绝时只保留已接受前缀和验证模型替代 token。实验台呈现缓存页活跃/空闲状态、接受与拒绝记录，并用固定 20 轮负载对比草稿长度。

## Run

```sh
npm install
npm run dev
npm run typecheck
npm run build
```

浏览器计时是相对演示数据，不代表真实 GPU/模型吞吐或显存占用。缓存页按固定 4 KiB 记账；页槽容量可调整。验证序列固定以支持重复观察。

## Modules

- Draft / verifier trace: proposal candidates, token decisions, committed output, and bonus token.
- KV cache: page slot ownership, active and reusable pages, and position/reference invariants.
- Accept / reject ledger: round-level proposals, rollback and committed counts.
- Throughput comparison: fixed-round throughput and active cache occupancy for draft lengths 2, 4, 6 and 8.
- Parallel branch lab (`src/branchDomain.ts`, `src/BranchLab.tsx`): multiple draft branches are proposed side by side and merged into a shared-prefix trie. One verifier trace walks the trie depth by depth (a single check per position), the longest accepted prefix is selected with order-independent tie-breaking, and unselected tokens are released on branch switch so they never enter the committed sequence. Shared trie nodes occupy one physical slot; per-branch `chargedSlots` amortizes shared nodes by branch count and always sums exactly to the physical slot count. Two fixed inputs are compared: identical prefixes (`shared-prefix`) and first-token divergence (`first-divergence`). Parallel verifier checks are bounded by the sum of independent per-branch runs; see `src/branchDomain.test.ts`.

## Parallel branch semantics

- 共享前缀：相同 `(position, token)` 在 trie 中只落一个物理节点，按经过分支数均摊缓存归属，不重复计入。
- 同一验证轨迹：每个位置只向验证模型取一次结果，该位置的全部候选 token 共用这次判定；未命中即停止深入兄弟分支。
- 顺序无关：选中规则为「最长接受前缀，平局按分支 id 字典序」，交换候选输入顺序得到同一提交序列（测试覆盖）。
- 工作量上界：每轮与 20 轮累计口径下，并排验证次数均 ≤ 逐分支独立运行之和。
- 提交序列：最终输出逐 token 等于验证模型 oracle，分支切换后未选中草稿槽位全部释放。
- 固定 20 轮对照：`shared-prefix` 并行 120 次验证 vs 独立 200 次（节省 40%）；`first-divergence` 40 次 vs 60 次（节省 33.3%）。

## Baseline scope

This is the frozen starting implementation for the `adc-006` prompt set. It intentionally provides the five user-facing modules requested in the brief. Incremental candidate goals and their observed baseline gaps are recorded in `../.pinru-audits/adc-006/acceptance.json`.
