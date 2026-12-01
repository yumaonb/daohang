@echo off
chcp 65001 >nul
title 导航页本地测试

echo 正在启动服务...
echo 环境变量从当前目录的 .env 文件读取。
echo 启动后请在浏览器访问: http://localhost:8080
echo 按 Ctrl+C 可以停止服务
echo.

go run .
pause
