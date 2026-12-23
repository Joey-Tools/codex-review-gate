# Codex Review Gate v2

语言：[British English (en-GB)](README.md) | [简体中文 (zh-CN)](README.zh-CN.md)

Codex Review Gate 把单个 PR 上可信的 OpenAI Codex review 证据归约为 native required
CheckRun `codex/github-review-gate`。GitHub 把 verifier run/job/CheckRun 记录在 exact PR
feature-head SHA 上。canonical
`pull_request` verifier 仍在 `refs/pull/N/merge` 上执行；Action 内部严格校验
`GITHUB_REF`、`GITHUB_SHA`、event head/base 范围，以及其 test-merge 与 runtime SHA
相同的 fresh PR read。事件校验仅限 head/base 的 SHA、ref 与 repository；event
`merge_commit_sha` 可以缺失或来自历史快照，不作为 binding input。受保护的
top-level `run-name` 还会让 GitHub 把
`codex-review-gate-verifier/<PR>/<current test-merge SHA>` 暴露为 run 的 exact
`display_title`；activation 同时要求 run 唯一的 PR binding 含 current feature head 与 exact
direct-base ref/SHA。对于 native stack，current metadata 会另外绑定 trunk ref/SHA。这些 receipts 把 successful feature-head CheckRun 绑定到 exact
current test-merge，但 CheckRun 本身并不挂在 test-merge SHA 上。每次 verifier run 都从
GitHub 重建决策；数据库、workflow artifact、sticky comment、controller run 或旧
verifier 都不是决策 authority。

公开 Action 从
[`JoeyTeng/codex-review-gate-action`](https://github.com/JoeyTeng/codex-review-gate-action)
发布；canonical source、测试和发布自动化位于
[`Joey-Tools/codex-review-gate`](https://github.com/Joey-Tools/codex-review-gate)。

## 安装完整消费者契约

消费者使用 floating major：

```yaml
- uses: JoeyTeng/codex-review-gate-action@v2
```

仅有这个 step 不算完成安装。完整安装包含三个完整必需资产组：

- 完整 two-workflow bundle：只读
  [canonical verifier](https://github.com/Joey-Tools/codex-review-gate/blob/master/templates/codex-gated-repo/.github/workflows/codex-review-gate.yml)
  与受保护 default branch 上的
  [canonical controller](https://github.com/Joey-Tools/codex-review-gate/blob/master/templates/codex-gated-repo/.github/workflows/codex-review-gate-controller.yml)；
- `.github/CODEOWNERS` 受管控制面，其最后生效的两条规则分别保护
  `/.github/workflows/` 与 `/.github/CODEOWNERS`；
- 附带的
  [disabled ruleset 模板](https://github.com/Joey-Tools/codex-review-gate/blob/master/templates/codex-gated-repo/rulesets/codex-review-gate.json)。

Canonical verifier workflow 授予只读 `actions: read`，让 Action 能通过
`GET /repos/{owner}/{repo}/actions/runs/{run_id}` 校验自身 `pull_request` run 的原生
workflow identity、head/ref/test-merge scope 与 GitHub 服务器记录的 `created_at`。Private
repository 必须具备此权限。该读取支持执行身份校验、诊断及 legacy request-bound fallback；
`created_at` 不是 primary exact-head clean 的正向证据 cutoff。
发布依赖该读取的 floating `v2` runtime 前，先更新所有已安装 consumer 中经逐字校验的
verifier workflow；缺少权限的旧 workflow 会 fail closed，不能回退使用 Git commit date
或未经校验的 event timestamp。

请使用 canonical
[`bootstrap-codex-review-gate.mjs`](https://github.com/Joey-Tools/codex-review-gate/blob/master/scripts/bootstrap-codex-review-gate.mjs)
helper 安装，并始终显式传入 `--control-plane-owner @USER`；不要手工重建 workflow
或受管 CODEOWNERS rules。所选 owner 必须是对 consumer repository 拥有 `write`、
`maintain` 或 `admin` 权限的 GitHub user。第一次 installation PR 合并前，必须取得该
owner 的独立 exact-head approval。首次 migration PR 只包含两份 canonical workflows 与
CODEOWNERS，不在其中修改 ruleset。合并前移除所有 legacy `codex/review-gate`
requirement 并不安全；应保留旧保护，把 canonical read-only legacy inventory
SHA-256 绑定进 owner approval snapshot，并在 final transaction fresh 重建、精确匹配。
Digest 绑定 repository/default branch、每个 matching ruleset 的完整 identity、source、
enforcement、target、conditions、`bypass_actors` 与 `rules`、完整 effective
`required_status_checks` rule，以及包括每个 check producer `app_id` 的完整 classic
required-status object。即使 legacy inventory 为空，也有绑定 repository/branch 的 digest；
API/schema 不完整或任何 drift 都 fail closed。
随后要求 authenticated actor 就是该 owner、fresh 重读 owner exact-head approval，并调用
synchronous exact-SHA merge endpoint。Merge 后先立即重读 current default，并要求 PR
确已 merged、base/head 仍精确等于 approved scope；readback 失败时保留全部 legacy
requirements active。Readback 成功后仍保留 legacy，另把 supplied v2 ruleset 以 Disabled
stage，通过无害 canary 证明，再 activate 并精确读回完整 Active policy。Cleanup 前每次
stage/activation preview 与 apply 都必须跨进程显式复用同一个 owner-approved digest，直到
该 Active readback。只有之后才可在单独授权下删除 inventoried legacy requirements；
cleanup 前先运行只读 `--derive-post-cleanup-plan`，携带同一个 external owner-approved
legacy-inventory digest（`--expected-legacy-inventory-sha256`），对完整 security snapshot
验证该 baseline，再派生 canonical、
human-reviewable plan 与外部 expected post-cleanup security SHA-256；唯一允许的 delta 是删除
`codex/review-gate`。只有 emptied classic required-status policy、emptied ruleset status
rule，以及不剩任何 rule 的 dedicated legacy-only ruleset 可以消失。Repository/default
head、workflow/CODEOWNERS inventory、owner permission、surviving classic policy 的全部
fields/non-legacy checks（包括 `strict`/`app_id`），以及每个 retained ruleset 的 identity、
conditions、bypass actors 与 unrelated rules 必须精确保留。另行授权 cleanup 后，只读
`--verify-post-cleanup` 必须通过 `--expected-post-cleanup-security-sha256` 携带该 external
digest，并且只有两轮相同的完整 security
snapshot 都匹配 expected digest、两个 legacy surfaces 均 clear 且同一 complete v2 policy
仍 Active 才通过。Derivation、cleanup 或 verification inconclusive 时保留 v2 Active，只运行
read-only diagnostics；不得 disable 或 rollback v2。
仅有 approval 与 head reread 不足以闭环。

复制的 workflows 分别负责 triggers、typed dispatch inputs、permissions、独立
concurrency namespace 与 runner 启动前事件过滤。verifier 的 GitHub-managed job
CheckRun 是稳定 required signal。reusable workflow 与 commit-status bridge 都不是 v2
consumer ABI。

ruleset 必须同时要求以下服务器端条件：

- `codex/github-review-gate`，expected source 为 GitHub Actions；
- branch up to date；
- 对受保护 workflow 与 CODEOWNERS paths 要求 Code Owner review；
- push 后 dismiss stale approvals；
- 所有 review conversations 均已 resolved；
- 禁止 default branch 的 non-fast-forward updates；
- bypass actors 为空。

GitHub required check 的 `integration_id: 15368` 只标识整个 GitHub Actions App
（the entire GitHub Actions App），不能标识某个 workflow 或唯一 producer。普通 current-v2
installer 会 exact-byte 验证两份 canonical
workflows，并对 workflow 源文本执行 best-effort scoped keyword scan，查找额外 Codex gate caller
和 reserved `codex/github-review-gate` signal 的显式使用。被拆分的文本、literal concatenation
与简单 local-variable 形式会在可识别时扫描；只有扫描器识别出的明确命中才会阻止安装。
只有已检测到但无法分类的候选才会告警；不支持或未识别的 literal 格式可能漏检，没有 warning
不能证明不存在其他 producer。无关 keyword/context 不作为阻塞条件；普通文本引用（例如 `echo`、
`jq` 或 artifact label）可能显示为 non-blocking reference warning，但不会被视为 gate collision
或阻塞安装。Unrelated workflow-local write permission 与 opaque workflow-local permission
声明是 operator-trust warnings，不要求删除权限或隔离无关 publisher。Repository-wide
`default_workflow_permissions=read` preflight 仍是严格门槛；canonical workflow permissions、
受管 CODEOWNERS、required Code Owner review、stale-approval dismissal、strict up-to-date、
no bypass actors 与 canary checks 也保持严格。Scan 不执行 workflows、不证明完整 data flow、不
防止恶意同名 signal forgery，也不建立唯一 producer。冻结的历史 organization handoff、
bridge-removal 与 source-only proof 合约仍保持严格。

已接受的扫描覆盖边界与例子见[workflow 扫描风险说明](https://github.com/Joey-Tools/codex-review-gate/blob/master/docs/install/workflow-scan-risk-boundary.md)。

在无害 canary 证明实际 native CheckRun source 和完整接线前，保持导入的 ruleset disabled。
[人类可读指南](https://github.com/Joey-Tools/codex-review-gate/blob/master/docs/install/human.zh-CN.md)
向人解释安装流程；
[agent 可执行指南](https://github.com/Joey-Tools/codex-review-gate/blob/master/docs/install/agent.zh-CN.md)
让 agent 代替人执行同一套安装。

## Trigger 契约

canonical verifier 只有一个入口：

- activity types 为 `opened`、`reopened`、`synchronize`、`ready_for_review`、GitHub
  原生 `stacked`，以及 `edited` 的 `pull_request`。六种事件都会执行固定 required job
  `codex/github-review-gate`，使用相同的 canonical run title，并完整重读当前 evidence；
  不使用 skipped 或动态改名的 job。

Title/body-only `edited` 会触发完整 reconcile，但不会仅因新 run 而使仍有效的 same-head clean
失效，也不会单独要求新 review。Base-ref 真正 retarget 时，最新实际 retarget event 仍是
clean timestamp 的严格下限。若 evidence 确实缺失，现有 failure-only、首次 attempt、opt-in
`AUTO_REQUEST` 路径仍可按原规则创建或采用 request。

加入原生 stack 时，`stacked` action 提供即时 wake-up。已发布的 `@v2` runtime 可以验证新 scope，
但已安装 verifier workflow 也必须在 activity types 中包含 `stacked` 才会收到该 wake-up。
此前未接收 `stacked` 或 `edited` 的旧 workflow 仍可运行，但不会收到这些 wake-up；从 canonical
template 更新到六种 activity 后才能获得完整事件覆盖。`stacked` 补充而不替代 `synchronize`。

受保护 default branch 上的 controller 只有以下入口：

- activity type 为 `created` 的 `issue_comment`；
- activity type 为 `completed` 的 `workflow_run`；canonical verifier 的
  `pull_request` run 在 PR association 为空或唯一时可进入；
- 为单个明确指定 PR 运行的 `workflow_dispatch`。

没有 cron、`repository_dispatch`、`pull_request_target`、可写自动
`pull_request_review` job、runtime GitHub App 或 status writer。review objects 和
reaction-only completion 由之后的 authoritative verifier reconcile 发现。

每个 eligible 的 canonical verifier completion 都会触发仅用于诊断的 controller
operation，与自动 request variable 是否启用无关。它重验 exact verifier run/attempt 与当前
PR/check scope，再写入 best-effort diagnostic snapshot；不会扫描 provider evidence、reconcile、
rerun verifier 或请求评审。Snapshot 可编辑，只是诊断输出，不是 evidence 或 gate authority；
过时的 run/scope report 会被忽略。当前 native `codex/github-review-gate` CheckRun 仍是
required signal。每次 completion 都可能多分配一笔 controller runner，并消耗可计费分钟。
若存在且仅存在一条严格绑定的 canonical Actions diagnostic，operation 会更新它；若不存在则
新建一条；若存在多条则跳过写入并报告 warning。隐藏 payload 保留类型为 `unknown` 的值，但
更新后的 controller diagnostic 格式省略可见 unknown counts 与 thread detail，并将正文标为
snapshot-only。

自动评审请求默认关闭。organisation 或 repository Actions variable
`CODEX_REVIEW_GATE_AUTO_REQUEST` 必须精确等于小写 `true` 才能授权请求；未设置时自动 request
path 关闭，但 completion snapshot job 仍会运行。其他值均不能发出 request。GitHub Actions 的
表达式比较不区分字符串大小写，因此 `TRUE` 等变体仍可能选择 `begin-review`，但 runtime
会在 POST 前拒绝。repository 值覆盖 organisation 值。既有 request 行为保持不变：只有
PR association 唯一的首次失败（`run_attempt=1`）才会在 opt-in 开启时重新读取 completed
verifier 和 current PR；PR 必须 same-repository、open、ready，direct base 为当前 default
branch，或经验证的 native-stack trunk 仍绑定该 branch。只有 exact repository/PR/head/base scope 还没有匹配的 canonical request 时，才发送新
request；否则采用已有请求。自动操作至此结束，不会立即 rerun verifier。之后由 exact Codex
bot comment 或受保护的 manual `reconcile` 发起 rerun。此路径可跟在 `opened`、`reopened`、
`synchronize`、`ready_for_review` 或原生 `stacked` 之后，不限于 push。Merge conflict 可能阻止
`pull_request` verifier 运行；没有该 run 就不会自动请求，应先解决冲突，必要时再手动恢复。
`workflow_run` 使可写 controller
保留在受保护 default branch 上，且不依赖 public repository 的
[`pull_request_target` 默认 event policy](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target)。
无需第三份 workflow、新 GitHub App 或 ruleset。Joey-Tools rollout 应先
把 organisation variable 的 selected-repository visibility 仅设为
`codex-private-workflows`，不设置 repository-level override；canary 成功后再扩大范围。

如果 completed run 的 GitHub metadata 没有 PR association，controller 只接受空 association
list，并从 exact canonical verifier `display_title` 派生 PR/test-merge。此时内部
`pr_number: 0` sentinel 仅对 `report-completion` 有效；runtime 会重验派生出的 PR 与 exact
run/attempt/check scope。该 fallback 使用 repository-scoped empty-suffix concurrency group，
而非通常的 per-PR group；因此写入前的 point-in-time revalidation（写入前瞬时重验）不能保证
该 PR 的所有 controller runs 完全串行。Diagnostic comment 本身永远不是 merge authority。

先发布支持 `report-completion` 的 Action runtime，再安装更新后的 controller workflow；不要将
此 operation 暴露给 v2.1.6 等旧 runtime。它不是公开的 manual dispatch option，runtime 与
canonical workflow 应按顺序对齐 rollout。本源码仓库是 self-hosting 例外，因为 controller
与源码 PR 同时变更：Action release 可用前，可选的 diagnostic controller run 可能因旧 runtime
不认识该 operation 而失败。Required verifier CheckRun 与现有 manual operations 不变；外部
consumer 必须先 runtime、后 workflow。

只有 event sender 和 comment author 都是 exact Codex provider
`chatgpt-codex-connector[bot]`、GitHub type `Bot` 时，自动 comment job 才会在
runner 分配前被 admit。Action 在 runner 启动后再次校验 identity 和 scope。
edited Codex comment 不会自动启动 canonical controller；应使用受保护的 manual
`reconcile` 进行恢复。Action 为 direct caller 的兼容性仍可解析 `edited` event，
但这不是 canonical automatic ingress。
verifier 要求 same-repository、open、ready PR 的 direct base 是 current default branch；唯一例外是
经验证的 GitHub 原生 stacked PR metadata 证明 trunk 为 repository 当前 default branch。任意手工
feature-base 链、外部 fork PR 和 trunk 不同的 stack 均不支持。PR direct base ref/SHA 与 stack trunk
ref/SHA 是不同 binding，均需结合当前 stack membership 检查。每个 PR 有独立 gate，不继承下层
PR 的 review 结果，也不执行 stack merge。受保护 controller 仍从 default branch 执行。

所有 canonical `pull_request.edited`（包括 base-ref retarget 与 title/body-only edit）都会执行 verifier。
验证到真实 retarget 后，最新实际 retarget event 仍形成严格 clean timestamp floor，包括 A→B→A；
早期 request 不能跨该 epoch 去重，即使最终回到相同 ref/SHA。Title/body-only edit 会完整重读当前
evidence，但不使已有 same-head clean 失效，也不单独触发新 review。若当前 clean 确实缺失，原有
failure-only、首次 attempt、opt-in `AUTO_REQUEST` 选择仍可发起或采用 request；该行为不是因 metadata
edit 本身而触发。固定 required job 与 canonical run title 对所有六种事件不变。未更新的旧 consumer
workflow 不会收到 `edited` verifier event。
`issue_comment.edited` 仍不会唤醒 controller。Base-tip 前进与 trunk/membership drift 按各自绑定的当前
scope 评估；不要假设每次 base advance 都会使 head-bound clean review evidence 失效。GitHub 原生 `stacked` webhook
action 不同于 top-level pull-request event type，不能视为 `synchronize` 的替代，除非已安装
workflow 明确接收并验证它。

manual run 使用受保护 default branch 上的 workflow；feature-ref dispatch 不受
支持。typed `workflow_dispatch` business inputs 是：

| Input | 类型 | 契约 |
| --- | --- | --- |
| `operation` | choice | `reconcile` 或 `begin-review`；默认为 `reconcile`。 |
| `pr_number` | number | 必填 canonical positive PR number；每次只处理一个 PR。 |
| `expected_head_sha` | string | 必填完整 expected PR-head SHA；stale run 绝不跟随不同 head。 |
| `request_comment_id` | string | 可选 evidence-location hint；绝不是 authority。 |
| `request_review` | boolean | 默认为 `true`；控制 `begin-review` 是否发送 request。 |

所有 dispatch values 都是不可信输入，必须与 GitHub 重新校验。inputs 不能提供
verdict、provider identity、required-check result、stale override、limits profile、
数值型 resource limit，或跳过 full reconcile 的权限。只有在 runtime 证明没有跳过任何更新的相关
证据后，hint 才能帮助 early stop。GitHub 在 Action boundary 会把 typed numeric
`pr_number` 暴露为 string；Action 仍要求其为 canonical positive decimal
representation。

controller Action step 使用对应的 underscore 命名 inputs：`github_token`、`pr_number`、
`expected_head_sha`、`operation`、`request_comment_id`、`request_review` 与
`review_request_token`。
`github_token` 与 `pr_number` 必填。manual run 必须提供完整
`expected_head_sha`；自动 comment 路径可以留空，让 runtime 在启动时绑定
authoritative head。自动 verifier-run 路径传入 upstream exact head、`begin-review` 和
`request_review=true`。任何路径都不能跟随之后发生的 head change。两份 Action steps 只从
受保护 repository variable `CODEX_REVIEW_GATE_LIMITS_PROFILE` 获得 `default` 或
`expanded`；dispatch caller 不能覆盖该值。
Append-only v2.2 contract 新增可选的 `review_request_token`。留空保留现有 bot-author request。
配置后，它仅在启用 request 的 controller `begin-review` 中用于 `GET /user` 和创建请求 comment 的
`POST`；其他读取、refetch、sticky diagnostic 写入及 canonical verifier rerun 仍用
`github_token`。除该 operation 外（包括 `reconcile` 与 `request_review=false`）会忽略此 input，且不调用
该凭据。配置了无效、过期或未授权 token 时会明确失败，不静默回退到 bot。未知 POST 结果只使用现有有界
只读恢复，不再次 POST。Provider identity、comment binding 与 canonical bot-reaction trust 均不变。

## Operations

### `begin-review`

`begin-review` 校验 exact PR 和 expected head，并默认创建或安全采用一条带 canonical
hidden binding 的 fresh exact `@codex review` request。manual dispatch 会先精确读回
该 request，再请求 exact current verifier 的 full rerun。`request_review=false` 仅是
advanced best-effort manual option，不会增加专用 barrier。启用 opt-in 自动
verifier-run trigger 时，`begin-review` 必须请求评审，并在发送或采用 current-scope
canonical request 后结束，不会 rerun verifier。自动路径可以采用较早 controller run
留下的匹配 request；manual 路径仍只采用同一次 run 绑定的 request。不确定的 request
POST 保持 fail-closed，不会让 required verifier CheckRun 通过。

同一 PR 的 controller runs 使用 `cancel-in-progress: false` 串行化。执行 rerun 时，
controller 记录 verifier attempt `A`、要求没有 competing canonical attempt、只请求一次
full rerun，并必须观察 exact attempt `A+1` 及其唯一 canonical job/CheckRun。POST 不确定或新 attempt
不可见时仍保持 blocking；concurrency 只是 scheduling，不是 mutation fence。

普通低成本路径中，agent 可以在其他 checks 运行时直接发送 exact
`@codex review` 作为 provider-side attempt，只在需要 reconcile 时调用 GHA。该 comment
不保证 Codex 会启动；eligibility 与 delivery 仍由 provider 控制。gate 等待 official
evidence，若未到达则保持 pending。在 canonical `any` policy 下，direct ordinary comment
在 Codex 直接确认该 exact comment 前只是 candidate，不能重置已 passing 的 generation。
workflow 必须协调 pending transition 和 request 时使用 `begin-review`；这也包括旧 success
后的 deliberate same-head re-review。

### `reconcile`

`reconcile` 重读所选 PR，并定位 native CheckRun 挂在 current feature head、run 绑定
current test-merge 的唯一 canonical verifier。
随后使用同一套 baseline/rerun/readback handshake 建立严格更新的 full verifier attempt。
controller 不提供 verdict，也不改写 CheckRun；只有只读 verifier 收集证据，其 native job
conclusion 承载 required result。

reducer 读取符合条件的 Codex top-level issue comments 和 PR review bodies，不查询 inline review
threads，也不判断 conversation resolution。Ruleset 必须独立启用 “all conversations resolved”
server-side merge guard；该条件涵盖所有 inline conversations。

## Evidence 语义

### 分段解析 terminal clean 评论

官方顶层 clean issue comment 分为结论、唯一的 `**Reviewed commit:**` 标记，以及
可选官方说明段。结论仍使用既有、有界的展示后缀文法；任意赞美或额外自然语言不能
证明 clean。引用或代码块中的 commit 标记不能提供 head 归属。7–40 位短 SHA 仍须
无歧义地解析到当前完整 head，并满足原有请求和 snapshot 条件。

可选说明段只能是尾部一个闭合的 `<details>`，包含一个 `About Codex in GitHub`
summary。启用介绍、触发方式、reaction 和可选的尾随其他功能介绍分别识别，因此支持的旧、新
介绍文案、链接形式、省略尾随功能介绍行的说明段及无害空白变化不再要求整段逐字匹配。未知正文、嵌套或未闭合
结构、重复 summary、额外尾文仍不能放行。finding 格式信号扫描投影后的正文，包括说明段。
此文法只用于顶层 clean issue comment，不放宽共享的 inline-parent review receipt 文法。

Verifier 的有界 CLI 日志和 Actions Summary 会标明相关 carrier、解析阶段与原因代码，
以及可获得的 head 解析和请求选择上下文。不输出原始评论正文或 token；诊断信息也不
提供 pass 权威。未知 provider 格式与真实 unresolved finding 分开报告，两者在各自
恢复条件满足前均不会 success。

### 首尾隐藏注释

V2 在应用既有可见正文文法之前，忽略 provider 正文首尾完整闭合的 HTML 注释。
注释名称不设白名单：已观察到的 `codex-review-receipt:v1`、
`codex-code-review-finding:v1`、任意名称、多条和多行首尾注释都只作展示包装，
也不要求空行分隔。仅有注释不能提供 terminal result。

这是首尾兼容层，不是完整 Markdown renderer。正文中间的注释、任意 HTML、可见正文、
代码示例和未闭合注释不会被当作包装一律移除。可见 finding、commit/provider 归属及
conversation 要求不变。原始正文仍用于编辑检测、exact refetch 和稳定 snapshot 指纹；
只改变解析器的输入。legacy/default shared parser 行为不变。

官方 `COMMENTED` inline-parent review 仍须通过既有闭合可见正文文法，并由完整 native
`commit_id` 绑定 commit。V2 中该特定文法可以不重复正文 commit 字段，不取决于是否带
隐藏包装；只使用旧 known-envelope 选项的 legacy 调用方保持原来的窄规则。顶层 clean
issue comment 仍须显式声明 commit，识别 parent receipt 也不会豁免未解决的 inline finding。

### Codex 活动摘要只供诊断

同时满足首行 exact marker `<!-- codex-pull-request-review-summary -->` 和
verified official Codex Bot/App identity 的 issue comment 默认只作为活动摘要。
其展示正文、状态、SHA 文本、编辑或缺失本身均不提供 pass 或 blocking authority。
尤其是 `Completed` 不等于 terminal clean，不能清除 finding 或 resolve review thread。

摘要豁免要求当前正文仍保留首行 exact marker。缓存过摘要 ID 并不豁免当前 marker 被删除或
移到其他位置的评论：这时恢复普通 provider evidence 与 edit-history 检查，无法证明历史时
仍 fail-closed。真正的 finding 不能继承该 ID 过去作为摘要时的豁免。
反过来，后加 marker 也不能清除同一次 acquisition 或 controller recovery attempt 中已观察到的
非摘要 carrier 证据。

仅用于诊断的摘要不参与 request attribution、provider activity、edit-history 决策输入、
decision fingerprint 或 targeted comment reread。完整 raw comment acquisition 仍读取
它们，并计入 pagination budget；此例外不豁免 API 健康或 inventory 完整性检查。真正的
clean/finding comment 仍受原有保护。已识别摘要的 provider event 直接跳过，不定向回读
该 comment，也不 rerun verifier。GitHub 删除事件不含被删 comment 的 ID 或正文，
无法安全判断未知删除是否属于摘要，因此仍保留原有 fail-closed history guard。
在其余部分完整的 inventory 中缺少摘要，本身不是失败。

如果已识别摘要出现在初始 PR metadata 与 opening 完整评论列表两次读取之间，计数不匹配
时可额外回读一次 PR metadata。回读必须保持 exact core PR scope 不变，并与已完整读取的
raw inventory 总数精确一致；它仅作为 opening 计数依据，后续仍执行原有 closing inventory
和 metadata 检查。列表内的每一条非摘要评论仍参与决策。无法解释的计数不匹配、后续
非摘要变化和 scope 变化仍 fail-closed 或要求重新 snapshot。普通计数匹配路径不增加请求。

#### 可选的原生 code-review 完成状态

唯一、可信的当前摘要可在保留首行 marker 后，紧接一行可选的
`codex-review-state:v1` JSON。只有 `code_review.commit_sha` 是精确当前完整 SHA、
`status` 是 `completed`，且 `has_any_findings` 与 `has_unresolved_findings` 都是
boolean `false`，才提供补充的 exact-head clean authority。展示文字、短 SHA、多个竞争摘要、
未知版本或格式无效的 frame 均不提供该 authority；普通可信 clean 不需要这个 frame。
始终先执行既有 evidence 判定。已经有效的 legacy pass（包括 request-reaction fallback）
不依赖额外原生状态 API，也不会被无效或不可读的可选摘要证明降级。

选中的 code-review 字段与 carrier provenance 必须按 exact ID 回读，并进入每次完整
carrier fingerprint 和两次稳定 snapshot。展示文字与 aggregate 编辑时钟变化不改变该状态；
另外必须通过独立 GraphQL 回读核实 exact comment、当前正文与原作者；编辑者必须也是官方 Bot，
或可证明该正文从未编辑。保留 Bot/App 原作者信息但由人工修改的摘要不能提供原生 authority。
被选字段变化则重新 acquisition。身份或当前 marker 丢失不能掩盖真实 provider
evidence。该依据不能清除当前 head finding、不透明或已编辑的 provider evidence，以及未知删除
历史，也不是 request-generation receipt。base retarget 后，原始摘要若在该事件后创建，沿用现有路径。
verifier 也可采用更早创建的摘要，但 Code Review 行必须给出匹配且明确的完成时间，晚于 retarget 所在的秒；
官方 connector 账号还必须在完成所在的秒或之后对 PR 正文点 👍，且没有同时或更新的官方 👀。
完整 SHA 和两个无 findings 标志仍以机器状态为准；稳定快照会回读完成时间和同一个反应。
摘要更新时间、人工点赞或 Security Review 行不能代替这些证据。Codex Code Review 与可选的
Codex Security Review 使用两套独立的闭合模板分别解析与归约，最后汇总决定门禁结果：缺失
Security Review 不会阻塞；未编辑的官方 Security Review 无问题收据及闭合的 inline-parent
Security Review 包装体可通过可选 Security Review 通道，但不能单独代替 Code Review 放行（内联
安全讨论线程继续由 GitHub 的 conversation-resolution 规则强制把关）；若 Security Review
产物被编辑、格式无效或含非 clean 正文，则按 Security Review 通道阻塞并在 unblock 指南中明确提示。
时间下限不证明 review 覆盖某个特定 base SHA。
GitHub 独立的 conversation-resolution 要求继续生效。

controller 在创建或复用 canonical request 前仍按摘要原始创建时间检查原生完成状态；满足条件时直接复用并重跑
受保护的 verifier，不再补发 request。只有 verifier 用现有的 `issues: read` 权限读取 PR 正文反应。
verifier 仍独立读取完整证据，controller 不会直接将 check
置绿。在途请求沿用现有复用与完成路径。摘要事件仍只供诊断，兼容既有 consumer 订阅；如果没有
后续已订阅的完成评论，使用现有 manual `reconcile`。request/comment 数量不代表后端执行或收费次数。

### Primary exact-head clean

Primary pass evidence 是一条可信、未编辑的 official top-level terminal clean，其显式 reviewed-commit
SHA 唯一解析为当前 PR 的 full head。它不依赖 request/controller attribution，也不要求 clean 晚于
verifier run 的 `created_at`。若 PR timeline 中存在真实 base-ref-retarget epoch，clean 的服务器时间戳
必须严格晚于最新实际 retarget，包括 A→B→A。完整 comments/reviews acquisition、精确 refetch、两份稳定
snapshot、当前 test-merge binding 与 finding 规则仍全部适用。每个 verifier run 都重新读取 GitHub 当前
evidence；不会继承跨 run cache、artifact 或旧 run result。Rerun、ready event 或 title/body metadata
reconcile 可复用仍有效的 clean，不会仅因此要求新 review。Finding 仍按既有 supersession 规则阻塞，
primary clean 不会静默清除 finding。缺少 clean 时，应取得可信 current-head top-level clean（若发生真实
retarget，则必须在其后），而不是仅为填补旧 request-attribution gap 重发 request。

### Legacy request-bound lineage 与恢复

以下 request、reaction、hashless 与 `+1` 规则是兼容 fallback，不是 primary exact-head clean 的前置条件；
仅在 fallback 被使用时适用。

review generation 始于一条 exact、未编辑的 `@codex review` request。visible first
line 必须 exact，且不得有其他 visible text。默认 `any` policy 会把 ordinary request
author（任意 repository permission）纳入 snapshot 作为 candidate，而不是立刻视作
generation boundary。它有两类获得 provider confirmation 的方式：

1. official Codex Bot 在同一条 comment 上留下严格晚于当前 revision 的直接 `eyes` 或
   `+1` receipt；或
2. 仅限没有 base epoch、single-flight lineage 中唯一一条 exact、未编辑的 ordinary
   request：严格晚于该 request、无歧义绑定 current head 的未编辑 official
   terminal-clean receipt 可以是：
   - 顶层 issue comment（PR 的普通评论，不是 pull-request review body）中的 terminal
     clean；或
   - 官方 Codex Bot 的 `COMMENTED` PR review parent；它必须通过 closed grammar（固定标题、
     `Reviewed commit` 与 native `commit_id` 的无歧义匹配、以及固定官方 disclosure，
     而不是自由文本猜测）验证；它只证明 parent 没有 non-inline finding payload，不证明
     任何 child/thread 存在或已 resolved。

除下述新鲜 current-head recovery 外，第二类是刻意收窄的最小 receipt。额外或 ambiguous request/physical boundary、request 或
terminal 被编辑、terminal carrier 不匹配，或 head/SHA binding 有歧义时，普通 candidate
路径都保持 pending；下述 duplicate cohort 与 current-head clean recovery
（用新请求及其后的 current-head clean 恢复已有 verifier）分别是限定的额外
boundary 例外。terminal 指定 reviewed SHA 时，short SHA 只有被 GitHub 无歧义解析为 current PR
head 才接受。同一 comment 上 official `eyes`/`+1` 的直接 receipt 仍然受支持。这只决定
gate 如何归因；不授予 commenter 调用或控制 Codex review 的权限，不会使 Codex 必然启动，
也不意味着任何用户都能让 review 启动。是否真的启动 provider review 仍由 GitHub 与 Codex
决定；没有 terminal-clean contender 的未确认 candidate 不能 reset、抢占或使既有 clean
失效；尝试但未满足狭窄规则的 terminal-clean receipt 保持 fail-closed pending。canonical workflow 直接固定
`CODEX_REVIEW_GATE_REQUEST_AUTHOR_PERMISSION=any`，不会把它暴露成
standard strict-policy setting。`write` threshold（`write`、`maintain` 或 `admin`）仅保留给
将来具有 collaborator permission 读取能力的 nonstandard verifier identity；bundled
read-only verifier token 无法可靠完成这个读取。workflow-authored request 还必须带
canonical v2 hidden marker，绑定完整 head SHA、当前 base repository/ref/SHA 和 workflow
run。符合条件的 Codex findings 不受 request-author permission 影响，始终阻塞。

上文明确识别的诊断摘要不属于下述不透明 provider activity，不会否决 duplicate cohort。

有一个仅用于恢复的例外，避免已经完成的重复对永久污染后续 canonical generation。这里的
*duplicate cohort*（固定的历史两条请求对，不是应主动生成的请求模式）只在以下条件同时成立时
接受：没有 base epoch；恰好两条彼此严格顺序、未编辑、exact default-`any` 的 ordinary
（不带 canonical marker）`@codex review` request，且来自同一 `User` login；两条都没有
official `eyes`/`+1`；之后有一条未编辑、official 的顶层 issue-comment clean，且无歧义解析到
current PR head；整个 snapshot 没有 provider error；每一个 pair 之前、具有有效 activity window 的
official 顶层 `issue-comment` provider artifact 都会否决 cohort，除非它是已安全分类的 historical
terminal：kind 为 `clean` 或 `finding`、未编辑、没有 `orderingError`/`resolutionError`，且跨
`resolvedHeadSha` 与 `headSha` 恰有一个完整、无歧义的 SHA。这也包括其他 unknown 或 unclassified、
malformed、progress 或 nonterminal 的 official 顶层 `issue-comment`：只要具有有效 activity window，
就属于不透明 provider activity（只作阻塞，不作 clean 证据），并否决 cohort。较早的 carrier 仍可能是后来 clean 的
来源；保留安全历史 terminal 依赖这条明确例外，而非仅有 full-head binding。从第一条 request 到该
clean（若存在唯一 canonical successor，则到该 successor）之间不得出现任何额外的 provider artifact
或具有有效 activity window 的不透明 provider activity。不透明 provider activity 仅是排除用的 side
channel：不进入普通 reducer、liveness、finding、clean 或计数路径。唯一允许的
后继只能是一条严格更晚、绑定 current 完整 head/base tuple
的 canonical workflow request。没有后继时，较晚的 ordinary request 被确认、较早的被合并；有该
后继时，较晚的 ordinary request 保留为已确认、已闭合的 predecessor，之后无绑定的 terminal 不能
令 successor pass，后者必须取得自身的 official direct `+1`。inline-parent receipt、第三条
request、不同 author、edit、base epoch、两条 ordinary request 上的 reaction、provider
progress/error、任一不属于上文安全 historical-terminal 例外且具有有效 activity window 的 pre-pair
official 顶层 `issue-comment` provider artifact、finding 或其他 successor 均保持 fail-closed。该例外
要求列出的每项 terminal property；历史 terminal clean/finding 不能仅凭 full-head binding 被保留。
agent 不得故意创建这类请求对；它只恢复 GitHub immutable snapshot 中已经存在的历史证据。

Legacy *current-head clean recovery*（request-bound fallback，用新请求及其后的 current-head clean 恢复已有 verifier）
仅在使用该兼容路径时适用，不是 primary clean 的条件。它不需要证明旧请求逐个完成；cutoff `T` 是原始
`pull_request` verifier run 的 GitHub-server `created_at`；若存在 base epoch，则取较晚者：
`T = max(original verifier created_at, latest base epoch)`。
同一 run 的 retries 固定使用原始 `created_at`，最新 base epoch 则按当前完整 timeline 更新。
恢复见证由一条新鲜且符合条件、exact、未编辑的 request `R`：
可为 authorized `User` 发出的 ordinary `@codex review`（包括带 PAT marker 的普通 request），或一条
已验证且未编辑的 canonical Actions request。后者的 repository、PR、完整 head/base tuple 和
workflow-run marker 仍须与所选 PR/verifier scope 完全匹配。随后必须有一条可信、未编辑的 top-level
issue-comment terminal clean `C`，且其显式 reviewed commit 唯一解析为 current full head SHA。时间顺序必须严格为
`T < R < C`。`R` 必须是 `C` 之前最新的 physical request boundary，且 `C` 之后不能有
request boundary。这只是 head attestation（证明 clean 指向所选 current head，不证明 request
与 clean 的因果关系），不证明 `R` 导致 `C`，也不证明发出 `R` 会启动
Codex。在当前配置的 `any` request-author policy 下，token 生成的 `User` request 可能携带
canonical hidden marker（workflow 添加、用于标记 request scope 的 comment marker）。它仍是普通
user request，不是 workflow-authored request，也不具备 workflow authority。此恢复见证不要求该
User marker 中的 `repositoryId`、`prNumber`、head/base SHA、`baseRef` 或 `baseRepositoryId` 与当前
scope 匹配；request 本身仍须满足 exact、未编辑和 authorized `User` 条件。Marker 不会授予 workflow
provenance、workflow authority 或 head-bound authority；后续 clean 仍须独立、未编辑，并显式、无歧义地
解析为 exact current full head SHA。
旧 requests 仍保留在完整 inventory 中，但旧请求的数量、author 类型、canonical marker、
归因缺口和未结清的 request reactions 不会否决该见证，也不表示这些请求被标为完成。
特别是，更早、针对不同 head 的 request 单独留下的归因缺口，不会否决随后唯一绑定
current head 的 clean。
short SHA 只有被 GitHub 无歧义解析为所选 current full head SHA 才接受。

该保守 cutoff 不是 PR `synchronize` 的精确时间；Git commit date 和未经验证的 event timestamp
都不能作为 fallback。此恢复不能清除 finding 或未知 provider error。只有更早的已识别 service
failure，以及其余正文合规、但完全缺少 Reviewed commit marker 的 official clean receipt，
才允许被更晚的合格 request 及其有效 current-head recovery clean 取代。无 hash receipt 本身
不提供 positive authority，也不会被猜测补上 SHA。重复或格式错误的 marker、无效 disclosure、
未知额外正文和夹带 finding 的 receipt 不适用。恢复不豁免 edited、deleted、scope
drift 或 ambiguous evidence。仍须完成 inventory、exact refetch 和两轮稳定 snapshot。
旧请求上未结清的 official `eyes` 不能压过更新的 current-head attestation，旧 request reaction
变化本身也不能破坏这条恢复路径的稳定性。所选 clean 之后的新相关 activity 或更新的 physical
request boundary 仍阻止 success。
Inline conversation resolution 不属于 Action 的 evidence reducer，也不会由两轮 snapshot 查询；
GitHub ruleset 的 Require conversation resolution 条件独立强制执行。Primary exact-head clean 不要求
request-bound recovery，但本段描述的 legacy fallback 仍须遵循其 `T < R < C` cutoff、history、finding
与 scope 校验。若确实需要 provider review，request 之后仍须等合格 clean；仅发请求不等于 success，也不
保证 Codex 启动。新 verifier run ID 不继承 legacy fallback witness。

每个 snapshot 还读取 GitHub PR timeline 中最新的 `BaseRefChangedEvent` 或
`BaseRefForcePushedEvent`。positive request/clean authority 必须严格晚于该 base
epoch；timestamp 相同属于歧义，保持 pending。provider terminal payload 不会标明
产生它的 request 或 base snapshot，因此普通 post-epoch lineage 采用更窄的
规则：只有直接附着在 epoch 后、绑定当前 base 的 canonical workflow request
上的合格 provider `+1`，才能提供 positive clean authority 或 supersede 旧 finding。
普通 generation 的 direct `@codex review` receipt 规则仍按上文适用：没有 base epoch 时，受限的
ordinary candidate 可以使用两种 receipt 方式；出现 base epoch 后，普通 lineage 仍只接受绑定最新
epoch 的 canonical workflow request 上的 direct provider `+1`。epoch 后 top-level terminal clean
不会因此成为普通 lineage authority。独立的 current-head clean recovery 仅可按上述 `T`、`R`、`C`
见证恢复已有 verifier，不会猜测 terminal 属于哪个新 generation，也不闭合任意 lineage gap。
findings 在 epoch boundary 两侧始终保守阻塞。

除 current-head clean recovery 外，terminal clean 文本和符合条件的 provider `+1`，
只有在没有 base epoch、single-flight lineage 的第一个物理 generation 中才具有相同
clean authority。唯一符合最小 receipt rule
的 default-`any` ordinary request，其匹配的 official 顶层 issue-comment terminal clean，
或上文所定义的 official exact-head `COMMENTED` inline-parent closed-grammar review，
可以同时确认这个第一个 generation，并携带该 clean authority。后者不是 generic
pull-request review clean：任意不满足该固定 parent grammar 的 review 都不能确认
default-`any` candidate。recovery-only duplicate cohort 是另一种额外的顶层 clean 情形：它只
确认较晚的 ordinary request，不接受 inline-parent receipt；若存在 canonical successor，后者仍必须
取得自身的 direct official `+1`。符合条件的 finding 独立阻塞，绝不充当 receipt。
没有 receipt contender 的 candidate 不是 physical boundary。存在 terminal-clean contender
但未满足狭窄条件时，它以 fail-closed physical-only boundary 保持 pending。其他每条可能触发
provider 的 request-shaped comment 都是物理 generation boundary，包括 duplicate hidden
marker、edited/malformed request 和 authorisation 失败的 request。boundary 只表示可能存在
未知 provider flight，不授予 positive authority。在 nonstandard
`write` threshold 下，其他条件均合法的
ordinary request 必须先查询 permission（同一 snapshot 内按 author 缓存），才能判定为
denied；判定后不再触发 reaction 或 exact-refetch fan-out。更早因 shape、author 或 binding
无效而拒绝的 boundary，也不触发 permission、reaction 或 exact-refetch fan-out。每个已观察
到的 `CommentDeletedEvent` 都是 unbound physical-only boundary，因为其正文不可恢复；若它
处于不可闭合的 historical gap，必须使用 replacement PR。同一 head
的 canonical request 即使 base tuple 已旧，也仍是 boundary；只有 exact current head/base
tuple 才有 authority。没有 base epoch 时，严格位于第一个 request 与后继 request 之间的 provider
terminal evidence 只能闭合第一个 gap。之后的每个 gap，以及任何前面已有物理 request
的 generation 所需 positive clean/superseding authority，都必须来自直接附着于该
request 的合格 `+1`，唯一相关例外是上述新鲜 current-head clean recovery。terminal
payload 没有 originating request ID，无法证明它属于
新 request，还是旧 generation 的延迟或重复 carrier，因此不能让新 generation pass
或 supersede findings。普通 post-epoch lineage 仍要求 exact-current-tuple canonical Actions
request 上的 direct provider `+1`；top-level terminal clean 不增加该 lineage authority。既有 verifier
的狭窄 post-epoch current-head clean recovery 仍可用，但不能闭合任意 predecessor gap，也不能
supersede finding。

同一个或更晚的 official `eyes`/provider activity 如果不晚于后继 boundary，会让前一个
generation 保持 open；与后继 boundary 同时属于 timestamp-ordering ambiguity，不能
证明 review 已经完成。除上述 current-head clean recovery 外，最新 request 的 clean 不能跨过更早的 unclosed gap，后继
boundary 之后才到达的 evidence 也不能倒推修复该 gap。带有单一、无歧义 commit
binding 的 progress 会直接归入对应 head。所有 unbound progress 都必须保留在 current
inventory；邻近 request 的 timestamp 不能证明其 originating flight 或 head。edited
terminal carrier 还会产生一个从 `created_at` 到 terminal revision 的 unbound unknown-
activity interval；只有在评估同一 carrier 的同一 terminal 时，才豁免它自己的 terminal
endpoint，不能豁免其他 carrier。provider terminal 只有在 predecessor reaction inventory
完整，且从该 terminal 到 successor 没有当前 `eyes` 或 provider activity 时，才能闭合
第一个 gap。
未确认的 default-`any` ordinary candidate 上，official 直接且 post-revision 的 `eyes` 或
`+1` 先充当 receipt，把它升级为 boundary。替代方式是在上述唯一、没有 base epoch、
single-flight rule 下严格晚于 candidate 的匹配未编辑 official 顶层 issue-comment terminal clean，
或 exact closed `COMMENTED` Codex inline-parent review。出现 base epoch、第二个或
ambiguous request/boundary、任何 edit，或 terminal 的 identity、
ordering/current-head binding 有歧义时，都不能使用普通路径；新鲜 current-head recovery 是上述例外。上文只接受顶层 clean 的 duplicate
cohort 是第二条 boundary 情形的另一条 recovery-only 例外：它只接受已经存在的两条 request
snapshot，不能让 canonical successor 使用 terminal clean。direct-reaction upgrade 后，
ordinary request reactions 才只用于 provider liveness；ordinary `+1` 本身仍不能
head-bind clean。same-time/later official `eyes`/progress from Codex 会 veto candidate
clean，因为 review activity 尚未被证明 terminal。reaction-only change 没有 automatic
workflow event，必须由 later provider event 或 manual reconcile 重新观察。
terminal evidence 指定 reviewed commit 时，可以使用 full 或 short SHA。只有
GitHub 能把 short SHA 无歧义解析为 current PR head 时才接受；对于 PR review，
resolved SHA 还必须与 review 原生 `commit_id` 一致。

任何符合条件的 current-head non-inline finding 都会立即阻塞。在同一个 head 上，
旧 finding 只有同时满足以下条件才能被 supersede：

1. 存在严格更新的 authorised review generation；
2. 随后出现符合上述 lineage rule、绑定该 generation 和 head 的 clean result：只有
   no-base-epoch 的第一个 generation 可以使用 terminal clean（对于 default-`any`
   ordinary candidate 还必须满足最小 terminal-receipt rule），其他情况必须使用合格的
   request-bound `+1`。current-head clean recovery 不能 supersede finding。

任意更晚的 clean 不能抹掉 findings。ordering 或 binding 有歧义时不能 pass。
historical findings 仍保留在 diagnostics 中。

## 稳定 clean 和 limits

finding 可以由第一次完整 observation 直接判定 failure。只有 clean candidate 必须
通过两次独立、fully paginated 的 GitHub snapshots，两次间隔 5 秒。每个 snapshot
都覆盖固定 PR lifecycle、base 和 head，以及最新 filtered base-change/force-push
timeline epoch；request IDs、revisions、authors 与
reactions；符合条件的 Codex comments/reviews 的 identities、times、actor/App
identity 和 body digests；reviewed-SHA resolution 与原生 review `commit_id`；
以及 pagination 与 exact-refetch completeness。

读取时将选中的 request reactions 按最多八条一批获取，每个 nested connection
仍独立完整分页；最新 base event 合并到第一份 history response。每轮 fresh carrier
pass 仍通过独立 REST account read 绑定官方 reaction author 的 ID/login/`Bot` type。
REST carrier exact refetch、首尾 inventories 和两份 stable snapshots 都保留，
不会用同一份缓存自我比较来替代 fresh GitHub evidence。

两次读取之间，head 和 decision-relevant fingerprint 必须相同。同一 head 上新的
request、edit、reaction 或其他 relevant evidence change 会重启 stability window。
head/lifecycle mismatch 会使运行 stale。API、pagination 或 cap failure 是
incomplete observation，绝不是 stability 证据。若 reconcile budget 内无法得到
stable clean pair，gate 保持 pending，等待之后的 provider event 或 manual
reconcile。

reviewed profiles 固定如下：

| Profile | Pages | Raw objects | API attempts | Snapshot | Request timeout | Reconcile budget |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `default` | 100 | 2,000 | 128 | 32 MiB | 10 s | 60 s |
| `expanded` | 500 | 10,000 | 512 | 64 MiB | 20 s | 300 s |
| hard ceiling | 1,000 | 20,000 | 2,048 | 64 MiB | 30 s | 720 s |

每个完整 snapshot 使用独立的累计分页预算，其首尾两次证据读取共享该预算。
第一页也计入，包括空的 reactions 列表；每份获取到的 batched GraphQL pagination
response 计一页，所有 nested raw objects 仍计入 object cap，batch size、完整性、
byte、attempt 和 time caps 仍生效。这不是 review 轮次上限，也不是单个 endpoint
的页数上限。默认分页上限提高，但证据选集及其他默认限制保持不变。`expanded` 将分页
上限提高到 500，并继续提高其他容量。默认分页超限且 expanded 能提高有效上限时，
报告 `use_expanded_limits`；expanded 超限或无法改善的 protected custom cap 报告
`raise_protected_limit`。预算提高只允许按需读取更多证据，不强制额外读取或后台轮询。
runtime 发布后，floating `@v2` 消费者获得新默认值；固定完整版本或 SHA 不会自动变化。

page size 为 100，每个 response 上限为 8 MiB，inter-read delay 为 5 秒，job timeout
为 14 分钟。仓库可以持久选择 `expanded`。v2.0 不支持每次 dispatch 临时提供
任意数值 override。

## Public result ABI

Action 精确暴露四个 public outputs：

| Output | Values | 含义 |
| --- | --- | --- |
| `execution_health` | `healthy`、`unhealthy` | evaluator 是否可信地完成执行。 |
| `gate_outcome` | `success`、`failure`、`pending`、`not_applicable`、`unknown` | review-gate 决策。 |
| `recovery_code` | 下列 closed set | 安全 next-action 类别。 |
| `retry_safe` | boolean | 使用相同 inputs 立即 retry 是否是有效恢复操作。 |

`recovery_code` closed set 是：

```text
none
wait_provider
reconcile
fix_findings
request_clean_generation
retry_reconcile
wait_then_reconcile
use_expanded_limits
raise_protected_limit
refresh_head
repair_permissions
retry_begin
unsupported_target
create_verifier_run
```

符合条件的 finding 通常得到 `healthy/failure`，而不是 execution error。Action 不扫描 review-thread
清单，也不会据此返回 `healthy/pending`；所有 conversations 是否已解决由 GitHub ruleset 独立强制。
若 Codex 证据本身仍需 request、wait 或修复 finding，应按 Codex recovery 指引处理；仅解决 thread
不能证明 Codex 证据合格。
`unhealthy/success` 非法。
在 verifier workflow 中，只有被证明稳定的 `healthy/success` 可以成功结束；findings、
pending evidence、unsupported scope、cancel、timeout 与全部 unhealthy 结果都保持
blocking。required verifier CheckRun 属于 exact current PR feature-head SHA；它的
`pull_request` run 在 `refs/pull/N/merge` 上执行，Action 的 runtime merge-ref、event head/base 与 fresh-read
校验把 success 绑定到 unchanged head、base 与 test-merge；event 部分只绑定 head/base
范围，绝不使用 event `merge_commit_sha`。controller 的
CheckRun 绑定 default-branch commit，绝不是 required PR signal。
direct status projection 与 `status_projection` 已删除。finding counts 仍只出现在 summary，
不是 public Action outputs。

`healthy/pending` 不能安全授权 success，即使 evaluator 已可信地完成执行；它不是
弱化的 success。每一种结果（包括 pending 与 not-applicable）都必须按自己的
`recovery_code` 与具体 next action 前进。`wait_provider` 本身不表示必须更换 PR；仅当本次 run 新创建
request 且尚无合格 terminal result 时使用；controller 采用已有 request 时改报 `reconcile`，不暗示 provider
仍在运行或已完成。应重读 exact-head verifier，让它消费已发布的合格 clean；若仍缺 primary clean，
取得可信 current-head top-level clean（真实 retarget 后须晚于最新 retarget）再 reconcile。只有确实需要
新 review 且触发现有 failure-only、首次 attempt、opt-in 选择时才创建 request。单纯缺少 clean 不能证明
历史不可闭合；编辑、删除或其他确实不可闭合的证据仍须按指引修复或走 replacement 路径。这些提示不会
改变 pending 判定，也不会豁免 finding 或历史证据检查。

无需额外 evidence query 即可推导时，sticky diagnostic 和 Actions summary 会报告：

- `findings_unresolved`；
- `findings_resolved`；
- `findings_historical`；
- `findings_indeterminate`。

Review-thread diagnostics 保持兼容字段；当前 verifier 与 CLI 的 `review_threads.status` 均为
`not_read`，且 `resolved`、`unresolved` 与 `total` 均为 `unknown`。
这表示 Action 未检查 thread state，绝不是已验证的 zero。Action 不读取、不计数、不总结，也不因任何
inline thread 阻塞或输出修复步骤；Finding counts 只覆盖 normalized non-inline findings。

所有 inline conversations——包括旧 head、outdated 与人工撰写的评论——由 GitHub ruleset 的
Require conversation resolution 条件统一强制执行。操作人员应在 GitHub 原生 review UI/API 查看并解决
对话。该 ruleset 条件与 Action required status 相互独立：`healthy/success` 只代表 Codex evidence pass，
不代表 PR 已 merge-ready。若 Action 成功而 GitHub 仍阻止 merge，应检查并满足该原生 ruleset 条件。

对于 blocking verifier result，Actions Summary 最后一行是专用的
`Steps to unblock: ...`；CLI JSON diagnostic 行之后也会输出同一条最终指引。它只报告 Codex evidence
及其恢复动作，不包含 inline-thread counts 或 thread 修复步骤；Job 不会自动执行修复或 reconcile。

Summary 会链接到当前 Actions run，并提供跳转到 `Steps to unblock` 的目录链接。Canonical native
`codex/github-review-gate` verifier 已经以非零状态退出时，还会输出一条固定的 GitHub Actions error
annotation，链接到该 run 并提示查看 Summary；annotation 不包含 finding 或 provider 原文。这些链接只使用
已有的 repository、run ID 和 server URL。导航 metadata 无效或与 run identity 不匹配时，只抑制导航，
不改变 verdict。此改动不会修改 GitHub 管理的 PR check 行或其 Details URL，不会增加 `checks: write`
权限或 API 读取。Success、controller/diagnostic-only 结果和本地 CLI 调用都不会输出该 annotation。

authority 和 consistency 模型见 [DESIGN.zh-CN.md](DESIGN.zh-CN.md)，恢复操作见
[COOKBOOK.zh-CN.md](COOKBOOK.zh-CN.md)。

## Exact-head merge closure

success 是一次 observation，不是永久 lease。merge 前，agent 必须立即用 exact
current head dispatch controller `reconcile`，观察严格更新的 verifier attempt 与其唯一
canonical CheckRun，并在一次 final read 中同时要求：

- Action result 为 `healthy/success`；
- exact current feature-head SHA 上来自 canonical verifier 的
  `codex/github-review-gate` 为 success，且该 run 绑定同一个 current test-merge；
- PR head、base 与 test-merge SHA 保持不变；
- branch up to date；
- 所有 review conversations 均已 resolved；
- ruleset 允许 merge。

任一项变化都必须停止，并对新的 current state 重新 reconcile。否则立刻用以下
exact-head compare-and-swap 完成 merge：

```bash
gh pr merge "$PR_NUMBER" \
  --repo "github.com/$REPO" \
  --match-head-commit "$HEAD_SHA"
```

跳过此 closure 的 direct human UI merge 不受支持。

## 支持边界

当前 v2 支持 GitHub.com public/private repositories；普通 same-repository open、non-draft PR
直接以 default branch 为 base，另支持经验证的 GitHub 原生 stack metadata 绑定到该 trunk 的
stacked PR；GitHub-hosted 或 self-hosted
环境中的 Linux runners；以及普通 merge、squash 和 rebase methods。默认 runner
选择仍是 `ubuntu-slim`，采用 `ubuntu-latest` fallback。已安装 workflow 中显式配置的
`runs-on` expression 仍然有效；这些默认值只在该配置采用默认选择时生效。

自己维护的 fork 可安装 Action 来处理内部 PR，但 PR head/base 都必须以 repository ID 和 full
name 匹配该 fork。以 fork 自身的 default branch 和受保护配置为准，不把 upstream parent/source
当作其他目标；不需要额外的 fork-trust flag 或 privileged token。按需在 fork 配置 Actions、Codex
review、variables、secrets 和 protection；Action 不复制上游设置。已有 canonical workflows
可通过 floating `@v2` 获得这项 runtime 支持。

GitHub 官方 Dependabot 创建的同仓库 PR 适用常规审查检查。GitHub 返回的 bot 登录名和账户 ID
必须匹配，不以分支名判断身份。Dependabot 不享有审查豁免：只有有效的当前 head 审查证据才能
通过。Verifier 保持只读，受保护 controller 沿用现有请求策略。

GHES、外部 fork PR、merge queues、任意非 default base、手工 feature-branch 链、non-default trunk
stack、drafts、其他 bot 创建的 PR 或 bot 所有的 head 仓库、Windows/macOS runners，以及对
closed/merged PR 发起的新 operation 都会 fail closed。

选择 self-hosted Linux runner 是基于 operator 信任的假设：operator 负责 runner
host 及其隔离。Action 不会证明 host integrity 或 isolation；独立 GitHub jobs 也不提供
host isolation。必须信任能够接收 controller token 的 host。Action 不要求额外的 runner-specific
trust flag、allowlist、host API、attestation 或 approval mechanism；这不改变独立的 workflow
或 environment approval 要求。

runtime 只调用 API，不 checkout 或执行 consumer/PR code，不上传 artifacts，不保留
raw API payload，也不引入 runtime GitHub App。diagnostics 只是 best effort，绝不
是 authority。

## v1 边界

现有 v1 consumers 在明确迁移前保持有效。v2 不 rewrite、republish 或 fallback 到
v1。消费者可以在一个 PR 中移除 v1 并安装 v2，再用单独的无害 PR 验证已安装的
`@v2` gate；该 canary PR 验证后直接关闭，不 merge。

## 反馈

公开 package 问题请提交到
[`JoeyTeng/codex-review-gate-action`](https://github.com/JoeyTeng/codex-review-gate-action/issues)。
