# Vela 预发布真机验收

这套用例通过预发布域名访问已经部署的 Worker。使用真实的 Workers AI、Cloudflare Workflows、Durable Objects、容器和私有文件。只使用刚注册的合成账号。不会替已有用户作决定，不启动本地模拟器，也不会修改部署、配额或计费配置。

## 配置独立测试环境

公开版使用保留域名 `vela-trial.example.invalid`。请先部署并确认你有权测试的独立环境，再将 `tests/live/` 内这个主机名统一替换为实际的单一入口，保留 HTTPS、同源 WebSocket、来源校验与反例测试。使用 `npm run test:live:guards` 验证。不要把共享访问码或真实用户资料写进脚本。

## 运行

使用仓库的 Node 24.22.0、已安装的依赖和 Playwright Chromium。使用有权只读导出此测试环境 CapacityDO 的 cf CLI 会话。访问码来自本机权限为 0600 的文件。不要把访问码写入命令参数、仓库或报告。

以下命令在仓库根目录执行。第一条仅运行离线保护规则测试。后三条会创建合成数据，消耗真实模型额度。按顺序逐条执行，检查每次结果后再继续。

```sh
node --test tests/live/policy.test.mjs tests/live/dag/guards.test.mjs
export VELA_TARGET=staging VELA_LIVE=explicit VELA_GATE_FILE="$PWD/.data/release/access.txt"
node tests/live/run.mjs parallel acceptance-01
node tests/live/run.mjs lifecycle acceptance-02
node tests/live/dag/run.mjs acceptance-03 success pending-cancel
```

可在 lifecycle 后的批次名后追加用例名，只运行所选用例。例：`node tests/live/run.mjs lifecycle acceptance-04 snapshot-write steering`。每批使用不同标签，只接受小写字母、数字和连字符。同一组已创建的本地批次目录禁止重用。不要自动重试一次可能已经受理的提交。正常单测和构建不会触发真机用例。

## 测试范围

| 分组 | 用例 | 关键断言 |
| --- | --- | --- |
| parallel | 账号与会话 | 两个独立账号、未读标记、暂停时排队、归档、还原、陈旧版本冲突、未确认删除被拒、只删除确认过的空载测试会话 |
| parallel | 并行与恢复 | A 与 B 各自等待决定，C 在 A、B 均未解除等待时实际启动。暂停 A，确认后继尚未获得名额，B 仍等待。恢复 A 后原问题只回答一次，B 仅允许精确的 pwd，C 读取覆盖前的项目引用。仅提交三个主任务，不挤占全部名额 |
| lifecycle | file-validation | 错误摘要、分片缺失、重复 PUT、不同内容冲突、范围读、删除后不可读 |
| lifecycle | paused-queue | 暂停、重复请求、目标变更、队列取消、重复取消、恢复后不重放 |
| lifecycle | active-cancel | 等待问题时取消，迟到的回答和错误的审批类型必须被拒绝 |
| lifecycle | bulk-stop | 同一会话内一个运行中、两个排队，全部停止后重新开启，旧任务均不重启 |
| lifecycle | approval-denied | 用户拒绝 pwd，重复决定不执行命令，模型按拒绝结果收尾 |
| lifecycle | steering | 两条带独立随机标记的追加，重放相同键，检查送达方式、消息顺序、模型回复和备用回合 |
| lifecycle | snapshot-write | 写入随机文件，原请求重放、键冲突、下一轮读回、WebSocket 重连、原文件哈希和模型轮次 |
| dag | 独立浏览器分组 | 见 [多 Agent 用例](dag/README.md) |

parallel 走同源 HTTP API。lifecycle 通过真实 Chromium 注册和访问同源接口，并在恢复用例中操作网页运行图。DAG 组操作实际网页计划卡片。工具是否执行以服务端回执为准。即时追加允许按服务端协议回退到排队，但必须分别记录 applied 或 delivered。未知回执不应视为通过。

## 证据与清理

批次摘要在本地忽略目录 `.data/live/`，私有回执仅用于对账，禁止公开。检查 `result.json`、`steps.json` 及 `ledger.json`。真实账本导出可能滞后，脚本只重读账本。不要并发运行不同分组，若其他人在同时使用共享环境，应把无法隔离的用量单独排查。脚本通过轮询和操作范围限制调用，不能替代服务端的硬上限。

未完成场景将尝试停止本次自建任务，再撤销测试会话。进程崩溃、网络故障或退出失败时，按本地私有回执核对测试范围、活动工作流和未结算预留，不能清空全局队列或取消其他用户的工作。合成账号和成功任务遵循正常保留期。
