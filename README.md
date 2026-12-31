# Cloudflare Vela

**用一次对话组织多个 Agent，在独立沙箱中并行工作，在同一个聊天里查看过程和结果。**

Vela 是一个基于 Cloudflare Serverless 基础设施的通用多 Agent 工作台。你可以交给它两份表格做对比，也可以让几个 Agent 分别检查代码、测试和需求。执行前能看分工和权限，执行中能追加消息、暂停或取消，完成后能检查产物和每轮模型用量。

这个项目验证了一条从原型走向在线服务的路径。会话存储、任务调度、并行执行和文件交付由平台统一处理。部署者仍需配置自己的 Cloudflare 资源、访问控制和预算。当前范围不包含替用户自动发布网站。

[使用指南](docs/workbench-web.md) · [开发导航](docs/development/README.md) · [编码规范](docs/development/coding-standards.md) · [部署](docs/deployment.md) · [运维](docs/operations.md)

## 第一次试运行

在已部署的试用环境中，用管理员提供的访问码进入，再注册或登录自己的账号。访问码和个人账号分开管理。建议先使用内置的模拟材料。

1. 在「新对话」选择 **对比渠道转化**，点「预览附件」查看两份 CSV，也可以修改汇总要求。
2. 点「一键试运行」。系统新建普通聊天，附上两份样本并显示计划卡。内置示例在确认前不调用模型，也不启动执行沙箱。
3. 核对分工后点「确认执行」。两个 Agent 分别读取搜索和推荐渠道的样本，第三个节点等两边都完成后汇总。打开「运行图」查看实际执行时间和模型回执。
4. 用样本验算。搜索为 16 ÷ 200 = 8%，推荐为 15 ÷ 300 = 5%，相差 3 个百分点。在原聊天里继续追问「搜索渠道有多少人下单？」。

| 首页示例 | 并行处理的材料 | 需要检查的结论 |
| --- | --- | --- |
| 对比渠道转化 | 搜索、推荐两份 CSV | 转化率、比较方向和百分点差值 |
| 梳理用户反馈 | 客服工单、商店评论 | 同类问题、引用编号和优先级 |
| 评估版本发布 | 回归测试、客服记录 | 上线建议、阻塞原因和复测项 |
| 比较扩容方案 | 两套容量与报价 | 是否达标、月费和选择理由 |

四个示例使用[版本化模板](src/contracts/examples.ts)。普通聊天则由主 Agent 判断是否需要协作。你可以修改计划、要求重新规划、选择直接回答或拒绝计划。新版本需要重新确认。拒绝会结束该提案。独立任务从「任务中心」提交，返回后可以从「最近任务」重新打开。

## 一条消息如何执行

```mermaid
flowchart TD
  User["浏览器 · 聊天与任务中心"] <-->|HTTPS / WebSocket| API["Worker · 会话鉴权与 API"]
  API --> D1["D1 · 账号与归属索引"]
  API --> Thread["ThreadDO · 消息、回合、控制和事件"]
  Thread -->|普通请求| Turn["TurnWorkflow · 主任务执行"]
  Turn -->|主 Agent 提出计划| Thread
  Thread -->|发布待确认计划| DAG["DagDO · 版本、依赖和评审"]
  DAG -->|用户确认| Flow["DagWorkflow · 推进依赖图"]
  Flow --> Node["NodeWorkflow · 就绪子任务"]
  Turn --> Exec["容量分配与沙箱执行"]
  Node --> Exec
  Exec --> C["CapacityDO · 名额与用量"]
  Exec --> S["SandboxDO + Containers · 独立 Codex 工作区"]
  S -->|受控请求| Model["OutboundAI · AI Gateway / Workers AI"]
  S -->|通过平台读写| R2["私有 R2 · 附件、快照和交付物"]
  DAG -->|子任务结束后通知主 Agent| Thread
```

- **聊天与协作。** 同一会话串行执行主回合。多个独立会话可以并行。子任务运行时，主 Agent 可以退出。协作组结束后，平台将结果送到仍在工作的主 Agent，或启动后续回合。会话和任务图的权威状态保存在对应 Durable Object 的 SQLite 中。
- **输入与授权。** 计划写明节点目标、允许读取的材料、工具和交付要求。两个示例分支按文件分工，共享本组两份附件的读取权限。命令、联网和安装仍需单独审批。纯文字汇总使用已放行的结果。
- **交付与恢复。** 文件由服务端核对版本、摘要和格式。需要评审的产物在放行前不可下载。只有确定可安全补交的节点才允许自动纠正一次。受理结果不明时先核对原执行记录。

详细协议见[多 Agent 协作](docs/agent-dag-api.md)、[输入范围](docs/delegated-inputs.md)、[运行图与错误处理](docs/execution-api.md)、[文件](docs/workbench-files.md)和[暂停与恢复](docs/workbench-control.md)。

## 本地开发

使用仓库固定的 Node.js 24.22.0、npm、支持 Linux AMD64 的 Docker 和 Playwright Chromium。在仓库根目录执行。仓库根目录、容器和前端分别维护锁文件。

```sh
nvm use
npm ci
npm --prefix container ci
npm --prefix web ci
npx playwright install chromium
```

没有安装 nvm 时，直接使用 [.nvmrc](.nvmrc) 指定的 Node 版本。国内网络可在安装前按需设置 `npm_config_registry=https://registry.npmmirror.com`。首次构建会下载依赖和镜像。

先运行不需要云账号的针对性检查。

```sh
npm run typecheck
npm test -- tests/dag/model.test.ts
npm --prefix web test -- test/trials.test.tsx
npm run test:live:guards
```

启动[本地浏览器测试工作台](tests/browser/README.md)，访问 <http://127.0.0.1:8976/>，使用临时账号。该服务使用 Miniflare 和模拟执行器，重启后不保留测试数据。要运行完整浏览器测试，请先停止占用该端口的服务。

```sh
export VELA_TARGET=staging
npm run build
node tests/browser/server.mjs
```

完整本地回归包含镜像构建、发布配置检查和浏览器测试。下面的命令不会向线上提交任务。

```sh
export VELA_TARGET=staging
VITEST_MAX_WORKERS=4 npm run check -- -- --workers=6
node tests/dag/integration.mjs
npm run test:live:guards
```

## 部署与成本

- [cloudflare.config.ts](cloudflare.config.ts) 定义 Worker、静态资源、Durable Objects、Workflows、D1、R2 和容器绑定。前端由 Worker 提供静态资源。Pages 入口可由部署者另外配置。
- 默认构建关闭执行。预发布配置使用 Workers AI 的 `gpt-oss-20b` 和 AI Gateway。Codex 是容器中的执行程序，模型由服务端配置。实际推理和云资源可能产生费用。
- 先按[部署说明](docs/deployment.md)配置自己的账号和资源，核对环境及镜像，再执行 `npm run deploy:dry`。真实验收需要独立测试账号、明确授权和用量预算，详见[真机测试](tests/live/README.md)。
- 应用并发上限和预算见 [src/config.ts](src/config.ts)。这些数值只控制应用准入。实际吞吐取决于账号配额、模型和运行负载。
- [环境变量示例](.env.example)只列出配置名。访问码、密钥、真实用户文件和原始运行回执必须留在仓库外或本地忽略目录。不要把密钥打进网页、容器镜像或示例代码。

## 参与开发

先看 [AGENTS.md](AGENTS.md) 和[开发导航](docs/development/README.md)，按改动范围选择检查项。提交前对照[编码规范](docs/development/coding-standards.md)核查状态归属、重试边界、错误透传和数据隔离。
