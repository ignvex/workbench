.PHONY: help dev-api dev-web web embed build test race vet fmt clean lint units sec

BINARY  := dist/workbench
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo 1.0.0)
COMMIT  ?= $(shell git rev-parse --short HEAD 2>/dev/null || echo none)
DATE    ?= $(shell date -u +%Y-%m-%dT%H:%M:%SZ)
LDFLAGS := -s -w \
	-X main.version=$(VERSION) \
	-X main.commit=$(COMMIT) \
	-X main.buildTime=$(DATE)

help:
	@grep -E '^[a-z-]+:.*?## .*$$' $(MAKEFILE_LIST) | awk 'BEGIN{FS=":.*?## "};{printf "  %-12s %s\n", $$1, $$2}'

dev-api: ## 启动后端开发服务（:8080，前端交给 Vite）
	go run . serve -dev

dev-web: ## 启动前端 Vite 开发服务（:5173，代理 /api 到 :8080）
	pnpm --dir web dev

web: ## 构建前端并生成 .gz 预压缩产物
	@if [ ! -x web/node_modules/.bin/vite ]; then pnpm --dir web install --frozen-lockfile; fi
	./web/node_modules/.bin/tsc --project web/tsconfig.json --noEmit
	node web/scripts/clean-dist.mjs
	./web/node_modules/.bin/vite build web
	node web/scripts/precompress-dist.mjs
	node web/scripts/check-dist.mjs

embed: ## 将 systemd 单元与默认配置重新内嵌进 deploy/wb.sh
	@bash scripts/embed.sh

build: web ## 交叉编译 linux/amd64 单静态二进制，输出 dist/workbench + dist/wb.sh + dist/workbench.sh
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -a -trimpath -ldflags "$(LDFLAGS)" -o $(BINARY) .
	@grep -qa "_app/" $(BINARY) || { echo "error: 前端产物未成功嵌入二进制"; exit 1; }
	@bash scripts/embed.sh --check >/dev/null
	@install -m 0755 deploy/wb.sh dist/wb.sh
	@install -m 0755 workbench.sh dist/workbench.sh
	@ls -lh dist/
	@echo "    部署：把 dist/workbench 与 dist/wb.sh 传到服务器 /root，执行 bash /root/wb.sh -y"
	@echo "    或使用一键在线脚本：bash workbench.sh install | update"

test: ## 运行 Go 后端单测与前端 8 组工具算法单测
	go test -count=1 ./...
	@if [ ! -x web/node_modules/.bin/vite ]; then pnpm --dir web install --frozen-lockfile; fi
	cd web && node scripts/test-qr-tables.mjs && node scripts/test-tools-registry.mjs && \
		node scripts/test-codec.mjs && node scripts/test-protobuf.mjs && \
		node scripts/test-time.mjs && node scripts/test-diff.mjs && \
		node scripts/test-jwt.mjs && node scripts/test-qrscan.mjs && \
		node scripts/test-tools-design.mjs && node scripts/test-tools-security.mjs && \
		node scripts/test-tools-text-workspace.mjs && node scripts/test-tools-media.mjs && \
		node scripts/test-tools-json-workspace.mjs && node scripts/test-tools-table.mjs && \
		node scripts/test-tools-ops.mjs && node scripts/test-tools-assist.mjs

race: ## 运行并发竞态检测
	go test -race -count=1 ./...

vet: ## Go 与 TypeScript 静态类型检查
	go vet ./...
	./web/node_modules/.bin/tsc --project web/tsconfig.json --noEmit

fmt: ## 格式化 Go 源码
	gofmt -l -w .

clean: ## 清理构建产物（保留 web/dist/.gitkeep）
	rm -rf bin/ dist/
	node web/scripts/clean-dist.mjs

lint: ## 全套代码规范检查（shell 语法、内嵌同步、gofmt、vet、行宽、函数长度、import 分组、TS strict）
	@echo "== shell scripts =="
	@bash -n workbench.sh && bash -n deploy/wb.sh && bash scripts/embed.sh --check
	@echo "== gofmt =="
	@unformatted=$$(gofmt -l . 2>/dev/null | grep -v node_modules || true); \
	  if [ -n "$$unformatted" ]; then echo "$$unformatted"; exit 1; fi; echo "  OK"
	@echo "== go vet =="
	@go vet ./... && echo "  OK"
	@echo "== deadcode =="
	@if command -v deadcode >/dev/null; then deadcode -test ./... || exit 1; \
	  else echo "  (未安装，跳过)"; fi
	@echo "== 超长行 (>120) =="
	@bad_lines=$$(for f in $$(find . -name '*.go' -not -path './web/*' -not -name '*_test.go'); do \
	  awk -v F="$$f" 'length>120 {printf "%s:%d (%d)\n", F, FNR, length}' "$$f"; done); \
	  if [ -n "$$bad_lines" ]; then echo "$$bad_lines"; exit 1; fi; echo "  OK"
	@echo "== 超长函数 (>80 行) =="
	@python3 scripts/check-gofunc.py
	@echo "== import 分组 =="
	@python3 scripts/check-goimports.py
	@echo "== TypeScript strict =="
	@./web/node_modules/.bin/tsc --project web/tsconfig.json --noEmit && echo "  OK"

sec: ## 安全扫描（gosec medium+ 零告警）
	@command -v gosec >/dev/null || { echo "  未安装 gosec"; exit 1; }
	@gosec -quiet -severity=medium -exclude=G104 -fmt=text ./...

units: ## 校验 systemd 单元语法与安全加固评分
	@if ! command -v systemd-analyze >/dev/null || [ ! -d /run/systemd/system ] || [ ! -w /run ]; then \
	  echo "  (当前非可写运行态 systemd 环境，跳过 systemd-analyze)"; \
	else \
	  echo "== 单元语法 =="; \
	  out=$$(systemd-analyze verify deploy/*.service 2>&1 \
	    | grep -v "is not executable: No such file" \
	    | grep -v "No such file or directory" || true); \
	  if [ -n "$$out" ]; then echo "$$out"; exit 1; fi; echo "  OK"; \
	  echo "== 加固评分 =="; \
	  systemd-analyze security --offline=yes deploy/workbench.service 2>&1 \
	    | grep "Overall exposure level"; \
	fi
