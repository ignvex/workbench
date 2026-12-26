# Workbench

基于 Go 和 TS 实现的用户侧计算工作台。

## 工具清单（5 类 28 项）

- **数据与文本**：JSON 格式化、配置格式转换、正则测试、文本对比、文本工作区、JSON 工作区、表格工作区、运维工作区、识别与处理流水线
- **编码与安全**：编码转换、Protobuf / PBF 查看器、哈希计算、JWT 解析与验签、安全与文件检查
- **图片与二维码**：图片格式转换、图片压缩、图片 Base64、二维码生成、二维码识别、媒体工作区
- **数值与时间**：世界时钟、数值实验室、程序员计算器、时间转换、UUID 生成
- **前端设计**：前端设计工作区、颜色转换、字体预览

## 1. 快速安装/更新

以 `root` 用户直接执行（非 root 用户在 `bash` 前加 `sudo`）：

```bash
# 安装
curl -fsSL https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh | bash -s -- install

# 更新
curl -fsSL https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh | bash -s -- update
```

补充参数

```bash
# 首次安装指定端口或直接开放监听（仅限 install）
curl -fsSL https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh | bash -s -- install --port 9000
curl -fsSL https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh | bash -s -- install --addr 0.0.0.0:8080

# 更新/切换到指定版本（如 v0.1.1），或秒级回滚到上一版
curl -fsSL https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh | bash -s -- update v0.1.1
/root/workbench/workbench.sh update --rollback

# 若服务器访问 GitHub 较慢，可临时指定加速前缀（仍会校验原始 SHA256SUMS）
GH_PROXY=https://ghfast.top bash -c "$(curl -fsSL https://ghfast.top/https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh)" _ update
```

将脚本保存至本地

```bash
curl -fsSL -o /root/workbench.sh https://raw.githubusercontent.com/ignvex/workbench/main/workbench.sh
chmod +x /root/workbench.sh
/root/workbench.sh install   # 安装
/root/workbench.sh update    # 更新
```

## 2. 便捷操作

```bash
wb doctor                       # 自检配置、/healthz 探针、实时进程 RSS 内存与目录磁盘占用
wb status                       # 查看 systemd 服务状态
wb logs -f                      # 日志
/root/workbench/workbench.sh update  # 更新
wb update --from /root          # 离线模式：将新二进制放到 /root
wb update --rollback            # 秒级回滚至上一版二进制
wb uninstall                    # 卸载 systemd 服务（保留 /root/workbench）
wb uninstall --purge            # 卸载并删除 /root/workbench
```
