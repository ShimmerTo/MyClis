import type { SkillFile } from './templates'

export const DESKTOP_SKILL: SkillFile = {
  name: 'myclis-desktop',
  description: 'AI 电脑操控与桌面自动化：获取屏幕截图分析界面，全自动模拟鼠标点击、移动、文本输入、按键与窗口置顶。',
  body: `# AI 电脑控制 (Desktop Automation)

通过 MyClis 本地 HTTP Bridge 自动化操控 Windows 桌面与第三方应用，实现截屏、视觉分析与键鼠交互闭环。

从环境读取 \`MYCLIS_BRIDGE_URL\`，本会话 id 为当前工作任务 session。通过 HTTP 请求调用桌面控制端点。

## 1. 屏幕截图
- **GET /computer/screenshot?session=<本会话id>&workDir=<工作目录>**
- 截取当前屏幕高清画面并落盘至当前会话 results 目录，返回图片物理路径与宽高分辨率。
- 响应示例：\`{ "ok": true, "path": "<绝对路径>/screen_123.png", "width": 1920, "height": 1080, "scaleFactor": 1.25 }\`
- 拿到截图后，直接使用视觉大模型或文件读取工具分析图片中的目标按钮、输入框坐标 (x, y)。

## 2. 动作执行与屏幕浮动提示
- **POST /computer/action**
- 请求体：\`{ "action": "<动作名>", "description": "当前操作简述（将显示在用户屏幕底部浮窗中，如：点击登录按钮）", "params": { ... } }\`
- 支持动作清单：
  - **click**：鼠标点击。\n    参数：\`{ "x": 800, "y": 450, "button": "left" }\`（button 可选 left / right / middle）。
  - **double_click**：鼠标双击。\n    参数：\`{ "x": 800, "y": 450 }\`。
  - **right_click**：鼠标右键。\n    参数：\`{ "x": 800, "y": 450 }\`。
  - **move**：鼠标移动。\n    参数：\`{ "x": 800, "y": 450 }\`。
  - **drag**：鼠标拖拽。\n    参数：\`{ "startX": 100, "startY": 100, "x": 500, "y": 500 }\`。
  - **scroll**：滚轮滚动。\n    参数：\`{ "scrollDelta": -120 }\`（负数向下，正数向上）。
  - **type**：输入文本（支持长文本/中文，系统自动通过 Windows 剪贴板快速粘贴注入）。\n    参数：\`{ "text": "要输入的文本或代码" }\`。
  - **press**：按键与组合快捷键。\n    参数：\`{ "key": "Enter" }\` 或 \`{ "key": "c", "modifiers": ["Control"] }\`、\`{ "key": "v", "modifiers": ["Control"] }\`。
  - **focus**：查找并激活窗口至最前端。\n    参数：\`{ "windowTitle": "Google Chrome" }\`。

## 3. 意图进度上报 (AI 上报通道)
- **POST /computer/status**
- 请求体：\`{ "status": "当前正在执行的步骤或思考意图（如：正在分析页面按钮位置）" }\`
- 屏幕中间底部会立即实时展示该提示条；当任务全部结束时，可发送 \`{ "status": "done" }\` 自动关闭悬浮条。

## 4. 枚举窗口
- **GET /computer/windows**
- 获取当前系统所有可见应用窗口的标题与进程名，辅助在操作前定位目标窗口。

## 执行准则与安全机制
1. 操作前建议先调用 \`GET /computer/screenshot\` 获取最新屏幕画面，根据大模型视觉推理确认元素准确物理坐标。
2. 尽量在下发动作时附带明确的 \`description\`（或提前通过 \`/computer/status\` 上报），以便用户在屏幕底部悬浮条清晰看到 AI 的操作意图。
3. 全自动模式下操作连贯执行；用户若物理甩动鼠标至屏幕左上角 (0, 0)、按下 Ctrl+Alt+Q 或点击屏幕底部悬浮条上的【停止控制】按钮，底层将立即熔断中止。遇到急停报错时应立即停止盲试并向用户汇报。
`
}
