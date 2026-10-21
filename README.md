# MyClis

<p align="center">
  <img src="assets/imgs/cover.png" width="100%" alt="MyClis - Multi-agent CLI Desktop Workbench" />
</p>

<p align="center">
  <a href="https://github.com/ShimmerTo/MyClis/releases"><img alt="Release" src="https://img.shields.io/github/v/release/ShimmerTo/MyClis?color=4f46e5&label=release"/></a>
  <a href="#下载与安装"><img alt="Platform" src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-0078d4?logo=windows&logoColor=white"/></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue"/></a>
  <a href="https://www.electronjs.org/"><img alt="Electron" src="https://img.shields.io/badge/Electron-31-47848f?logo=electron&logoColor=white"/></a>
  <br/>
  <a href="https://github.com/ShimmerTo/MyClis"><img alt="CLI" src="https://img.shields.io/badge/CLI-codex%20%7C%20qoder%20%7C%20codebuddy%20%7C%20pi%20%7C%20agy-2f81f3"/></a>
</p>

**MyClis** 是专为 Windows 设计的多 AI CLI 协同工作台。它将本地安装的各种命令行 AI 工具（Codex、Qoder、CodeBuddy、Pi、Agy）聚合在同一工作空间内，由主 CLI 负责需求拆解与任务调度，按需并行唤起子终端执行实现与审查，并通过轻量级本地 Bridge 串联形成自动化开发回环。

> **核心突破**：彻底摆脱单次 Prompt 代码生成的“概率盲信”与人工盯梢搬运。通过 **Loop 式闭环编排** 与 **异构 CLI 对抗审查**，让代码在自动化“编写 ⇄ 质检”回环中自主纠偏迭代，**大幅提升最终交付质量**。

无需在多个终端窗口之间反复切屏与复制粘贴，任务进度、代码改动 Diff、产出报告与交互式审批尽收一屏。

## 目录

- [核心特性](#核心特性)
  - [1. Loop 式 CLI 编排：闭环自愈带来结果质量的飞跃](#1-loop-式-cli-编排闭环自愈带来结果质量的飞跃)
  - [2. 多 CLI 自主并行分工](#2-多-cli-自主并行分工)
  - [3. 原生透明交付与零侵入集成](#3-原生透明交付与零侵入集成)
  - [4. 受控的工程辅助能力](#4-受控的工程辅助能力)
- [质量对比：传统单向生成 vs Loop 闭环编排](#质量对比传统单向生成-vs-loop-闭环编排)
- [协同工作流示例](#协同工作流示例)
- [关键界面一览](#关键界面一览)
- [自定义命令：打造专属协同流水线](#自定义命令打造专属协同流水线)
- [下载与安装](#下载与安装)
- [快速开始](#快速开始)
- [许可与反馈](#许可与反馈)

---

## 核心特性

### 1. Loop 式 CLI 编排：闭环自愈带来结果质量的飞跃

AI 编写复杂业务代码时，单次生成的代码往往存在边界遗漏、类型错误或隐蔽逻辑缺陷。常规的多 Agent 流水线往往只是“线性单向执行”，发现问题仅停留在输出报告，仍需人工介入复制修改。

MyClis 通过带状态的**判断节点 (Judge Node)** 实现了真正的 **Review Loop（审查自愈回环）**：

- **自动化闭环纠偏**：审校 CLI 独立阅读代码变更与产出文档，若判定不通过输出 `JUDGE_RESULT: FAIL` 并附带具体缺陷反馈，引擎自动将上下文与修改建议打回前置编码节点重新执行，直到达成 `JUDGE_RESULT: PASS`；
- **异构对抗消灭盲区**：支持角色解耦与异构互检（如用 `CodeBuddy` 写业务实现，用 `Codex` 充当裁判验收；或同款 CLI 挂不同基座模型）。不同架构视角相互挑刺，彻底避免单模型“自编自检”带来的认知盲目；
- **增量定向收敛**：回环迭代时保留完整的任务背景与上轮驳回理由，子终端针对性定位修改，而非盲目全量推翻；
- **严格安全熔断**：每个回环支持配置最大迭代轮次（默认 5 次），达到上限自动暂停并发出提醒，既保证代码充分打磨自愈，又防止死循环消耗。

<p align="center">
  <img width="85%" src="assets/imgs/flow-run.png" alt="编排运行态 - Review Loop">
</p>

### 2. 多 CLI 自主并行分工
- **主从自主调度**：在主终端输入业务需求，主 CLI 自动拆解出多份独立开发任务文档，通过本地 Bridge 自动唤起子终端并行开工。
- **单 CLI 多 Profile 实例**：同一款 CLI 支持创建多条独立档案（不同模型、参数或权限），例如由 `CodeBuddy (DeepSeek)` 负责业务实现，`CodeBuddy (Qwen)` 负责编写测试用例，上下文独立隔离，互不干扰。
- **全局集中监控**：所有子终端的 Streaming 输出、Token 消耗、执行耗时与敏感工具调用审批，统一汇聚在右侧面板。

<p align="center">
  <img width="85%" src="assets/imgs/workbench.png" alt="多 CLI 并行的工作台">
</p>

### 3. 原生透明交付与零侵入集成
- **零代理负担**：直接复用本机原生安装的命令行工具，不接管账号、不代管 API Key，完全保留原工具的原生能力与环境配置。
- **全透明交付**：生成的 Markdown 文档与图片直接落盘至工作区并在界面中原生渲染；改动文件支持 Unified / Split 实时 Diff 对比。
- **跨会话持久沉淀**：会话结束后可触发 AI 自动复盘，提炼踩坑规则 (PITFALLS) 与工程规范，持久化为明文 Markdown，后续会话开箱即用。

<p align="center">
  <img width="85%" src="assets/imgs/changes.png" alt="文件变动与 Diff">
</p>

### 4. 受控的工程辅助能力
- **受控 SSH & Database**：服务器与数据库连接按工程逐项显式授权。内置常用只读命令白名单，高危写操作必须由用户逐条弹窗审批，严防误操作。
- **AI 桌面操控**：通过本地 Bridge 提供屏幕感知、鼠标与键盘模拟能力，配备急停熔断机制（鼠标滑至屏幕左上角立即中止）。
- **团队档案与便签任务**：支持为不同 CLI 分配角色特长名册供主 CLI 智能派发；随手记下的需求可随时一键转化为执行任务。

---

## 质量对比：传统单向生成 vs Loop 闭环编排

| 评价维度 | 传统单向生成 / 线性 Agent 流水线 | MyClis Loop 闭环编排流水线 |
| :--- | :--- | :--- |
| **执行模式** | 单次 Prompt 线性生成，生成即终点 | **自愈回环 (Loop)**：审查不通过自动驳回重写，严守准出标准 |
| **审校机制** | 缺乏专职质检，或同一模型“自己写自己查” | **异构模型交叉校验**：编码者与审校者模型隔离，对抗式找茬 |
| **缺陷修复** | 人工复制报错堆栈、人肉切窗口回填提示词 | **全自动定向迭代**：缺陷反馈与上下文自动传递回前置节点 |
| **结果质量** | 易残留边界盲区、类型隐患、浮点或语法小 Bug | **质量质的飞跃**：代码编译通过率、单测覆盖与规范对齐率显著提升 |
| **过程可控性** | 缺乏干预手段，要么顺利跑完要么全盘推翻 | **可控断点调试**：支持单步重试、跳过节点、修改参数与最大轮次熔断 |

---

## 协同工作流示例

在主终端敲入一条自然语言指令，调度引擎即可自动闭环：

```bash
/myclis-code 把 src/order.js 里 quote() 算出的金额精度精确到分，并补充边界回归测试。
```

```mermaid
graph TD
    A["用户输入自然语言需求"] --> B["主 CLI: 分析并拆解任务"]
    B --> C1["子终端 #1 (CodeBuddy): 业务逻辑调整"]
    B --> C2["子终端 #2 (Qoder): 编写边界回归测试"]
    C1 --> D{"审查判断节点 (Codex)"}
    C2 --> D
    D -->|FAIL 发现浮点截断缺陷与测试未覆盖 · 自动携带反馈回退迭代 Review Loop| C1
    D -->|PASS 用例全部通过、静态检查无告警| E["生成结果文档、文件改动 Diff 交付"]
```

1. **任务拆解**：主 CLI 分析需求，生成开发规范文档存入当前工程的 `.clichilds/` 目录；
2. **并行实施**：调度引擎并行启动子终端（如 CodeBuddy 与 Qoder），分别读取对应任务独立编码；
3. **把关自愈 (Loop)**：审校 CLI 严格检查代码与用例。若未通过，引擎自动将错误定位与改进要求回传至编码节点重新修改，无需人工搬运；
4. **透明交付**：达成准出标准后，全流程产出的 Markdown 报告、变更 Diff 集中呈现，敏感操作弹窗由用户一键审批。

---

## 关键界面一览

| 编排画布（可视化节点与回环编排） | CLI 团队管理（角色名册与专长分工） |
|:---:|:---:|
| ![编排画布](assets/imgs/flow.png) | ![CLI 团队](assets/imgs/team.png) |

| 长期记忆库（工程踩坑与全局规范沉淀） | 命令管理（自定义协同指令与提示词） |
|:---:|:---:|
| ![长期记忆](assets/imgs/memory.png) | ![命令管理](assets/imgs/commands.png) |

| 受控 Database（项目授权与结构化查询） | 受控 SSH 主机（白名单命令与逐条审核） |
|:---:|:---:|
| ![Database](assets/imgs/database.png) | ![SSH](assets/imgs/ssh.png) |

| AI 桌面操控（屏幕感知与键鼠模拟） | 便签任务管理（按工程目录聚合待办） |
|:---:|:---:|
| ![AI 电脑控制](assets/imgs/computer.png) | ![便签](assets/imgs/notes.png) |

---

## 自定义命令：打造专属协同流水线

自定义命令不仅仅是输入框的快捷短语，更是**定义多 CLI 任务拆分规则、协同调度逻辑与质量准出标准的“可执行工作流模板”**。

<p align="center">
  <img width="85%" src="assets/imgs/commands.png" alt="自定义命令管理">
</p>

### 为什么自定义命令是杀手锏？
- **调度逻辑自主掌控**：提示词完全由你定义。你可以在命令中明确主 CLI 如何拆分需求、优先派发给哪个模型或档案（Profile）、以及子任务必须交付的产出规范；
- **热重载即时生效**：在「命令管理」中新增或修改命令后，无需重启应用或重新拉取会话，下一轮在终端敲击 `/` 即刻生效；
- **原生内置 Trigger 协议**：命令保存时底层自动注入轻量 Bridge 契约，命令触发后主 CLI 能够自发调用接口唤起多个子终端协作，无需用户手写繁琐的调度脚本。

### 典型实战场景与扩展推荐

| 场景类型 | 推荐命令 | 典型多 CLI 协同流 |
| :--- | :--- | :--- |
| **模块重构** | `/refactor` | 主 CLI 剖析调用拓扑，子终端 #1 负责核心算法重构，子终端 #2 负责适配旧接口兼容层 |
| **安全审计** | `/security-audit` | 触发静态扫描与渗透检查，针对 SQL 注入、未鉴权路由与高危函数生成审查清单 |
| **测试加固** | `/auto-test` | 遍历本次变更的文件，并行编写高覆盖率的单元测试、Mock 与异常边界用例 |
| **规范迁移** | `/i18n-sync` | 提取代码中硬编码文本，分模块派发给子终端同步多语言字典并核验文案键 |
| **发版验收** | `/pre-release` | 调度本地构建、代码格式化、类型检查与迁移脚本验证，形成发版前就绪报告 |

### 内置开箱即用三件套

| 命令 | 默认作用 | 适用阶段 |
| :--- | :--- | :--- |
| `/myclis-design` | 方案设计与多方校验 | 需求边界澄清、方案起草与同行 CLI 评审 |
| `/myclis-code` | 任务模块拆分与并行编码 | 自动生成分模块任务文档，调度多子 CLI 并行实现 |
| `/myclis-review` | 代码质量与安全检查 | 针对工程变更进行静态扫描并生成检查报告 |

> [!TIP]
> 此外，`/myclis-ssh`、`/myclis-db`、`/myclis-desktop` 与 `/myclis-memory` 随对应功能模块启用，自动生成至各 CLI 的 skills 目录，实现免配置常驻扩展。

---

## 下载与安装

前往 [Releases](https://github.com/ShimmerTo/MyClis/releases) 下载最新安装包（如 `myclis-setup-0.1.238.exe`）。

- **安装说明**：基于 NSIS 打包，支持自选安装目录、创建桌面快捷方式，支持完整卸载。
- **自动更新**：后台定期检查 GitHub Release。检测到更新时左侧「设置」展示红点提示；在「版本与更新」中可查看 Changelog、手动下载，或开启静默自动更新。

> [!IMPORTANT]
> **运行前提**：本机需已安装至少一个受支持的命令行 AI 工具，且在系统终端中已完成登录认证。MyClis 不内置也不代理第三方 CLI 的账号额度。

---

## 快速开始

1. **初始化引导**：首次打开进入引导向导，设定工作工程目录、主 CLI 与主题皮肤（支持 Paper / Light / Dark 三套配色）；
2. **启动配置**：在启动页确认工程目录，按需勾选方案校验、代码编写或检查子 CLI，或直接切入「编排」与「团队」模式；
3. **下发任务**：进入工作台，在主终端敲 `/` 选取命令（如 `/myclis-code`），输入自然语言需求；
4. **透明验收**：子终端并行跑完后，点击底部状态栏查看产出的 Markdown 文档与实时代码 Diff，敏感指令弹窗直接授权。

---

## 许可与反馈

本项目采用 [Apache-2.0](LICENSE) 开源许可证分发，允许商业使用、修改与二次分发。
二次分发请保留 `LICENSE` 全文，并在修改过的文件中注明改动。

如遇问题或有功能建议，欢迎提交 [GitHub Issues](https://github.com/ShimmerTo/MyClis/issues)。
