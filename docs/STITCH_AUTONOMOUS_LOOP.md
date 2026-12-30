# Stitch Loop 半自动 / 全自动产品迭代闭环蓝图（可跨项目复用）

> 本文档提炼自 **分杯（SHARED POUR）** 真实生产环境验证通过的自动化飞轮，可直接复制到任意 Web / SaaS / 小工具仓库，按项目成熟度一键切换 **L1 半自动 / L2 半托管 / L3 串行全自动** 三档运行。

## 1. 整体闭环架构

```mermaid
flowchart LR
    A["线上真实运行<br/>(用户漏斗/前端报错/服务端日志)"] -->|"20 分钟增量指纹<br/>有变化才推 + 顺手触发分析"| B["scripts/stitch_loop_sync.py"]
    B --> C["Stitch Loop 云端<br/>(自动发现洞察 + 生成多套方案)"]
    C -->|"L1/L2: 人工点 Start<br/>L3: 串行派单器 1 次仅派 1 单"| D["scripts/stitch_auto_dispatch.py<br/>(日限额 + 红线/受保护文件过滤)"]
    D -->|"云端零本地 Token 写码"| E["GitHub PR (stitch/*)"]
    E --> F[".github/workflows/ci.yml<br/>(语法 + 单测 + 产品红线单测)"]
    F -->|"通过全部单测"| G["scripts/stitch_pr_gate.py<br/>(同仓/白名单/体量/禁删守卫)"]
    G -->|"安全放行"| H["GitHub Actions 自动 Squash 合入 main"]
    G -->|"踩红线/大改/冲突"| I["自动留言拦截 · 人工复核"]
    H -->|"2 分钟巡检 + 二次本地复验"| J["scripts/autodeploy_main.py"]
    J --> K["生产服务器原子同步 + 重启 + healthz"]
    K -->|"健康检查失败"| L["自动回滚上一已知健康版本"]
```

## 2. 三档自治模式（按项目阶段自由切换）

| 档位 | 适用阶段 | 启用组件 | 人工介入点 | 风险等级 |
| --- | --- | --- | --- | --- |
| **L1 观察建议（半自动）** | 新项目刚上线、核心结构未定型 | `prod_audit.py` + `stitch_loop_sync.py` + CI 红线单测 | 人工选方案点 `Start`、人工审 PR 合并、人工部署 | 最低 |
| **L2 守卫合入（半托管）** | 结构稳定，想省掉审小修 PR 和手动发版 | L1 + `ci.yml (auto-merge)` + `stitch_pr_gate.py` + `autodeploy_main.py` | 仅需人工在 Stitch Loop 点 `Start`，过检后自动合入并在 2 分钟内上线 | 低 |
| **L3 串行全自动飞轮** | 成熟小产品、高频持续打磨体验 | L2 + `stitch_auto_dispatch.py`（1 次只跑 1 单、日限 4 单） | 零日常介入；仅处理被红线拦截或大改的 PR | 低可控 |

> **关键切换开关**：
> - L3 降回 L2：停用 `stitch-dispatch` 定时任务即可，其余自动合入和自动部署照常运行。
> - L2 降回 L1：停用 `autodeploy` 定时任务，并在 `ci.yml` 注释 `auto-merge` job。

## 3. 五层安全护栏（缺一不可）

1. **产品红线代码化（`tests/test_ui_restraint.py`）**
   - 把“绝对不能被 AI 顺手改坏”的业务与审美底线写成断言（例如：特定视觉控件、按钮字数上限、禁词、分享卡片关键区块、禁用特定 CSS 属性）。
   - 云端写码模型在提 PR 前就能通过 CI 看到失败信息并自纠。
2. **串行 1-at-a-time 派单 + 每日上限（`scripts/stitch_auto_dispatch.py`）**
   - 只有在 **GitHub 无未合入 `stitch/*` PR** 且 **Loop 无运行中任务** 时才启动下一条；彻底避免两个 PR 同时改同一文件导致的合并冲突。
   - 默认每日上限 `MAX_DAILY_DISPATCH = 4`，且跳过 `High` 风险、`Large` 改动、触及核心文件或命中红线关键词的方案。
3. **PR 安全门禁（`scripts/stitch_pr_gate.py`）**
   - 仅放行同仓库非草稿 `stitch/*` 分支（严禁外部 fork 自动合并）。
   - 禁止修改受保护路径（`.github/`、门禁脚本自身、认证/权限/存储核心模块、硬件固件等）。
   - 禁止删除 `tests/test_ui_restraint.py` 中任何既有 `def test_` 守卫函数（允许新增，严禁削弱）。
   - 禁止后端新增 `DROP TABLE / ALTER TABLE / TRUNCATE / DELETE FROM` 等高危 SQL。
   - 体量上限（默认 `<= 10` 文件、`<= 700` 变更行）；超限自动留言拦截等待人工确认。
4. **合入后二次复验 + 自动回滚（`scripts/autodeploy_main.py`）**
   - 兼容 `GITHUB_TOKEN` 合入提交不触发 `push` workflow 的 GitHub 机制：先查 `main` SHA 的 `check-runs`，若无则回溯该提交关联的已合入 `stitch/*` PR 的 `test` + `auto-merge` 双绿灯。
   - 部署前在本机再跑一遍语法与红线单测；同步重启后校验 `systemctl is-active`、本机 `/healthz` 和公网 HTTP 200；任何一步失败立刻 `git reset --hard <prev>` 并回滚重启。
5. **遥测脱敏与增量防重（`scripts/prod_audit.py` + `scripts/stitch_loop_sync.py`）**
   - 上报 Stitch Loop 的生产遥测严禁包含邮箱、Token、原图、完整 IP 或私密内容，仅传聚合漏斗与脱敏报错。
   - 用单调水位哈希指纹做去重：无新行为直接 `SKIP`，避免空耗云端额度；有新行为时才推上下文并按冷却时间主动触发 `stitch generate insights`。

## 4. 迁移到新项目的 5 步清单（约 15 分钟）

1. **复制 4 个核心脚本 + 1 个工作流**：
   - `.github/workflows/ci.yml`
   - `scripts/stitch_pr_gate.py` + `tests/test_stitch_pr_gate.py`
   - `scripts/stitch_loop_sync.py` + 服务端匿名脱敏脚本 `scripts/prod_audit.py`
   - `scripts/stitch_auto_dispatch.py` + `tests/test_stitch_auto_dispatch.py`
   - `scripts/autodeploy_main.py`
2. **替换 5 个项目常量**：
   - Stitch Workspace ID、Stitch Web Slug（如 `owner/workspace`）、主激活 Loop ID
   - GitHub 仓库名（`owner/repo`）
   - 生产 SSH 主机、部署目录、健康检查 URL
3. **写一份项目专属红线单测（`tests/test_ui_restraint.py`）**，并在 `FORBIDDEN_FILES` 与 `REDLINE_SPEC_PATTERNS` 填好该项目的认证/账单/核心数据文件与不可动 UI 红线。
4. **绑定 Stitch Loop 并配置 3 个 Loop 为 `SUBMIT_ASSETS`**：
   - 留存/激活与报错修复 Loop（接入遥测）
   - 核心交互打磨 Loop
   - 极简文案与视觉克制 Loop
5. **在 Mac mini 加载 3 个 `launchd` 定时任务**：
   - `stitch-sync`（每 20 分钟：有新数据推上下文 + 触发分析）
   - `stitch-dispatch`（每 10 分钟：空闲时串行派发 1 条安全方案，日限 4 单；仅 L3 启用）
   - `autodeploy`（每 2 分钟：有 CI 绿灯新主干提交自动部署并健康校验；L2/L3 启用）

## 5. 实战踩坑速查（已在本项目全部踩平）

- **`GITHUB_TOKEN` 合入 PR 不触发 `on: push` CI**：GitHub 防循环机制导致自动合入后的 `main` 提交没有独立 `push` check-run，部署脚本必须回溯 `commits/<sha>/pulls` 核验源 PR 的 `test` + `auto-merge` 状态。
- **Python `path.lstrip("./")` 会误扒掉 `.github/` 前导点**：规范化路径必须用 `while p.startswith("./"): p = p[2:]`，绝不能用 `lstrip("./")`。
- **同文件并行启动多个云端 PR 必撞冲突**：不要一次在 Stitch Loop 网页点多个涉及同一前端文件的 `Start`，统一走串行队列（1 个合完部署完再开下 1 个）。
- **Stitch Loop `SUBMIT_ASSETS` 仍需触发 `Start`**：当前 Stitch Loop 平台不会对每条 P2 建议无人值守自动开写 PR，需要通过串行派单器（或人工）触发推荐方案的 `Start`。
