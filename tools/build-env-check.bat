@echo off
setlocal
cd /d "%~dp0env-check"
set CARGO_NET_OFFLINE=true
cargo build --release
if errorlevel 1 (
  echo.
  echo [失败] 编译未通过，请检查上方的错误信息。
  pause
  exit /b 1
)
copy /y "target\release\envcheck.exe" "..\环境自检.exe" >nul
echo.
echo [完成] 已生成 ..\环境自检.exe
pause
