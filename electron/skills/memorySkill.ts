// 内置长期记忆技能定义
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
- 响应：\`{ "ok": true, "globalPitfalls": "...", "projectPitfalls": "...", "tasksIndex": "...", "globalDir": "...", "projectDir": "..." }\`
- 拿到输出后，严格遵守 \`PITFALLS\` 中的防错操作规则，避免在同类问题上反复试错。

## 2. 深度检索冷记忆 (Search)
当遇到复杂历史报错或需要参考之前某项任务的设计方案与修改文件时按需调用：
- **GET /memory/search?workDir=<工作目录绝对路径>&q=<关键词或文件名>**
- 响应：\`{ "results": [ { "source": "...", "file": "...", "matchText": "..." } ] }\`

## 3. 记录踩坑规则 (Add / Update Pitfall)
当在任务实施或会话复盘过程中，提炼防错踩坑规则时必须遵守以下准则：
- **核心提炼准则**：
  1. **以纠错与教训为核心**：重点总结任务中【用户明确提到的改动错误的点】、【用户反复强调/纠正的点】以及多次试错排错暴露的根因；
  2. **严禁强行总结**：若任务顺利完成、仅为常规修改、无实质踩坑或用户纠偏，【绝不要在没有可总结内容时强行总结】！保持防错规则库高信噪比；
  3. **区分作用域 (scope)**：项目特定业务/架构/配置归入 \`project\`；跨项目通用的编码范式/平台环境/IPC/Git规范归入 \`global\`。
- **POST /memory/pitfall**
- 请求体：
\`\`\`json
{
  "workDir": "<工作目录绝对路径>",
  "category": "环境与构建 | 架构与依赖 | 数据库与存储 | 跨平台与IPC | 业务逻辑规则",
  "rule": "[触发模块/场景] 一句话现象 -> **必须遵守的操作规则**（单条控制在 100 字以内；现象、根因与排查过程写入 tasks/ 归档，不要塞进 PITFALLS；超长不会失败，但页面会提示）",
  "scope": "project"
}
\`\`\`
- \`scope\` 可选 \`project\`（当前项目，默认）或 \`global\`（全局通用准则）。
- 响应 \`ok:false\` 时（缺 workDir、参数缺失或写盘失败）**不要重试、不要改写参数反复试**：继续完成用户的活，并把这条规则写进本次任务的结果文档，交给用户处理。
- 响应带 \`warning\` 时表示单条超过 100 字（规则已写入）：本次不要重写，后续新增规则必须压缩到 100 字以内，细节写入 tasks/ 归档。

## 3.1 提交候选（用户画像 / 规则）

用户画像这类「跨项目的稳定偏好」**不要直接写 USER.md**：先提交候选，用户在记忆页确认后才会生效。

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
`
}
