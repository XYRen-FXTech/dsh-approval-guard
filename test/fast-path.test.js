import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import { resolveConfig } from '../src/config.js'
import { matchFastPath } from '../src/fast-path.js'

async function project() {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-fast-path-'))
  const root = join(parent, 'project')
  await mkdir(join(root, 'src'), { recursive: true })
  await mkdir(join(parent, 'outside'))
  await writeFile(join(root, 'README.md'), 'Project readme\n')
  await writeFile(join(root, 'src', 'hello world.js'), 'export const hello = 1\n')
  await writeFile(join(root, '.env'), 'DUMMY_VALUE=fixture')
  await writeFile(join(root, 'src', 'large.txt'), Buffer.alloc(300 * 1024))
  await writeFile(join(parent, 'outside', 'readme.md'), 'Outside text\n')
  await symlink(join(parent, 'outside'), join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  return { root, close: () => rm(parent, { recursive: true, force: true }) }
}

test('default rules cover common literal PowerShell and Bash reads and queries', async () => {
  const { root, close } = await project()
  try {
    const config = resolveConfig()
    const scope = { cwd: root, workspaceRoot: root }
    const cases = [
      ['pwsh', 'Get-Location', 'location'],
      ['pwsh', 'Get-Date', 'datetime'],
      ['pwsh', 'Get-ChildItem -Name', 'list'],
      ['pwsh', 'dir -LiteralPath src -File', 'list'],
      ['pwsh', "Get-Content -LiteralPath 'src/hello world.js' -TotalCount 40", 'read'],
      ['pwsh', 'Get-Item README.md', 'metadata'],
      ['pwsh', 'Get-FileHash -LiteralPath README.md -Algorithm SHA256', 'hash'],
      ['pwsh', 'Test-Path -LiteralPath src/pending.js -PathType Leaf', 'probe'],
      ['pwsh', 'git rev-parse --show-toplevel', 'git-metadata'],
      ['pwsh', 'git --no-pager --no-lazy-fetch log --no-show-signature --oneline -10', 'git-log'],
      ['pwsh', 'rg --no-config --files src', 'search-files'],
      ['bash', 'pwd -P', 'location'],
      ['bash', 'command -v python', 'lookup'],
      ['bash', 'ls -lh src', 'list'],
      ['bash', 'head -n 20 README.md', 'read'],
      ['bash', 'tail -n 4 README.md', 'read'],
      ['bash', 'wc -l README.md', 'read'],
      ['bash', 'stat README.md', 'metadata'],
      ['bash', 'test -f README.md', 'probe'],
      ['bash', "rg --no-config -n -F -- hello 'src/hello world.js'", 'search-text'],
    ]
    for (const [tool, command, expected] of cases) {
      assert.equal(matchFastPath(config, tool, { command }, scope), expected, command)
    }
    assert.equal(matchFastPath(config, 'pwsh', { command: 'Get-Location', workdir: 'src' }, scope), 'location')
  } finally {
    await close()
  }
})

test('default rules hand dynamic, unsafe, unbounded and out-of-scope variants to review', async () => {
  const { root, close } = await project()
  try {
    const config = resolveConfig()
    const scope = { cwd: root, workspaceRoot: root }
    const cases = [
      ['pwsh', 'Get-Location; Get-Date'],
      ['pwsh', 'Get-ChildItem -Recurse'],
      ['pwsh', 'Get-ChildItem -Force'],
      ['pwsh', 'Get-Content -Wait README.md'],
      ['pwsh', "Get-Content '-LiteralPath' README.md"],
      ['pwsh', 'Get-Content .env'],
      ['pwsh', 'Get-Content src/large.txt'],
      ['pwsh', 'Get-Content linked/readme.md'],
      ['pwsh', 'Get-Content ../outside/readme.md'],
      ['pwsh', 'Get-ChildItem Env:'],
      ['pwsh', 'Get-Content README.md:stream'],
      ['pwsh', 'Get-Content CON.txt'],
      ['pwsh', 'Get-ChildItem -Path src/*.js'],
      ['pwsh', 'Get-Content "$env:USERPROFILE"'],
      ['pwsh', 'git status --short'],
      ['pwsh', "git 'rev-parse --show-toplevel'"],
      ['pwsh', 'git --no-pager diff --ext-diff'],
      ['pwsh', 'git fetch --all'],
      ['bash', 'head README.md > result.txt'],
      ['bash', 'tail -f README.md'],
      ['bash', 'cat "$(pwd)"'],
      ['bash', 'cat README.md | head'],
      ['bash', 'ls -la'],
      ['bash', 'rg --no-config --pre agent-helper hello README.md'],
      ['bash', 'rg --no-config -n hello src'],
      ['bash', 'rg --no-config --files linked'],
      ['bash', 'npm test'],
    ]
    for (const [tool, command] of cases) {
      assert.equal(matchFastPath(config, tool, { command }, scope), undefined, command)
    }
    for (const args of [{ workdir: 'linked' }, { workdir: '../outside' }, { sandbox_permissions: 'danger-full-access' }, { run_in_background: true }]) {
      assert.equal(matchFastPath(config, 'pwsh', { command: 'Get-Location', ...args }, scope), undefined)
    }
    const oldPath = process.env.PATH
    const oldRgConfig = process.env.RIPGREP_CONFIG_PATH
    try {
      process.env.PATH = [root, oldPath].join(delimiter)
      assert.equal(matchFastPath(config, 'pwsh', { command: 'git --version' }, scope), undefined)
      process.env.PATH = oldPath
      process.env.RIPGREP_CONFIG_PATH = 'fixture.conf'
      assert.equal(matchFastPath(config, 'pwsh', { command: 'rg --files' }, scope), undefined)
      assert.equal(matchFastPath(config, 'pwsh', { command: 'rg --no-config --files' }, scope), 'search-files')
    } finally {
      if (oldPath === undefined) delete process.env.PATH
      else process.env.PATH = oldPath
      if (oldRgConfig === undefined) delete process.env.RIPGREP_CONFIG_PATH
      else process.env.RIPGREP_CONFIG_PATH = oldRgConfig
    }
  } finally {
    await close()
  }
})

test('a per-shell literal allowlist replaces the defaults only for that shell', async () => {
  const { root, close } = await project()
  try {
    const config = resolveConfig({ allowCommands: { pwsh: ['Write-Output fixed'] } })
    const scope = { cwd: root, workspaceRoot: root }
    assert.equal(matchFastPath(config, 'pwsh', { command: 'Write-Output fixed' }, scope), 'custom-exact')
    assert.equal(matchFastPath(config, 'pwsh', { command: 'Get-Location' }, scope), undefined)
    assert.equal(matchFastPath(config, 'bash', { command: 'pwd' }, scope), 'location')
  } finally {
    await close()
  }
})
