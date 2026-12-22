/**
 * Every product feature whose use is counted, and nothing else.
 *
 * "Never used" can only be answered by comparing the records with a complete
 * list, so this file is that list: a feature missing here cannot be recorded,
 * and one that is here is reported even when its count is zero.
 *
 * Ids are written into months of history. Never rename or reuse one; a feature
 * that goes away stays, marked `disabled`.
 */

/**
 * Who can trigger a feature.
 *
 * - `user`: only a person, through the interface.
 * - `both`: a person, or the AI / a background job. The two are counted apart.
 * - `auto`: only the AI or a background job; there is no control for it.
 */
export type FeatureActor = "user" | "both" | "auto";

interface FeatureDefinition {
  name: string;
  actor: FeatureActor;
  /** The action that counts as one use. */
  counts: string;
  /** Present in the code but switched off, so zero uses says nothing about it. */
  disabled?: true;
}

const user = (name: string, counts: string): FeatureDefinition => ({ name, actor: "user", counts });
const both = (name: string, counts: string): FeatureDefinition => ({ name, actor: "both", counts });
const auto = (name: string, counts: string): FeatureDefinition => ({ name, actor: "auto", counts });
const off = (name: string, counts: string): FeatureDefinition => ({ name, actor: "user", counts, disabled: true });

export const FEATURE_GROUPS = {
  "对话": {
    "chat.new": both("新建对话", "发出首条消息，建成对话"),
    "chat.send": both("发送消息", "发出一条"),
    "chat.queue": user("排队与插话", "把排队消息插入或撤回"),
    "chat.stop": both("停止回复", "停止一次"),
    "chat.rewind": user("从旧消息重来", "确认重新发送"),
    "chat.rewind-code": user("同时回退代码", "重来时选回退代码"),
    "chat.image": user("附带图片", "发出一条带图消息"),
    "chat.path": user("拖入文件", "拖进输入框一次"),
    "chat.model": user("换模型或思考强度", "改动一次"),
    "chat.fast": user("快速模式", "开关一次"),
    "chat.unrestricted": user("Unrestricted 模式", "用它建成一个对话"),
    "chat.prompt-nav": user("提示词导航", "点击跳转"),
    "chat.copy": user("复制回复或代码", "点复制"),
    "chat.open-link": user("打开对话里的网址", "点击链接"),
    "chat.metrics": user("性能与上下文详情", "点开浮层"),
    "chat.widget": both("交互视图卡片", "人操作卡片，或 AI 生成一张"),
    "chat.diagram": auto("流程图", "AI 生成一张"),
    "chat.compact": both("压缩上下文", "执行 /compact，或自动压缩一次"),
    "goal.run": user("目标模式", "用 /goal 启动"),
  },
  "工作区与会话": {
    "workspace.open": user("打开项目", "选定文件夹"),
    "workspace.remove": user("卸载工作区", "执行卸载"),
    "workspace.delete-data": user("删除工作区记录", "确认删除"),
    "workspace.reorder": user("调整侧栏顺序", "拖动完成"),
    "session.open": user("打开旧会话", "点击会话或会话链接"),
    "session.rename": user("重命名对话", "改名成功"),
    "session.pin": user("置顶对话", "置顶或取消"),
    "session.fork": user("复制对话", "复制成功"),
    "session.move": user("移到其他工作区", "移动成功"),
    "session.copy-ref": user("复制会话路径或 ID", "点复制"),
    "session.archive": both("归档对话", "归档一次"),
    "session.archived-list": user("查看归档列表", "打开列表"),
    "session.restore": both("恢复归档", "恢复一次"),
    "session.delete": user("删除对话", "确认删除"),
    "session.search": auto("搜索历史会话", "总管搜索一次"),
  },
  "总管与 AI 协作": {
    "chief.open": user("打开总管", "点击进入"),
    "chief.send": user("给总管发消息", "发出一条"),
    "chief.ledger": auto("总管账本", "读写一次"),
    "chief.watch": auto("总管盯会话", "开始监控"),
    "plan.create": auto("生成计划", "提交一份"),
    "plan.review": user("审批计划", "批准或拒绝"),
    "subagent.run": both("派发子 Agent", "启动一次"),
    "subagent.view": user("查看子 Agent 详情", "打开详情"),
    "subagent.control": both("停止或继续子 Agent", "操作一次"),
    "monitor.start": auto("建立后台监控", "建立一个"),
    "monitor.stop": both("停止后台监控", "停止一个"),
    "computer.act": auto("操作电脑", "执行一次操作"),
    "image.generate": auto("生成图片", "生成一次"),
    "classify.run": auto("结构化分类", "调用一次"),
    "ai.configure": auto("AI 代改软件设置", "修改一次，查询不算"),
  },
  "内置浏览器": {
    "browser.open": both("打开网页", "新开标签或提交网址"),
    "browser.interact": auto("操作网页", "AI 点击、输入或运行脚本"),
    "browser.screenshot": auto("网页截图", "截一张"),
    "browser.pick": user("选取网页元素", "成功选中"),
    "browser.find": user("页内查找", "打开查找栏并搜索"),
    "browser.zoom": user("网页缩放", "调整一次"),
    "browser.drop-file": user("拖文件进网页", "拖入一次"),
    "browser.inspect": user("检查元素", "右键选择该项"),
    "browser.import-login": user("导入登录状态", "导入成功"),
    "browser.clear-data": user("清空浏览器数据", "确认清空"),
  },
  "文件、终端、Git": {
    "files.open": user("文件面板", "主动打开"),
    "files.preview": user("预览文件", "点开一个文件"),
    "files.edit": user("编辑文件", "保存成功"),
    "files.trash": user("移到废纸篓", "移动成功"),
    "files.locate": user("定位文件或复制路径", "操作一次"),
    "terminal.open": user("终端", "新开一个"),
    "git.open": user("Git 面板", "主动打开"),
    "git.diff": user("查看改动", "点开一个文件"),
    "git.stage": user("暂存或取消暂存", "操作一次"),
    "git.discard": user("丢弃改动", "确认丢弃"),
    "git.commit": user("Git 提交", "提交成功"),
    "git.sync": user("拉取或推送", "执行成功"),
    "git.branch": user("切换或新建分支", "操作成功"),
    "git.history": user("提交历史", "主动展开历史或某次提交"),
  },
  "运行时面板": {
    "runtime.open": user("运行时面板", "主动打开"),
    "runtime.system-prompt": user("系统提示词", "查看、修改或还原"),
    "runtime.naming-model": user("会话命名模型", "保存"),
    "runtime.summary-model": user("上下文总结模型", "保存"),
    "runtime.tool-purpose": user("工具调用填写目的", "开关一次"),
    "runtime.session-skill": both("本会话技能开关", "开关一次"),
    "runtime.session-mcp": both("本会话 MCP 开关", "开关一次"),
    "runtime.cache": user("缓存保温与提示", "改动设置"),
    "runtime.logs": user("打开运行日志", "点击打开"),
  },
  "Claude Code 与 SSH": {
    "claude.new": user("本机 Claude Code", "新建会话"),
    "claude.ssh": user("SSH Claude Code", "远程会话启动成功"),
    "claude.continue": user("继续 Claude Code 会话", "打开或继续"),
    "claude.close": user("结束 Claude Code 进程", "主动结束"),
    "claude.attach": user("给 Claude Code 添加附件", "粘贴或拖入"),
    "sshfiles.open": user("SSH 远程文件", "打开面板"),
    "sshfiles.upload": user("SSH 上传", "发起一次"),
    "sshfiles.download": user("SSH 下载", "发起一次"),
  },
  "记忆、技能、MCP、用量": {
    "memory.open": user("记忆页", "打开"),
    "memory.edit": user("编辑记忆或规则", "保存"),
    "memory.run": both("整理记忆", "点按钮或用 /memory，或自动整理一次"),
    "skills.open": user("侧栏技能页", "打开"),
    "skills.use": both("使用技能", "发送带技能的消息，或 AI 读取技能"),
    "skills.manage": both("管理技能", "导入、开关或删除"),
    "mcp.call": auto("调用 MCP", "调用一次工具"),
    "mcp.mention": user("指定 MCP", "发送带 /mcp 名称 的消息"),
    "mcp.manage": both("管理 MCP", "保存、开关或删除"),
    "mcp.import": both("导入 MCP", "导入成功"),
    "mcp.auth": both("MCP 登录", "发起登录或登出"),
    "mcp.json": both("编辑 MCP JSON", "保存"),
    "mcp.health": user("MCP 健康命令", "手打 /mcp-health"),
    "usage.open": user("用量统计页", "打开"),
    "usage.filter": user("用量筛选", "改范围或筛选"),
    "usage.sources": user("用量数据来源", "增删目录"),
  },
  "设置与其他": {
    "settings.models": user("设置：模型", "主动打开"),
    "settings.subagents": user("设置：子 Agent", "打开"),
    "settings.mcp": user("设置：MCP", "打开"),
    "settings.skills": user("设置：技能", "打开"),
    "settings.computer": user("设置：电脑操作", "打开"),
    "settings.remote": user("设置：远程控制", "打开"),
    "settings.appearance": user("设置：外观", "打开"),
    "settings.storage": user("设置：存储空间", "打开"),
    "settings.shortcuts": off("设置：快捷键", "打开"),
    "provider.manage": both("管理模型服务商", "保存或删除"),
    "provider.subscription": both("订阅账号", "添加、登录或退出"),
    "provider.test": both("测试模型连接", "测试一次"),
    "provider.quota": user("查看订阅额度", "手动刷新"),
    "subagent.custom": user("配置子 Agent", "保存模型，或增删改"),
    "appearance.theme": user("明暗与色调", "切换"),
    "appearance.terminal": user("终端配色", "切换"),
    "appearance.font": user("字体", "切换"),
    "appearance.effects": user("界面层次与透明", "切换"),
    "storage.clear-cache": user("清理浏览器缓存", "执行"),
    "storage.shrink-images": user("压缩旧图片", "确认执行"),
    "computer.toggle": user("电脑操作开关", "开关一次"),
    "remote.toggle": user("远程控制开关", "开关一次"),
    "remote.access-setup": user("远程连接设置", "改连接方式、账号、配对或设备"),
    "remote.use": user("使用网页版", "每天首次在网页版操作"),
    "onboarding.replay": user("重看引导", "点击重看"),
    "update.open": user("更新提示", "点提示里的下载"),
    "bubble.ask": off("快速提问气泡", "提问一次"),
  },
} as const satisfies Record<string, Record<string, FeatureDefinition>>;

type Groups = typeof FEATURE_GROUPS;
export type FeatureId = { [Group in keyof Groups]: keyof Groups[Group] & string }[keyof Groups];

export interface Feature extends FeatureDefinition {
  id: FeatureId;
  group: string;
}

export const FEATURES: readonly Feature[] = Object.entries(FEATURE_GROUPS).flatMap(([group, features]) =>
  Object.entries(features).map(([id, definition]) => ({ ...(definition as FeatureDefinition), id: id as FeatureId, group })));

const FEATURE_IDS: ReadonlySet<string> = new Set(FEATURES.map((feature) => feature.id));

export function isFeatureId(value: unknown): value is FeatureId {
  return typeof value === "string" && FEATURE_IDS.has(value);
}
