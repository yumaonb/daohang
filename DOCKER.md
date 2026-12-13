# 本项目 Docker 镜像打包（AI 操作指引）

默认按**打包环境没有 Docker**处理。目标平台为 `linux/arm/v7`，镜像标签为 `daohang:armv7`。

在仓库根目录的 PowerShell 执行：

```powershell
.\scripts\build-armv7-image.ps1
```

需要 Go 1.23.0+（Windows x64）、`tar.exe`，并能访问 GitHub 和 Docker Hub。默认产物为 `dist\daohang-armv7-image.tar.gz`；可用 `-OutputPath` 指定路径。若目标文件已存在，默认拒绝覆盖；只有用户明确要求时才使用 `-Force`。

脚本本地交叉编译 Go 程序并组装 Docker 镜像归档，不依赖 Docker、WSL 或云构建。组装逻辑在 `scripts/armv7-image-builder/main.go`；纯配置 History 项必须标记为 `empty_layer: true`，并确保非空 History 数与镜像层数一致。Dockerfile 运行配置或依赖变化时同步检查更新。完成后确认脚本成功、归档存在且非空，并记录 SHA-256；无 Docker 时不声称已完成导入或设备运行验证。
