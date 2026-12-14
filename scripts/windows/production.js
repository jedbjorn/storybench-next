// Run from the installer with verified downloads in its temporary directory.
// Only native Windows binaries go on the Storybench PATH.
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdirSync, cpSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { prepareProduction } from '../../lib/production-tools.js'
import { runtimeEnv } from '../../lib/platform.js'

const app = resolve(dirname(process.execPath), '..')
const tools = join(app, 'media/production')
const downloads = process.argv[2]
const log = join(tools, 'setup.log')
mkdirSync(tools, { recursive: true })
writeFileSync(log, 'Preparing production tools.\n')
const progress = (line) => appendFileSync(log, line + '\n')
const run = (file, args, env = process.env) => {
  progress(file + ' ' + args.join(' '))
  execFileSync(file, args, {
    cwd: downloads,
    env,
    windowsHide: true,
    timeout: 1200000,
    maxBuffer: 8 * 1024 * 1024
  })
}
try {
  const tar = join(process.env.SystemRoot, 'System32/tar.exe')
  const uv = join(tools, 'uv')
  mkdirSync(uv, { recursive: true })
  run(tar, ['-xf', 'uv.zip', '-C', uv])
  const python = join(tools, 'python')
  run(join(uv, 'uv.exe'), ['venv', '--allow-existing', '--python', '3.12', python])
  run(join(uv, 'uv.exe'), ['pip', 'install', '--python', join(python, 'Scripts/python.exe'), 'Pillow'])
  run(tar, ['-xf', 'msys2.tar.xz'])
  const bash = join(downloads, 'msys64/usr/bin/bash.exe')
  const env = { ...process.env, MSYSTEM: 'UCRT64', HOME: '/tmp' }
  // A noninteractive login may skip MSYS2's first-run keyring setup.
  run(bash, ['-lc', 'pacman-key --init && pacman-key --populate msys2'], env)
  run(
    bash,
    [
      '-lc',
      'pacman -Sy --noconfirm --needed mingw-w64-ucrt-x86_64-{librsvg,fontconfig,imagemagick,tesseract-ocr}'
    ],
    env
  )
  const native = join(tools, 'ucrt64')
  const data = join(native, 'share/tessdata')
  mkdirSync(data, { recursive: true })
  // The installer can repair an existing installation in place.
  cpSync(join(downloads, 'msys64/ucrt64'), native, { recursive: true })
  copyFileSync(join(downloads, 'eng.traineddata'), join(data, 'eng.traineddata'))
  await prepareProduction(join(app, 'ai-plugins/plugins/windows'), runtimeEnv(), progress)
  writeFileSync(log, 'Production checks passed.\n')
} catch (error) {
  progress(error.message)
  process.exitCode = 1
}
