// Run on the development PC. Only node-pty must be installed for the server's ABI.
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const dir = 'out/ssh'
const { version, packages } = JSON.parse(await readFile('package-lock.json', 'utf8'))
await build({
  entryPoints: ['src/main/ssh/server.ts'], outfile: `${dir}/server.cjs`,
  platform: 'node', target: 'node22', bundle: true, external: ['node-pty'],
  alias: { electron: resolve('src/main/ssh/host.ts') },
})
const manifest = {
  name: 'pi-desktop-ssh', private: true, version,
  dependencies: { 'node-pty': packages['node_modules/node-pty'].version },
}
await writeFile(`${dir}/package.json`, JSON.stringify(manifest))
const locked = { '': manifest }
for (const key of ['node_modules/node-pty', 'node_modules/node-addon-api']) locked[key] = packages[key]
await writeFile(`${dir}/package-lock.json`, JSON.stringify({ name: manifest.name, version, lockfileVersion: 3, packages: locked }))
const files = ['server.cjs', 'package.json', 'package-lock.json']
await mkdir(`${dir}/resources`, { recursive: true })
for (const file of await readdir('resources')) {
  if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue
  files.push(`resources/${file}`)
  await copyFile(`resources/${file}`, `${dir}/resources/${file}`)
}
for (const locale of await readdir('resources/locales')) {
  const folder = `resources/locales/${locale}`
  await mkdir(`${dir}/${folder}`, { recursive: true })
  files.push(`${folder}/translation.json`)
  await copyFile(`${folder}/translation.json`, `${dir}/${folder}/translation.json`)
}
// The client compares this with the server's copy, so a helper from another build is updated before it connects.
const hash = createHash('sha256')
for (const file of files) hash.update(`${file}\0`).update(await readFile(`${dir}/${file}`)).update('\0')
await writeFile(`${dir}/build-id`, hash.digest('hex').slice(0, 32))
files.push('build-id')
execFileSync('tar', ['-czf', 'helper.tar.gz', ...files], { cwd: dir })
