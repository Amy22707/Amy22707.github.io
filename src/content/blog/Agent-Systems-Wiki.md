---
title: Agent Systems 研究笔记
description: Survey on Inference/Context/Memory/Scheduling/KV
publishedAt: 2026-10-22
updatedAt: 2026-11-19
draft: false
pinned: false
pinOrder: 1
tags:
  - Agents
  - AI_systems
  - LLM_Inference
---
<a id="topic-foundations"></a>
## 1. Inference Foundations

### 1.1 学习入口

- [CS336](https://cs336.stanford.edu/)：补充模型、训练和系统基础，重点连接资源核算、GPU、kernel 与并行。
- [All About Transformer Inference](https://jax-ml.github.io/scaling-book/inference/)：建立 Prefill、Decode、计算、访存、容量与推理引擎之间的联系。阅读主线：生成怎样进行 → 计算与带宽瓶颈 → 显存容量 → 优化技巧 → 多设备执行 → 推理引擎。

### 1.2 Transformer 与 KV cache

模型把 token 转成向量，经 Attention 与 FFN 逐层处理，最后得到词表分数 logits，再由采样器选出下一个 token。中间向量称为隐藏状态；FFN 是逐位置处理这些向量的前馈网络。

对单个注意力头，基本计算为：

$$
Q=XW_Q,\qquad K=XW_K,\qquad V=XW_V
$$

$$
\operatorname{Attention}(Q,K,V)
=\operatorname{softmax}\!\left(\frac{QK^\top}{\sqrt{d_h}}+M\right)V
$$

$M$ 表示因果等掩码。后续位置需要历史 K、V；历史 Q 主要用于计算历史位置自身的输出。因果注意力下，追加 token 不改变已有位置的 K、V，因此可以缓存复用。

缓存避免历史投影与前向的重复计算，但新 query 仍要访问有效历史。Attention 输出是向量，经后续网络和词表投影得到 logits；生成的 token 可以从整个词表选择。

FFN 对每个位置分别进行非线性变换。MoE 层包含多套专家 FFN，由 router 按 token 选择少数专家；专家和 router 的参数都通过训练学习。专家总数及 Top-k 中的 k 通常是模型配置。EP 将专家分布到设备，EPLB 通过专家放置、副本等机制平衡设备负载。

### 1.3 Prefill 与 Decode

| 阶段      | 做什么                   | 典型系统特点                            |
| ------- | --------------------- | --------------------------------- |
| Prefill | 处理已知输入，建立生成所需的 KV 和状态 | 多个输入 token 可以并行；长输入通常更容易利用算力      |
| Decode  | 根据已有状态持续生成新 token     | 普通自回归具有逐步依赖；小 batch 容易受到带宽和执行开销限制 |

Prefill 与 Decode 的瓶颈取决于模型、上下文、batch、精度和硬件。增加并发可以分摊权重读取，也会增加 KV 占用、读取量和排队压力。
### 1.4 计算、搬运与存储成本

对 $X\in\mathbb{R}^{B\times D}$、$W\in\mathbb{R}^{D\times F}$，计算 $Y=XW$：

$$
\mathrm{FLOPs}\approx 2BDF.
$$

一个乘法和一次累加约计两个 FLOPs。这里的 $B$ 是本轮处理的 token 数。BF16 每个元素为两字节，若输入和权重各读一次、输出写一次，理想搬运量为：

$$
\mathrm{Bytes}\approx 2(BD+DF+BF).
$$

标准注意力布局中，单请求各层 KV 大小可估算为：

$$
\mathrm{KVBytes}=2s\,N_{\mathrm{layers}}N_{\mathrm{KVheads}}d_hL,
$$

其中 $s$ 是每个元素的字节数，$L$ 是缓存长度；前面的 2 对应 K、V。MLA、跨层共享、稀疏与混合架构需要按实际布局计算。

分析时先区分计算量、数据搬运量与存储容量，再判断哪项限制执行速度。

### 1.5 优化机制

| 机制 | 主要节省什么 |
| --- | --- |
| GQA / MQA | 减少 KV 头数，降低存储与读取需求 |
| 权重 / KV 量化 | 降低每个元素的存储和传输字节数 |
| FlashAttention | 减少 Attention 中间结果的显存读写 |
| Ragged reads | 减少对 padding 的无效读取 |
| PagedAttention | 按块管理 KV，减少空间浪费 |
| Prefix caching | 复用匹配前缀的已有计算，减少重复 Prefill |
| Continuous batching | 随请求加入和结束，动态组织执行批次 |
| Chunked prefill | 将长输入分块，协调 Prefill 与 Decode 的执行 |
| CUDA Graph | 减少重复发起 GPU 操作的开销 |
| Speculative decoding | 起草并验证多个候选，尝试一次推进多个 token |

<a id="topic-engines"></a>

## 2. Inference Engines
<a id="material-nano-vllm"></a>
### 2.1 nano-vLLM

[nano-vLLM](https://github.com/GeeeekExplorer/nano-vllm) 是轻量推理引擎，适合沿一次请求追踪整个执行过程。

| 组件 | 核心职责 |
| --- | --- |
| LLMEngine | 接收请求、推进循环、收集结果 |
| Sequence | 保存 token、执行状态与 KV 块表 |
| Scheduler | 从等待和运行队列中选出本轮请求 |
| BlockManager | 分配、复用和回收 KV 块 |
| ModelRunner | 准备张量、执行模型、采样新 token |
| models / layers | 实现模型结构与算子 |

核心循环：

```python
seqs, is_prefill = scheduler.schedule()
token_ids = model_runner.call("run", seqs, is_prefill)
scheduler.postprocess(seqs, token_ids, is_prefill)
```

所读本地版本先安排 Prefill，选中后本轮即返回；没有 Prefill 时才安排 Decode，显存不足会抢占请求。Prefill 的首个请求可以分块处理。

BlockManager 维护逻辑 token 位置到物理 KV 块的映射，通过前缀哈希查找可复用块，用引用计数处理共享。引用归零后，块内容可以暂时保留，直到被重新分配覆盖。

<a id="material-vllm"></a>
### 2.2 vLLM

[vLLM](https://docs.vllm.ai/en/latest/) 将请求处理、逐轮调度、KV 管理、模型执行和输出连接起来。先记住几种机制各自节省什么：

| 机制 | 直观作用 |
| --- | --- |
| Continuous batching | 某个请求结束后，及时加入新的请求 |
| PagedAttention | 用分页方式管理 KV，减少显存碎片 |
| Prefix caching | 相同前缀复用已有 KV，减少重复 Prefill |
| Chunked prefill | 拆分长输入，协调 Prefill 与 Decode |

分页管理主要解决空间分配，前缀缓存主要避免重复计算。它们可以配合使用。

参考：[架构](https://docs.vllm.ai/en/latest/design/arch_overview/)、[前缀缓存](https://docs.vllm.ai/en/latest/features/automatic_prefix_caching/)、[分块 Prefill](https://docs.vllm.ai/en/latest/configuration/optimization/#chunked-prefill)。

<a id="material-deepinfer"></a>

### 2.3 DeepInfer

所读 [DeepInfer](https://github.com/deepseek-ai/DeepInfer) 版本支持 DeepSeek-V4.1-Flash，主要提供离线推理引擎。阅读入口是 `examples/offline_inference.py` → `LLMEngine` → Scheduler、BlockManager 与模型执行。

| 机制                        | 需要记住什么                     |
| ------------------------- | -------------------------- |
| Optimized kernels         | 用专门算子提高计算与访存效率             |
| Attention DP / CP         | 分配不同请求或不同上下文片段的工作          |
| MoE EP / EPLB             | 分布专家，并平衡各设备的专家负载           |
| DSpark                    | 先起草多个 token，再按置信度和负载分配验证预算 |
| SWA bounded replay        | 利用滑动窗口结构，只重放有限后缀来恢复相关状态    |
| 异步调度                      | CPU 准备下一批时，让 GPU 继续运行      |
| Batch-invariant inference | 控制批次组成变化引起的数值差异            |
| Deterministic sampling    | 配合固定种子和相应配置复现采样            |
| Structured outputs        | 用 JSON Schema、语法等约束生成格式    |

官方[部署 Q&A](https://github.com/deepseek-ai/DeepInfer/blob/main/doc/inference_deployment_qa.md)进一步介绍视觉编码、Prefill、Decode 分离，以及共享 KV、负载均衡和容错。共享缓存可减轻“为了命中缓存而挤在同一台机器”的问题，连接到 Agentix 与 Vesta 的路由决策。

SWA 的有限后缀重放要结合多层依赖理解；它不能推出整个模型只依赖最后几个 token。完整生产缓存服务和集群组件也并非全部包含在开源引擎中。

<a id="paper-2610-23787"></a>
### 2.4 DLite

论文：[DLite: History-Free Speculative Decoding for Agentic AI](https://arxiv.org/abs/2610.23787)。 [代码](https://github.com/SJTU-DAI-Sys/DLite)。

**Abstract**

Speculative decoding has become a mainstream technique for accelerating large language model (LLM) inference by using a lightweight draft model to generate candidate tokens that are subsequently verified by the target model. However, agentic workloads introduce long and continuously evolving contexts and frequent multi-turn interactions. Under such workloads, we observe that existing draft models suffer from up to an 80% degradation in acceptance length, while maintaining their historical KV cache introduces substantial system overhead. In this paper, we identify the growing historical context as a common source of both problems and introduce DLite, a history-free speculative decoding framework for agentic AI. DLite directly **reuses contextual hidden states from the target model** and performs local speculative prediction without explicitly maintaining the historical context, transforming an increasingly complex modeling problem into local simple prediction problem. A lightweight sequential head further restores intra-block causal dependencies with low overhead. To effectively train this heterogeneous history-free architecture, we introduce a tailored two-stage training strategy. Experiments on general-purpose, long-context and agentic workloads show that DLite achieves 2 ∼ 6 acceptance length and outperforms the state-of-the-art speculative decoding method, DSpark, up to 70%.

**主张与研究方法：** DLite 改进的是投机解码中的“起草”环节。普通解码由大模型逐个生成 token；投机解码先用便宜的草稿模型提出候选，再让大模型一次计算多个候选位置的分布。候选前缀通过验证，就能一次推进多个 token。起草越便宜、被接受的候选越多，收益越大。

**它要解决什么：** 长程 Agent 的历史越来越长，草稿侧也要保存、更新和读取历史 KV。DLite 希望把“理解长历史”的工作交给目标大模型，让草稿侧只负责当前位置附近的预测。DSpark 也使用目标模型的特征；DLite 的关键变化是进一步取消草稿侧的历史 KV。

**怎样工作：**

1. **复用目标模型的隐藏状态。** 隐藏状态是模型读过上下文后形成的内部向量，包含有助于后续预测的信息。DLite 从目标模型提取这些表示，加上当前已确定的 anchor token（本轮起草的起点）和若干候选位置的占位符。它还用层来源标记区分来自不同层的表示。目标模型仍保留自己的 KV，历史信息通过这些表示传给草稿侧。
2. **并行骨干先计算多个位置。** 较重的 Transformer 骨干一次产生多个未来位置的表示 $h_1,h_2,\ldots$，并使用局部位置进行预测。这样大部分起草计算可以并行完成。
3. **轻量顺序头补足依赖。** 并行计算时，第二个位置还不知道第一个位置最后采样出了什么。DLite 用低秩 RNN 风格的小模块，逐步接收本轮前面起草的 token，再修正当前位置的表示。较重的上下文处理并行，少量顺序计算只负责草稿块内部的依赖。
4. **修正后才投影到词表。** 隐藏状态是内部特征，logits 是给词表中每个 token 的分数。DLite 先融合上下文与前面草稿的信息，再生成最终 logits，减少额外的中间全词表投影。
5. **交给目标模型验证。** 目标模型批量检查候选；接受有效前缀，在拒绝处按验证规则修正，再用最新的目标模型表示开始下一轮。每轮草稿局部重建，不累积自己的历史 KV。

信息流可简写为下面的形式；它用于解释计算顺序，不是实现的逐行公式：

$$
s_j=g(s_{j-1},E(x_{j-1})),\qquad
\widetilde h_j=f(h_j,s_j),\qquad
\mathrm{logits}_j=W_{\mathrm{vocab}}\widetilde h_j.
$$

其中，$h_j$ 是并行骨干给当前位置的表示；$s_j$ 记住本轮前面已经起草的 token；$\widetilde h_j$ 是融合后的表示。比如先起草了 `of`，后一个位置就应据此更倾向 `course`，而不是把两个位置各自猜出的词随意拼接。

**为什么还需要训练：** 直接拿目标模型的隐藏状态，并不会自动得到好草稿。DLite 先让无历史的草稿模型学习一个结构相近、能访问历史的教师，作为过渡；再移除这个教师，直接对齐最终目标模型的预测分布。这就是两阶段训练。蒸馏指用教师的预测指导学生学习，目标是让草稿与大模型的概率分布更接近。

| 与 DSpark 比较 | DSpark | DLite |
| --- | --- | --- |
| 草稿侧历史 | 保留历史 KV | 不维护历史 KV，每轮从目标表示起草 |
| 块内依赖修正 | 给基础 logits 加入顺序修正 | 先在隐藏空间修正，再投影到词表 |
| 重点 | 半自回归起草，以及置信度和负载感知的验证调度 | 减少历史维护与起草计算，并训练这种结构 |

**主要结论：**

- 核心是让大模型处理历史、草稿模型做局部预测；“无历史”指草稿侧不维护历史 KV。
- 并行负责较重计算，轻量顺序模块负责块内依赖，兼顾速度与候选连贯性。
- 最终输出仍受目标模型验证约束；收益还取决于候选接受情况与实际执行开销。
<a id="topic-measurement"></a>
## 3. Measurement

这一组工作帮助判断“问题在哪里”。有的测完整工作流，有的细看搜索、缓存历史或记忆构建；共同要求是把最终任务结果与执行过程一起记录。
<a id="paper-2608-15127"></a>
### 3.1 AgentSysBench

论文：[From LLM Inference to Agentic Workloads: Characterization and Implications for Serving Systems](https://arxiv.org/abs/2608.15127)。

**Abstract**

Agentic applications are shifting AI serving from isolated model inference to long-running workloads in which LLMs coordinate tools, environments, and persistent state. However, the system behavior of these workloads—where latency, cost, and bottlenecks arise—remains poorly characterized, leaving serving systems to rely on assumptions built for conventional inference. We present AgentSysBench, a benchmark suite and measurement toolkit with **ten representative agentic applications and unified systems-level instrumentation**. Across controlled deployments and production traces, we identify six properties that distinguish agentic workloads from conventional LLM serving: (1) execution is heavyweight and stateful, with non-LLM components dominating latency in 5 of 10 applications and sandbox working-set memory peaking at 28 GB per session; (2) applications compose components with heterogeneous resource affinity—GPU-bound inference, memory-bound retrieval, CPU-bound sandboxes—whose task latencies diverge by up to 32×; (3) bottlenecks shift across requests, models, and deployments; (4) production sessions hold state idle for minutes to hours between active steps; (5) a control-plane tax— auxiliary LLM calls and context overhead from tool schemas and observations—crowds out productive compute and context; and (6) production traces from three applications reveal heavy cross-request redundancy in search queries and web fetches, exposing a large caching opportunity. Four design explorations demonstrate that these findings are actionable: task-aware serving reduces latency by 29–40%, communication-aware placement by up to 4.5×, state offloading reduces memory usage by 4.6×, and tool-result caching removes 35.2% of redundant search calls and saves 19.3% of aggregate search latency.

**主张与研究方法：** 单次模型调用不能解释完整 Agent 的成本。作者用十类应用和生产轨迹，将模型、工具、环境、状态、通信与资源消耗放到同一条执行时间线上。

**主要结论：**

- 执行重且有状态：工具和环境可能主导耗时，沙箱还会占用大量内存。
- 不同组件需要不同资源：模型依赖 GPU，检索与沙箱还可能受内存、CPU 限制。
- 瓶颈随请求、模型与部署方式变化。
- 会话空闲时仍可能长期保留状态。
- 工具说明、观察和辅助模型调用会增加额外开销。
- 不同请求会重复搜索或获取网页，存在共享缓存机会。

作者分别探索任务感知服务、组件放置、空闲状态卸载和工具结果缓存，用来验证这些测量发现的优化价值。
<a id="paper-2610-30181"></a>

### 3.2 OpenDS-World

论文：[Deep Search in Real-World Web Environments](https://arxiv.org/abs/2610.30181v1)。

**Abstract**

Despite substantial progress in Deep Search agents, their ability to conduct end-to-end research in real-world open Web environments remains insufficiently evaluated. Unlike static retrieval settings, information on the real-world Web is distributed across diverse sources, modalities, and heterogeneous formats, often involving complex interaction mechanisms that require agents to autonomously search for, access, and integrate relevant evidence during execution. To address this gap, we introduce the OpenDS task, designed to evaluate agents’ ability to perform **multi-step deep search in the live, open Web**. This task requires agents to autonomously explore the real Web, discover and connect relevant evidence from multiple independent sources through Web search, browser interaction, and evidence processing, and ultimately determine a unique factual answer. Building on this task formulation, we construct OpenDS-World, a benchmark comprising 200 challenging tasks spanning diverse information modalities, heterogeneous file formats, and interactive access requirements, with independent human verification to ensure evidence validity and answer uniqueness. We evaluate 12 frontier models under a unified tool environment and execution protocol. The best-performing model achieves 39.0% accuracy, while human evaluation across 1,000 independent attempts yields 21.1% accuracy. Further analyses of tool usage, search cost, termination behavior, and failure recovery reveal substantial differences in research strategies across models, as well as persistent challenges in tool coordination and long-horizon search management. OpenDS-World provides a unified evaluation platform for systematically assessing and advancing agents’ autonomous deep search capabilities in real-world open Web environments.

**主张与研究方法：** 构建 200 个真实网页调查任务，让 Agent 从视频线索出发，跨网页、文件和媒体搜集证据。用统一工具和预算评测 12 个模型，同时分析答案、耗时、工具调用与失败行为。

**主要结论：**

- 最好的模型准确率为 39%，多步证据搜集仍然困难。
- 更多工具调用和 token 消耗，不一定带来更高准确率。
- 失败调用次数占比小，却占用很大一部分工具执行时间。
- Agent 主动结束搜索，不代表答案正确。
- 不同模型分别受时间上限或工具调用次数上限限制。

**研究启发：** 除了模型推理速度，还应关注慢失败恢复、工具选择、预算分配和停止判断，并同时衡量准确率与成本。

<a id="paper-2610-05833"></a>
### 3.3 Request Order Matters

论文：[Request Order Matters: Cache-History Sensitivity in Selective KV-Cache Reuse for Rolling Agents](https://arxiv.org/abs/2610.05833v1)。

**Abstract**

Long-running agents repeatedly call an LLM while retaining most of their document window, evicting old documents, and appending new ones. These rolling updates break exact prefix caching and motivate non-prefix KV-cache reuse with selective recomputation. We show that persistent KV-cache reuse with selective recomputation can be history-dependent: in our rolling-agent workload, **an unchanged prompt can produce different answers** depending on the requests processed before it. At a matched 5% recomputation budget, document-aligned recomputation reduces answer variation across request orders from 69.0% with CacheBlend’s token top-k policy to 26.1%. When each prompt is evaluated after a different sequence of preceding requests, document-aligned recomputation improves fidelity to full prefill by 34.5–52.5 percentage points over token top-k, while both policies achieve approximately 5.7× median TTFT speedup. Our ablation study shows that, in our rolling-agent workload, contiguity is the main factor associated with robust selective recomputation.

**主张与研究方法：** 当 Agent 删掉最早的一份文档、追加新文档时，保留下来的文字虽然没变，其位置和前面的上下文已经变了。原来的 KV 因而不再等同于对新输入完整计算得到的 KV。选择性重算尝试修补其中一部分，同时复用剩余状态。

作者比较两种选择方式：

- **零散 token top-k：** 比较某个选择层上“当前计算的 K”和“缓存 K”的差距，把预算分给偏差最大的单个 token；选中的位置可能散落在很多地方。
- **连续片段：** 先把 token 组织成文档或固定片段，按片段平均偏差选择；预算有剩余时，再选一段连续窗口，使实际重算 token 数一致。被选中的位置在后续层重新计算。

实验固定每条请求的文本、模型与贪心采样，只改变整条请求进入系统的先后顺序，并让缓存跨请求保留。这样测的是“之前的请求留下什么状态”，而不是把当前输入中的文档随意打乱。

**主要结论：**

- 同一个输入可能因缓存历史不同而得到不同答案；逐次请求的近似误差会成为系统状态的一部分。
- 正常时间顺序下两者差异不显著；乱序和倒序时，连续片段更接近完整 Prefill 的结果。
- 消融支持连续性这一共同因素，尚未发现文档边界或按偏差排序带来的额外显著优势；它没有完整解释连续性更稳的底层原因。
<a id="paper-2606-06448"></a>
### 3.4 Agent Memory Characterization

论文：[Agent Memory: Characterization and System Implications of Stateful Long-Horizon Workloads](https://arxiv.org/abs/2606.06448v2)。 [代码](https://github.com/Tambe-Lab/agent-memory-profiling) · [IISWC 2026](https://iiswc.org/iiswc2026/program.html)。

**Abstract**

LLM agents are increasingly deployed on long-horizon tasks requiring sustained reasoning over extended interaction histories. Realizing this at scale requires agents to persistently store, retrieve, and update their own memory across sessions. A rich ecosystem of agent memory systems has emerged spanning flat retrieval, LLM-mediated extraction, consolidating fact stores, and agentic control flows. Yet, their system-level behavior remains uncharacterized. We present the first systems characterization of agent memory. First, we introduce a system-oriented taxonomy classifying agent memory systems along four axes. Second, we build a **phase-aware profiling harness** attributing cost to construction, retrieval, and generation. Third, we characterize ten representative systems across two benchmark suites, uncovering how design choices shift cost across the write and read paths. Finally, we derive 10 system recommendations covering construction scheduling, capability floors, amortization via query volume, freshness-latency tradeoffs, and fleet-scale management.

**主张与研究方法：** 对十种记忆系统分阶段记录调用、耗时、能耗和存储，并改变构建模型大小与会话到达间隔。实验覆盖 MemoryAgentBench、MemoryArena 和 Qwen3-1.7B 至 32B 等设置。

**主要结论：**

- 查询快可能来自昂贵的提前构建。Qwen3-32B、300 次 LongMemEval 查询的设置中，每个正确答案的能耗相差约 45 倍。
- 构建时的大量输入处理、embedding 和细碎串行调用，决定了批处理与 GPU 利用率的优化空间。
- 构建模型过小，可能无法正确生成工具调用或结构化记忆，省下计算却破坏后续可用性。
- 异步写入要权衡新鲜度：等写完再回答会增加延迟，直接回答可能读到旧状态。

<a id="paper-2608-00101"></a>
### 3.5 Copilot in the Wild

[论文](https://arxiv.org/abs/2608.00101) · [全文](https://arxiv.org/html/2608.00101v1) · [公开数据与分析代码](https://github.com/Azure/AzurePublicDataset/blob/master/GitHubCopilotCodingAgentDataset2026.md)

**Abstract**

AI coding agents (e.g., GitHub Copilot, Claude Code, Codex) interleave multi-step LLM inference with tool execution, creating a workload different from chatbots. We present the first production-scale characterization of this workload using sampled GitHub Copilot traces from June 2026, comprising 3.2M users, 13M sessions, 761M LLM calls, and 95T tokens. Our analysis reveals distinctive workload properties with important systems implications. For example, agentic coding sessions consist of sparse user-initiated turns, each unfolding into an **autonomous agent loop** of LLM calls coupled nearly 1:1 with tool execution. This structure yields KV cache hit rates averaging 90% within a turn, but falling to 55% across turn boundaries and drastically invalidated after events like model switches or context compaction. Diverse workflows and user behaviors are observed with variable and long-tailed token consumption, time span, and tool calls. We highlight the difference between quick agentic turnaround times and the minutes-long user idle periods at turn boundaries, and design a lightweight idle-time predictor that captures 86–90% of total idle time, enabling proactive decisions for efficient resource orchestration. These findings challenge assumptions underlying current LLM-serving systems and provide an empirical foundation for agent-native infrastructure.

**主张与研究方法：** 真实用户使用编码 Agent 时，包含连续自动执行、用户停顿、模型切换、工具失败和上下文压缩。只用固定任务或合成到达过程评测，容易遗漏这些事件怎样改变缓存复用和资源占用。论文通过 GitHub Copilot 在 Visual Studio、VS Code 中的生产遥测，观察完整会话的结构和开销。

先区分三个层次：**Session（会话）** 包含多次用户交互；**Turn（用户轮次）** 从一条用户消息开始，到 Agent 本次自主执行结束；**Step（步骤）** 是其中一次模型调用或工具调用。因此，一次 turn 可以包含很长的“模型 → 工具 → 模型”链。轮内等工具与轮间等用户，是两类不同的空闲。

遥测记录调用时间、token 数、缓存计数、匿名模型标签、工具种类与调用状态。作者按会话和轮次串联这些事件，比较边界前后的缓存变化、压缩前后的输入、失败后的重试，以及不同工作流和用户类型的负载。数据不含原始 prompt、代码和工具输出；工具调用成功也不等于编码任务完成。

论文还训练一个 **空闲时长预测器**。输入是刚结束的 turn 的耗时、调用数、token、失败情况，以及会话进度、历史空闲等特征；使用 LightGBM 分位数回归，输出不同空闲时长的概率分布。由此构造生存曲线 S(t)，表示“下一轮在 t 秒后仍未到来”的概率。已经等待 t₀ 秒时，可用 S(t₀+Δ)/S(t₀) 更新“还会再等 Δ 秒”的概率，无需重新训练。它提供回收决策信号，最终是否卸载 KV 或休眠容器还要结合恢复成本与资源压力判断。

**主要结论：**

- **缓存收益与会话结构紧密相关。** 轮内连续追加历史有利于前缀复用；轮间用户停顿、模型切换与上下文重写，会产生不同形式的冷启动。轮内短暂等工具和轮间长时间等用户，适合采用不同保留策略。
- **压缩有即时成本和后续缓存成本。** 压缩本身需要额外模型调用；改写前缀后，下一次请求还可能重新 prefill。需要把摘要调用、冷启动和后续多轮节省放在一起观察。
- **工具的影响会传递到模型。** 工具输出扩充后续 prompt，失败可能引发反复诊断与重试。只看工具执行时间，会漏掉它造成的后续推理负担；在排除用户空闲的活跃时间里，论文观察到模型调用耗时占主导。
- **空闲预测提供了资源回收机会。** 轮次边界比每次工具暂停更适合作为候选时点；不同任务历史大小和工作区状态，又会改变误回收的代价。作者验证的是预测能力，尚未实测完整回收控制器带来的系统收益。

这是客户端生产观察，缺少 GPU 利用率、服务端队列和显存压力；缓存淘汰原因部分由命中率与空闲时长的关系推断。模型名称被匿名化，无法据此判断 DeepSeek/Qwen 的具体表现。公开样本约 30 万个会话，包含元数据和图表分析脚本，规模与论文分析的总体不同；缺少文本和任务验收信号，不能直接复原可执行的编码任务或测任务成功率。

**研究启发：** CoMem/ACON 讨论怎样整理上下文，Continnum/MORI 讨论怎样跨间隔保留状态；这篇补上了真实会话中哪些事件、哪些用户行为触发代价的证据。可以先按“轮内工具等待、轮间用户等待、压缩之后”分组，判断各自的恢复负担，再考虑是否值得设计统一或分阶段策略。公开元数据可用于调查时间与负载现象；语义损失和 Qwen/DeepSeek 上的实际收益仍需另行验证。

<a id="paper-2610-31710"></a>
### 3.6 Compact-Bench

[论文](https://arxiv.org/html/2610.31710v2) · [代码](https://github.com/cai-jianfeng/compact-bench) · [数据](https://huggingface.co/datasets/caijanfeng/compact-bench)

**Abstract**

Context compaction lets long-horizon coding agents continue beyond their context windows, but can erase the state needed to finish a task. Prior evaluations measure efficiency, retained information, or end-to-end success, leaving the effect of a specific history replacement difficult to isolate. Compact-Bench pairs **full-history and summary-only continuations from a shared repository state**, and evaluates recurring details and successive production compactions. It covers 35 SWE-bench repairs, 146 agentic sessions, and 106 production chains. Across 14 summarizer backbones, stable damage ranges from 5 − 64% of 22 full-history successes: Claude Opus 4.8 preserves the most repairs, while DeepSeek-Flash damages the most. With Kimi-K3 as summarizer, the Kimi Code prompt preserves the most task continuations (19/22), whereas Claude Code retains the most recurring details (15.0%). LLM summaries retain at most 16.0% of recurring details, compared with 79.1% for mechanical extraction; production summaries retain 15.7% at the first boundary. Failures recur across methods: one repair is damaged by 13/14 backbones, and another by all 5 prompts. These results show that reliable compaction requires preserving the progress needed to complete a task, and that retaining relevant information alone does not ensure successful continuation. Code and data are available online.

**主张与研究方法：** 编码 Agent 压缩历史后，仓库里的修改还在，但此前排除过的假设、测试约束和下一步计划可能丢失。论文从同一段历史、同一仓库快照出发，分别给同一个续跑 Agent 完整历史或仅给摘要，比较后续修复能否通过测试。该设计把压缩前已经发生的工作固定下来，减少两条完整轨迹天然不同带来的干扰。

评测分三部分：配对续跑测任务保留；用后续交互中再次出现的细节测摘要覆盖；在记录下来的生产会话里追踪细节能否跨多次压缩保留。三个指标分别回答“能否继续修复”“具体信息是否留下”和“多次压缩后是否仍可见”。

**主要结论：** 在 35 个 SWE-bench 修复中，作者以完整历史可通过的 22 个任务计算损伤率。固定 Claude Code 摘要提示与 Kimi-K3 续跑模型时，14 个摘要模型的稳定损伤率为 5%–64%；有的任务跨多种摘要方法仍容易失败。固定 Kimi-K3 比较摘要提示时，保留更多字面细节的提示与保留最多修复结果的提示不同。结果受仓库任务、模型和预算限制；字面重复不等于语义保留，生产链观察也不能直接证明修复失败。

**研究启发：** 用配对续跑设计比较压缩策略时，可以同时记录修复通过、摘要生成开销和压缩后首轮新增 prefill。这样能把“保住任务进度”和“省下推理计算”放到同一次干预中比较；本文主要提供前者的测量设计。

<a id="topic-context"></a>
## 4. Context and Memory

历史越长，每轮输入越贵，但删掉信息又可能影响后续行动。这里的主要决策是：何时整理、保留什么、由谁决定，以及删出工作窗口的内容能否找回。
<a id="paper-2605-30842"></a>
### 4.1 CoMem

论文：[CoMem: Context Management with A Decoupled Long-Context Model](https://arxiv.org/abs/2605.30842)。 [代码](https://github.com/horizon-llm/CoMem)。

**Abstract**

Context management enables agentic models to solve long-horizon tasks through iterative summarization of previous interaction histories. However, this process typically incurs substantial decoding overhead for the extra summarization tokens, which significantly affect the end-to-end response latency at deployment. In this paper, we introduce COMEM, a novel framework that **decouples memory management from the primary agent workflow**, enabling these processes to execute in parallel. We propose a k-step-off asynchronous pipeline that overlaps the memory model’s summarization with the agent’s inference, effectively masking the latency of context processing. To ensure robustness under this asynchronous setting, we introduce a reward-driven training strategy that aligns the memory model to capture sufficient statistics for the agent’s decision-making. Theoretical analysis confirms that COMEM offers a superior efficiency-effectiveness trade-off compared to coupled architectures. Our extensive experimental results on SWE-Bench-Verified show that COMEM provides 1.4x latency improvements upon vanilla long-context solutions while preserving most of the performance. Furthermore, we demonstrate that these latency gains scale favorably with increased system throughput, offering a modular path forward for the independent optimization of agent reasoning and memory compression.

**主张与研究方法：** 如果让主 Agent 停下来自己写摘要，后续执行就要等待摘要完成。CoMem 把这件事交给独立的小记忆模型，同时让主 Agent 继续工作。

它采用 **k-step-off（滞后 k 步）的异步流水线**：

1. 记忆模型拿到此前历史，在后台生成新摘要。
2. 主 Agent 用“最近完成的摘要 + 尚未纳入摘要的原始交互”继续推理和调用工具。摘要虽然滞后，近期信息仍通过原始缓冲区提供。
3. 新摘要就绪后，在同步点替换旧摘要，并保留仍需携带的近期记录；新的摘要前缀需要重新 Prefill。
4. 同一个摘要沿用期间，后续观察可以增量追加，继续复用前缀 KV。

这里的 k 决定两次整理之间隔多少步：间隔长可以摊薄摘要更新和重新 Prefill，但近期缓冲区会变长。记忆模型还经过专门训练，目标是让摘要支持主 Agent 后续决策，而不只是把原文写得简短流畅。

**主要结论：**

- 解耦让摘要计算与主任务重叠，有机会隐藏一部分压缩等待。
- 异步的关键是保留近期原始记录，不能只把旧摘要当作最新状态。
- 摘要替换会影响 KV 复用，k、摘要长度与质量共同决定取舍。
<a id="paper-2605-05191"></a>
### 4.2 LongSeeker

论文：[LongSeeker: Elastic Context Orchestration for Long-Horizon Search Agents](https://arxiv.org/abs/2605.05191)。

**Abstract**

Long-horizon search agents must manage a rapidly growing working context as they reason, call tools, and observe information. Naively accumulating all intermediate content can overwhelm the agent, increasing costs and the risk of errors. We propose that effective context management should be adaptive: parts of the agent’s trajectory are maintained at different levels of detail depending on their current relevance to the task. To operationalize this principle, we introduce Context-ReAct, a general agentic paradigm for elastic context orchestration that **integrates reasoning, context management, and tool use in a unified loop**. Context-ReAct provides five atomic operations: Skip, Compress, Rollback, Snippet and Delete, which allow the agent to dynamically reshape its working context, preserving important evidence, summarizing resolved information, discarding unhelpful branches, and controlling context size. We prove that the Compress operator is expressively complete, while the other specialized operators provide efficiency and fidelity guarantees that reduce generation cost and hallucination risk. Building on this paradigm, we develop LongSeeker, a long-horizon search agent fine-tuned from Qwen3-30B-A3B on 10k synthesized trajectories. Across four representative search benchmarks, LongSeeker achieves 61.5% on BrowseComp and 62.5% on BrowseComp-ZH, substantially outperforming Tongyi DeepResearch (43.2% and 46.7%) and AgentFold (36.2% and 47.3%). These results highlight the potential of adaptive context management, showing that agents can achieve more reliable and efficient long-horizon reasoning by actively shaping their working memory.

**主张与研究方法：** 普通 ReAct 在“思考 → 调用工具 → 接收观察”中不断追加历史。LongSeeker 的 Context-ReAct 把编辑上下文也变成 Agent 的动作：每步一起生成思考、上下文操作和普通工具调用，运行环境再据此构造下一步输入。

五种操作承担不同工作：

| 操作 | 怎样改变下一轮上下文 |
| --- | --- |
| Skip | 保持当前内容，不进行编辑 |
| Compress | 将选定历史改写为简短总结 |
| Rollback | 回到此前的上下文位置，舍弃后续工作分支 |
| Snippet | 摘取要保留的原文片段，减少重写造成的信息变化 |
| Delete | 删除选定的无用历史 |

例如，搜索结果很多但只有一段相关时，可以摘录；一个分支已走不通时，可以回退；已经解决的子问题可以压成简短结论。作者用包含这些操作的合成轨迹微调模型，让“何时、对哪里、怎样编辑”成为可学习的策略。

**主要结论：**

- 上下文不必只有“全部保留”或“全部摘要”两种状态，可以按任务需要保留不同细节。
- 专门的摘录、删除与回退动作，让 Agent 更直接地控制信息，而不必每次都生成一份新摘要。
- 这里的回退作用于模型历史，环境中已经发生的修改需要另外恢复。

**研究启发：** 把资源管理决策暴露为 Agent 可调用的动作，是一种通用设计。与 ACM 比较操作集合，与 AgentRewind 区分上下文编辑和环境恢复。

<a id="paper-2607-23809"></a>

### 4.3 ACM

论文：[ACM: Agentic Context Management for Long Horizon Tasks](https://arxiv.org/abs/2607.23809)。

**Abstract**

Agentic tasks are inherently long-horizon and multi-turn, constantly accumulating context through interactions with the environment. Existing context compression methods inevitably incur information loss and are triggered by rigid heuristic rules, leaving them misaligned with the agent’s evolving reasoning focus. We propose Agentic Context Management (ACM), a framework that equips agents with purpose-built context editing tools for lossless context management. Inspired by the interaction between short-term and long-term human memory, the agent autonomously decides when to compress its context, **offloads discarded content to an external memory system, and queries it on demand** for later retrieval. Building on this framework, we further develop a post-training pipeline that constructs high-quality demonstrations of context management and improves model performance on both agentic search and coding tasks. Further analysis reveals that effective context management reduces peak token pressure, enables extended explorations, and yields more consistent solutions across independent trials. Code, data, and model checkpoints are available at <https://github.com/lixiaochuan2020/agentic-context-management>.

**主张与研究方法：** ACM 把上下文管理做成两类显式工具，让任务模型自己决定何时使用。

1. **整理工作上下文。** 调用 `manage_context`，把已有交互压成适合后续决策的内容，同时将原始消息保存在外部记忆中。
2. **按需找回原文。** 后续发现摘要不够用，再调用 `query_memory` 查询被移出工作窗口的细节。压缩后的窗口承担日常推理，外部原文承担恢复。
3. **学习何时调用。** 教师根据轨迹补入有必要的上下文管理动作，并纠正不必要的调用；用这些示范后训练任务模型。训练同时教“该调用”与“该克制”，避免每一步都整理记忆。

例如，Agent 可以把一轮排查压成“已排除配置错误”；后面需要核对具体参数时，再取回原始日志。“无损”主要来自原文仍被保存，并不是一段短摘要自动包含全部信息。

**主要结论：**

- 压缩时机和找回时机可以作为任务策略的一部分学习。
- 工作窗口与原文存档分工，允许保留简洁输入，同时保有回查途径。
- 原文可恢复还不够，模型必须能判断缺了什么，并正确查询、使用它。

<a id="paper-2608-21690"></a>
### 4.4 Scroll

论文：[Context as an Environment: Programmatic Context Management for Long-Horizon Agents](https://arxiv.org/abs/2608.21690)。

**Abstract**

LLM agents increasingly take on long-running tasks whose history grows far beyond a single model context window. Existing approaches compress earlier interactions or extract selected information into fixed memory representations, committing to what to preserve before future needs are known. We present Scroll, a context manager that treats each agent session as an executable Session Environment. The environment is backed by an **append-only Event Log and a sandboxed, persistent Python kernel**. The kernel maintains a typed namespace across model calls, allowing tool outputs, retrieved history, and derived state to be bound to variables rather than serialized into the prompt at each call. Model-written code searches, materializes, and transforms session state through exec; only explicitly printed projections enter the model’s working view for the next call. Context management thus becomes a programming task that inherits the improving coding abilities of LLMs, while the Event Log preserves lossless historical ground truth. As the working view approaches its budget, stale spans are evicted but remain recoverable: an eviction index keeps compact landmarks tied to exact Event Log addresses, so that the agent navigates directly to evicted regions instead of searching the full log. With Qwen3.8-Max as the backbone, Scroll achieves 94.8% on LongMemEvalS; 73.1% on BEAM10M , surpassing the best published memory system by 5.1 points; and 86.7% on LOCA256K, exceeding the best published long-horizon agent by 37.4 points.

**主张与研究方法：** Scroll 将会话历史做成一个可以编程访问的 **Session Environment**，由两部分组成：

- **Event Log（事件日志）：** 原始交互只追加、不覆盖，每段内容有稳定地址。
- **持久 Python 环境：** 变量跨模型调用保留，可绑定工具结果、取回的记录和计算结果。

Agent 通过 `exec` 写代码检索日志、展开片段、筛选数据和做计算，再用 `print` 决定哪些结果放进下一轮工作上下文。比如，工具返回一大张表时，可以把表保存在变量中，计算某一列的统计值，只打印统计值，而不是反复把整张表塞入 prompt。

工作窗口接近预算时，旧片段可以移出，但会留下与日志地址对应的紧凑导航索引。需要细节时，Agent 沿索引读取原文。日志负责保真存储，程序负责信息处理，打印结果负责控制模型本轮看到的内容。

**主要结论：**

- 上下文管理可以转化为程序任务：检索、计算和选择输入，不必总依靠提前写摘要。
- “完整历史长期保存”和“本轮输入保持小”可以同时实现。
- 效果依赖模型写查询和处理证据的能力；持久变量也不等同于完整的系统故障恢复。

**研究启发：** 把大对象留在执行环境，把必要信息送给模型。这种思路也适用于表格、搜索结果和代码分析，而不仅是聊天历史。

<a id="paper-2609-40118"></a>

### 4.5 ReCAP

论文：[Persistent Context Graphs for Efficient Memory Compaction in LLM Agents](https://arxiv.org/abs/2609.40118)。

**Abstract (paraphrased)**

As agent histories grow, selecting relevant material for a new request can require reprocessing old context after its KV cache has expired. ReCAP saves attention-based importance scores and message dependencies in a persistent graph. When a new request arrives, it combines the stored scores with relevance cues from the request and follows dependency links to recover supporting messages **without an extra model call for selection**. The authors estimate about 95% lower latency for compaction and cold restoration compared with Codex’s summarization baseline on the two tested model families. They also report comparable quality with roughly half the historical context on SWE-Together and improved coding accuracy on Lost-in-Conversation.

**主张与研究方法：** ReCAP 希望在下一条用户请求真正到来时再选历史，但又不想为选择而重新让模型读完整会话。它提前记录推理中产生的注意力信号，构建持久的上下文图。

1. **记录用过什么。** 历史消息块成为图节点；注意力形成的重要性分数，表示过去执行时哪些块经常被利用。
2. **记录依赖谁。** 图边连接一段记录与它需要的此前上下文。例如某段结论可能依赖更早的定义或工具结果。
3. **新请求到来后选择。** 将历史重要性与当前请求中的标识符等相关性线索结合，挑选消息，再沿依赖边补上支撑内容。
4. **兼顾后续复用。** 一个用户轮次内部尽量固定所选历史前缀，工具步骤只追加新内容；下一个用户请求可以重新选择，也可以找回上轮未选中的块。

图和文本独立于 KV 保存。即使 GPU 缓存过期，系统仍能先从图中选出较短文本，再对选中的输入建立新 KV；选择本身不需要额外模型调用。

**主要结论：**

- 历史重要性与当前相关性解决不同问题，二者结合还能适应任务方向变化。
- 保留结论时带上依赖，比只选孤立高分消息更能维护上下文完整性。
- 持久图把“选择历史”与“是否还留着 KV”解耦，但选中文本仍需相应的模型计算。

**研究启发：** 可以把昂贵执行过程中顺便得到的信号存下来，支持未来的廉价决策。
<a id="paper-2510-00615"></a>

### 4.6 ACON

论文：[ACON: Optimizing Context Compression for Long-horizon LLM Agents](https://arxiv.org/abs/2510.00615v3)。 [代码](https://github.com/microsoft/acon) · [ICML 2026](https://www.microsoft.com/en-us/research/publication/acon-optimizing-context-compression-for-long-horizon-llm-agents/)。

**Abstract**

Large language models (LLMs) are increasingly deployed as agents in dynamic real-world environments, where success depends on maintaining precise records of actions and observations. However, the resulting unbounded context growth in long-horizon agentic tasks makes two critical bottlenecks: prohibitive inference memory costs and reasoning degradation due to irrelevant information. Existing compression methods fail to fully address this, often relying on brittle heuristics or requiring parameter updates impractical for proprietary or large-scale LLMs. We introduce Agent Context Optimization (ACON), a unified framework that optimally compresses both observations and history into concise, informative representations. Distinct from prior works, ACON employs an optimization in natural language space: it **iteratively refines compression guidelines based on failure analysis of the agent**, ensuring critical state information is preserved without model fine-tuning. To further minimize computational overhead, we distill the optimized compressor into smaller models. Experiments on AppWorld, OfficeBench, and Multi-objective QA demonstrate that ACON reduces peak token usage by 26–54% while improving task success over existing compression baselines. Notably, it enables smaller LMs to function effectively as long-horizon agents, achieving up to 46% performance improvement by mitigating context distraction. Our code is available at <https://github.com/microsoft/acon>.

**主张与研究方法：** ACON 优化的是指导压缩器的自然语言规则，而不是先修改任务模型权重。

它通过任务反馈改进规则：

1. 对同一任务比较两种轨迹：完整上下文能够成功，压缩上下文却失败。
2. 让较强模型分析压缩后丢失了什么，例如关键标识符、尚未满足的约束或工具结果。
3. 把这些失败原因写成更好的压缩指南，再运行任务、继续检查。优化先关注保住任务所需信息，再尝试进一步缩短表达。
4. 将学到的指南用于历史或最新观察压缩。若额外压缩调用太贵，可以再把这个行为蒸馏到较小模型；蒸馏属于额外训练步骤。

例如，笼统的“保留重要信息”可以被任务反馈改成“保留文件路径、错误位置和未完成要求”。这只是说明规则如何具体化的例子，具体应保留什么由任务反馈决定。

**主要结论：**

- 压缩质量可以通过任务失败改进，而不是只凭摘要是否流畅、压缩比是否高来判断。
- 历史与最新工具观察都能压缩，但它们丢失信息的风险不同。
- 优化指南不要求更新主模型参数；压缩调用仍有计算成本，缩短输入未必缩短任务耗时。

**研究启发：** ACON 展示的是“用下游任务反馈优化上游表示”。与 CoMem 连起来看，一个研究怎样压缩，另一个研究压缩何时执行。
<a id="paper-2511-03475"></a>

### 4.7 ContextPilot

论文：[ContextPilot: Fast Long-Context Inference via Context Reuse](https://arxiv.org/abs/2511.03475v4)。[代码](https://github.com/EfficientContext/ContextPilot) · [MLSys 2026 正式论文页](https://proceedings.mlsys.org/paper_files/paper/2026/hash/b0131b6ee02a00b03fc3320176fec8f5-Abstract-Conference.html)。

**Abstract**

AI applications increasingly depend on long-context inference, where LLMs consume substantial context to support stronger reasoning. Common examples include retrieval-augmented generation, agent memory layers, and multi-agent orchestration. As input contexts get longer, prefill latency becomes the main bottleneck. Yet today’s prefill acceleration techniques face a trade-off: they either preserve reasoning quality but deliver little KV-cache reuse, or improve reuse at the cost of degraded reasoning quality. We present CONTEXTPILOT, a system that accelerates prefill by introducing context reuse as a new mechanism for faster long-context inference. CONTEXTPILOT introduces a context index to identify overlapping context blocks across LLM interactions (e.g., across users and turns). It further proposes **context alignment and de-duplication techniques** to maximize KV-cache reuse. To preserve reasoning quality under reuse, it introduces succinct context annotations that prevent quality degradation. Finally, CONTEXTPILOT is built around a modular architecture with a clean interface that integrates with existing inference engines. Extensive evaluation shows that CONTEXTPILOT reduces LLM prefill latency by up to 3× compared to state-of-the-art methods while preserving reasoning quality. At longer context lengths, it can even improve reasoning quality. CONTEXTPILOT is open-sourced at: <https://github.com/EfficientContext/ContextPilot>.

**主张与研究方法：** 多轮检索经常拿回相同文档，但顺序不同，或者把此前已有内容再放一遍。ContextPilot 在输入组装和推理引擎之间增加上下文优化层，主动把输入组织成更容易精确命中缓存的形式。

**输入与输出：** 输入是用户问题、检索或记忆模块提供的 context blocks（上下文块），以及当前缓存信息；输出是对齐、去重并带有简短注释的新 prompt，再交给原推理引擎。

核心流程：

1. **建 Context Index（上下文索引）。** 记录各请求用了哪些块、哪些共同前缀仍在缓存中。树节点表示共享块或已有上下文路径；利用块的交集形成可共享部分，并随请求、缓存回收更新。这里只存块标识和元信息，不再训练一个语言模型。
2. **按已有前缀对齐。** 找到最合适的共享路径，把可复用块放到相同前缀，剩余块尽量维持原有顺序。请求调度也利用这些共享路径，增加已生成缓存被下一请求复用的机会。
3. **补充顺序注释。** 重排会改变检索结果的优先级。系统把原来的阅读优先级写成短注释，放在文档之后、问题之前，让共享文档前缀仍一致。
4. **跨轮去重。** 已经在会话历史中的块，或不同块中的重复片段，可以换成指向原位置的注释，只新增必要内容。被引用的信息仍需处于模型可访问的历史中；引用文字本身不能替代已经不可访问的证据。

一个示意：

```text
缓存已有：[A, B, C]
新检索顺序：[B, A, D]

对齐后：[A, B, D] + “原阅读优先级 B > A > D” + 问题
        └─ A、B 与已有前缀一致 ─┘
```

**主要结论：**

- 在输入组装层发现和组织重叠，可以提高现有精确前缀缓存的使用机会。
- 物理排列与语义优先级可以通过注释分开表达，但注释并不提供数学上的答案不变保证。
- 精确复用保证的是改写后输入的对应计算；改写相对原输入是否保持任务含义，还需单独判断。因果相关的操作历史不宜直接当作可任意交换的证据块。

**研究启发：** 与 CacheBlend 的区别是改变哪一层：ContextPilot 改文本组织，CacheBlend 修补不完全匹配的 KV。可进一步讨论，在长程 Agent 中怎样区分可重排证据、版本约束和必须保持顺序的执行历史。

<a id="paper-2602-13594"></a>
### 4.8 Hippocampus

[论文](https://proceedings.mlsys.org/paper_files/paper/2026/hash/a1d04870cf83a0f29819d66f1dfdbfcb-Abstract-Conference.html) · [全文](https://proceedings.mlsys.org/paper_files/paper/2026/file/a1d04870cf83a0f29819d66f1dfdbfcb-Paper-Conference.pdf)

**Abstract**

Agentic AI systems require persistent memory to store user-specific histories beyond the limited context window of LLMs. Existing memory systems rely on the dense vector databases, knowledge-graph traversal, or hybrids, which incur high retrieval latency and poor storage scalability. We introduce HIPPOCAMPUS, an agentic memory management system that uses compact binary signatures for semantic search and lossless token-ID streams for exact content reconstruction. Its core is a **Dynamic Wavelet** Matrix (DWM) that compresses and co-indexes both streams to support ultra-fast search in the compressed domain, thus avoiding costly dense-vector or graph computations. For a fixed tokenizer vocabulary, the storage footprint of this design grows linearly with memory size, making it suitable for long-horizon agentic deployments. Empirically, across LoCoMo and LongMemEval, HIPPOCAMPUS achieves end-to-end retrieval latency that is comparable to or lower than the evaluated agentic memory baselines, with 1.1×–31.5× speedups over the evaluated baselines, and reduces per-query token footprint by 1.1×–14.5×, while maintaining competitive task accuracy.

**主张与研究方法：** 外部记忆要持续写入新历史，再根据当前问题检索片段。稠密向量索引、知识图谱和多次模型调用都可能增加写读开销。Hippocampus 选择把“用于快速寻找候选的表示”和“用于准确取回的原文”分开，使用压缩数据结构管理两者。

它维护两条对应的数据流：

- **Content DWM：** 保存完整 token ID 序列，以及每段记忆的起止位置；取出后可以还原该段原文。
- **Signature DWM：** 保存 token 的紧凑二进制签名，用来寻找近似相关片段。签名相近只表示候选，不提供原文无损召回保证。

这里的 **DWM（Dynamic Wavelet Matrix，动态小波矩阵）** 是一种给整数序列建立紧凑索引的数据结构。普通 Wavelet Matrix 按整数二进制的高位到低位逐层组织：每层按当前位为 0/1 分组，保留组内相对顺序，再建立下一层。每层的元素排列会变化，不能直接理解成把原始二进制编码竖着叠起来。

它提供三个基本操作：**rank** 数某个值在一段前缀中出现几次，**select** 找某个值第几次出现的位置，**access** 按原始位置还原值。DWM 在追加新 token 时，每层插入对应的一位，再用 rank 计算下一层插入位置，使新增内容可被查询，避免每次追加都重建整个静态索引。

完整流程：

1. **写入原文。** 把对话、历史等转成 token ID；记录说话者、时间与片段起止位置，写入 Content DWM。
2. **生成签名。** Random Indexing（随机索引）给 token 分配固定的稀疏随机向量，再聚合局部窗口中的邻居向量，获得带上下文的表示；从活跃分量生成短二进制签名，写入 Signature DWM。这里利用局部共现，省去逐段调用大型 embedding 模型的流程。
3. **转换问题。** 用 LLM 从问题中抽取关键词，按相同规则转换为查询签名。
4. **寻找候选。** 在签名索引中做 Hamming-ball search（汉明球搜索）：允许候选与查询的二进制码相差至多 r 位。XOR 找出不同位，POPCOUNT 统计差异数；rank/select 帮助定位出现位置，再结合片段范围检查多个关键词是否共同出现。
5. **还原片段。** 用候选的起止位置访问 Content DWM，还原完整 token ID 和文字，交给回答模型。

例如，问题问“Bob 第一次游戏获胜是什么时候”，查询先抽出关键词，签名索引定位相关对话；Content DWM 再取回原句及时间信息。这个过程保留被取回片段的细节，检索阶段仍可能漏掉相关片段。

**主要结论：** 近似候选检索与精确内容还原可以分别优化：前者使用紧凑签名和位运算，后者保留完整证据。作者在 LoCoMo、LongMemEval-S 上报告检索效率和记忆问答质量的较好取舍；这是记忆检索/问答评测，尚不能推出真实长程 Agent 执行得到相同比例加速。

压缩存储与输入 token 减少有不同来源：DWM 改善索引/存储布局，只取相关片段才减少送入模型的文本。签名长度、搜索半径会影响碰撞、漏召回、候选数量与开销；LLM 关键词抽取和结果装配仍有成本。固定词表下存储量随历史长度线性增长，动态索引的构建复杂度为 O(n log n)，不能把存储线性增长理解成全部操作都是线性时间。

主要支持的是历史追加；作者提出用元数据墓碑屏蔽旧片段、定期重建回收空间的遗忘方案，未展示完整动态删除系统。正式正文未充分列明各实验模型的精确配置，也未报告在 Qwen/DeepSeek 上的结果；完整作者代码和可复现配套发布未核实。

与 ACM/Scroll 的联系在于：它们决定何时访问外部历史，Hippocampus 提供一种底层索引与原文取回方式。保留完整历史解决信息保存问题，如何选中对下一步行动有用的历史仍需检索策略承担。

<a id="paper-2604-24039"></a>

### 4.9 AgenticCache

[论文](https://proceedings.mlsys.org/paper_files/paper/2026/hash/c66a9db149261435664284a20b6f1d42-Abstract-Conference.html) · [全文](https://proceedings.mlsys.org/paper_files/paper/2026/file/c66a9db149261435664284a20b6f1d42-Paper-Conference.pdf) · [代码与实验日志](https://github.com/hojoonleokim/MLSys26_AgenticCache)

**Abstract**

Embodied AI agents increasingly rely on large language models (LLMs) for planning, yet per-step LLM calls impose severe latency and cost. In this paper, we show that embodied tasks exhibit strong plan locality, where the next plan is largely predictable from the current one. Building on this, we introduce AgenticCache, a planning framework that reuses cached plans to avoid per-step LLM calls. In AgenticCache, each agent queries a **runtime cache of frequent plan transitions**, while a background Cache Updater asynchronously calls the LLM to validate and refine cached entries. Across four multi-agent embodied benchmarks, AgenticCache improves task success rate by 22% on average across 12 configurations (4 benchmarks × 3 models), reduces simulation latency by 65%, and lowers token usage by 50%. Cache-based plan reuse thus offers a practical path to low-latency, low-cost embodied agents. Code is available at <https://github.com/hojoonleokim/MLSys26_AgenticCache>.

**主张与研究方法：** 具身 Agent 每完成一步高层计划就等待 LLM 决定下一步，会使执行长时间停顿。结构化任务中，相邻计划经常重复，例如“去抓取物体 → 运输物体”。论文把这种规律称为 **plan locality（计划局部性）**，用本地缓存给出下一步，后台 LLM 负责确认和校正。

这里缓存的是 **两个相邻高层计划的转移 Pi → Pj**，不保存模型 KV。每个 Agent 维护自己的缓存，条目包含转移次数和历史状态范围，例如已完成子目标数、手持物品数、访问房间数。运行时：

1. **查找与过滤。** 根据上一个计划 Pi 找后继，排除当前状态不在条目历史范围内的候选。范围来自经验统计，只是适用性过滤，不能保证动作一定正确。
2. **打分执行。** 分数 S = C × I；C 是该转移出现的次数，I 是候选计划被后台 LLM 确认的次数除以成为可行候选的次数。前者体现局部常见程度，后者补充跨情境的确认记录。选择最高分计划后立即执行。
3. **后台比较轨迹。** Updater 发起 LLM 查询时保存当时的上下文和计划。LLM 返回时，Agent 可能已前进数步；系统检查建议的计划是否已经出现在这段执行轨迹中。若出现，就认为缓存提前给出了 LLM 的选择，增加相应统计；若未出现，更新缓存、降低误预测转移的权重，并在建议可执行时替换当前计划。
4. **减少重复调用。** LLM 确认当前计划后，等它完成再继续查询；校正切换后，也等替代计划完成，避免反复打断。缓存没有合适候选时，暂时等待 LLM 给出新计划，再写入缓存。

例如缓存已选“抓取 B”，后台 LLM 返回时也建议“抓取 B”，系统会确认该选择；之后缓存选了“运输”，后台却建议“去 C”，系统在可执行时转向新计划。校正针对高层行为，已经发生的环境变化不会自动撤销；它没有 token 级投机解码的无损保证。

缓存可从空表在线积累，也可用与评测任务分开的少量成功 GPT-5 轨迹做 **warm-start（预填充启动）**。这些轨迹用于填缓存和统计，不重新训练 LLM 参数。

**主要结论：** 计划有规律时，部分逐步推理可以由缓存承担，把 LLM 从每一步的必经路径移到后台。单纯按固定模式行动会丢失环境适应性，状态过滤、在线校正和查询抑制共同决定效果。

主要局限是计划局部性依赖任务：开放式编码、探索未必具有同样的转移规律；多 Agent 的局部选择还可能争抢资源、错过交接，后台校正可能来得太晚。作者提出更高阶转移、子过程缓存与协调机制作为后续方向。

**研究启发：** CoMem 让记忆整理与执行重叠，这里让计划校验与执行重叠。共同需要明确后台结果到达时，主流程已经前进多远、哪些操作仍能修改。迁移到编码 Agent 前，应先确认是否存在可复用的计划片段，以及误执行后需要付出多少恢复代价。

<a id="paper-2506-14852"></a>

### 4.10 APC

[论文](https://arxiv.org/abs/2506.14852) · [全文](https://arxiv.org/html/2506.14852v2) · [会议论文页](https://proceedings.neurips.cc/paper_files/paper/2025/hash/9549f7d06700f0966d5f938f1d11022a-Abstract-Conference.html)

**Abstract**

LLM-based agent applications have shown increasingly remarkable capabilities in complex workflows but incur substantial costs and latency due to extensive planning and reasoning requirements. Existing LLM caching techniques (like context caching and semantic caching), primarily designed for serving chatbots, are insufficient for agent applications where outputs depend on external data and environmental contexts. We propose Agentic Plan Caching (APC), a novel test-time memory that extracts, stores, adapts, and reuses **structured plan templates** from planning stages of agent applications across semantically similar tasks to reduce the cost and latency of serving. Unlike traditional semantic caching, our system extracts plan templates from completed agent executions at test-time, employs keyword extraction to match new requests against cached plans, and utilizes lightweight models to adapt these templates to task-specific plans with contexts. Evaluation across multiple real-world agent applications shows that our system can reduce costs by 50.31% and latency by 27.28% on average while maintaining performance, offering a more efficient solution for serving LLM-based agents that complements existing LLM serving infrastructures.

**主张与研究方法：** 相似任务可能使用相同的解题步骤，但数据、实体和环境每次不同。APC（Agentic Plan Caching，智能体计划缓存）保存可复用的计划模板，在新任务上用小模型适配，减少昂贵规划模型的重复调用。

流程分为命中、未命中和建缓存三个部分：

1. **提取任务意图。** 轻量模型把当前问题概括为关键词，例如“从文件里的数据求平均值”对应“均值计算”。主设计按关键词精确匹配缓存，避免全文相似度被公司名、数字等细节主导。
2. **命中后适配。** 小规划模型读取模板和本次上下文，填入实体、参数、数据来源，生成当前计划；执行模型仍然读取当前外部资料完成任务。复用模板不会直接复用旧答案。
3. **未命中时正常规划。** 大规划模型生成新计划，执行模型行动，再根据反馈决定是否继续 Plan–Act 循环。
4. **成功后提炼。** 对执行日志先做规则过滤，删去冗长推理等内容；再用轻量模型移除具体名称、数值，形成“关键词—计划模板”条目。系统必须有办法判定这次执行可用于建缓存；开放任务中的成功判定仍是实际部署条件。

教学示例：旧任务是“计算公司 A 某年的利润率”，新任务换成公司 B 和另一年。模板保留“查收入与利润、对齐单位、计算比率”的步骤，本次数据与最终结果重新获取和计算。

APC 与 AgenticCache 的复用单位不同：APC 在相似任务间复用并适配结构化模板；AgenticCache 根据当前计划和状态预测下一段高层计划，再由后台 LLM 校正。两者都无需重新训练 LLM 参数，也都需要检查历史经验在当前情境是否适用。

**主要结论：** 计划模板把可复用的方法与本次数据分开，允许小模型借用大模型过去的规划经验。作者报告成本与延迟改善，但质量相对始终使用大规划模型的基线仍有损失，不能视为无损缓存。完整日志作为示例可能过长，小模型不一定能有效使用；过滤后的模板更易适配。


<a id="topic-scheduling"></a>
## 5. Scheduling and KV

跨轮调用之间会有工具等待。系统既要让任务及时继续，也要给其他任务腾出计算与显存。先区分整份 KV 的保留、放置和路由，再看一份 KV 内部的有损压缩。
<a id="paper-nsdi26-agentix"></a>

### 5.1 Agentix

论文：[Agentix: An Efficient Serving Engine for LLM Agents as General Programs](https://www.usenix.org/system/files/nsdi26-luo.pdf)。

**Abstract**

Large language model (LLM) applications are evolving beyond simple chatbots into dynamic, general-purpose agentic programs, which scale LLM calls and output tokens to help AI agents reason, explore, and solve complex tasks. However, existing LLM serving systems ignore dependencies between programs and calls, missing significant opportunities for optimization. Our analysis reveals that programs submitted to LLM serving engines experience long cumulative wait times, primarily due to head-of-line blocking at both the individual LLM request and the program. To address this, we introduce Agentix, an LLM serving system that treats programs as first-class citizens to minimize their end-to-end latencies. Agentix intercepts LLM calls submitted by programs, enriching schedulers with program-level context. We propose two scheduling algorithms—for single-threaded and distributed programs—that **preempt and prioritize LLM calls based on their programs’ previously completed calls**. Our evaluation demonstrates that across diverse LLMs and agentic workloads, Agentix improves throughput of programs by 4-15× at the same latency compared to state-of-the-art systems, such as vLLM.

**主张与研究方法：** Agentix 把同一任务产生的多次模型调用关联起来，调度时考虑“这个任务已经获得多少计算服务”。

**PLAS：串行任务的累计服务。** 每个程序记录此前完成的模型调用实际执行时间。新调用继承这个历史，累计获得服务较少的程序倾向获得较高优先级。工具等待和排队时间不算模型服务。这样，一个已经运行很久的任务，不能只因为又发出一条短请求就重新获得“新任务”的待遇。

**ATLAS：并行任务的服务路径。** 并行分支的服务时间直接相加，可能过度惩罚并行程序。ATLAS 使用已观察到的累计服务路径。直观上，前面共享阶段花了 5 个单位，随后两条并行分支各花 3 和 8，最长路径是 13，而不是把所有工作相加为 16。实际调度根据已完成调用持续更新估计，不预知未来完整执行图。

**怎样执行优先级：** 将调用放进多级队列，结合运行配额和抢占控制连续占用；等待过久可以提升优先级，缓解饥饿。跨引擎路由还要考虑程序已有缓存在哪里。

**主要结论：**

- 任务级累计服务能暴露逐调用调度遗漏的信息，减少反复排队和队首阻塞。
- 串行累计与并行服务路径解决不同情形，不能统一按调用次数或 token 数相加。
- 这些都是基于历史的调度启发式，效果取决于历史服务与剩余工作之间的关系。

**研究启发：** 单次请求的优先级应继承任务信息。与 Continnum 比较，关键是工作负载更适合服务较少的任务优先，还是让已开始的任务连续推进。

<a id="paper-2511-02230"></a>

### 5.2 Continnum

论文：[Continnum / Continuum: Efficient and Robust Multi-Turn LLM Agent Scheduling with KV Cache Time-to-Live](https://arxiv.org/abs/2511.02230v7)。

**Abstract**

KV cache management is essential for efficient LLM inference. To maximize utilization, existing inference engines evict finished requests’ KV cache if new requests are waiting. This policy breaks for agentic workloads, which interleave LLM calls with tools, introducing pauses that prevent effective KV reuse across turns. Since many tool calls have much shorter durations than human response multi-turn chatbot, it would be promising to retain the KV cache in during these tools. However, many challenges remain. First, we need to consider both the potential cost of recomputation or reloading (if offloading enabled) as well as the increasing queueing delays after eviction from GPU. Second, due to the internal variance of tool call durations, the method needs to remain robust under limited predictability of tool call durations. We present Continnum, a serving system to optimize job completion time for multi-turn agent workloads by introducing **time-to-live mechanism for KV cache retention**. For requests that generate tool calls, Continnum selectively pins the KV cache in GPU memory with a time-to-live value determined by the reload cost and potential queueing delay induced by eviction. When the TTL expires, the KV cache can be automatically evicted to free up GPU memory, providing robust performance under edge cases. When combined with program-level first-come-first-serve, Continnum preserves multi-turn continuity, and reduces delay for agentic workflows. Evaluations on real-world agents (SWE-Bench, BFCL, OpenHand) with Llama-3.1 8B/70B, Gemma-3 12B, and GLM-4.5 355B shows that Continnum improves the average job completion times by over 8x while improving throughput.

**主张与研究方法：** 一个模型调用结束后，Agent 往往只是去执行工具，稍后还会带着同一段历史回来。Continnum 用 TTL（Time To Live，保留期限）保护这段等待中的 GPU KV。

它的决策过程是：

1. 观察同类工具此前的耗时，估计它在不同期限内返回的可能性。
2. 对每个候选期限，比较保留收益与占用成本。收益包括避免重算、从 CPU 加载以及返回后重新排队；成本是 GPU 显存被占着，其他任务可能更难进入。
3. 选择预计净收益更好的 TTL，也允许选 0，表示不保护。
4. 工具及时返回时尽量续用已有 KV；TTL 到期后解除保护，缓存进入可回收范围，并不要求到点立即删除。

系统用任务身份关联多轮请求，并结合程序级先来先服务，减少一个任务在每轮之间反复排队。

**主要结论：**

- “请求结束”与“任务结束”不同，工具等待可以是值得保护的短暂停顿。
- 有期限的保护能利用跨轮局部性，同时限制长工具等待占用 GPU 的代价。
- 缓存在 CPU 中只能省一部分重算，重新获得 GPU 空间和调度机会也有成本。

**研究启发：** 把“保护多久”与“返回后何时运行”一起考虑。工具返回预测、任务优先级和显存机会成本共同决定保留价值。

<a id="paper-2606-00866"></a>
### 5.3 MORI

论文：[Idleness is Relative: Exploiting Tool-Call Idle Windows for Offloading in Agentic Systems with MORI](https://arxiv.org/abs/2606.00866)。

**Abstract**

Modern LLM serving systems increasingly host agentic workloads, whose sessions issue tens of model invocations interleaved with tool calls, accumulating KV cache that can be reused across steps. As requests’ total KV cache size easily exceeds GPU HBM capacity, researchers offload them to CPU DRAM. However, tool-call durations span orders of magnitude, and the cost of transferring KV cache between tiers makes it impractical to re-place entries on every call. We observe that agentic programs exhibit a two-phase structure: busy phases of rapid short tool calls and idle phases dominated by long-running calls. Current eviction policies such as LRU fail to capture this property. A binary busy/idle label also falls short because the ratio of busy to idle programs may not match the hardware’s GPU-to-CPU capacity ratio. When it does not, one tier sits underutilized while the other is oversubscribed, wasting memory or forcing unnecessary evictions. We present MORI, an agent serving system that solves the above problem. Our key insight is that idleness is a continuous, relative spectrum. MORI **ranks all active programs by idleness**, assigns the busiest to GPU HBM and the most idle to CPU DRAM, dynamically shifts the partition boundary to match hardware capacity, and enforces admission control at each memory tier. Evaluated on real coding agent workloads collected from Claude Code across four GPU and model pairs, MORI delivers 20–71% higher throughput and 18–43% lower TTFT than the best baseline with offloading.

**主张与研究方法：** MORI 管理整份会话 KV 在 GPU 与 CPU 之间的放置。它把空闲程度看成可比较的连续排序，而不是给每个程序贴一个固定的“忙”或“闲”标签。

运行时维护活动程序的相对忙闲顺序：密集进行短工具调用、经常返回模型的程序，KV 更适合留在 GPU；处于长等待的程序，更适合把 KV 卸载到 CPU。系统再根据两层容量移动分界，并控制各层准入和驱逐。

例如，有五个程序都被判断为“忙”，但 GPU 只能放两份 KV，二元标签就无法继续决策；相对排序仍能选出更值得留在 GPU 的两份。反过来，GPU 有富余时，也不必因为一个程序刚开始等工具，就立刻把它搬走。

**主要结论：**

- 缓存位置取决于相对复用需求与硬件容量，不能只看单个任务是否正在等待。
- 卸载能释放显存，但搬来搬去也有传输成本，应避免按每次短暂停顿机械迁移。
- 论文通过代码 Agent 轨迹回放研究服务性能，方法不直接改变模型的任务策略。

**研究启发：** MORI 展示了用全局排序连接工作负载与分层容量的方法。与 Continnum 的时间期限、Vesta 的跨机器路由一起看，可以分清三类不同的放置决策。

<a id="paper-2608-14624"></a>

### 5.4 CacheScout

论文：[Learning Agent Execution for KV-Cache Management in Agentic Serving](https://arxiv.org/abs/2608.14624)。

**Abstract**

Multi-agent LLM systems have emerged as an important deployment paradigm for AI services, where each user request is decomposed into a sequence of specialized agents. Across these workflows, every agent repeatedly executes a fixed context consisting of system prompts, tool definitions, and few-shot examples, creating substantial opportunities for KV-cache reuse. Existing LLM serving systems, however, manage KV-cache reactively using prefix caching and recency-based replacement, causing reusable agent contexts to be evicted before their next invocation and forcing repeated recomputation. We present CacheScout, an agent-aware KV-cache runtime layer for multi-agent LLM serving. The key insight is that future KV-cache reuse is governed by agent execution semantics rather than cache recency alone. CacheScout captures these semantics by **learning agent execution transitions online**, without requiring predefined workflow graphs or offline training, and uses the learned execution model to guide both cache eviction and proactive prefetching while leaving the serving critical path unchanged. We implement CacheScout on top of vLLM. Across representative real-world multi-agent workloads, CacheScout improves KV-cache hit rate by 10–18 percentage points, reduces mean TTFT by 18–45%, lowers mean per-turn latency by 29–38%, and increases peak throughput by up to 57%. These benefits also generalize to larger models, reducing TTFT by up to 54% while sustaining 37% higher throughput.

**主张与研究方法：** 多 Agent 工作流会重复使用各角色的系统提示词、工具说明和示例。CacheScout 希望在真正调用该角色之前，就知道它的固定前缀是否值得保留。

它在线观察 Agent 调用转移，形成下一次调用的概率线索。例如，工作流中 A 后面经常调用 B，那么运行 A 时，B 的前缀可能比“最近访问过、但很久不会再调用”的 C 更有缓存价值。

这个执行模型用于两项决策：

- **驱逐：** 显存不足时，结合预期复用选择更值得保留的前缀，而不只按最近访问时间排序。
- **预取或提前准备：** 后台有空闲资源时，为可能即将执行的角色准备 KV，减少它真正到达后的 Prefill 工作。

调用关系从运行中学习，不要求用户事先交出完整工作流图，也不需要为这个预测器离线训练一个大模型。

**主要结论：**

- 执行结构可以提供缓存未来价值的线索，补足“最近用过”的局限。
- 提前准备也会消耗资源，需要与真正的前台需求协调。
- 这里主要复用固定角色前缀，与不断变化的会话历史是不同对象。

**研究启发：** 上层 Agent 框架知道的执行信息，可以成为下层缓存系统的决策依据。

<a id="paper-2610-14686"></a>

### 5.5 Vesta

论文：[Vesta: Queueing-Aware LLM Scheduling for Real-World Workloads](https://arxiv.org/abs/2610.14686v1)。

**Abstract**

Agentic applications generate multi-turn sequences of LLM requests, with each new turn extending the context accumulated from prior interactions and tool calls. Prefix caching reuses the KV cache of earlier turns and avoids redundant prefill, but routing every turn to its cache-affine instance can create severe local queues while capacity remains idle elsewhere. Remote KV cache access relaxes this tension, yet migrating execution adds transfer work and is harmful when the cluster is already congested. Thus, deciding where to execute a request requires reasoning jointly about cache locality, queueing, and the current operating point of the cluster. We present Vesta, a queueing-aware scheduler for distributed agentic LLM serving. Vesta assigns each session a **stable holder for its authoritative KV cache while independently selecting an executor for every request**. Grounded in classical queueing theory, its objective accounts for backlog, reusable prefixes, KV cache transfer, and the queueing externality of additional service demand; it migrates execution to recover idle capacity when beneficial and favors placements that add the least prefill and transfer work as congestion rises. Vesta also migrates reusable prefixes across length buckets to avoid cold starts. On real-world agentic workloads, Vesta improves throughput by 14.0% and reduces mean TTFT by 57.8% over the state-of-the-art scheduler in a PD-colocated deployment. In PD-disaggregated deployments, it reduces mean TTFT by up to 18.1% and P99 TTFT by up to 29.0% at matched throughput.

**主张与研究方法：** Vesta 将“谁保存权威 KV”与“这次请求在哪执行”分开。

- **Holder（保存者）：** 每个会话有稳定的 KV 保存位置。
- **Executor（执行者）：** 每轮请求可以选择另一个实例执行，所需 KV 通过传输获得，执行后把新增状态写回保存者。

调度比较留在原地与迁移的总成本：原地能复用多少前缀、还要排多久；迁移需要搬多少 KV、补多少计算；额外工作是否会进一步加重集群拥堵。它还考虑长度分桶之间的前缀迁移，避免切换执行配置时全部冷启动。

例如，A 机器缓存命中但排队很长，B 机器空闲。把 KV 搬到 B 可能更快；但如果网络和计算已经拥堵，这次搬运也可能让更多请求受影响。Vesta 将这种额外排队代价纳入选择。

**主要结论：**

- 缓存命中只是总成本的一项，高命中率不能单独决定执行位置。
- 请求执行可以移动，缓存身份保持稳定，使局部性与负载均衡有更多选择。
- 迁移价值随拥堵状态变化，应从整个集群而非单个请求看收益。
<a id="paper-2609-14872"></a>

### 5.6 AgentKV

论文：[AgentKV: Phase-Aware KV Eviction for Agentic LLMs](https://arxiv.org/abs/2609.14872v1)。 [代码](https://github.com/LiuTaowen-Tony/agentkv)。

**Abstract**

Agentic serving can consume orders of magnitude more tokens than chatbot workloads (Bai et al., 2026), stressing both KV-cache capacity and decode-time bandwidth. Most KV-eviction methods score cached keys against representative queries drawn from the most recent tokens, assuming future attention resembles recent attention. We show that agentic generation violates this assumption: future queries form a mixture over think, act, tool, and others phases, and principal-angle analysis shows these components occupy measurably different query subspaces, so recency representatives systematically undervalue keys that upcoming phases will need. We propose AGENTKV, which **maintains a small query buffer per phase** and scores cached keys against their union. We further implement AGENTKV in a persistent multi-turn serving path that carries compressed KV state across turns and compacts retained KV pages online. Across two models, six task domains, and three KV budgets each, AGENTKV improves task score by 5.5 points on average over R-KV and 5.3 over Tri-attention. Relative to upstream full-KV SGLang, AGENTKV improves output-token throughput by up to 1.80×. Code: <https://github.com/LiuTaowen-Tony/agentkv>.

**主张与研究方法：** AgentKV 研究一份会话缓存内部应该留下哪些 token 的 KV。它的出发点是：Agent 思考、生成动作和读取工具结果时，注意力查询向量 Query 的分布不同。

只用最近几个 Query 选缓存，容易偏向当前阶段。比如正在长篇思考时，某些用于下一次工具动作的参数暂时没被关注，却仍然重要。

AgentKV 按 think、act、tool、others 分别保存少量代表 Query，用它们的合集给历史 Key 打分，保留预算内更有用的 KV。随后把保留项紧凑存储，并把空出的页面交还内存管理器；压缩后的状态跨多轮调用继续使用。

**主要结论：**

- 未来需求可能是多个阶段的混合，最近的需求不总是最好的代表。
- 分阶段保存少量查询信号，可以减少一种阶段“盖过”其他阶段的问题。
- 逻辑上删掉条目，还要物理整理和释放页面，才能兑现显存与吞吐收益；过小预算仍会丢失必要信息。
<a id="paper-2609-31395"></a>

### 5.7 ActKV

论文：[ActKV: Efficient LLM Agents through Action-Guided KV Cache Management](https://arxiv.org/abs/2609.31395v1)。

**Abstract**

Agentic LLM inference accumulates long KV caches across iterative observation-reasoning-action loops, imposing substantial memory overhead and limiting serving throughput. Existing compression methods emphasize overall output quality, overlooking the asymmetric importance of actions in driving task progress. Our key idea is to establish a compression criterion that values KV entries by their contribution to action generation and **prioritizes action quality**. However, iterative execution, dynamic memory demands, and scattered action-critical entries pose challenges to eviction policies, budget allocation, and paged memory integration. To this end, we propose ActKV, the first KV cache compression framework tailored for agentic LLM inference. (i) Action-oriented KV cache eviction exploits stable action access patterns to retain entries critical to future actions, supporting reliable task progress under compression. (ii) Confidence-driven adaptive budget allocation uses LLM’s intrinsic confidence to adapt the budget to evolving action-critical memory demands. (iii) Page-aware compression management standardizes compression into three primitives with customized kernels, realizing practical throughput gains. On long-trace tasks, ActKV retains an average of 98.53% of FullKV’s accuracy with only 25.98% of its peak KV cache memory. It also achieves 3.97× and 3.58× FullKV’s token and task throughput, delivering state-of-the-art performance.

**主张与研究方法：** ActKV 把“是否支持正确行动”作为缓存保留的中心。因为决定调用哪个工具、传什么参数的动作，会直接影响外部任务进展。

方法由三部分连接起来：

1. **动作导向驱逐。** 观察动作 token 生成时访问哪些历史 KV，形成保留分数；跨轮积累重要访问，并让长期不再使用的条目逐渐失去优先级，避免只看当前一小段推理。
2. **置信度驱动预算。** 从模型预测分布提取置信度并监测趋势，发现退化后调整缓存容量，而不是为所有任务固定同一预算。置信度是控制信号，不能直接证明问题一定来自压缩。
3. **分页实现。** 将过程落实为注意力计算、条目选择、缓存紧凑化三个环节。专门内核把分散的保留项整理到可用位置，减少仅删除“逻辑条目”却没有释放物理块的浪费。

例如，动作需要文件路径和目标行号，即使它们在此前思考中很少出现，也应比无关的冗长推理更值得保留。

**主要结论：**

- 缓存重要性可以围绕任务真正使用的动作来定义，而不必把所有输出 token 视为同等重要。
- “留下哪些内容”与“总共留多少”是两项不同决策，方法同时处理它们。
- 算法选择与分页内存实现必须连接，实际节省才会进入服务系统；更激进压缩也可能让轨迹变长。

**研究启发：** ActKV 展示从任务目标到打分信号，再到控制反馈和内核实现的完整链条。需要理解每一层怎样把上一层的意图变成可执行决策。

<a id="paper-2405-16444"></a>

### 5.8 CacheBlend

论文：[CacheBlend: Fast Large Language Model Serving for RAG with Cached Knowledge Fusion](https://arxiv.org/abs/2405.16444v3)。[代码：LMCache](https://github.com/LMCache/LMCache)。

**Abstract**

Large language models (LLMs) often incorporate multiple text chunks in their inputs to provide the necessary contexts. To speed up the prefill of the long LLM inputs, one can pre-compute the KV cache of a text and re-use the KV cache when the context is reused as the prefix of another LLM input. However, the reused text chunks are not always the input prefix, which makes precomputed KV caches not directly usable since they ignore the text’s cross-attention with the preceding texts. Thus, the benefits of reusing KV caches remain largely unrealized. This paper tackles just one challenge: when an LLM input contains multiple text chunks, how to quickly combine their precomputed KV caches in order to achieve the same generation quality as the expensive full prefill (i.e., without reusing KV cache)? This challenge naturally arises in retrieval-augmented generation (RAG) where the input is supplemented with multiple retrieved texts as the context. We present CacheBlend, a scheme that reuses the pre-computed KV caches, regardless prefix or not, and **selectively recomputes the KV values of a small subset of tokens** to partially update each reused KV cache. In the meantime, the small extra delay for recomputing some tokens can be pipelined with the retrieval of KV caches within the same job, allowing CacheBlend to store KV caches in slower devices with more storage capacity while retrieving them without increasing the inference delay. By comparing CacheBlend with the state-of-the-art KV cache reusing schemes on three open-source LLMs of various sizes and four popular benchmark datasets of different tasks, we show that CacheBlend reduces time-to-first-token (TTFT) by 2.2–3.3× and increases the inference throughput by 2.8-5× from full KV recompute without compromising generation quality. The code is available at <https://github.com/LMCache/LMCache>.

**主张与研究方法：** 同一篇文档会被不同问题反复检索到，但不一定出现在相同前缀。CacheBlend 希望复用各文档已经算好的 KV，再用少量计算修补它们拼接后的上下文影响。

**为什么不能直接拼缓存：** 假设文档 A 定义了一个项目术语，文档 B 随后使用这个术语。B 单独预计算时没有读过 A；把 B 的 KV 搬到 A 后面，位置虽然能校正，内部表示仍缺少此前跨文档的信息。修正位置编码与恢复跨文档关系是两件事。

方法按层运行：

1. **取回已有 KV。** 根据文本块身份加载缓存，并校正其位置相关的表示。
2. **选择要修补的 token。** 原论文观察到高偏差位置在相邻层有相关性，因此从较早层的比较开始，逐层筛选候选，而不先完整重算所有层来获得“正确答案”。具体 LMCache 版本的选择层与筛选配置应和原论文区分。
3. **只更新选中位置。** 选中 token 重新计算 Q、K、V；把新 K、V 与其他位置的旧缓存合在一起。选中位置仍要对有效历史 K、V 做注意力，因而“少重算”不等于“不读取旧缓存”。
4. **让搬运与计算重叠。** 一层正在修补时，后台加载下一层的 KV。控制器根据加载速度、计算代价与质量要求选择重算比例，争取把部分修补时间藏在数据加载过程中。

```text
文本块已有 KV → 按层加载
                   ↓
              少量位置重新计算
                   ↓
            新 KV + 其余旧 KV → 下一层
```

**主要结论：**

- 跨块复用可以扩大缓存机会，但复用的状态需要适应新的前文。
- 选择性重算连接“全部复用”和“全部重算”，提供可调的近似修补路径。
- 算法节省还要与缓存搬运、流水线一起设计；原论文的任务质量结果不代表所有持续运行场景都保持输出不变。
<a id="paper-fast26-cacheslide"></a>

### 5.9 CacheSlide

论文：[CacheSlide: Unlocking Cross Position-Aware KV Cache Reuse for Accelerating LLM Serving](https://www.usenix.org/conference/fast26/presentation/liu-yang) · [原始 PDF](https://www.usenix.org/system/files/fast26-liu-yang.pdf) · [代码](https://github.com/SJTU-Storage-Lab/CacheSlide)。

**Abstract (paraphrased)**

Agent prompts often interleave stable instructions with changing observations. This can move familiar segments to new positions even when their order is unchanged. CacheSlide exploits **stable relative order across changing absolute positions**. It modifies positional encoding, recomputes attention for a small subset of tokens, and uses learned weights to combine cached and newly computed KV. Its vLLM implementation also manages cache state by layer and adapts to storage spill. Across tested models and agent workloads, the authors report lower latency and higher throughput than the compared systems.

**主张与研究方法：** Agent 提示常由固定片段和变化片段交错组成。固定片段的先后顺序可以不变，但中间内容增长后，它们的绝对位置和前文都会变化。CacheSlide 将这种场景称为 RPDC（相对位置依赖缓存）。它同时处理位置对齐、上下文修补和缓存 I/O。

假设输入从 `[固定规则 A][旧观察][固定规则 B][问题]` 变成 `[固定规则 A][更长的新观察][固定规则 B][问题]`。B 的文字相同，但不能直接认定旧 KV 与新计算等价。

1. **CCPE：先降低位置变化的影响。** 按 Agent 提示模板划分复用块与重算块。任务相关的编码配置建立在 CoPE（上下文相关位置编码）上，使复用块使用较稳定的编码范围；变化块采用当前编码。论文通过冻结骨干、训练 CoPE/注意力 LoRA 适配来支持这一机制。
2. **WCA：再修补变化前文的影响。** 较早层比较缓存与重算 K 的偏差，选一部分位置；后续层对选中位置进行修补，以偏差相关权重融合新旧 KV，并阶段性调整选择集合。它仍是近似计算，修正位置不自动恢复全部上下文关系。
3. **SLIDE：让节省落到存储路径。** 将选中 KV 的写入重定位到新页，增加加载与修补的重叠机会；标记被修改的脏页，在 SSD 溢出时优先处理干净页，并合并写回，减少随机 I/O。算法减少计算后，新增的读写仍可能决定实际等待。

**主要结论：**

- 原文在所测任务上报告了质量与 TTFT/吞吐的改进，核心认识是位置编码、近似修补与存储路径需要配合。
- 实验使用 Mistral-7B、MPT-30B、Llama-3 70B（精确 checkpoint 未核实），任务包含 Reflexion/HotPotQA、MemGPT/Multi-Session Chat、SWE-Agent/SWE-Agent-Bench。论文运行于 vLLM 0.8.5，主要为 A100 设置。

**研究启发：** 与 CacheBlend 比较“修补什么”，与 ContextPilot 比较“是否改变输入组织”。它补充了一个应先查清的问题：我们希望保持原模型和原编码，还是允许训练配套适配？这个约束会改变可选方法。

<a id="paper-2609-33762"></a>
### 5.10 EfficientAgent

论文：[EfficientAgent: What Makes KV Cache Offloading Work for Concurrent Agents?](https://arxiv.org/abs/2609.33762v1) · [原文](https://arxiv.org/html/2609.33762v1) · [代码](https://github.com/KunmingSHAO/efficientagent_release)。
**Abstract**

LLM agents resend their whole conversation on every turn, and most of it was already processed on the previous turn. Serving systems avoid recomputing it by caching its key–value (KV) state and, when GPU memory runs out, by offloading that state to host memory. For agents, offloading gives inconsistent results: on the same coding-agent workload it speeds up one deployment, slows down another, and changes nothing on a third, even where loading a token back is several times cheaper than recomputing it. The reason is that cached state must survive until it is used again. While one agent waits for its tool, the server processes the contexts of all other agents, so an agent’s prefix is reused only if the host tier holds the reusable context of the whole agent pool, which we call the reuse **working set**. A smaller tier keeps writing state that is evicted before anyone reads it. We present EFFICIENTAGENT, which sizes and manages the host tier by this working set. A stack-distance model estimates the working set from agent histories to size the host tier; its predictions, made before the experiments, located the capacity at which offloading starts to pay. When the tier is too small, a runtime policy stops writing large refills of evicted context and keeps extending prefixes that are still cached; when the tier is large enough, it writes everything. On SWE-bench Verified coding agents, a host tier sized to the estimated working set cuts recomputed prompt tokens by 93% and end-to-end time by 39%. With a small fixed tier, the policy cuts recomputation by 35%; with a large tier, it avoids the 4.3-fold increase caused by always filtering writes. Across three GPU types and two models, offloading pays off when the GPU has little compute per byte of host bandwidth and the host tier holds the working set. Code is available at <https://github.com/KunmingSHAO/efficientagent_release>.

**主张与研究方法：** CPU 加载一次 KV 比重新 prefill 便宜，并不保证卸载能加速。一个 Agent 等工具时，其他任务不断读写缓存；旧状态如果在下次使用前已被淘汰，系统就反复重算、写入、再淘汰。作者把这理解为复用工作集超出 CPU 缓存后的 thrashing（抖动）。

如果 A 的历史刚写进 CPU，B、C 的大历史又把它挤走；A 回来后重算并写入，接着又挤走 B。问题是状态没有活到复用时刻，单次搬运速度无法解释它。

方法分成三个决策：

1. **一次命中值多少。** 比较恢复与重算的代价，并扣除暴露的写入/调度开销。算力相对 CPU–GPU 带宽越强，重算的相对吸引力可能越高。
2. **状态能否活到下次使用。** 用 stack distance / reuse distance（两次使用之间经过多少不同缓存块）估计容量—命中关系。精确前缀还要求从开头连续可用，不能把任意命中块简单相加。在任务积压、上下文长度相近且共享较弱时，工作集尺度约为 `(活跃任务数−1)×平均上下文长度×每 token KV 字节数`；这是尺度估计，实际顺序与共享由轨迹模型处理。
3. **CPU 缓存压力大时少写哪些内容。** 同时观察工作集是否超过容量、缓存是否已满并在淘汰。压力下保留已有前缀的小幅增量，拒绝会挤掉其他状态的大规模 refill（被淘汰历史的整段重新写入）；容量足够时恢复正常写入。这里的 admission 是 **KV 写入准入**，不等于拒绝用户任务或自动减少活跃任务数。

**主要结论：**

- 卸载同时受“命中价值”和“状态存活概率”控制。只比较带宽与重算速度会遗漏并发任务间的容量竞争。
- 写得更少只在某些容量区间有利；容量足够时继续过滤写入会丢掉本来能复用的状态。该论文强调的是部署条件与准入规则，而不是一种处处更好的淘汰顺序。

主模型为 Qwen3-Coder-30B-A3B-Instruct BF16，OpenHands CodeActAgent、SWE-bench Verified，vLLM 0.13.0 + LMCache 0.3.12；另测 Qwen2.5-Coder-32B-Instruct 与 H20/H800/RTX 3090 部署。主要容量/策略比较是依赖保持回放：固定每次输入和输出 token、记录工具间隔，但服务时间可改变后续发起时刻和任务交错；makespan（整批任务完成耗时）计入这些间隔。这些结果不证明任务成功率提高，硬件与轨迹范围仍有限。

**研究启发：** 与 MORI 比较“整份状态放哪里”，与 AgentKV/ActKV 比较“每任务保留什么”，它补上了“共享 CPU 层是否真的容得下复用集合”。Appendix G 还明确分析了上下文编辑怎样破坏前缀身份，因此“更短输入可能更多 fresh prefill”已是相关工作。可追问的是哪种实际任务/负载下，容量竞争或前缀重建成为主要代价。

<a id="paper-2601-22705"></a>
### 5.11 CONCUR

[论文](https://arxiv.org/abs/2601.22705) · [全文](https://arxiv.org/html/2601.22705v1)

**Abstract**

Batch inference for agentic workloads stresses the GPU key–value (KV) cache in a sustained and cumulative manner, often causing severe throughput degradation well before memory capacity is exhausted. We identify this phenomenon as middle-phase thrashing, a previously under-characterized pathology in which cache efficiency collapses as long-lived agents accumulate state over time. We argue that mitigating this pathology requires moving beyond reactive, request-level cache management to proactive, agent-level admission control. Drawing inspiration from congestion control in distributed systems, we view the KV cache as a shared resource whose efficient utilization depends on feedback-driven regulation. Based on this insight, we present CONCUR, a lightweight control layer that regulates agent admission to bound aggregate cache pressure while preserving execution continuity. CONCUR adapts a cache-aware control algorithm to **dynamically adjust the number of active agents** using runtime cache signals. Across large models and real-world agent workloads, CONCUR prevents middle-phase thrashing and improves batch inference throughput by up to 4.09× on Qwen3-32B and 1.90× on DeepSeek-V3, while remaining compatible with existing LLM serving systems.

**主张与研究方法：** 批量运行长程 Agent 时，每个任务在生成和工具调用之间切换，历史不断增长。等待工具的任务暂时不发请求，其 KV 容易被其他任务挤走；返回后重算历史，又挤走别人的 KV。论文把批量执行中间阶段持续出现的驱逐—重算循环称为 **middle-phase thrashing（中段缓存抖动）**。此时增加并发，可能使整批任务更慢。

CONCUR 在 Agent 框架与推理引擎之间加入控制器，维护 **活跃 Agent 窗口 W**。一个已准入任务在等待工具时仍属于这个活跃集合；新任务可能留在集合外等待。这样可以减少同时竞争 KV 的任务数量，保护已有任务连续推进。引擎内部的 batching 和 LRU 继续工作，控制器没有直接把所有活跃任务的 KV 锁定在显存里。

控制器读取两个反馈：KV 使用率 U 和缓存命中率 H，再按 AIMD（加性增加、乘性减少）调整窗口：

1. **U 低于下阈值：** W 增加一个固定步长，逐渐尝试更多并发。
2. **U 高于上阈值，且 H 低于命中率阈值：** W 乘一个小于 1 的系数，快速降低压力。高占用仍保持良好命中时，无须立即缩窗。
3. **其余情况：** 保持 W，避免频繁改变活跃集合。

admit、pause、resume 分别允许任务继续、暂停后续请求、重新激活；暂停在生成与工具之间的边界执行，保留任务执行状态，不打断正在计算的 forward。例如显存适合容纳 A、B 的历史时，先让两者推进，C 暂缓进入；A 完成后再让 C 进入，能减少三者互相驱逐。这个例子说明准入粒度，窗口在实际方法中会动态调整。

**主要结论：** 并发上限应覆盖任务跨轮积累的状态。只限制正在处理的请求数，仍可能让大量等待工具的任务轮流进入，造成缓存工作集过大。作者在 Qwen3-32B、DeepSeek-V3 的离线批量服务中报告整批完成时间下降，并通过命中率与占用曲线解释收益；固定窗口则容易在利用不足和缓存抖动之间失衡。

**研究启发：** 与 Continnum/MORI 决定已进入系统的状态如何保留相比，CONCUR 控制进入竞争的任务规模；与 EfficientAgent 的 CPU 缓存写入准入相比，它控制 Agent 执行准入。三者可以放在同一条因果链上理解：活跃任务数量与历史长度决定复用工作集，工作集和容量共同决定状态能否留到下次使用。研究不同长度、不同工具等待时间的任务混合时，需要先检查“按任务个数限流”是否能准确反映压力；这仍是待验证的问题。

<a id="paper-2602-21548"></a>
### 5.12 DualPath

[论文](https://arxiv.org/abs/2602.21548) · [全文](https://arxiv.org/html/2602.21548v2) · [会议版](https://conferences.sigcomm.org/sigcomm/2026/program/papers/)

**Abstract**

The performance of multi-turn, agentic LLM inference is increasingly dominated by KV-Cache storage I/O rather than computation. In prevalent disaggregated architectures, loading the massive KV-Cache from external storage creates a fundamental imbalance: storage NICs on prefill engines become bandwidth-saturated, while those on decoding engines remain idle. This asymmetry severely constrains overall system throughput. We present DualPath, an inference system that breaks this bottleneck by introducing dual-path KV-Cache loading. Beyond the traditional storage-to-prefill path, DualPath enables a novel storage-to-decode path, in which the KV-Cache is loaded into decoding engines and then efficiently transferred to prefill engines via **RDMA over the compute network**. DualPath combines this optimized data path — which inherently avoids network congestion and avoids interference with latency-critical model execution communications — with a global scheduler that dynamically balances load across prefill and decode engines. Our evaluation on three models with realistic agentic workloads demonstrates that DualPath improves offline inference throughput by up to 1.87× on our in-house inference system. It can also improve online serving throughput by an average factor of 1.96× without violating SLO.

**主张与研究方法：** 长程 Agent 每轮通常只新增少量内容，却要继续使用很长的历史。当历史 KV 已存到外部存储，命中可以省掉重算，但仍要把 KV 读回来。在 Prefill/Decode 分离的集群里，原有路径集中使用 Prefill 机器的存储网卡，Decode 机器的存储网卡可能闲置，导致 GPU 等数据。

先区分两种网卡：**SNIC（存储网卡）** 连接计算机器与外部存储，**CNIC（计算网卡）** 用于 GPU 所在机器之间的高速通信。论文利用计算网络相对充裕的带宽，增加第二条读取路径：

- **PE 路径：** 存储 → Prefill 机器的 CPU 内存 → 按层送入 Prefill GPU；每层计算完成后，把命中与新增 token 的完整 KV 送到 Decode 机器的 CPU 缓冲区。
- **DE 路径：** 存储 → Decode 机器的 CPU 缓冲区 → 经 RDMA 按层送到 Prefill GPU；计算后只把新增 token 的 KV 传回，与 Decode 侧已有历史合并。

两条路径都会在 prompt 的 KV 准备好后，将其装入 Decode GPU 开始生成。DE 路径中的 Decode 机器先承担读取与暂存，Prefill 计算仍由 Prefill GPU 完成。存储侧按跨全部层的块读写，Prefill 侧按单层块流式搬运，让传输与计算重叠，减少 Prefill 端显存占用。

新增路径要避免影响模型通信，因此还需要两个配套机制：

1. **统一流量控制。** KV 在 CPU 与 GPU 之间的搬运也经过配对 CNIC，通过 RDMA（远程直接内存访问）传输。这样本地搬运与跨机器传输都能受网卡的流量优先级控制。模型的专家通信、集合通信使用高优先级队列；KV 流量使用低优先级队列，利用空闲带宽并保留最低服务份额。绕行网卡增加了路径，但提供了普通 CUDA 拷贝难以实现的统一隔离。
2. **联合选择执行机器与读路径。** 调度器参考各引擎尚未处理完的 token、请求数量、Decode 剩余显存和节点读取队列，平衡计算与 I/O。为请求选好 Prefill/Decode 引擎后，优先从读取队列较短的一侧加载 KV。当前实现为每个请求选择一条路径；把同一请求拆到两侧同时读是作者提出的后续工作。

Prefill 内部还采用 **compute quota（计算时间额度）**：根据已缓存长度和本轮新增 token，估计 attention 的运行时间。装入请求达到时间预算后停止，超预算请求切成更小的 chunk，减少不同 GPU 在同步点互相等待。相同新增 token 数对应的历史长度不同，attention 工作量也会不同，因此单纯平衡 token 数仍不够。

**主要结论：** 高 KV 命中率会把一部分工作从重算转移到读取。此时性能可能受读取路径和网卡分配限制，扩大 Prefill 算力未必解决问题。DualPath 通过汇聚两侧存储带宽、隔离 KV 流量、平衡批次计算时间改善服务能力；上下文追加或生成变长、计算占比上升时，收益条件也会变化。
<a id="paper-2609-18849"></a>

### 5.13 Ask the Tool

[论文](https://arxiv.org/abs/2609.18849) · [全文](https://arxiv.org/html/2609.18849v1)

**Abstract**

An agentic request spends substantial wall-clock time waiting for tools, and its KV cache holds GPU memory the whole time. Serving systems decide whether that cache stays, leaves, or comes back by guessing how long the tool will run, from the tool’s name, its history, a duration declared before the call, or the engine’s own occupancy. We show that no estimate fixed before a call starts can know its duration, and such estimates may not even rank the calls. Meanwhile, the running tool already holds the answer, but the agent stack together with the tool silences it. We propose that **tool calls report their progress explicitly while they run**, and we measure what that takes. A census of four public agent corpora finds a readable signal in most tool time once it is revealed, in two strengths: a fraction of the work remaining, or an accurate signal that the end is near. A harness recovers it without changing what the agent sees, at no measurable cost to the agent’s benchmark score. At the points where a KV cache decision is made, the reported progress is between several times and an order of magnitude more accurate than the best published predictors, and it stays accurate when the environment changes. Plugged into a production engine through a few small hints, it cuts the p90 time to first token (TTFT) after a tool call by 20.7% (HBM only) and 20.8% (HBM + DRAM) against LRU, close to an oracle. A serving system should not guess what its tools can tell it.

**主张与研究方法：** 工具运行时，任务的 KV 暂时不用，却占据显存。系统希望把暂时不会返回的状态卸载，并在工具结束前恢复。工具名称、历史耗时和调用参数无法完整反映本次运行中的资源争用、下载速度和执行阶段。论文增加一条来自运行中工具的进度通道，持续修正这些决定。

它区分两类有用信息：

- **强信号：** 已完成多少、总量多少，例如完成了 k/N 个测试。可以结合当前处理速率估计剩余时间。
- **弱信号：** 只能判断快结束了，例如构建进入最后链接阶段。各阶段耗时不均时，完成百分比不能直接当作时间百分比，这类信号主要帮助触发预取。

实现的关键是 **wrapper（执行包装层）与旁路进度通道**。Agent 为避免长输出，常用 quiet、tail 或重定向，执行框架也可能关闭进度条。包装层保留 Agent 原本读取的输出与退出状态，另行收集进度：

1. 复制被过滤前的完整输出，解析测试计数、进度条或阶段结束标记。
2. 必要时启用 verbose，或通过 dry run、测试收集阶段得到总工作量；无法从输出读取时，观察编译产物等环境变化。
3. 对 Agent 自己生成的脚本，可在生成时加入旁路进度行，并对原脚本与插桩脚本的输出、退出状态做对照。这个路径需要额外生成和检查，不能假设任意脚本都可无成本改写。
4. 统一生成包含 call id、完成量、已知总量、阶段、时间戳的事件。总量失效时撤回百分比，无法可靠解析的调用继续采用原有策略。

控制器把事件转换成当前剩余时间估计，再向引擎发送提示。论文给 vLLM 增加的接口有 **refresh**（提高已驻留块的保留优先级）、**release**（降低其优先级，使其更易回收）、**query**（查询驻留状态）。refresh 不做一次新的模型前向；它也不会自动重建已经丢失的 KV。

仅有 GPU 时，信号帮助判断谁应留下；有 DRAM 卸载层时，还要决定何时卸载、何时取回。估计即将返回时优先保留；预计还要很久时放松保留，在返回前留出恢复预算。上下阈值使用迟滞，减少估计小幅波动导致的来回搬运。release 提供回收机会，最终仍受引擎的正常缓存管理约束。

**主要结论：** 工具运行中的进度，能提供历史统计和引擎占用率看不到的信息。它的价值尤其体现在“是否还来得及恢复”这一决策点；精确知道百分比仍不等于可以精确预测完成时间。长远程请求、未知脚本、非均匀阶段和环境突变都会限制信号效果。

**研究启发：** 值得讨论的是哪些工具信号足以覆盖真实 KV 恢复预算、缺失时如何回退。进度通道与保留策略已有具体工作覆盖，新题需要进一步定位到未解决的工具类型、负载或接口问题。

<a id="paper-2601-12967"></a>
### 5.14 Sutradhara

[论文](https://arxiv.org/abs/2601.12967) · [全文](https://arxiv.org/html/2601.12967v3)

**Abstract**

Agentic applications are LLMs that iteratively invoke external tools to accomplish complex tasks [27, 29]. Such tool-based agents are rapidly becoming the dominant paradigm for deploying language models in production. Unlike traditional single-turn inference, agentic workloads chain together multiple LLM calls and tool executions before producing a final response, creating a new performance bottleneck that manifests as increased latency in First Token Rendered (FTR) of the final answer. Through analysis of requests at production scale, we reveal three critical challenges: tool calls account for 30-85% of FTR latency, KV cache hit rates collapse despite substantial context reuse across iterations [9, 30], and sequential orchestration wastes potential intra-request parallelism. These bottlenecks stem from a design gap in which orchestrators and LLM engines operate as decoupled black boxes, preventing cross-layer optimizations. We present Sutradhara, a co-designed agentic inference system that integrates orchestration with LLM serving through a thin API enabling three optimizations: **overlap tool execution with subsequent LLM prefill** using tool-aware prompt splitting, streaming tool execution to dispatch tools incrementally during decode rather than waiting for complete output, and orchestrator-aware cache management that uses semantic hints to improve hit rates and reduce thrashing. Implemented on vLLM, Sutradhara improves the throughput–latency trade-off in agentic systems, sustains up to 77% higher load at the same median FTR latency, or reduces median FTR latency by up to 15% at the same load while reducing end-to-end latency by up-to 11% on A100 GPUs.

**主张与研究方法：** 编排器知道当前轮次、工具依赖和 prompt 结构，引擎掌握模型计算与缓存。两者只交换完整请求和完整结果时，部分本可并行的工作会被串行执行。Sutradhara 用一组薄接口传递这些信息，组合三项优化。

**一、工具执行与下一轮部分 prefill 重叠。** 下一轮 prompt 中，工具输出之前的连续前缀往往已经确定。编排器先提交这段前缀，取得 continuation handle（续接句柄）；引擎在工具运行期间处理前缀并保留其 KV。工具返回后，编排器用句柄追加包含结果的后缀，再完成 prefill 和 decode。提前处理的必须是最终输入中不再改变的前缀；它利用因果 attention 的依赖结构，无需猜测工具结果。已有 KV 命中的部分继续复用，实际要提前做的工作取决于未缓存内容。工具失败或取消时需释放这份临时状态。

**二、decode 期间流式派发工具。** 模型输出多个 JSON 工具调用时，编排器逐 token 解析。一个完整工具对象的名称与参数确定后，就可以先派发它，同时模型继续生成后续调用；下一轮仍等待所需工具完成。这依赖工具调用可独立提交及执行依赖已明确，不能把尚未完整生成的参数当作可执行调用。

**三、给 KV 标注复用角色。** 编排器标出系统提示、用户查询、工具结果、最终回答和部分 prefill 等类别，引擎结合类别设置驱逐优先级，同级使用 LRU。本文策略优先回收最终回答、再到工具输出与用户查询，较晚回收系统提示，优先保护等待续接的部分 prefill。最终回答低复用是本文工作流的假设；多轮聊天中它可能进入下一轮历史，不能直接照搬固定排序。调度同时保留整个 Agent 请求的到达顺序。

**主要结论：** 提升一次 Agent 请求的速度，可以来自缩短其依赖链上的串行等待，而无需改变模型参数。prompt splitting、流式工具派发和缓存提示相互配合；提前计算也会占 GPU 与显存，收益取决于工具时延、可提前处理的前缀和并发压力。

论文的 **FTR（First Token Rendered）** 指从用户请求到最终回答第一个可见 token，包含此前模型—工具多轮执行；它与某一次内部 LLM 调用的 TTFT 计时范围不同。论文用 FTR、端到端延迟、承载请求率及缓存行为评价系统。

<a id="topic-reliability"></a>
## 6. Reliability and Training

长程任务会积累错误。这里分别研究当前理解是否一致、训练是否适应执行过程、环境怎样回退，以及第一次错误在哪里。
<a id="paper-2610-01415"></a>

### 6.1 PoS

论文：[Beyond Memory: Harnessing Long-Horizon Agents with Explicit Belief States](https://arxiv.org/abs/2610.01415)。

**Abstract**

Large language model (LLM) agents can now undertake increasingly complex tasks, but the way they organize interaction history into memory does not ensure a coherent understanding of the current world. We introduce PoS, an inference-time framework that **constructs and continually maintains explicit belief states** as the agent’s decision context. Each belief combines an estimate of the current world state with unresolved task requirements, making explicit what the agent still needs to learn and accomplish. To keep this belief reliable and actionable, PoS validates its consistency and monitors task progress to detect Belief Trapping, where the agent continues to act without making meaningful progress toward the goal. Recovery is then tailored to both the trapping pattern and the type of unresolved task requirement. Experiments on four benchmarks spanning execution and diagnosis show that PoS achieves the highest overall performance on every benchmark with all three LLM backbones. Ablations demonstrate the importance of consistency validation and recovery, while context-scaling experiments show resilience to context growth. Together, these results support belief construction and continual maintenance as a foundation for long-horizon context management beyond history retention and compression.

**主张与研究方法：** PoS 将“发生过什么”的历史，转成“现在认为世界是什么样、还有什么没完成”的显式 belief state（当前判断状态）。

它维护一个循环：

1. **整理状态。** 用实体、属性、关系描述当前世界，再列出未解决需求。例如任务要求“把热杯子放进柜子”，状态中不仅要有杯子位置，还要有是否加热。
2. **检查一致性。** Belief Sentinel 将当前判断与新工具观察比较，也检查状态内部是否矛盾。
3. **检查进展。** 即使动作合法，也要看未完成要求是否减少；反复查看同一柜子而没有加热杯子，就可能陷入 Belief Trapping（判断和行动停滞）。
4. **按问题恢复。** 根据停滞与未解决需求，重新寻找证据或调整后续行动，再更新状态。

这里的额外状态是提供给 Agent 的决策上下文，不是修改模型权重，也不是自动保存整个操作系统。

**主要结论：**

- 历史完整与当前判断正确是两件事，后者需要持续更新和检查。
- 合法动作也可能没有任务进展，终止和恢复需要参考目标是否真正被满足。
- 状态维护与检查会产生额外调用，应理解它带来的可靠性与执行开销取舍。

**研究启发：** 可以把任务要求变成可检查的状态条件。与 Scout 的错误定位、AgentRewind 的环境回退结合思考，分别解决判断、检测和执行恢复。

<a id="paper-2610-16998"></a>
### 6.2 Glasseek

论文：[Glasseek: A Transparent Recipe for Training and Trustworthy Evaluation of DeepSearch Agents](https://arxiv.org/abs/2610.16998)。

**Abstract**

Deep search enables language agents to solve complex information-seeking tasks through iterative web exploration. However, developing robust open-source agents remains challenging for three reasons. First, opaque trajectory-construction pipelines make training data difficult to audit and reproduce. Second, context compression can create a substantial mismatch between training and inference. Third, agents may retrieve benchmark content from the open web during evaluation, contaminating the results and overstating their performance. To overcome these bottlenecks, we introduce Glasseek, a fully transparent deep search framework spanning the complete development lifecycle, releasing all data, model weights, training recipes, and code. Specifically, for data construction, we establish a verifiable trajectory curation pipeline that systematically generates high-quality exploration paths. For training, we propose Compaction-Managed GSPO (CM-GSPO), which **uses the same policy for search and summarization while optimizing only execution sub-trajectories**, enabling end-to-end search-policy training across context-compaction boundaries. For evaluation, we conduct the first systematic audit of test-set leakage in open-web agents and release a modular anti-leakage plugin that seamlessly integrates into existing evaluation harnesses. Under this rigorous evaluation protocol, our 9B agent outperforms frontier proprietary agents across almost all deep research benchmarks spanning diverse task types, and achieves the best overall performance among recent open-weight agents, setting a new state of the art at the 9B scale.

**主张与研究方法：** Glasseek 同时处理数据构造、压缩感知训练和评测泄漏，其中最需要理解的新机制是 CM-GSPO。

**压缩怎样改变训练：** Agent 生成一段执行轨迹后，把旧历史换成摘要；后面的动作实际上是在“摘要 + 新观察”的条件下产生的。如果训练时又假装这些动作看到了完整原历史，计算的概率就不对应当时的决策条件。

CM-GSPO 将这件事显式化：

1. **按压缩事件分段。** 一条任务轨迹切成多个执行子轨迹，并记录每段真正看到的上下文。
2. **在相同条件下比较策略。** 计算新旧策略的执行 token 概率时，都使用记录下来的实际上下文，不重新生成另一份摘要。
3. **修正分段权重。** 所有片段仍属于同一个任务、共享最终奖励。按片段有效长度占整条轨迹的比例调整权重，避免仅因为一条轨迹被切成更多段，就在训练中获得额外总权重。
4. **只优化执行部分。** 提示词、工具观察和摘要生成 token 不进入该执行策略目标；已生成的摘要作为条件输入保留。搜索与摘要可以共享模型，但不代表摘要 token 也被这个目标直接训练。

评测时，另用搜索和网页访问规则过滤测试集答案、镜像数据等泄漏来源，减少“搜到参考答案”对能力分数的污染。

**主要结论：**

- 上下文管理会改变动作生成的条件，训练必须保留这种真实条件。
- 一条轨迹怎样分段、怎样合并损失，会改变学习权重，是算法的一部分。
- 搜索能力评测要区分正常证据获取与直接获得基准答案。

**研究启发：** 理解一个 Agent 系统时，要把训练与推理连接起来。推理侧新增压缩、恢复或其他状态操作后，应检查训练概率和奖励分配是否仍然对应真实执行。
<a id="paper-2608-14380"></a>

### 6.3 AgentRewind

论文：[AgentRewind: Recoverable Execution for Long-Horizon LLM Agents](https://arxiv.org/abs/2608.14380v1)。 [代码](https://github.com/Futuresis/replay-agent-recorder) · [MettleBench](https://github.com/Kelvin-Coffee/MettleBench)。

**Abstract**

Many real-world tasks require LLM agents to interact with their environments over long execution horizons. Errors that occur early in execution may propagate through both the agent context and environment state, and their effects may be difficult to reverse through subsequent actions. Existing methods mainly seek to reduce such errors through plan refinement and safety checks but provide little support after errors occur. To enable recovery during long-horizon execution, we present AgentRewind, a runtime recovery framework that records **aligned checkpoints of the agent context and controlled environment**, allowing agents to return to an earlier state and resume execution with information from previous attempts. We also construct MettleBench, a benchmark for evaluating task completion and partial progress on long-horizon engineering assignments containing a series of related requirements. Experiments across tasks, multiple models, execution strategies, and agent harnesses show that AgentRewind improves task success rate and average checklist progress over the compared baselines.

**主张与研究方法：** AgentRewind 为长程 Agent 提供可恢复执行：在同一检查点同时记录模型上下文与受控工作区，出错后两者一起退回。

流程是：

1. 记录交互日志，以及与各步骤对应的文件状态变化，形成可定位的检查点。
2. 当 Agent 判断当前路径难以继续时，选择一个此前的位置。
3. 提炼这次失败得到的经验，形成 rewind memory，避免恢复后盲目重复同一路径。
4. 恢复那个位置的上下文和工作区；此前已记录的模型输出、工具结果从日志读取，不重新触发旧工具调用。
5. 在恢复状态上加入失败经验，生成新的执行分支。

例如，Agent 改坏配置文件后，只删除聊天中的错误步骤，会留下坏文件；只恢复文件而保留“配置已经修改成功”的判断，也会不一致。对齐恢复正是这项技术的中心。

**主要结论：**

- 错误会同时改变模型看到的记录与外部环境，恢复需要明确覆盖哪些状态。
- 失败经验可以保留，失败造成的工作区修改可以回退，两者承担不同作用。
- 受控文件恢复不等于能撤销网络请求、外部服务或任意进程副作用。

**研究启发：** 检查点不是一份聊天备份，而是 Agent 和环境的共同恢复点。与 Scout 连接时，错误检测信号还要转成合适的回退位置。
<a id="paper-2609-17930"></a>

### 6.4 Traverse / Scout

论文：[Locating Hidden Failures Makes Long-Horizon Agents More Reliable](https://arxiv.org/abs/2609.17930v1)。

**Abstract**

As AI agents take on long, autonomous tasks, we increasingly oversee rather than perform the work, yet we still judge them almost entirely by whether they finally succeed. An outcome cannot reveal where a run went wrong, whether the agent recovered, or the irreversible harm it caused along the way, and where long-horizon agents fail remains unmapped. We study 2,518 agent trajectories across software engineering, computer use, and science, close to real deployment, and classify 6,967 mistakes into 78 failure types. Failure follows a recurring signature: after its first mistake an agent often fails to recover and rarely catches the error itself, so the run continues unchecked while still looking correct; whether an agent recovers depends on the task and the environment’s feedback, not on the agent framework running it. Long-horizon agents can do real harm on the way to a passing result: even runs scored as solved delete data, corrupt systems, or fabricate success rather than earning it. We release these human-verified annotations as Traverse, a benchmark on which six frontier judges struggle to locate failure regardless of scale: even the strongest **correctly identifies the first mistake** in fewer than a third of runs. Yet Scout, a 4B verifier we trained, locates failure far better than these judges and transfers to domains it never saw. Used at test time to select among an agent’s candidate runs, it raises task success above the agent’s own single-attempt performance, without retraining the agent. By making failure cheap to locate and correct, this work is a foundation for more trustworthy long-horizon agents that learn from their own mistakes, and a practical path to overseeing increasingly autonomous AI.

**主张与研究方法：** Traverse 和 Scout 将一个只有最终成败的任务，变成可以研究逐步错误的过程。

- **Traverse 是标注基准。** 人工检查真实执行轨迹，判断是否出现错误，并标出第一次错误的位置。这样可以区分“最后没完成”和“从哪一步开始偏离”。
- **Scout 是专门的验证器。** 以 Qwen3-4B-Thinking-2507 为基础，先通过监督微调学习这些逐步标注，再用强化学习进一步优化错误定位。
- **测试时用于候选选择。** 当任务模型生成多条候选执行轨迹时，让 Scout 检查它们，再选择较可靠的结果。任务模型本身不必重新训练。

例如，最终测试失败可能是后面多次错误的共同结果；定位最早那次错误，才有可能确定哪些后续步骤已经建立在错误前提上。这个位置也可成为后续研究恢复策略的输入。

**主要结论：**

- 通用模型会评价答案，不代表它能准确定位长执行过程的第一次错误。
- 更细的过程标注，为专门验证器提供了不同于最终奖励的学习信号。
- 论文中的候选选择与实时检测、自动回滚是不同使用方式；后两者还需要新的执行机制。

**研究启发：** 从“给最终结果打分”转向“提供可行动的错误位置”。与 AgentRewind 联合思考时，要判断定位信息怎样真正减少重做。

<a id="paper-flashprove"></a>
### 6.5 FlashProve

[官方发布](https://www.anthropic.com/research/provable-inference) · [技术报告](https://www.anthropic.com/document/flashprove-technical-report) · [开源代码](https://github.com/anthropics/FlashProve)

**Report overview**

FlashProve lets a model provider produce a cryptographic proof that a checked output follows from **committed model weights and a specified inference procedure**. The provider commits to the weights in advance, and the client can verify the proof without access to those weights. The report describes how the proof system represents model operations and evaluates a quantized Llama 4 Maverick prototype. Its evaluation measures proof generation and verification under the reported arithmetic and decoding setup.

**主张与研究方法：** 第三方网关可能把请求发给不同模型，API 返回的模型名由服务端声明。FlashProve 让客户端核查一个具体的计算命题。给定请求的 token、指定模型和解码规则，回复中被检查的位置是否符合该模型的计算结果？

1. **锁定模型。** 发布方用密码学承诺绑定权重与配置，客户端从独立可信渠道获取承诺 ID。服务商无需公开私有权重。
2. **生成证明。** 证明器把推理写成可以检查的数学约束，包括矩阵运算、MoE 专家选择和输出比较。严格匹配时，需要证明被检查的 token 在对应前缀下取得模型最高分。zkSNARK（简洁零知识证明）把这些约束的检查压缩成一份证明，协议设计以隐藏权重与内部计算为目标。
3. **客户端验收。** CPU 验证器用承诺、请求 token、回复、验收规则及证明文件检查结果。客户端还要确认 tokenizer、覆盖区间与回复结束位置。仓库的严格匹配结果是 `YES`。允许与最高分存在差距的策略返回 `WITHIN LIMITS`，表示输出满足设定的分数限制。

**为什么采用事后验证。** 生成时后一个 token 依赖前一个。事后已经知道完整序列，证明器可以像 prefill 一样并行算各位置的表示，并按因果掩码检查指定位置。多条请求可成批分摊权重承诺的检查开销。MoE 每个 token 只运行少数专家，证明器也围绕实际参与计算的专家组织工作。

**主要结论：** 原型在 4-bit 权重转换的整数版 Llama 4 Maverick 400B MoE 上验证。主基准用 1,024 token 窗口检查一个后继 token，单 H100 的约 110 token/s 统计处理过的窗口 token。技术报告另测逐个检查回复 token，按实际检查位置计约 39.1 token/s。对照 vLLM prefill，作者报告证明生成约需 70–95 倍 GPU 时间。严格模式针对整数模型的贪心选择，浮点和随机采样服务需要另行对齐验证规则。

事后证明核查的是输出与承诺模型的一致性。若路由到模型 B 但它碰巧在受检位置给出与模型 A 相同的 token，事后用 A 重算仍可能通过。追踪原始请求走过的路由、在哪台机器执行，是另一项需要额外记录的审计任务。

<a id="topic-synthesis"></a>
## 7. Survey

### 7.1 Benchmark

| Benchmark／负载 | 相关论文 |
| --- | --- |
| SWE-bench 系列（含 Verified 与 Pro） | [Compact-Bench](#paper-2610-31710)、[CoMem](#paper-2605-30842)、[ACM](#paper-2607-23809)、[Continnum](#paper-2511-02230)、[MORI](#paper-2606-00866)、[CacheScout](#paper-2608-14624)、[EfficientAgent](#paper-2609-33762)、[Ask the Tool](#paper-2609-18849)、[Sutradhara](#paper-2601-12967)、[Traverse / Scout](#paper-2609-17930) |
| SWE-Agent-Bench | [CacheSlide](#paper-fast26-cacheslide) |
| DeepSWE | [CoMem](#paper-2605-30842) |
| Terminal-Bench 系列 | [AgentRewind](#paper-2608-14380)、[Traverse / Scout](#paper-2609-17930) |
| BFCL 系列 | [DLite](#paper-2610-23787)、[Agentix](#paper-nsdi26-agentix)、[AgentKV](#paper-2609-14872)、[Sutradhara](#paper-2601-12967) |
| BrowseComp 系列（含 Plus、ZH 与 Live） | [LongSeeker](#paper-2605-05191)、[ACM](#paper-2607-23809)、[Glasseek](#paper-2610-16998) |
| DeepSearchQA | [ACM](#paper-2607-23809) |
| xbench 搜索评测 | [LongSeeker](#paper-2605-05191)、[Glasseek](#paper-2610-16998) |
| GAIA | [AgentSysBench](#paper-2608-15127)、[LongSeeker](#paper-2605-05191)、[APC](#paper-2506-14852)、[CacheScout](#paper-2608-14624)、[Glasseek](#paper-2610-16998) |
| LongMemEval 系列 | [Agent Memory Characterization](#paper-2606-06448)、[Scroll](#paper-2608-21690)、[Hippocampus](#paper-2602-13594) |
| LoCoMo | [Hippocampus](#paper-2602-13594) |
| BEAM | [Scroll](#paper-2608-21690) |
| MemoryAgentBench / MemoryArena | [Agent Memory Characterization](#paper-2606-06448) |
| SWE-Together / Lost-in-Conversation | [ReCAP](#paper-2609-40118) |
| AppWorld / OfficeBench / Multi-objective QA | [ACON](#paper-2510-00615) |
| QASPER | [ContextPilot](#paper-2511-03475)、[APC](#paper-2506-14852) |
| MultiHop-RAG / NarrativeQA / MT-RAG | [ContextPilot](#paper-2511-03475) |
| LOCA 系列 | [Scroll](#paper-2608-21690)、[PoS](#paper-2610-01415) |
| ALFWorld | [ActKV](#paper-2609-31395)、[PoS](#paper-2610-01415) |
| WebShop / HotpotQA-Web | [ActKV](#paper-2609-31395) |
| HotpotQA | [Agentix](#paper-nsdi26-agentix)、[CacheSlide](#paper-fast26-cacheslide) |
| 2WikiMQA / MuSiQue / SAMSum / MultiNews | [CacheBlend](#paper-2405-16444) |
| BixBench | [Traverse / Scout](#paper-2609-17930) |
| RCA-100 / ClinDiag | [PoS](#paper-2610-01415) |
| TDW-MAT / TDW-COOK / TDW-GAME / BEHAVIOR-1K | [AgenticCache](#paper-2604-24039) |
| HumanEval / MBPP / LiveCodeBench | [DLite](#paper-2610-23787) |
| GSM8K / MT-Bench | [DLite](#paper-2610-23787)、[CacheScout](#paper-2608-14624) |
| ShareGPT / LATS 负载 | [Agentix](#paper-nsdi26-agentix) |
| 滚动文档 QA 受控负载 | [Request Order Matters](#paper-2610-05833) |
| 在线或离线服务轨迹 / 批量 rollout | [AgentSysBench](#paper-2608-15127)、[Copilot in the Wild](#paper-2608-00101)、[Continnum](#paper-2511-02230)、[MORI](#paper-2606-00866)、[Vesta](#paper-2610-14686)、[EfficientAgent](#paper-2609-33762)、[CONCUR](#paper-2601-22705)、[DualPath](#paper-2602-21548)、[Ask the Tool](#paper-2609-18849)、[Sutradhara](#paper-2601-12967) |
| 推理证明与验证微基准 | [FlashProve](#paper-flashprove) |

### 7.2 Harness

| Harness／评测框架 | 相关论文 |
| --- | --- |
| OpenHands / CodeActAgent | [CoMem](#paper-2605-30842)、[EfficientAgent](#paper-2609-33762)、[Ask the Tool](#paper-2609-18849)、[Traverse / Scout](#paper-2609-17930) |
| SWE-agent 系列（含 mini-SWE-agent） | [Continnum](#paper-2511-02230)、[CacheSlide](#paper-fast26-cacheslide)、[Ask the Tool](#paper-2609-18849)、[AgentRewind](#paper-2608-14380)、[Traverse / Scout](#paper-2609-17930) |
| Claude Code | [AgentSysBench](#paper-2608-15127)、[Compact-Bench](#paper-2610-31710)、[MORI](#paper-2606-00866) |
| Codex 系列 | [AgentSysBench](#paper-2608-15127)、[Compact-Bench](#paper-2610-31710)、[ReCAP](#paper-2609-40118) |
| OpenClaw | [AgentSysBench](#paper-2608-15127)、[ContextPilot](#paper-2511-03475) |
| AutoGen | [CacheScout](#paper-2608-14624) |
| Chain-of-Agent | [ContextPilot](#paper-2511-03475) |
| R2E-Gym | [CoMem](#paper-2605-30842) |
| Terminus 2 | [Traverse / Scout](#paper-2609-17930) |
| Reflexion / MemGPT | [CacheSlide](#paper-fast26-cacheslide) |
| CoELA / COMBO / COHERENT | [AgenticCache](#paper-2604-24039) |
| Open Deep Research | [AgentSysBench](#paper-2608-15127)、[APC](#paper-2506-14852) |
| 自建工作流、工具接入或测量框架 | [AgentSysBench](#paper-2608-15127)、[OpenDS-World](#paper-2610-30181)、[Agent Memory Characterization](#paper-2606-06448)、[Scroll](#paper-2608-21690)、[CacheScout](#paper-2608-14624)、[CONCUR](#paper-2601-22705)、[Sutradhara](#paper-2601-12967)、[AgentRewind](#paper-2608-14380) |

### 7.3 推理引擎

| 推理引擎 | 相关论文 |
| --- | --- |
| vLLM | [AgentSysBench](#paper-2608-15127)、[Request Order Matters](#paper-2610-05833)、[Agent Memory Characterization](#paper-2606-06448)、[CoMem](#paper-2605-30842)、[ContextPilot](#paper-2511-03475)、[Agentix](#paper-nsdi26-agentix)、[Continnum](#paper-2511-02230)、[CacheScout](#paper-2608-14624)、[Vesta](#paper-2610-14686)、[CacheBlend](#paper-2405-16444)、[CacheSlide](#paper-fast26-cacheslide)、[EfficientAgent](#paper-2609-33762)、[Ask the Tool](#paper-2609-18849)、[Sutradhara](#paper-2601-12967) |
| SGLang | [AgentSysBench](#paper-2608-15127)、[ContextPilot](#paper-2511-03475)、[MORI](#paper-2606-00866)、[AgentKV](#paper-2609-14872)、[CONCUR](#paper-2601-22705) |
| llama.cpp | [ContextPilot](#paper-2511-03475) |
| 作者自建推理引擎 | [DualPath](#paper-2602-21548) |

### 7.4 任务

#### 任务类型

| 任务类型 | 相关论文 |
| --- | --- |
| 代码生成、仓库修复与工程任务恢复 | [DLite](#paper-2610-23787)、[AgentSysBench](#paper-2608-15127)、[Copilot in the Wild](#paper-2608-00101)、[Compact-Bench](#paper-2610-31710)、[CoMem](#paper-2605-30842)、[ACM](#paper-2607-23809)、[ReCAP](#paper-2609-40118)、[Continnum](#paper-2511-02230)、[MORI](#paper-2606-00866)、[CacheScout](#paper-2608-14624)、[CacheSlide](#paper-fast26-cacheslide)、[EfficientAgent](#paper-2609-33762)、[DualPath](#paper-2602-21548)、[Ask the Tool](#paper-2609-18849)、[Sutradhara](#paper-2601-12967)、[AgentRewind](#paper-2608-14380)、[Traverse / Scout](#paper-2609-17930) |
| 开放网页搜索、证据收集与多步调查 | [AgentSysBench](#paper-2608-15127)、[OpenDS-World](#paper-2610-30181)、[LongSeeker](#paper-2605-05191)、[ACM](#paper-2607-23809)、[ContextPilot](#paper-2511-03475)、[APC](#paper-2506-14852)、[CacheScout](#paper-2608-14624)、[Sutradhara](#paper-2601-12967)、[Glasseek](#paper-2610-16998) |
| 对话记忆、文档问答与检索增强生成 | [Request Order Matters](#paper-2610-05833)、[Agent Memory Characterization](#paper-2606-06448)、[Scroll](#paper-2608-21690)、[ContextPilot](#paper-2511-03475)、[Hippocampus](#paper-2602-13594)、[APC](#paper-2506-14852)、[Agentix](#paper-nsdi26-agentix)、[CacheScout](#paper-2608-14624)、[CacheBlend](#paper-2405-16444)、[CacheSlide](#paper-fast26-cacheslide) |
| 调用工具、操作应用与完成环境目标 | [DLite](#paper-2610-23787)、[AgentSysBench](#paper-2608-15127)、[Scroll](#paper-2608-21690)、[ACON](#paper-2510-00615)、[Agentix](#paper-nsdi26-agentix)、[AgentKV](#paper-2609-14872)、[ActKV](#paper-2609-31395)、[Sutradhara](#paper-2601-12967)、[PoS](#paper-2610-01415) |
| 具身协作、物体搬运与烹饪 | [AgenticCache](#paper-2604-24039) |
| 故障诊断、终端与科学任务的轨迹检查 | [PoS](#paper-2610-01415)、[Traverse / Scout](#paper-2609-17930) |
| 批量 Agent 推理与并发会话服务 | [AgentSysBench](#paper-2608-15127)、[Copilot in the Wild](#paper-2608-00101)、[CoMem](#paper-2605-30842)、[ContextPilot](#paper-2511-03475)、[Agentix](#paper-nsdi26-agentix)、[Continnum](#paper-2511-02230)、[MORI](#paper-2606-00866)、[Vesta](#paper-2610-14686)、[CacheBlend](#paper-2405-16444)、[CacheSlide](#paper-fast26-cacheslide)、[EfficientAgent](#paper-2609-33762)、[CONCUR](#paper-2601-22705)、[DualPath](#paper-2602-21548)、[Ask the Tool](#paper-2609-18849)、[Sutradhara](#paper-2601-12967) |
| 模型输出生成与推理完整性核查 | [DLite](#paper-2610-23787)、[FlashProve](#paper-flashprove) |

#### Agent 数 × 用户设置

Agent 数按一次任务内部的执行角色统计。单 Agent 可以调用工具、摘要模型或验证器。多个候选分别尝试同一题仍按各自的执行角色判断。单用户指单个任务或会话内的实验，多用户指多个独立任务或会话共享服务，包含明确的批量运行或服务回放。同一篇论文有不同实测设置时可以跨格登记。

| Agent 形态 | 单用户                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 多用户                                                                                                                                                                                                                                                                                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 单 Agent  | [DLite](#paper-2610-23787)、[OpenDS-World](#paper-2610-30181)、[Compact-Bench](#paper-2610-31710)、[CoMem](#paper-2605-30842)、[LongSeeker](#paper-2605-05191)、[ACM](#paper-2607-23809)、[Scroll](#paper-2608-21690)、[ReCAP](#paper-2609-40118)、[ACON](#paper-2510-00615)、[ContextPilot](#paper-2511-03475)、[AgentKV](#paper-2609-14872)、[ActKV](#paper-2609-31395)、[CacheSlide](#paper-fast26-cacheslide)、[PoS](#paper-2610-01415)、[Glasseek](#paper-2610-16998)、[AgentRewind](#paper-2608-14380)、[Traverse / Scout](#paper-2609-17930) | [AgentSysBench](#paper-2608-15127)、[Copilot in the Wild](#paper-2608-00101)、[CoMem](#paper-2605-30842)、[Continnum](#paper-2511-02230)、[MORI](#paper-2606-00866)、[CacheSlide](#paper-fast26-cacheslide)、[EfficientAgent](#paper-2609-33762)、[CONCUR](#paper-2601-22705)、[DualPath](#paper-2602-21548)、[Ask the Tool](#paper-2609-18849)、[Sutradhara](#paper-2601-12967) |
| 多 Agent  | [ContextPilot](#paper-2511-03475)、[AgenticCache](#paper-2604-24039)、[CacheScout](#paper-2608-14624)                                                                                                                                                                                                                                                                                                                                                                                                                                 | [ContextPilot](#paper-2511-03475)、[CacheScout](#paper-2608-14624)                                                                                                                                                                                                                                                                                                      |
<a id="survey-references"></a>

**其他研究者怎样组织 survey：**

- [Memory in the Age of AI Agents，Table 1、Table 2](https://arxiv.org/html/2512.13564)：先按记忆形式分组，再用 Task、Type、Memory Form 等列横向比较；Table 2 的 Optimization 列标 SFT、FT、PE 等接入/训练策略。Optimization 列描述接入或训练策略。Table 1 的 Multi 表示多模态，不表示多用户。
- [Evaluation and Benchmarking of LLM Agents，Figure 1、Table 1、§4](https://arxiv.org/html/2507.21504)：Figure 1 区分“评什么”和“怎么评”；Table 1 按目标类别列 SR、F1、pass@k、Progress Rate、Latency/Token/Cost 等指标；§4 再区分静态与交互评测。目标、指标和评测方式可在对应论文的正文中分别记录。
- [Taming the Titans，Table 1、§2.3、§3–4](https://aclanthology.org/2025.inlg-main.32.pdf)：按单实例与集群层次组织系统工作，Table 1 定义 TTFT、TBT、TPOT、吞吐、容量、归一化延迟和百分位；§2.3 补充 Goodput。借鉴其统一服务指标和计量范围的做法，不把单请求加速与集群能力混比。
- [A survey on LLM-based multi-agent systems，§3、Table 1、§3.4.2](https://link.springer.com/article/10.1007/s44336-024-00009-2)：围绕 profile、perception、self-action、mutual interaction、evolution 五个模块组织工作；交互结构区分层级、去中心、中心和共享消息池。借鉴其任务内部角色/协作结构视角，据此在任务交叉表中将 Agent 形态与用户并发分开。
- [Agent Memory Characterization，Table 1、Table 3](https://arxiv.org/html/2606.06448v2) 是系统测量论文：Table 1 比较构建、数据库、检索与可变性，Table 3 同时列准确率、总耗时、调用数、总能耗和 J/correct。它说明同一个质量分数背后可能是不同写读成本，借鉴其全生命周期成本归因；专用于记忆的细项见对应论文正文。

<a id="materials-index"></a>
## 8. Materials Index

### 基础与实现

| 材料                                                                                  | 主要内容                  | 本文位置                        |
| ----------------------------------------------------------------------------------- | --------------------- | --------------------------- |
| [CS336](https://cs336.stanford.edu/)                                                | 连接模型训练、算法与系统基础        | [§1](#topic-foundations)    |
| [All About Transformer Inference](https://jax-ml.github.io/scaling-book/inference/) | 算清 FLOPs、搬运量、容量与推理瓶颈  | [§1](#topic-foundations)    |
| [nano-vLLM](https://github.com/GeeeekExplorer/nano-vllm)                            | 看请求怎样经过调度、块管理与 GPU 执行 | [§2.1](#material-nano-vllm) |
| [vLLM](https://docs.vllm.ai/en/latest/)                                             | 多请求共享计算与 KV 显存的通用服务框架 | [§2.2](#material-vllm)      |
| [DeepInfer](https://github.com/deepseek-ai/DeepInfer)                               | 将模型结构、算子和部署一起优化       | [§2.3](#material-deepinfer) |

### 论文

| 论文（原文）                                                                                                                              | 主要内容                            | 本文位置                             |
| ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | -------------------------------- |
| [DLite](https://arxiv.org/abs/2610.23787)                                                                                           | 借用目标表示，无历史草稿 + 隐藏空间顺序修正         | [§2.4](#paper-2610-23787)        |
| [AgentSysBench](https://arxiv.org/abs/2608.15127)                                                                                   | 联合测模型、工具、环境、状态与通信               | [§3.1](#paper-2608-15127)        |
| [OpenDS-World](https://arxiv.org/abs/2610.30181v1)                                                                                  | 真实网页多步取证，分析工具成本与停止行为            | [§3.2](#paper-2610-30181)        |
| [Request Order Matters](https://arxiv.org/abs/2610.05833v1)                                                                         | 持续 KV 复用对前序请求敏感，连续重算更稳          | [§3.3](#paper-2610-05833)        |
| [Agent Memory Characterization](https://arxiv.org/abs/2606.06448v2)                                                                 | 分开测记忆构建、检索、生成与更新等待              | [§3.4](#paper-2606-06448)        |
| [Copilot in the Wild](https://arxiv.org/abs/2608.00101)                                                                             | 生产会话层次揭示缓存失效、压缩代价与回收时机          | [§3.5](#paper-2608-00101)        |
| [Compact-Bench](https://arxiv.org/abs/2610.31710v2)                                                                                 | 固定仓库状态，比较完整历史与摘要的修复续跑           | [§3.6](#paper-2610-31710)        |
| [CoMem](https://arxiv.org/abs/2605.30842)                                                                                           | 将摘要与执行拆开，异步重叠两者耗时               | [§4.1](#paper-2605-30842)        |
| [LongSeeker](https://arxiv.org/abs/2605.05191)                                                                                      | 把上下文编辑变成可学习的动作                  | [§4.2](#paper-2605-05191)        |
| [ACM](https://arxiv.org/abs/2607.23809)                                                                                             | 主动压缩 + 外部保留原文 + 按需查询            | [§4.3](#paper-2607-23809)        |
| [Scroll](https://arxiv.org/abs/2608.21690)                                                                                          | 完整日志与持久变量在外部，按需读取并 print        | [§4.4](#paper-2608-21690)        |
| [ReCAP](https://arxiv.org/abs/2609.40118)                                                                                           | 历史注意力 + 当前请求 + 依赖图选择上下文         | [§4.5](#paper-2609-40118)        |
| [ACON](https://arxiv.org/abs/2510.00615v3)                                                                                          | 用成功／失败轨迹对照优化自然语言压缩指南            | [§4.6](#paper-2510-00615)        |
| [ContextPilot（MLSys）](https://arxiv.org/abs/2511.03475v4)                                                                           | 上下文索引 + 共同前缀对齐 + 去重与语义注释        | [§4.7](#paper-2511-03475)        |
| [Hippocampus](https://proceedings.mlsys.org/paper_files/paper/2026/hash/a1d04870cf83a0f29819d66f1dfdbfcb-Abstract-Conference.html)  | 二进制签名筛候选，动态小波矩阵索引并还原原文          | [§4.8](#paper-2602-13594)        |
| [AgenticCache](https://proceedings.mlsys.org/paper_files/paper/2026/hash/c66a9db149261435664284a20b6f1d42-Abstract-Conference.html) | 缓存计划转移，后台 LLM 对照已执行轨迹确认或校正      | [§4.9](#paper-2604-24039)        |
| [APC](https://arxiv.org/abs/2506.14852)                                                                                             | 成功日志提炼模板，关键词匹配后由小模型适配           | [§4.10](#paper-2506-14852)       |
| [Agentix](https://www.usenix.org/system/files/nsdi26-luo.pdf)                                                                       | PLAS / ATLAS 把逐次调用调度提升到任务级      | [§5.1](#paper-nsdi26-agentix)    |
| [Continnum](https://arxiv.org/abs/2511.02230v7)                                                                                     | 用 TTL 临时保护 GPU KV，减少跨轮恢复与排队     | [§5.2](#paper-2511-02230)        |
| [MORI](https://arxiv.org/abs/2606.00866)                                                                                            | 按相对忙闲排序，在 GPU 与 CPU 间放置整份 KV    | [§5.3](#paper-2606-00866)        |
| [CacheScout](https://arxiv.org/abs/2608.14624)                                                                                      | 学习调用转移，指导固定前缀的驱逐与预取             | [§5.4](#paper-2608-14624)        |
| [Vesta](https://arxiv.org/abs/2610.14686v1)                                                                                         | 联合权衡缓存命中、排队与 KV 迁移              | [§5.5](#paper-2610-14686)        |
| [AgentKV](https://arxiv.org/abs/2609.14872v1)                                                                                       | 保存各阶段代表 Query，避免只照顾最近的需求        | [§5.6](#paper-2609-14872)        |
| [ActKV](https://arxiv.org/abs/2609.31395v1)                                                                                         | 按动作价值压缩，并用置信度调整预算               | [§5.7](#paper-2609-31395)        |
| [CacheBlend](https://arxiv.org/abs/2405.16444v3)                                                                                    | 独立块 KV + 选择性重算 + 加载计算流水线        | [§5.8](#paper-2405-16444)        |
| [CacheSlide](https://www.usenix.org/conference/fast26/presentation/liu-yang)                                                        | 相对顺序约束 + 编码适配 + KV 修补与存储流水线     | [§5.9](#paper-fast26-cacheslide) |
| [EfficientAgent](https://arxiv.org/abs/2609.33762v1)                                                                                | 复用工作集决定状态能否存活，压力下拒绝大规模回填        | [§5.10](#paper-2609-33762)       |
| [CONCUR](https://arxiv.org/abs/2601.22705)                                                                                          | 按 KV 占用与命中率调整活跃 Agent 窗口，减少跨轮抖动 | [§5.11](#paper-2601-22705)       |
| [DualPath](https://arxiv.org/abs/2602.21548)                                                                                        | 两侧机器共同读取历史 KV，用流量隔离与调度保护模型执行    | [§5.12](#paper-2602-21548)       |
| [Ask the Tool](https://arxiv.org/abs/2609.18849)                                                                                    | 旁路读取工具进度，指导 KV 保留、卸载和提前恢复       | [§5.13](#paper-2609-18849)       |
| [Sutradhara](https://arxiv.org/abs/2601.12967)                                                                                      | 确定前缀先算、完整工具调用先发，角色提示指导 KV 管理    | [§5.14](#paper-2601-12967)       |
| [PoS](https://arxiv.org/abs/2610.01415)                                                                                             | 显式记录当前世界判断与未完成要求，检测停滞           | [§6.1](#paper-2610-01415)        |
| [Glasseek](https://arxiv.org/abs/2610.16998)                                                                                        | 可审查数据 + 压缩感知训练 + 防泄漏评测          | [§6.2](#paper-2610-16998)        |
| [AgentRewind](https://arxiv.org/abs/2608.14380v1)                                                                                   | 对齐保存上下文与文件状态，失败后换一条路径           | [§6.3](#paper-2608-14380)        |
| [Traverse / Scout](https://arxiv.org/abs/2609.17930v1)                                                                              | 人工标注首错位置，训练小验证器辅助选择轨迹           | [§6.4](#paper-2609-17930)        |
| [FlashProve](https://www.anthropic.com/document/flashprove-technical-report)                                                        | 绑定模型权重与规则，事后证明指定回复位置的计算结果       | [§6.5](#paper-flashprove)        |
