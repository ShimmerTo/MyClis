// 内置长期记忆技能定义
import { RULE_ADVICE_MAX, RULE_HARD_MAX } from '../../shared/memoryLimits'
import type { SkillFile } from './templates'

export const MEMORY_SKILL: SkillFile = {
  name: 'myclis-memory',
  description: '项目与全局跨会话长期记忆：检索历史防错规则(PITFALLS)、近期任务归档，严格遵守前人防错准则。',
  body: `# 项目与全局长期记忆协议 (Memory Protocol)

通过 MyClis 本地 HTTP Bridge 检索跨会话长期记忆（包含全局与当前项目的防错规则 PITFALLS、近期任务归档 INDEX）。

从环境读取 \`MYCLIS_BRIDGE_URL\`，本会话 id 为当前工作任务 session。通过 HTTP 请求调用记忆端点。

## 0. 发请求的写法（先读，写错会永久挂死）
- **先用发行版自己的 \`curl\`**：WSL2 默认开了 localhostForwarding，实测从发行版直接访问宿主 bridge 就是 200。它是 Linux 程序，不踩下面那条 stdin 的坑，优先用。
- 只有发行版 \`curl\` 打不通（返回空或非 200，多为关了 localhostForwarding 的 NAT 网络），才改用 \`curl.exe\`，且**必须**写成 \`curl.exe -sS --max-time 20 <url> < /dev/null\`：从发行版里起 Windows 程序时，继承来的 stdin 若是管道它会一直等输入不返回；\`< /dev/null\` 不能省，且 \`--max-time\` 管不到这一阶段。
- 任何请求都带 \`--max-time 20\`：bridge 一时不回又没超时，这条工具调用就永久挂死，外面看就是「CLI 死了、没反应」。
- 正文短的直接用 \`-d '{...}'\`；正文写进文件时用 \`--data-binary @相对路径\` 或 \`--data-binary @C:/...\`（\`curl.exe\` 是 Windows 程序，读不了 \`/mnt/c/...\`）。
- **禁止写 \`--data-binary @-\`**：它靠 shell 重定向喂正文，重定向漏掉（改写命令、丢进后台跑）curl 就一直等 stdin，永久挂死，加 \`--max-time\` 也救不回来。真要用，同一条命令里必须带 \`< 文件\` 或 \`< /dev/null\`。

## 1. 会话启动首轮动作：加载热记忆 (Context)
若本会话的启动注入里已经带有「长期记忆快照」（写着【全局防错规则】【项目防错规则】），说明规则已在上下文中，**跳过本节**，直接开工，不要为了看规则再请求一次。
若没有快照，或快照标注了「已截断」，才调用下面的端点获取完整规则与近期任务索引：
- **GET /memory/context?workDir=<工作目录绝对路径>**
- 响应：\`{ "ok": true, "userProfile": "...", "globalPitfalls": "...", "projectPitfalls": "...", "tasksIndex": "...", "entries": [ { "id": "p-xxx", "scope": "project", "kind": "pitfall", "category": "环境与构建", "content": "...", "usedCount": 3 } ], "globalDir": "...", "projectDir": "..." }\`
- \`globalPitfalls\` / \`projectPitfalls\` / \`userProfile\` 是由 SQLite 条目渲染的 Markdown；\`entries\` 是同一批条目的结构化形态，带 id 与使用次数，编辑与删除都要用这里的 id。
- 拿到输出后，严格遵守 \`PITFALLS\` 中的防错操作规则，避免在同类问题上反复试错。

## 2. 深度检索冷记忆 (Search)
当遇到复杂历史报错或需要参考之前某项任务的设计方案与修改文件时按需调用：
- **GET /memory/search?workDir=<工作目录绝对路径>&q=<关键词或文件名>**
- 响应：\`{ "results": [ { "source": "...", "file": "...", "matchText": "..." } ] }\`

## 3. 记忆条目：读取、新增、编辑、删除（SQLite 为唯一数据源）

条目统一存在 SQLite：\`scope\` + \`kind\` 决定归属，\`category\` 是分组，\`content\` 是单条正文。不要直接改 PITFALLS.md / USER.md（它们只是自动导出的人读镜像）。

- **GET /memory/entries?workDir=<工作目录绝对路径>&scope=project|global&kind=pitfall|user**
  - \`scope\` / \`kind\` 可省略；省略时返回「全局 + 当前项目」。
  - 响应 \`{ "ok": true, "entries": [ { "id", "scope", "kind", "category", "content", "usedCount", "lastUsedAt" } ] }\`。
- **POST /memory/entry**（新增或修改一条）
\`\`\`json
{
  "workDir": "<工作目录绝对路径>",
  "entry": {
    "id": "改已有条目时必填；新增省略",
    "scope": "project",
    "kind": "pitfall",
    "category": "环境与构建",
    "content": "触发场景 -> 必须遵守的做法"
  }
}
\`\`\`
  - 修改前必须先用 GET 拿到 id；不读现有条目就整组覆盖会冲掉别处刚写的规则。
  - 该接口能更新分组，也能把误放进项目层的通用规则挪到 \`global\`。
- **POST /memory/entry/delete**：正文 \`{ "workDir": "...", "id": "p-xxx" }\`；用户画像（\`kind: "user"\`）不能由 AI 删除，会直接拒绝。
- **POST /memory/pitfall**（旧版兼容的便捷写入，仅新增防错规则）：正文 \`{ "workDir": "...", "scope": "project|global", "category": "...", "rule": "规则正文" }\`。它不能改归属、不能删除；需要这些能力请用 \`/memory/entry\` 与 \`/memory/entry/delete\`。
- **新增/编辑不因长度或数量被拒**：\`/memory/entry\` 与 \`/memory/pitfall\` 只校验空正文、scope/kind 与项目归属，不限制单条正文长度，也不限制条目数量。内容超长或条目过多时，由人或 AI 在下面的整组精简流程中处理，不要因为担心超限而拒绝写入。
- **搬移条目层级（项目 ↔ 全局）**：仍走 \`POST /memory/entry\`，带原 \`id\`、\`content\`（必填，正文不能为空）并显式传 \`moveScope: true\`：
\`\`\`json
{ "workDir": "<工作目录绝对路径>", "entry": { "id": "p-xxx", "moveScope": true, "scope": "global", "kind": "pitfall", "category": "环境与构建", "content": "原正文" } }
\`\`\`
  - 不带 \`moveScope\` 时只改分组与正文，条目归属（scope/kind/项目）保持不变；不要用「删除 + 新增」代替搬移，那样会丢掉使用次数。
- **POST /memory/entries/replace**（批量精简回写）：正文 \`{ "workDir": "...", "scope": "project", "kind": "pitfall", "sessionId": "<当前会话ID>", "entries": [ { "id": "原 id 可省略", "category": "...", "content": "..." } ] }\`。
  - 整组替换：直接覆盖旧条目，未出现在 entries 里的旧条目会被删除。
  - 请求体上限 256KB，单条正文不超过 ${RULE_HARD_MAX} 字；这是整组精简回写的安全阀，超限时先精简正文，或改用 \`/memory/entry\` 逐条维护（逐条新增/编辑没有长度与数量上限），不要分批整组替换（后一批会把前一批没带上的条目删掉）。
  - 只改正文/分组时带原 id，使用次数才能保留。
  - 用户画像（\`kind: "user"\`）不支持整组替换，整组请求会被拒绝；画像请在记忆页逐条维护或走候选流程。
  - 安全阀：\`entries\` 为空、或全部缺正文时会拒绝；一次删除超过一半会拒绝。确需清空才传 \`confirmDeleteAll: true\`，确需大删才传 \`confirmLargeDelete: true\`，拒绝后不要绕过。
  - 若是用户在「记忆页 → CLI 精简」中启动的会话，正文里带上该会话的 \`sessionId\`（启动时已写在提示词里）：主进程据此放行删除过半，且授权只对本工作目录、本 scope+kind、12 小时内有效。
  - 响应会返回 \`deleted\`，请如实汇报。

### 3.1 条目的写法（去 AI 腔，宁可少写）
- 一条只讲一件事，格式：**触发场景 -> 必须遵守的做法**；整条建议不超过 ${RULE_ADVICE_MAX} 字（只是建议，不会拦截写入）。
- 不要写 \`[标签]\` / \`【标签】\` 前缀（分组已由 category 表达），不要用「注意」「建议」「务必」「综上所述」开头或收尾。
- 只写用户明确纠错、反复强调、排错返工暴露的教训；常规顺利的任务不写，严禁为凑数编造。
- 现象、根因、排查过程写进 tasks/ 任务归档，不塞进条目。
- \`scope\`：项目特有业务/模块/配置写 \`project\`；跨项目通用的环境、路径、并发、IPC 规范写 \`global\`。

## 3.2 提交候选（用户画像 / 规则）

用户画像这类「跨项目的稳定偏好」**不要直接写画像条目**：先提交候选，用户在记忆页确认后才会生效。

- **POST /memory/candidate**
- 请求体：
\`\`\`json
{
  "workDir": "<工作目录绝对路径>",
  "kind": "user-profile",
  "scope": "global",
  "category": "沟通与语言 | 技术栈与环境 | 代码与协作偏好 | 明确禁止/反感",
  "content": "用户要求回复与思考都必须使用中文",
  "evidence": "用户多次纠正英文回复",
  "sourceSessionId": "<会话ID>"
}
\`\`\`
- \`kind\` 取 \`user-profile\` / \`pitfall\` / \`skill\`；提交 \`skill\` 时必须给 \`name\`（小写字母、数字、连字符，≤48 字符），采纳后会生成一条默认关闭的自定义命令。
- 同一内容重复提交会直接返回已有候选，不会堆重复项。
- Bridge 会直接拒绝 \`POST /memory/entry\` 写入 \`kind: "user"\` 的条目；用户画像只能走本节的候选流程，等用户在记忆页确认。

## 4. 任务总结归档与标记会话已总结 (Task & Session Status)
当你作为总结器执行完毕会话总结，或干活结束时沉淀了重要任务成果：
- **登记任务归档**：
  - **POST /memory/task**
  - 请求体：
\`\`\`json
{
  "workDir": "<工作目录绝对路径>",
  "sessionId": "<当前会话ID>",
  "task": {
    "slug": "fix-ipc-deadlock",
    "tags": ["IPC", "WSL"],
    "oneLineSummary": "修复跨环境调用时文件锁未释放导致的死锁问题",
    "background": "高频并发写入导致进程挂死",
    "changes": ["重构锁释放逻辑，增加超时熔断"],
    "decisionsAndTodos": "选择内存读写分离，暂不引入复杂外部缓存"
  }
}
\`\`\`
- **标记某个会话为已总结或已跳过**：
  - **POST /memory/session-status**
  - 请求体：
\`\`\`json
{
  "workDir": "<工作目录绝对路径>",
  "sessionId": "<要更新状态的会话ID>",
  "status": "summarized",
  "summaryFile": "tasks/2026-10-16_fix-ipc.md"
}
\`\`\`
  - \`status\` 可选 \`summarized\`（已总结）或 \`skipped\`（纯问答闲聊无实质代码产出，直接跳过）。
- **CLI 精简任务归档**（只改 \`tasks/\` 下的归档文件，不动条目）：
  - **GET /memory/tasks?workDir=<工作目录绝对路径>** → \`{ "ok": true, "tasks": [ { "file", "date", "summary", "tags", "size" } ] }\`
  - **POST /memory/tasks/replace**：正文 \`{ "workDir": "...", "sessionId": "<当前会话ID>", "mode": "replace\|merge", "files": [ { "name": "原文件名.md", "content": "# 完整正文" } ] }\`。
  - \`name\` 只能是 \`tasks/\` 下的纯文件名（不能带路径、不能是 INDEX.md）；\`content\` 不能为空。
  - \`mode\` 缺省为 \`replace\`：未出现在 \`files\` 里的旧归档会被删除。\`mode: "merge"\`：只覆盖/新增 \`files\` 里提交的文件名，未提交的旧归档保持原样；归档太多时用它分批提交，避免请求体超过 16MB。
  - 主进程会直接按 \`files\` 覆盖或删除归档并重建 \`tasks/INDEX.md\`；\`replace\` 模式下未提交的旧归档会被删除。
  - 安全阀：\`replace\` 模式下 \`files\` 为空、或全部缺正文会拒绝；一次删除超过一半会拒绝。确需清空才传 \`confirmDeleteAll: true\`，确需大删才传 \`confirmLargeDelete: true\`。
  - 用户在「记忆页 → CLI 精简」里启动的会话带 \`sessionId\` 时，主进程放行删除过半，授权同样限定本目录、12 小时。
  - 响应返回 \`written\` 与 \`deleted\`，请如实汇报。

## 5. 使用次数上报：列出本轮用到的条目 (Usage)

任务交付前，如果本轮确实参考或遵守了长期记忆里的条目，调用下面的端点记录使用情况；这也决定 CLI 精简时的保留顺序。

- **POST /memory/feedback**
\`\`\`json
{
  "workDir": "<工作目录绝对路径>",
  "sessionId": "<当前会话ID>",
  "source": "self",
  "used": [
    {
      "entryId": "p-xxx",
      "scope": "project",
      "kind": "pitfall",
      "category": "环境与构建",
      "content": "条目正文原文",
      "note": "本轮怎么用到的（≤50 字）"
    }
  ]
}
\`\`\`
- \`source\`：普通任务结束时的自主评价填 \`"self"\`；执行会话总结/复盘时填 \`"summary"\`。两种来源分别记使用次数，互不覆盖；缺省按 \`self\` 处理。
- \`overwrite\`：缺省为 \`false\`。此时若 \`used\` 为空或全部未匹配，旧使用记录原样保留（响应会返回 \`usageRetained: true\`），不会把之前的次数清零；只有确认要用本次结果替换本会话旧记录时才传 \`true\`。
- \`used\` 必须是数组；一条都没用到就传 \`[]\`，不要为了凑数编造条目。
- \`sessionId\` 统一填启动时注入的工作区会话 id（resume 旧对话后仍不变）；服务端会按历史记录归并同一会话的其它 id，不要自己拼。
- \`entryId\` 必填，必须原样取自 GET /memory/context 或 GET /memory/entries 返回的 id；不要自己编，也不要只传 content 指望回查。
- 响应的 \`matchedCount\` / \`unmatchedCount\` 表示命中与未匹配的条数；出现未匹配说明 entryId 写错了，请重新 GET 核对后再提交，不要假装成功。
- 同一会话、同一条目、同来源只计一次；重复提交不会重复累计，也不会保存评价记录，只累计使用次数。
- 与 \`/memory/session-status\` 的顺序：先提交 feedback，再标记会话已总结。
`
}
