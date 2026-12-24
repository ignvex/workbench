# AGENTS.md — Workbench 工作约定

给在此仓库工作的 AI agent 与维护者的工程约定。用户面向的安装与配置说明见 `README.md`。

## 项目边界与部署前提

- **纯本地计算、纯无状态**：所有开发工具必须在浏览器端本地完成计算，禁止向第三方发起网络请求，后端不引入数据库或文件上传落盘。
- **1C2G / 20G 服务器约束**：
  - 后端坚持使用 **Go 标准库**（`go.mod` 零第三方依赖），静态资源在构建期预生成 `.gz`，不在请求路径动态创建 `gzip.Writer` 或重复分配 HTML 切片。
  - 前端新增工具必须走 `web/src/tools/registry.ts` 的动态 `import()` 懒加载，禁止在首屏静态导入工具实现，且所有工具必须在 `unmount()` 中释放定时器、`Blob URL`、`ImageBitmap`、离屏 `Canvas` 宽高与媒体轨道。
  - 严格遵守 CSP `script-src 'self'; style-src 'self'`，禁止内联脚本、内联样式及内联事件属性。

## 常用命令与提交门禁

```bash
make embed   # 修改 deploy/workbench.service、deploy/Caddyfile.example 或 config.example.json 后同步进 deploy/wb.sh
make lint    # Shell 语法、内嵌段一致性、gofmt、go vet、Go 行宽(<=120)/函数长度(<=80)/导入分组、前端 tsc --noEmit
make test    # Go 单测 + 前端 8 组工具与注册表单测
make race    # Go -race 并发测试
make build   # 构建前端 + 预压缩 + 交叉编译 linux/amd64 单二进制至 dist/
```

每次提交前必须确保 `make lint`、`make test`、`make race`、`make build` 全绿。

## 安装脚本内嵌段

`deploy/wb.sh` 末尾 `: <<'WB_EMBEDDED'` 之后的内容由 `scripts/embed.sh` 自动生成，**切勿手改内嵌段**：修改对应源文件后执行 `make embed`。

## 提交规范

- 遵循 IGN Git 规范：`<type>(<scope>): <English imperative description>`，标题与正文统一使用英文；代码注释与文档使用中文。
