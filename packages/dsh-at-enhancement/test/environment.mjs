import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after } from 'node:test'

// node --test runs this file's importer in its own process. Set HOME before
// loading the provider so even a bare ~ can only enumerate fixture data.
const cwd = process.cwd()
const root = mkdtempSync(join(tmpdir(), 'at-test-'))
after(() => {
  process.chdir(cwd)
  rmSync(root, { recursive: true, force: true })
})
function directory(name) {
  const path = join(root, name)
  mkdirSync(path)
  return path
}
const home = directory('home')
const temp = directory('tmp')
for (const key of Object.keys(process.env)) {
  if (!/^(PATH|SystemRoot|LANG|TZ)$/i.test(key)) delete process.env[key]
}
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, DSH_HOME: directory('dsh'), DSH_AGENTS_HOME: directory('agents'),
  TMPDIR: temp, TEMP: temp, TMP: temp, XDG_CACHE_HOME: directory('cache'), NO_PROXY: '*',
})
process.chdir(directory('work'))
