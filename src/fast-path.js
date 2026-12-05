import { lstatSync } from 'node:fs'
import { delimiter, extname, isAbsolute, relative, resolve, sep } from 'node:path'

const safeFields = ['command', 'description', 'timeoutMs', 'workdir', 'run_in_background']
const textExtensions = new Set([
  '.c', '.cc', '.cpp', '.cs', '.css', '.go', '.h', '.hpp', '.html', '.java', '.js', '.jsx',
  '.kt', '.md', '.mjs', '.cjs', '.php', '.ps1', '.py', '.rb', '.rs', '.sh', '.sql',
  '.swift', '.ts', '.tsx', '.txt', '.vue',
])
const textNames = /^(?:readme|license|changelog|makefile|dockerfile|package\.json|tsconfig\.json)$/i
const privateName = /(?:secret|credential|password|passwd|token|id_(?:rsa|ed25519)|\.env(?:$|\.)|\.npmrc|\.netrc|^config$)/i
const deviceName = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i
const regularFileLimit = 256 * 1024

function shellWords(command, shell) {
  if (command.length > 2048 || /[^\u0020-\u007e]/u.test(command)) return
  const token = shell === 'pwsh'
    ? /(?:'[^'\x60$]*'|"[^"\x60$]*"|[A-Za-z0-9_.:/\\=+,%-]+)/y
    : /(?:'[^']*'|"[^"\\$!\x60]*"|[A-Za-z0-9_.:/=+,%-]+)/y
  const source = command.trim()
  const words = []
  let position = 0
  while (position < source.length) {
    token.lastIndex = position
    const match = token.exec(source)
    if (!match || (token.lastIndex !== source.length && source[token.lastIndex] !== ' ')) return
    const raw = match[0]
    const quoted = raw[0] === "'" || raw[0] === '"'
    if (quoted && (words.length === 0 || shell === 'pwsh' && raw[1] === '-')) return
    words.push(quoted ? raw.slice(1, -1) : raw)
    if (words.length > 24) return
    position = token.lastIndex
    while (source[position] === ' ') position += 1
  }
  return words
}

function inside(root, value) {
  const tail = relative(root, value)
  return tail !== '..' && !tail.startsWith('..' + sep) && !isAbsolute(tail)
}

function literalPath(value, base) {
  if (typeof value !== 'string' || value === '-' || value.startsWith('-')
    || !/^[A-Za-z0-9_ .:/\\+-]+$/u.test(value)
    || (sep !== '\\' && value.includes('\\'))) return
  const absoluteDrive = sep === '\\' && /^[A-Za-z]:[\\/]/.test(value)
  const pathname = absoluteDrive ? value.slice(2) : value
  if (pathname.includes(':') || /^[\\/]{2}/.test(pathname)) return
  const parts = pathname.split(/[\\/]/).filter(part => part !== '' && part !== '.')
  if (parts.some(part => part.startsWith('.') || /[. ]$/.test(part)
    || deviceName.test(part) || privateName.test(part))) return
  return resolve(base, value)
}

function checkPath(root, path, kind) {
  if (!path || !inside(root, path)) return false
  try {
    let current = root
    let info = lstatSync(root, { throwIfNoEntry: false })
    if (!info?.isDirectory() || info.isSymbolicLink()) return false
    const parts = relative(root, path).split(sep).filter(Boolean)
    for (const part of parts) {
      if (!info.isDirectory() || part.startsWith('.') || privateName.test(part)) return false
      current = resolve(current, part)
      info = lstatSync(current, { throwIfNoEntry: false })
      if (!info) return kind === 'probe'
      if (info.isSymbolicLink()) return false
    }
    if (kind === 'directory') return info.isDirectory()
    const regular = info.isFile() && info.nlink === 1
    if (kind === 'item' || kind === 'probe') return info.isDirectory() || regular
    const leaf = parts.at(-1) ?? ''
    return regular && info.size <= regularFileLimit
      && (textNames.test(leaf) || textExtensions.has(extname(leaf).toLowerCase()))
  } catch {
    return false
  }
}

function boundedCount(value) {
  return typeof value === 'string' && /^[1-9]\d{0,3}$/.test(value) && Number(value) <= 2000
}

function powershellRule(command, args, path) {
  const name = command.toLowerCase().replace(/^microsoft\.powershell\.(?:management|utility)\\/, '')
  if (['pwd', 'gl', 'get-location'].includes(name) && args.length === 0) return 'location'
  if (name === 'get-date' && args.length === 0) return 'datetime'
  const kind = {
    'get-childitem': 'directory', gci: 'directory', ls: 'directory', dir: 'directory',
    'get-item': 'item', gi: 'item', 'test-path': 'probe', 'get-filehash': 'hash',
    'get-content': 'file', gc: 'file', cat: 'file', type: 'file',
  }[name]
  if (typeof kind !== 'string') return
  const flags = new Set()
  let target
  for (let i = 0; i < args.length; i += 1) {
    const value = args[i]
    const flag = value.toLowerCase()
    if (!flag.startsWith('-')) {
      if (target !== undefined) return
      target = value
      continue
    }
    if (flags.has(flag)) return
    flags.add(flag)
    if (flag === '-literalpath' || flag === '-path') {
      if (target !== undefined || i + 1 >= args.length) return
      target = args[++i]
    } else if (kind === 'directory' && ['-name', '-file', '-directory'].includes(flag)) {
      continue
    } else if (kind === 'file' && flag === '-raw') {
      continue
    } else if (kind === 'file' && ['-totalcount', '-head', '-tail'].includes(flag) && boundedCount(args[i + 1])) {
      i += 1
    } else if (kind === 'hash' && flag === '-algorithm'
      && ['sha256', 'sha384', 'sha512'].includes(args[i + 1]?.toLowerCase())) {
      i += 1
    } else if (kind === 'probe' && flag === '-pathtype'
      && ['any', 'leaf', 'container'].includes(args[i + 1]?.toLowerCase())) {
      i += 1
    } else {
      return
    }
  }
  if (kind !== 'directory' && target === undefined) return
  if (path(target ?? '.', kind === 'hash' ? 'file' : kind)) {
    return { directory: 'list', file: 'read', item: 'metadata', probe: 'probe', hash: 'hash' }[kind]
  }
}

function bashRule(name, args, path) {
  if (name === 'pwd' && (args.length === 0 || args.length === 1 && ['-L', '-P'].includes(args[0]))) return 'location'
  if (name === 'command' && args[0] === '-v' && args.length === 2 && /^[A-Za-z][A-Za-z0-9_.-]*$/.test(args[1])) return 'lookup'
  if (name === 'ls') {
    const names = args.filter(arg => !/^-[1dlh]+$/.test(arg) && arg !== '--')
    if ((names.length ? names : ['.']).every(value => path(value, 'item'))) return 'list'
  }
  if (name === 'stat' && args.length > 0 && args.every(arg => path(arg, 'item'))) return 'metadata'
  if (name === 'test' && ['-e', '-d', '-f'].includes(args[0]) && args.length === 2 && path(args[1], 'probe')) return 'probe'
  if (['cat', 'head', 'tail', 'wc'].includes(name)) {
    let files = args
    if (['head', 'tail'].includes(name) && args[0] === '-n' && boundedCount(args[1])) files = args.slice(2)
    if (name === 'wc' && /^-[clmw]+$/.test(args[0] ?? '')) files = args.slice(1)
    if (files[0] === '--') files = files.slice(1)
    if (files.length && files.every(file => path(file, 'file'))) return 'read'
  }
}

function commonRule(name, args, path) {
  const options = args.join(' ')
  if (name === 'git') {
    if (args.some(arg => arg.includes(' '))) return
    if (['--version', 'rev-parse --show-toplevel', 'rev-parse --is-inside-work-tree',
      'rev-parse HEAD', '--no-pager branch --show-current', 'symbolic-ref --short HEAD'].includes(options)) return 'git-metadata'
    if (/^--no-pager --no-lazy-fetch log --no-show-signature --oneline(?: -[1-9]\d?)?$/.test(options)) return 'git-log'
    if (/^--no-pager --no-lazy-fetch diff --cached --no-ext-diff --no-textconv --ignore-submodules=all --(?:stat|name-only|name-status)$/.test(options)) return 'git-index'
  }
  if (name !== 'rg') return
  const offset = args[0] === '--no-config' ? 1 : process.env.RIPGREP_CONFIG_PATH === undefined ? 0 : -1
  if (offset < 0) return
  const rest = args.slice(offset)
  if (rest[0] === '--files' && rest.slice(1).every(value => path(value, 'directory'))) return 'search-files'
  const patternIndex = rest.findIndex(value => ![
    '-n', '-i', '-F', '-l', '-S', '--line-number', '--ignore-case', '--fixed-strings', '--files-with-matches',
  ].includes(value))
  const search = rest[patternIndex] === '--' ? patternIndex + 1 : patternIndex
  const pattern = rest[search]
  if (search >= 0 && pattern && !pattern.startsWith('-') && pattern.length <= 256
    && rest.length > search + 1 && rest.slice(search + 1).every(value => path(value, 'file'))) return 'search-text'
}

// A project-local executable or relative PATH entry can change what a
// harmless-looking command actually runs. Leave those environments to review.
function hasWorkspaceSearchPath(root) {
  return (process.env.PATH ?? '').split(delimiter).some(entry => {
    const path = entry.replace(/^"|"$/g, '')
    return !isAbsolute(path) || inside(root, path)
  })
}

export function matchFastPath(config, shell, args, scope) {
  if (!Object.keys(args).every(key => safeFields.includes(key))
    || (args.run_in_background !== undefined && args.run_in_background !== false)
    || (args.workdir !== undefined && typeof args.workdir !== 'string')
    || !isAbsolute(scope.cwd) || !isAbsolute(scope.workspaceRoot)) return
  const cwd = args.workdir === undefined ? scope.cwd : literalPath(args.workdir, scope.cwd)
  const root = scope.workspaceRoot
  if (!checkPath(root, cwd, 'directory')) return
  if (config.allowed.get(shell)?.has(args.command)) return 'custom-exact'
  if (config.allowed.has(shell)) return
  const words = shellWords(args.command, shell)
  if (!words?.length) return
  const [command, ...rest] = words
  const name = shell === 'pwsh' ? command.toLowerCase() : command
  const path = (value, kind) => checkPath(root, literalPath(value, cwd), kind)
  if (['git', 'rg'].includes(name) || shell === 'bash' && ['ls', 'stat', 'cat', 'head', 'tail', 'wc'].includes(name)) {
    if (hasWorkspaceSearchPath(root)) return
    if (sep === '\\') {
      // Native Windows executables can also be shadowed from the current directory.
      try {
        if (['', '.exe', '.com', '.cmd', '.bat', '.ps1'].some(ext =>
          lstatSync(resolve(cwd, name + ext), { throwIfNoEntry: false }))) return
      } catch {
        return
      }
    }
  }
  return commonRule(name, rest, path)
    ?? (shell === 'pwsh' ? powershellRule(name, rest, path) : bashRule(name, rest, path))
}
