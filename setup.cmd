@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24.9+ is required. Please install Node.js 24.9 or newer first.
  exit /b 1
)
node -e "const [maj,min]=process.versions.node.split('.').map(Number); if(maj<24||(maj===24&&min<9)){console.error('Need Node.js >= 24.9.0, got v'+process.versions.node); process.exit(1);} console.log('Node.js v'+process.versions.node+' OK');"
if errorlevel 1 exit /b 1
node -e "import('./src/config.mjs').then(m => { const cm = new m.ConfigManager(); console.log('Initialized config:', cm.configPath); })"
if errorlevel 1 exit /b 1
echo Setup complete. Next run run.cmd to launch DSH with StardewPartner plugin.
