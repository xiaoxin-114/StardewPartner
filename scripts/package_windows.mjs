#!/usr/bin/env node
/**
 * Package StardewPartner pure-Node DSH plugin bundle for Windows release.
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

const INCLUDE_FILES = [
  'package.json',
  'cordis.patch.yml',
  'README.md',
  'setup.cmd',
  'run.cmd',
  'scripts/run_dsh.mjs',
  'docs/architecture-and-roadmap.md',
]
const INCLUDE_DIRS = ['src']

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name)
    const to = path.join(dst, entry.name)
    if (entry.isDirectory()) {
      copyTree(from, to)
    } else if (entry.isFile()) {
      fs.copyFileSync(from, to)
    }
  }
}

function main() {
  const rawTag = (process.argv[2] || PKG.version || '0.3.0').replace(/^v/, '')
  const distDir = path.join(ROOT, 'dist')
  const stageRoot = path.join(distDir, `stage-${rawTag}`)
  const bundleDir = path.join(stageRoot, 'StardewPartner')
  const zipPath = path.join(distDir, `StardewPartner-windows-plugin-${rawTag}.zip`)

  fs.rmSync(stageRoot, { recursive: true, force: true })
  fs.rmSync(zipPath, { force: true })
  fs.mkdirSync(bundleDir, { recursive: true })

  for (const rel of INCLUDE_FILES) {
    const src = path.join(ROOT, rel)
    if (!fs.existsSync(src)) throw new Error(`Missing release file: ${rel}`)
    const dst = path.join(bundleDir, rel)
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(src, dst)
  }
  for (const dir of INCLUDE_DIRS) {
    copyTree(path.join(ROOT, dir), path.join(bundleDir, dir))
  }

  let res
  if (process.platform === 'win32') {
    res = spawnSync(
      'powershell',
      ['-NoProfile', '-Command', `Compress-Archive -Path '${bundleDir}' -DestinationPath '${zipPath}' -Force`],
      { stdio: 'inherit' },
    )
  } else {
    res = spawnSync('zip', ['-r', '-q', zipPath, 'StardewPartner'], { cwd: stageRoot, stdio: 'inherit' })
  }
  fs.rmSync(stageRoot, { recursive: true, force: true })
  if (res.status !== 0) {
    throw new Error(`Failed to create zip archive (exit ${res.status})`)
  }
  console.log(zipPath)
}

main()
