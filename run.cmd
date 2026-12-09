@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24.9+ is required. Please install Node.js 24.9 or newer first.
  exit /b 1
)
node scripts\run_dsh.mjs %*
