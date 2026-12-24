# Workbench

纯浏览器本地计算的前端开发工具台，由**零第三方依赖的 Go 标准库单二进制**托管。所有工具均在浏览器本地执行，不上传数据、不联网、不追踪，专为 **1 vCPU / 2 GB 内存 / 20 GB 存储** 的轻量 Linux 服务器设计。

## 工具清单（5 类 19 项）

所有工具通过 `registry.ts` 按路由动态 `import()` 懒加载，首屏仅下载元数据与框架（首屏 JS gzip `~14 KB`，全站静态资源合计 gzip `~104 KB`）：

- **数据与文本**：JSON 格式化（带错误行列定位）、配置格式转换（YAML / JSON / INI 互转）、正则测试、文本对比（行级/字符级 Diff）
- **编码与安全**：编码转换（Base64/32/58/85、Hex、URL、HTML 实体、Unicode、Punycode 双向转换与二进制/URL 结构解析）、Protobuf / PBF Wire 查看器、哈希计算（MD5 / SHA-1 / SHA-256 / SHA-384 / SHA-512）、JWT 解析与 WebCrypto 验签
- **图片与二维码**：图片格式转换（PNG / JPG / WebP / BMP / ICO）、图片压缩、图片 Base64 互转、二维码生成、二维码识别（支持图片/粘贴/摄像头，`BarcodeDetector`）
- **数值与时间**：程序员计算器（64 位与位运算）、时间转换（时间戳 / ISO 8601 / RFC 2822 / 多时区）、世界时钟（多时区时间条拖动对照）、UUID 生成（v4 / v7）
- **前端设计**：颜色转换（HEX / RGB / HSL）、字体预览

支持拼音首字母搜索（如输入 `ewm` 搜二维码、`sjc` 搜时间戳）、`/` 快捷键聚焦搜索、分类筛选、本地收藏与最近使用记录，以及亮/暗/跟随系统三态无闪烁主题切换。

## 技术栈与资源指标

| 维度 | 设计与实测指标 |
| --- | --- |
| 前端 | TypeScript (`strict`)、Vite 7、原生 DOM + 轻量 History 路由、手写 CSS3（零 UI 框架）、pnpm |
| 后端 | Go 1.27 纯标准库 `net/http`（`go.mod` 零第三方依赖），`go:embed` 内嵌前端及构建期预生成的 `.gz` |
| 单二进制体积 | `~7.1 MB`（`linux/amd64` 静态链接，剥离符号表） |
| 内存控制与回收 | 默认 `GOMEMLIMIT=64MiB`（常态 `GOGC=100`）+ 空闲期未释放堆页巡检（`debug.FreeOSMemory`）+ systemd `MemoryHigh=96M` / `MemoryMax=128M` |
| 服务器磁盘占用 | `< 15 MB`（纯无状态零数据库，`/root/workbench` 单目录归拢，仅保留 1 份旧二进制用于回滚） |

## `/root` 目录一键安装（服务器部署）

**不要在 1C2G 服务器上安装 Node / Go 编译源码**。在本地开发机或 CI 编译好产物后上传到服务器 `/root` 一键部署：

### 1. 本地编译发布包

```bash
make build
```

产物位于 `dist/`：
- `dist/workbench`：内嵌全部前端与预压缩资源的 `linux/amd64` 静态单二进制
- `dist/wb.sh`：内嵌 `workbench.service`、默认配置与 Caddy 示例的一体化安装运维脚本

### 2. 上传至服务器 `/root` 并一键安装

将 `dist/workbench` 与 `dist/wb.sh` 传到服务器 `/root` 目录后执行：

```bash
# 默认监听 127.0.0.1:8080（配合本机 Caddy / Nginx 反代）
bash /root/wb.sh -y

# 若需改本地端口（如 127.0.0.1:9000）：
bash /root/wb.sh install -y --port 9000

# 若无前置反代、需直接对公网/内网开放监听：
bash /root/wb.sh install -y --addr 0.0.0.0:8080
```

安装完成后所有文件均收拢在 `/root/workbench/` 下：

```text
/root/workbench/
├── workbench              # 当前运行二进制
├── wb.sh                  # 运维脚本（同时软链至 /usr/local/bin/wb）
├── config.json            # 运行配置文件
├── Caddyfile.example      # Caddy 反代参考配置
└── backup/
    └── workbench.prev     # 更新时自动保留的上一版二进制（单槽位覆盖，不占满磁盘）
```

systemd 单元采用 `DynamicUser=yes` + `ProtectHome=tmpfs` + `BindReadOnlyPaths`：进程以动态无特权用户运行，`/root/.ssh` 等其余文件在服务命名空间内完全不可见，且整个文件系统对进程只读。

### 3. 日常运维命令

安装后可在任意目录直接使用 `wb`：

```bash
wb doctor               # 自检配置、/healthz 探针、实时进程 RSS 内存与目录磁盘占用
wb status               # 查看 systemd 服务状态
wb logs -f              # 实时跟踪日志
wb update --from /root  # 将新二进制放到 /root 后平滑更新（自动备份旧版）
wb update --rollback    # 秒级回滚至上一版二进制
wb uninstall            # 卸载 systemd 服务（保留 /root/workbench）
wb uninstall --purge    # 彻底卸载并删除 /root/workbench
```

## 本地开发与测试

前置要求：Go ≥ 1.27、Node ≥ 22、pnpm ≥ 10。

```bash
# 终端 1：启动 Go 后端开发模式（监听 127.0.0.1:8080）
make dev-api

# 终端 2：启动前端 Vite 开发服务器（http://127.0.0.1:5173）
pnpm --dir web install
make dev-web
```

提交或打包前验证：

```bash
make lint    # Shell 语法、内嵌段一致性、gofmt、go vet、行宽/函数长度/导入分组、TS strict
make test    # Go 单测 + 前端 8 组工具算法与注册表测试
make race    # Go 并发竞态测试
make build   # 前端生产构建 + .gz 预压缩 + 产物预算检查 + linux/amd64 静态编译
```

若修改了 `deploy/workbench.service`、`deploy/Caddyfile.example` 或 `config.example.json`，需运行 `make embed` 重新同步 `deploy/wb.sh` 末尾的内嵌段（`make lint` 与 `make build` 会自动校验防漂移）。

## 配置说明

配置文件查找顺序：`-config <path>` > `$WORKBENCH_CONFIG` > `./config.json` > `/root/workbench/config.json`。未找到时自动使用内置默认配置。完整字段参考 `config.example.json`：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `addr` | `"127.0.0.1:8080"` | HTTP 监听地址（环境变量 `WB_ADDR` 可覆盖） |
| `allow_remote_listen` | `false` | 监听非回环地址（如 `0.0.0.0:8080`）时必须显式置为 `true`（或 `WB_ALLOW_REMOTE=true`） |
| `mem_limit_mib` | `64` | Go 运行时软内存上限 MiB（若外部已设 `GOMEMLIMIT` 环境变量则优先遵循环境变量） |
| `idle_scavenge_mib` | `8` | 空闲期未归还给 OS 的空闲堆页超过该阈值时触发 `debug.FreeOSMemory()`（`0` 为关闭） |
| `idle_scavenge_interval` | `"2m"` | 空闲判定与后台内存巡检周期 |
| `max_concurrent` | `128` | 最大并发在途请求数，超出立即返回 `503` 防止单核堆积协程栈 |
| `read_header_timeout` | `"5s"` | 读取请求头超时（请求头大小硬上限 `8 KB`） |
| `read_timeout` | `"10s"` | 读取完整请求超时（请求体大小硬上限 `4 KB`） |
| `write_timeout` | `"15s"` | 响应写出超时 |
| `idle_timeout` | `"60s"` | Keep-Alive 空闲连接回收超时 |
| `log_level` | `"info"` | `debug` / `info` / `warn` / `error` |
| `log_format` | `"json"` | `json` 或 `text` |
| `access_log` | `true` | 是否打印请求日志（自动跳过 `/healthz` 与 `/_app/*` 静态资源） |
