# Kulo 本地回放

用录制响应核对 Hub 的执行身份、工具调用、交付和评分。运行时只使用临时账号、空凭据库、本机临时目录和模拟连接。外接成员的 Env 通信由本机录制响应代替，保留 Hub 的派单、回报、验收和发布。结果适合检查接线或做回归。没有调用真实模型、外部客户端或优化器，也不能据此推算公开榜单成绩。

## 快速检查

在仓库根目录安装工作区依赖。每次指定一个全新的输出目录。每批运行开始时复制当时的运行源码、内置技能和隔离程序，执行与判分共用同一份副本。依赖继续使用工作区已安装的版本。

```sh
result=$(mktemp -d)
pnpm eval:local --out "$result/baseline"
pnpm eval:local --out "$result/text" --candidate scripts/eval/guidance.json
pnpm eval:local --out "$result/silent" --candidate scripts/eval/silent.json
pnpm eval:local --out "$result/code" --candidate scripts/eval/materials.json
pnpm eval:local --out "$result/empty" --candidate scripts/eval/empty.json
pnpm exec tsc -p scripts/eval/tsconfig.json
pnpm test tests/kulo-evaluation.test.ts tests/kulo-execution-measurement.test.ts
```

合成题故意保留漏报、误报和不完整的交付。两种候选都按同一题、同一路径依次运行原版、候选和恢复版，每次重建 Hub。预期 `text` 和 `code` 为 `improved`，`silent` 和 `empty` 为 `reject`。材料选择只在委派时生效，自己执行的对照应保持 `unchanged`。若启动身份与实际模型、策略版本与提示内容、恢复前后的稳定证据不符，整批标记为 `invalid` 并以状态码 2 退出。正常的候选退步仍会完整输出评测结果。

## 接入候选

- Hermes / GEPA 式适配读取 [guidance.json](guidance.json) 的 `instructions`。只替换事件分拣说明，使用真实事件账本、关注规则、分拣器和收件记录。
- Meta-Harness 式适配读取 [materials.json](materials.json) 的 `source`。解释受限的 TypeScript 表达式 `items => items.map(item => item.id)`。可在映射前串联最多八个 `.slice(0, 2)`、`.toReversed()`、`.filter(item => !item.text.includes("草稿"))` 等操作，过滤条件也可去掉取反。候选只能挑选、重排已经脱敏的可选材料。未知 ID 触发失败，重复 ID 去重。用户要求、原会话、必需附件、权限和验收规则由 Hub 保管。候选代码不会交给动态执行器或模块加载器。
- 调用方每轮将一个候选写到独立 JSON 文件，通过上述命令调用。仅 `train` 和 `dev` 输出可供提案者使用的 `feedback.json`，包含候选指纹、逐题结论、分数、失败原因、耗时和调用数。调用方自行保管允许共享的历轮反馈，负责跨轮预算和停止条件。请勿向提案者提供题库、检查器、完整报告或保留题输出。

## 数据与证据

[examples.json](examples.json) 给出任务合同，[answers.json](answers.json) 为独立判分进程的输入。自有题使用 `--manifest TASKS.json --keys KEYS.json --split regression`。任务中不要放标准答案、账号或原始私有历史。录制响应只依据实际收到的材料、分拣说明、事件或检索结果选择，最后一条为默认响应。固定时间和时区决定虚拟时钟起点。单次时限、总时限和调用上限见 `budget`。可用 `fault` 注入错模型、错路径、旧策略、缺文件、重复发布、无权限附件或写入后丢失回执，枚举见 [contracts.ts](contracts.ts)。

已见题标记为 `seen: true` 并放入 `regression`。自有历史须先获得授权和脱敏，填 `source: "authorized-redacted"` 与 `authorized: true`。把同一来源的题放到同一个 `group`，在同一清单中声明全部拆分以检查跨集泄漏。运行 `holdout` 还需 `--frozen 指纹 --holdout-ledger 专用目录`。保留题管理员长期保管这份目录，每个来源组只开放一次。数据授权、来源分组和独立题保管依赖评测方如实管理。

- [public.ts](public.ts) 接受已物化的 PinchBench 文本文件及题面。检查交付到原会话的真实文件和关键词，按命中比例记录部分分。标识为 Kulo 改编题。
- LongMemEval-S、LoCoMo 和中文回忆题保留干扰会话并去掉标识中的答案提示。每段对话按时间和角色合并为一个可搜索条目。分别记录检索证据和最终回答是否与参考答案一致，当前使用文本精确匹配。
- AppWorld 仅接收本机训练或开发题。使用 `source: "appworld"`、官方任务 ID、生成器 ID 作为 `group`、完整公开指令作为 `input.prompt` 和 `kind: "actions"`。另传 `--appworld-python /path/to/venv/bin/python --appworld-data /path/to/data`，只使用可信的本地安装和官方数据。Hub 通过模拟连接依次提交录制的公开 API 调用，`args` 为 JSON 对象字符串，`@1.field` 可引用之前的模拟结果。关闭 Hub 后在新副本执行队列。关闭模拟应用后才复制该题检查器并运行官方判分。模拟结果和凭据不回传。此方式只验证预录调用序列。

输出目录中的 `report.json` 记录构建、输入与结果指纹、模型、各类调用数、预算和每题结论。每个 `run-N` 子目录保留 `evidence.json`、`result.json` 和实际收件附件。判分时会重新读取附件验证内容和摘要。模型按录制响应计零费用，裁判使用确定性规则。输出可能含任务内容，只交由评测方保管。

交付题先从原会话进入本人执行。成员题在本人执行中用 `kulo_work` 分工、等待、查验实际附件并接受本版成果，最后由原会话发布。评分分别核对两层身份、原始输入、父子版本、验收和收件记录，子任务直接回到主会话算失败。

交付题的 `measurement` 字段仅含本次运行内的编号、分类、时差与计数。时差以 Hub 收到输入为起点，外部运行和客户端各自独立计时。客户端首次可见、真实用量等缺少观测的指标保留 `null`。工具耗时总和包含并行操作，不能视作用户等待时间。回放用时仅适合检查测量链是否接通。
