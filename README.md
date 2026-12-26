# 分杯 · SHARED POUR

一款连接 **BOOKOO Themis Ultra 蓝牙电子秤** 与 **ESP32-S3** 的轻量级手冲咖啡曲线日记、朋友共饮品鉴本与 AI 冲煮教练。零前端构建依赖、零登录门槛，开秤即自动记录，冲完即可与朋友分享高分辨率风味图卡。

在线体验：<https://withkeya.com/coffee/>

## 核心特性

- **无秤网页计时、10 秒补录与网页直连蓝牙秤**
  - 没有硬件网关也能直接用：内置手机单手友好的 SVG 环形实时计时器、10 秒补录，以及支持电脑/安卓 Chrome 网页直连 BOOKOO 蓝牙电子秤（10Hz 实时曲线 + 冲前识粉 + 提杯裁尾），直接接入 Leon 复盘、豆库扣减与分享图卡。
- **专属个人吧台认领（`/coffee/s/<slug>/`）**
  - 免邮箱免手机，30 秒认领一间属于自己的独立咖啡吧台（每人限 1 间，数据完全隔离），发链接给朋友即可免登录看曲线、写品鉴与保存图卡。
  - 吧主可通过管理口令跨设备找回权限；每个个人吧台默认享 **16 次/日** 免费 AI 点评额度，用完额度后录杯、计时、豆库与晒图仍免费使用。
- **无感硬件采集与自动分杯**
  - ESP32-S3 通过 BLE 自动连接 BOOKOO 电子秤，实时回传 10Hz 重量、流速与计时帧至后端 SQLite。
  - **冲前智能识粉**：称豆/倒粉入滤杯时自动识别 5–45g 稳定平台克重（过滤冲滤纸误触发），开冲时自动回填粉量。
  - **自动裁尾与防漏录**：提杯 3 秒后自动截去负重拖尾，锁定最终时长与总注水量。
- **视觉焦点首屏与领航冲煮**
  - 首屏同屏聚焦最新一杯核心数据、三项 SVG 环形打分（闷蒸 / 稳流 / 收尾）、带渐变填充的互动重量/流速曲线及实测-建议差值读数。
  - 支持 1–12 段任意注水流派（一刀流、三段法、十段法等）的可视化分段节奏条，以及顶部视角 V60 **领航冲煮** 实时演示动画。
- **拉花照片墙与四维点评（`拉花` 页签）**
  - 免登录共享拉花画廊：上传俯拍拉花照片，Leon 从奶泡、对比度、对称度与收尾四维如实打分、直指硬伤，并生成「杯口俯视轨迹 + 杯身侧视缸嘴高度」双视角分步动态 SVG 教学图。
  - 自动绘制近期得分进步折线图，支持任意前后两杯并排对比照片与四维进度条。
- **AI 冲煮教练（Leon）与互动风味校准**
  - 结合豆卡、水粉比、流速波动、同豆历史好喝基准杯与实尝反馈给出下一杯调优建议，严格尊重用户偏好的分段手法。
  - 卡片内支持直接点选 **「偏酸 / 淡」「均衡刚好」「偏苦 / 涩」**，持久化为后续同豆冲煮的校准参照。
- **熟人共饮品鉴与粉床注水方向图**
  - 无登录设计：浏览器持久化身份标识，支持右上角随时自定义昵称，切换 WiFi / 5G 换 IP 不丢身份与删评权。
  - 支持楼中楼追问讨论与拍照上传粉床，AI 直接在原粉床图上绘制下一步注水螺旋路线。
- **豆子库与 2x 高清分享图卡**
  - 拍豆卡自动识别产区、处理法、烘度、净重与赏味期，并生成手绘水彩风味插画（服务端自动 Pillow 压图瘦身）。
  - 纯前端 2x Retina Canvas 生成带扫码二维码与注水曲线的共饮风味图卡，一键直发微信或保存。

## 系统架构

```text
BOOKOO Themis Ultra (BLE)
        │
        ▼
ESP32-S3 网关固件 (firmware/)
        │  HTTPS POST /v1/samples (Bearer Token + 断网续传)
        ▼
Python Collector + SQLite WAL (server/)
  ├── collector.py       HTTP API / SSR 内联首屏 / 静态资源哈希缓存
  ├── notebook.py        分杯状态机 / 提杯裁尾 / 智能识粉 / 访客昵称
  ├── ai_review.py       多段冲煮特征提取 & AI 教练复盘
  ├── comment_coach.py   楼中楼品鉴回复 & 粉床注水方向图绘制
  ├── spaces.py          个人吧台认领、PBKDF2 吧主口令鉴权与每日 AI 配额
  ├── manual_brew.py     无秤网页计时与 10 秒补录曲线生成
  ├── latte_art.py       拉花照片墙存储、缩略图与四维视觉点评
  ├── beans.py / bean_art.py  豆卡 OCR / 赏味期管理 / 手绘风味插画
  └── web/               原生 HTML/CSS/JS（零打包框架，390px 移动优先）
```

## 快速开始

### 1. 运行后端服务（Python 3.11+）

服务端仅依赖 Python 标准库（可选安装 `Pillow` 开启上传图片与 AI 插画自动 WebP/JPEG 压缩瘦身）：

```bash
export BOOKOO_DB="./readings.sqlite3"
export BOOKOO_TOKEN="$(openssl rand -hex 24)"
export BOOKOO_DEVICE_ID="bookoo-s3-01"
export BOOKOO_PORT="8920"

# 可选：启用 Leon 手冲/拉花点评、豆卡识别、粉床方向图与手绘插画
export GEMINI_API_KEY="your-gemini-key"
export OPENAI_API_KEY="your-openai-key"

python3 -m server.collector
```

服务默认监听 `127.0.0.1:8920`，生产环境推荐配合 `deploy/` 目录下的 Nginx 反向代理与 systemd 服务模板部署。

### 2. 烧录 ESP32-S3 采集固件

硬件环境基于 PlatformIO（见 `firmware/platformio.ini`）：

1. 复制并创建 `firmware/include/secrets.h`（已加入 `.gitignore`），定义 `INGEST_URL`、`INGEST_TOKEN` 与 `ROOT_CA`。
2. 使用 PlatformIO 编译烧录至 ESP32-S3。
3. 通过 USB 串口执行 `scripts/provision.py` 下发本地 Wi-Fi 配置（避免明文密码进入代码仓库）。

### 3. 运行测试

```bash
python3 -m unittest discover -s tests -v
```

## 目录说明

- `firmware/`：ESP32-S3 BLE 采集与 HTTPS 批量上报固件
- `server/`：采集服务、分杯引擎、AI 教练、豆库及原生前端页面 (`server/web/`)
- `deploy/`：Nginx（含 Brotli 与边缘静态资源缓存示例）与 systemd 部署配置模板
- `scripts/`：ESP32 USB 配网与设备巡检脚本
- `tests/`：协议解码、分杯裁尾、智能识粉、HTTP 鉴权与 AI 教练单元测试

## License

[MIT](./LICENSE)
