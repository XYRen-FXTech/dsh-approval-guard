import { realpathSync, statSync } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const sensitive = /-----BEGIN [^-]*(?:PRIVATE KEY|PGP PRIVATE KEY)|\b(?:authorization\s*[:=]\s*["']?(?:basic|bearer)\s+\S+|bearer\s+[\w.~+/=-]{12,}|(?:[\w.-]*(?:api[_-]?key|access[_-]?token|password|passwd|client[_-]?secret|private[_-]?key))["']?\s*[:=]\s*["']?\S+|(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[A-Za-z0-9_-]{16,})|--(?:password|token|api-key)(?:\s|=)\S/i

export function hasLikelySecret(text) {
  return sensitive.test(text)
}

// Use only this Session's direct, human-sourced text. An agent's child prompt
// can also carry a user label, so delegated Sessions require human review.
export function authorizationContext(session, maxBytes) {
  const messages = []
  let bytes = 0
  let omitted = false
  let latestComplete = false
  if (session.header?.origin === 'subagent') return { messages, omitted: true, latestComplete }
  for (const event of session.snapshotEvents().toReversed()) {
    if (event.type !== 'user/message' || event.data.source?.kind !== 'user' || !session.isOwnSeq(event.seq)) continue
    const blocks = event.data.content
    const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('\n')
    const complete = blocks.every(block => block.type === 'text') && !!text.trim() && !hasLikelySecret(text)
    const size = Buffer.byteLength(JSON.stringify(text))
    const fits = bytes + size <= maxBytes && messages.length < 12
    if (messages.length === 0 && !omitted) latestComplete = complete && fits
    if (!complete || !fits) {
      omitted = true
      if (!fits) break
      continue
    }
    messages.push(text)
    bytes += size
  }
  return { messages: messages.reverse(), omitted, latestComplete }
}

const scriptExtensions = new Set(['.ps1', '.sh', '.bash', '.py', '.js', '.mjs', '.cjs', '.ts', '.rb'])
const scriptLike = /\.(?:ps1|sh|bash|py|[cm]?js|ts|rb)(?=$|[\s'";|&])/i
const interpreter = /^(?:(?:&|\.)\s+|(?:python(?:3)?|py|node|bun|bash|sh|ruby)\s+|(?:pwsh|powershell)(?:\.exe)?\s+-file\s+)/i

function literalScript(command) {
  const operand = command.trim().replace(interpreter, '')
  const match = /^(?:'([^']+)'|"([^"$\x60]+)"|([^'"$&;|\s\x60]+))(?=$|\s)/.exec(operand)
  const path = match?.slice(1).find(Boolean)
  return path && !/[\u0000-\u001f*?<>|]/u.test(path) && scriptExtensions.has(extname(path).toLowerCase()) ? path : undefined
}

function isInside(root, candidate) {
  const remainder = relative(root, candidate)
  return remainder !== '..' && !remainder.startsWith('..' + sep) && !isAbsolute(remainder)
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs
}

export async function scriptContext(command, cwd, workspaceRoot, maxBytes, signal) {
  if (!scriptLike.test(command)) return { status: 'not_detected' }
  const requested = literalScript(command)
  if (!requested || maxBytes === 0) return { status: 'unavailable' }

  let handle
  try {
    signal.throwIfAborted()
    const path = resolve(cwd, requested)
    // Keep evidence reads inside the workspace and avoid walking through an
    // agent-selected junction, UNC path, device, or alternate data stream.
    if (!isInside(workspaceRoot, path)
      || sep === '\\' && (path.startsWith('\\\\') || path.slice(2).includes(':'))) {
      return { status: 'unavailable' }
    }
    const root = await realpath(workspaceRoot)
    let candidate = root
    for (const part of relative(workspaceRoot, path).split(sep)) {
      signal.throwIfAborted()
      candidate = join(candidate, part)
      if ((await lstat(candidate)).isSymbolicLink()) return { status: 'unavailable' }
    }
    const physical = await realpath(candidate)
    if (!isInside(root, physical) || /(?:^|[\\/])(?:\.git|\.ssh|\.aws|\.env[^\\/]*|secrets?|credentials?)(?:[\\/]|$)/i.test(physical)) {
      return { status: 'unavailable' }
    }
    const before = await stat(physical)
    if (!before.isFile() || before.nlink !== 1 || before.size > maxBytes) return { status: 'unavailable' }
    handle = await open(physical, 'r')
    const opened = await handle.stat()
    if (!sameFile(before, opened) || await realpath(path) !== physical) return { status: 'unavailable' }
    const buffer = Buffer.alloc(opened.size + 1)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const after = await handle.stat()
    if (bytesRead !== opened.size || !sameFile(opened, after)) return { status: 'unavailable' }
    const contents = buffer.subarray(0, bytesRead)
    let encoding = 'utf-8'
    if (contents[0] === 255 && contents[1] === 254) encoding = 'utf-16le'
    if (contents[0] === 254 && contents[1] === 255) encoding = 'utf-16be'
    const text = new TextDecoder(encoding, { fatal: true }).decode(contents)
    if (text.includes('\0') || hasLikelySecret(text)) return { status: 'unavailable' }
    return { status: 'full', path: physical, text, current: () =>
      realpathSync(path) === physical && sameFile(before, statSync(physical)) }
  } catch {
    return { status: 'unavailable' }
  } finally {
    await handle?.close()
  }
}
