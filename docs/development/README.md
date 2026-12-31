# 开发导航

从 [README](../../README.md) 准备环境，再读[编码规范](coding-standards.md)。下表列出常见修改的入口和最小验证范围。跨模块改动取各行的并集。

## 按任务定位

| 要修改的行为 | 先看哪里 | 重点验证 |
| --- | --- | --- |
| 注册、登录、访问码 | [路由](../../src/api/router.ts)、[入口](../../src/api/access.ts)、[会话](../../src/auth/session.ts) | `tests/auth/`，登录失效、跨账号、限频 |
| 对话、追加、暂停和取消 | [ThreadDO](../../src/durable-objects/thread-do.ts)、[控制记录](../../src/storage/thread-control.ts)、[控制协议](../workbench-control.md) | `tests/thread/`、`tests/workflows/`，迟到回执、恢复与重复命令 |
| 任务中心与调度 | [任务 API](../../src/api/task-center.ts)、[CapacityDO](../../src/durable-objects/capacity-do.ts)、[并行队列](../parallel-queue.md) | `tests/capacity/`、`tests/browser/tasks.spec.ts`，排队、归档、刷新和名额释放 |
| 协作计划、示例与评审 | [计划协议](../../src/contracts/dag.ts)、[内置示例](../../src/contracts/examples.ts)、[DagDO](../../src/durable-objects/dag-do.ts)、[协作 API](../agent-dag-api.md) | `tests/dag/`、`tests/uploads/`、`tests/browser/trials.spec.ts`，审批前零派发、依赖顺序和重试 |
| 模型、工具、预算 | [网关](../../src/services/outbound-ai.ts)、[模型适配器](../../src/services/trial-model.ts)、[工具权限](../../src/contracts/agent-grants.ts)、[工具契约](../workbench-tools.md) | `tests/gateway/`、`tests/dag/model.test.ts`、`container/test/`，首轮、续接、权限与结算 |
| 上传、项目与产物 | [上传状态](../../src/storage/uploads.ts)、[交付校验](../../src/storage/delivery.ts)、[文件指南](../workbench-files.md) | `tests/uploads/`、`tests/artifacts/`、`tests/browser/files.spec.ts`，摘要、过期、版本替换和下载隔离 |
| 工作流与沙箱 | [回合编排](../../src/workflows/turn-workflow.ts)、[SandboxDO](../../src/durable-objects/sandbox-do.ts)、[容器入口](../../container/src/server.ts) | `tests/sandbox/`、`tests/workflows/`、`container/test/`，冷启动、提交不确定、恢复和清理 |
| 错误码、事件与运行图 | [错误策略](../../src/contracts/failures.ts)、[执行投影](../../src/services/execution.ts)、[界面展示](../../web/src/execution/attempts.ts)、[执行 API](../execution-api.md) | `tests/contracts/`、`tests/gateway/`、`web/test/recovery.test.tsx`，事件、历史、图与重连一致 |
| 配置、迁移或发布 | [部署配置](../../cloudflare.config.ts)、[D1 迁移](../../migrations/)、[对象迁移](../../src/durable-objects/migrations.ts)、[部署指南](../deployment.md) | `tests/release/`、`scripts/check-release.mjs`，旧数据、构建目标、绑定与镜像 |

## 按改动运行检查

从仓库根目录选用下列命令。浏览器和本地 DAG 集成读取上一次构建，代码变更后先重建。

```sh
npm run typecheck
npm test -- tests/gateway/outbound-ai.test.ts tests/dag/model.test.ts
npm --prefix container run typecheck
npm --prefix container test
npm --prefix web test -- test/trials.test.tsx
export VELA_TARGET=staging
npm run build
npm run test:browser -- trials.spec.ts --workers=2
node tests/dag/integration.mjs
```

## 提交前检查

- [ ] 复现了原问题，并验证正常路径、失败路径和可恢复路径。跨越权限边界时另测未授权请求。
- [ ] 对照受影响的存储行、API 响应、事件和 UI，确认同一操作的身份、状态和错误码一致。
- [ ] 运行 `git diff --check` 和 `git diff --cached --check`。核对 `git status --short` 和暂存区完整内容，特别检查新文件、测试样本和生成物。
- [ ] 核对变更后的操作文档、示例与代码。报告使用了哪个构建、哪些测试替换了模型或执行器、哪些分支尚未验证。

跨模块变更及发布候选使用下面的完整本地检查。最后两条独立执行，不包含在 `npm run check` 中。

```sh
export VELA_TARGET=staging
VITEST_MAX_WORKERS=4 npm run check -- -- --workers=6
node tests/dag/integration.mjs
npm run test:live:guards
```

[浏览器测试](../../tests/browser/README.md)使用本地环境。[真机脚本](../../tests/live/README.md)会创建远程数据，可能消耗真实额度。部署或真机验证前要核实目标和授权，使用独立测试账号，结束后核对会话、模型预留、队列和容器占用。
