// A policy describes the *only* permitted continuation of this operation.
// It never grants permission, reserves budget, or starts a new execution.
type Phase = "input_validation" | "authorization" | "capacity" | "submission" | "status" |
  "execution" | "collection" | "validation" | "review" | "cancellation" | "reconciliation" | "cleanup" | "internal";
type Effect = "none" | "possible" | "accepted" | "completed" | "unknown";
type Retry = "none" | "wait" | "bounded" | "poll" | "collect" | "reconcile" | "repair" | "correct";
function rule(phase: Phase, message: string, guidance: string, sideEffectState: Effect = "none", retryClass: Retry = "none") {
  const retryable = ["wait", "bounded", "poll", "collect"].includes(retryClass);
  return { phase, message, guidance, sideEffectState, retryClass, retryable };
}
const input = (message: string, guidance: string) => rule("input_validation", message, guidance);
const auth = (message: string, guidance: string) => rule("authorization", message, guidance);
const plan = (message: string, guidance: string) => auth("计划提议未通过，" + message, guidance);
const delivery = (message: string, guidance: string) => rule("validation", message, guidance, "completed", "repair");
const inspect = "请查看本轮执行记录，核实已有结果后再操作。";
const rules = {
  internal_error: rule("internal", "执行时发生内部错误，具体原因未记录。", inspect, "unknown"),
  execution_failed: rule("execution", "执行失败。", inspect, "unknown"),
  invalid_request: input("请求无效。", "请检查输入内容。"),
  not_found: input("未找到对话或文件。", "请刷新列表并检查访问权限。"),
  attachment_missing: input("对话或附件可能已过期。", "请检查草稿并重新选择文件。"),
  username_taken: input("用户名已被使用。", "请更换用户名。"),
  invalid_credentials: auth("用户名或密码错误。", "请核对登录信息。"),
  unauthorized: auth("登录已失效。", "请重新登录。"),
  forbidden: auth("当前无法执行任务。", "请检查操作权限。"),
  idempotency_conflict: input("本次请求与已有记录不一致。", "请刷新并核对原请求。"),
  stale_generation: input("任务状态已变化。", "请刷新并查看最新状态。"),
  rate_limited: rule("capacity", "请求频繁。", "请稍后再试。", "none", "wait"),
  thread_full: rule("capacity", "队列已满。", "请等待已有任务结束。", "none", "wait"),
  trial_budget_exhausted: rule("capacity", "今日共享试用次数已用完或费用预算不足。", "请等待额度每天 UTC 00:00（北京时间 08:00）重置。"),
  trial_segment_exhausted: rule("capacity", "当前执行段的试用调用次数已用完。", "请检查任务用量。"),
  model_token_budget_busy: rule("capacity", "额度正在被其他调用占用。", "请等待结算后再试。", "none", "wait"),
  model_token_budget_exhausted: rule("capacity", "任务或节点剩余额度不足。", "请检查累计用量。"),
  budget_exhausted: rule("capacity", "任务剩余额度不足。", "请检查累计用量。"),
  execution_disabled: auth("执行已关闭。", "请等待服务恢复。"),
  execution_paused: rule("execution", "执行已暂停。", "请先恢复对话。", "possible", "wait"),
  execution_cancelled: rule("cancellation", "执行已取消。", "请查看停止记录。", "possible"),
  cancelled: rule("cancellation", "任务已取消。", "请查看停止记录。", "possible"),
  stop_unconfirmed: rule("cleanup", "尚未确认资源已释放。", "请刷新核对原任务的停止状态。", "unknown", "reconcile"),
  sandbox_unavailable: rule("submission", "执行环境暂不可用。", "请查看启动进度。", "none", "bounded"),
  workspace_reset_required: rule("submission", "工作区无法恢复。", "请先检查工作区快照。"),
  execution_unconfirmed: rule("submission", "无法确认任务是否已受理。", "请核对原任务状态，避免重复提交。", "unknown", "reconcile"),
  status_unavailable: rule("status", "暂时无法查询已受理的任务。", "请稍后刷新原任务。", "accepted", "poll"),
  execution_lost: rule("reconciliation", "原执行状态无法确认。", "请核对原任务记录，避免重复提交。", "unknown", "reconcile"),
  collection_failed: rule("collection", "成果收集失败。", "请查看原任务的交付记录。", "completed", "collect"),
  invalid_output: rule("validation", "交付清单未通过校验。", "请核对声明和实际文件。", "completed"),
  missing_history: input("缺少必要的历史输入。", "请检查原始任务和断点记录。"),
  input_too_large: input("上下文超出限制。", "请精简资料后重新提交。"),
  invalid_tool_arguments: rule("input_validation", "工具参数无效。", "请核对工具要求和路径格式。", "none", "correct"),
  tool_not_allowed: auth("工具调用未获允许。", "请核对工具范围和路径权限。"),
  plan_wrong_phase: plan("当前阶段不允许规划。", "请查看当前计划或汇总进度。"),
  plan_tool_unavailable: plan("本轮未提供该规划工具。", "请精简资料并在新一轮要求生成计划。"),
  plan_invalid_tools: plan("工具清单不符合授权规则。", "请在对话中说明所需的最少工具并要求重新规划。"),
  plan_invalid_role: plan("节点角色或评审权限无效。", "请明确执行和只读评审的分工后重新规划。"),
  plan_invalid_inputs: plan("输入范围无效。", "请明确每个节点可读取的附件或直接上游材料后重新规划。"),
  plan_invalid_outputs: plan("交付范围与写入权限不符。", "请明确交付文件名，纯分析任务可说明无需文件。"),
  plan_invalid_budget: plan("节点额度或模型不受支持。", "请要求按默认额度和模型重新规划。"),
  plan_invalid_dependency: input("计划提议的依赖关系无效。", "请说明各任务的先后关系并要求重新规划。"),
  plan_call_replayed: input("计划提议重复，已拦截。", "请查看已有计划，确认是否需要重新规划。"),
  plan_multiple_calls: input("一次返回了多个动作，计划未提交。", "请要求只提交一份完整计划。"),
  plan_invalid_arguments: rule("input_validation", "计划提议格式无效，未提交。", "请在对话中简述分工并要求重新生成计划。", "none", "correct"),
  invalid_model_response: rule("execution", "模型响应格式异常。", "请查看最后一轮调用。", "accepted"),
  provider_failed: rule("execution", "模型请求失败。", "请先核对本轮调用和用量。", "unknown"),
  provider_incomplete: rule("execution", "模型响应不完整。", "请检查输出额度。", "accepted"),
  unverified_usage: rule("reconciliation", "用量未能核验。", "请先查看预留额度。", "possible", "reconcile"),
  adapter_rejected: rule("execution", "具体原因未记录。", "请核对返回动作和工具要求。", "unknown"),
  invalid_revision: rule("execution", "模型未提交有效的新计划。", "请核对计划修改要求。", "completed"),
  invalid_review: rule("review", "未能确认有效的评审结论。", "请核对候选内容和评审要求。", "completed"),
  review_too_large: rule("review", "候选文件超过评审上限。", "请缩小文件。"),
  missing_candidate: rule("review", "缺少候选内容。", "请检查上游输出。"),
  review_blocked: rule("review", "评审未放行。", "请查看评审意见。"),
  dependency_failed: input("上游未成功。", "请先处理上游任务。"),
  delivery_missing: delivery("缺少必需文件。", "请核对交付名称和目录。"),
  delivery_empty: delivery("交付文件为空。", "请核对文件内容。"),
  delivery_utf8: delivery("文件不是有效的 UTF-8 文本或含空字符。", "请核对文件编码。"),
  delivery_json: delivery("文件不是完整有效的 JSON。", "请检查 JSON 结构。"),
  delivery_csv: delivery("CSV 表头、记录或分隔格式不符合要求。", "请核对 CSV 格式。"),
  delivery_rows: delivery("CSV 数据行数不足。", "请核对计划中的最少行数。"),
  delivery_columns: delivery("CSV 缺少必需列。", "请核对计划中的列名。"),
  delivery_unexpected: rule("validation", "包含计划外文件。", "请核对交付清单。", "completed"),
  delivery_too_large: rule("validation", "交付文件超出校验大小限制。", "请缩小交付范围。", "completed"),
  delivery_unavailable: rule("collection", "无法核验交付文件，暂不可用。", "请检查原任务的文件记录。", "completed"),
};
export type FailureCode = keyof typeof rules;
export type PublicFailure = ReturnType<typeof rule> & { code: FailureCode; reference?: `event.${number}` };
export function knownFailure(value: unknown): value is FailureCode {
  return typeof value === "string" && Object.hasOwn(rules, value);
}
// Only a public cursor within the owning thread may be a terminal reference.
export function publicFailure(value: unknown, cursor?: number | null): PublicFailure {
  const code = knownFailure(value) ? value : "internal_error";
  if (cursor && Number.isSafeInteger(cursor) && cursor > 0)
    return { code, ...rules[code], reference: `event.${cursor}` };
  return { code, ...rules[code] };
}
export function failureText(value: unknown) {
  const { message, guidance, code } = publicFailure(value);
  return message + guidance + "（" + code + "）";
}
