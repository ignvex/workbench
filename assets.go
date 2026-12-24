package main

import (
	"embed"
	"io/fs"
)

// all:web/dist 把前端构建产物及预压缩 .gz 文件嵌进二进制只读段。
//
// 仓库里提交 web/dist/.gitkeep 作为占位，保证全新 clone 尚未构建前端时
// `go test ./...` 与 `go build` 也能正常通过。
//
//go:embed all:web/dist
var webFS embed.FS

func webAssets() fs.FS {
	sub, err := fs.Sub(webFS, "web/dist")
	if err != nil {
		return nil
	}
	return sub
}
