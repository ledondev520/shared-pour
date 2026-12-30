# Stitch Loop 自动化接入说明

本项目已迁移至独立开源工具 **[LoopDev](https://github.com/ledondev520/LoopDev)** 统一托管遥测同步、白名单自动合入与守卫式自动部署。

本仓库仅保留项目专属的 3 个接入点：
1. **生产脱敏遥测脚本**：`scripts/prod_audit.py`（只读统计漏斗与报错，不含隐私字段）。
2. **产品红线单测**：`tests/test_ui_restraint.py`（按钮字数、5 档白砂糖研磨 SVG、分享海报版式、五维雷达直展等底线）。
3. **白名单自动合入工作流**：`.github/workflows/ci.yml`（仅允许同仓 `stitch/*` 分支改动 `server/web/` 且 `<=5` 文件 / `<=300` 行，红线单测只增不删；触及后端或核心文件自动留言转人工确认）。

通用方法论、多项目配置与宿主机定时任务安装请直接查阅 [LoopDev README](https://github.com/ledondev520/LoopDev)。
