#!/usr/bin/env node
/**
 * Single-process launcher for dsh-stardew-partner.
 * Verifies Node.js >= 24.9.0, initializes config.json if missing, and launches `dsh web` with our plugin bundle patch.
 */

import { spawn, spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ConfigManager } from '../src/config.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PATCH_PATH = path.join(ROOT, 'cordis.patch.yml')

function checkNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number)
  if (major < 24 || (major === 24 && minor < 9)) {
    console.error(`需要 Node.js >= 24.9.0（当前为 v${process.versions.node}），请先升级 Node.js。`)
    process.exit(1)
  }
}

function commandExists(cmd) {
  const probe = process.platform === 'win32'
    ? spawnSync('where', [cmd], { stdio: 'ignore' })
    : spawnSync('which', [cmd], { stdio: 'ignore' })
  return probe.status === 0
}

function main() {
  checkNodeVersion()

  const cfgMgr = new ConfigManager()
  const cfg = cfgMgr.get()
  console.log(`[stardew-partner] 配置文件：${cfgMgr.configPath}`)
  console.log(`[stardew-partner] 当前对话 temperature=${cfg.chat.temperature ?? '默认'}${cfg.chat.maxTokens ? `, maxTokens=${cfg.chat.maxTokens}` : ''}`)
  if (cfg.panel.enabled) {
    console.log(`[stardew-partner] 启动后可打开状态与配置面板：http://${cfg.panel.host}:${cfg.panel.port}`)
  }

  const extraArgs = process.argv.slice(2)
  const useShell = process.platform === 'win32'
  let bin
  let args

  if (commandExists('dsh')) {
    bin = 'dsh'
    args = ['web', '--patch', PATCH_PATH, ...extraArgs]
  } else if (commandExists('npx')) {
    bin = 'npx'
    args = ['-y', '@deepseek-ai/dsh', 'web', '--patch', PATCH_PATH, ...extraArgs]
  } else {
    console.error('未找到 `dsh` 或 `npx`，请先安装 Node.js 24.9+（自带 npm/npx）或全局安装 @deepseek-ai/dsh。')
    process.exit(1)
  }

  const child = spawn(bin, args, {
    cwd: ROOT,
    stdio: 'inherit',
    shell: useShell,
    env: { STARDEW_AUTO_CREATE_SESSION: '1', ...process.env },
  })

  const forwardSignal = (sig) => {
    if (!child.killed) child.kill(sig)
  }
  process.on('SIGINT', () => forwardSignal('SIGINT'))
  process.on('SIGTERM', () => forwardSignal('SIGTERM'))

  child.on('exit', (code, signal) => {
    if (signal) process.exit(1)
    process.exit(code ?? 0)
  })
}

main()
