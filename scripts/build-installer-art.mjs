// Runs scripts/build-installer-art.py with the first Python that has Pillow.
// Usage: npm run installer:art
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(root, 'scripts', 'build-installer-art.py')
const extra = process.argv.slice(2)

const venvPython =
  process.platform === 'win32'
    ? path.join(root, 'engine', '.venv', 'Scripts', 'python.exe')
    : path.join(root, 'engine', '.venv', 'bin', 'python')

const candidates = []
if (existsSync(venvPython)) candidates.push([venvPython, [script, ...extra]])
candidates.push(['python', [script, ...extra]])
candidates.push(['python3', [script, ...extra]])
candidates.push(['py', ['-3', script, ...extra]])

let missingPillow = false
for (const [cmd, args] of candidates) {
  const r = spawnSync(cmd, args, { stdio: 'inherit' })
  if (r.error && r.error.code === 'ENOENT') continue // interpreter not installed
  if (r.status === 0) process.exit(0)
  if (r.status === 3) {
    missingPillow = true // this Python has no Pillow, try the next one
    continue
  }
  process.exit(r.status ?? 1) // icon problem or real error: stop here
}

console.error(
  missingPillow
    ? 'No Python with Pillow found. Run:  python -m pip install pillow   then   npm run installer:art'
    : 'Python was not found. Install Python 3 (the engine already needs it) and run:  python -m pip install pillow',
)
process.exit(1)
