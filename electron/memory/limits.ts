// 长期记忆的预算阈值：长度口径统一来自 shared/memoryLimits，这里只放本模块专属的预算与上限。
//
// 设计取舍：治理规则库是人的事，不能让正在干活的 AI 因为预算而重试、合并、删规则。
// 所以长度阈值只影响页面标色与快照截断；唯一的硬上限（RULE_HARD_MAX）只用于整组精简回写的异常超长保护，
// 新增/编辑单条不因长度或数量被拒绝，超限由人或 AI 在精简流程中处理。
import { RULE_ADVICE_MAX, RULE_HARD_MAX, RULE_SOFT_MAX, USER_SOFT_MAX } from '../../shared/memoryLimits'

export { RULE_ADVICE_MAX, RULE_HARD_MAX, RULE_SOFT_MAX, USER_SOFT_MAX }


/** 全局规则文件超过该字数时页面提示整理（当前真实体量约 2717 字符） */
export const WARN_GLOBAL_CHARS = 4000

/** 项目规则文件超过该字数时页面提示整理（当前真实体量约 5896 字符） */
export const WARN_PROJECT_CHARS = 8000

/** 候选池上限（含已处理的），满了先淘汰最老的已处理条目 */
export const CANDIDATES_MAX = 200

/** 同一内容被忽略后，多少天内不再生成候选 */
export const CANDIDATE_REJECT_COOLDOWN_DAYS = 7

/**
 * 启动快照允许注入的最大字符数。
 * 取 10000 而不是更低：当前全局 + 项目实际约 8600 字符，压到 4000 会在第一天就静默丢掉一半存量规则。
 */
export const SNAPSHOT_MAX_CHARS = 10000
