@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  py -3.14 -m venv .venv 2>nul
  if errorlevel 1 (
    python -c "import sys; raise SystemExit(sys.version_info[:2] != (3,14))"
    if errorlevel 1 (
      echo Python 3.14 is required. Install it and reopen the terminal.
      exit /b 1
    )
    python -m venv .venv
    if errorlevel 1 exit /b 1
  )
)
".venv\Scripts\python.exe" -m pip install -c requirements.lock .
if errorlevel 1 exit /b 1
where npx.cmd >nul 2>nul
if errorlevel 1 (
  echo Node.js 22+ is required for DeepSeek Harness ^(dsh^). Install Node.js and reopen the terminal.
  exit /b 1
)
if not exist "config.local.toml" (
  copy /y "config.example.toml" "config.local.toml" >nul
  if errorlevel 1 exit /b 1
)
echo Installed. Edit config.local.toml, then start run.cmd.
