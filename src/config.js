export const shellTools = ['bash', 'pwsh']

const defaults = {
  bash: ['pwd', 'pwd -P'],
  pwsh: ['Get-Location', 'Microsoft.PowerShell.Management\\Get-Location'],
}

function integer(value, fallback, min, max, name) {
  const result = value ?? fallback
  if (!Number.isInteger(result) || result < min || result > max) {
    throw new Error(name + ' must be an integer between ' + min + ' and ' + max)
  }
  return result
}

export function resolveConfig(input = {}) {
  const {
    mode = 'active', provider, model, reasoningEffort, guidance = '',
    timeoutMs, maxOutputTokens, maxAuthorizationBytes, maxActionBytes, maxScriptBytes,
    allowCommands = {}, auditFile,
  } = input
  if (!['active', 'observe'].includes(mode)) throw new Error('mode must be active or observe')
  if ((provider === undefined) !== (model === undefined)) {
    throw new Error('provider and model must be configured together')
  }
  for (const [key, value] of Object.entries({ provider, model, reasoningEffort, auditFile })) {
    if (value !== undefined && (typeof value !== 'string' || !value.trim() || value !== value.trim())) {
      throw new Error(key + ' must be a non-empty string without surrounding whitespace')
    }
  }
  if (typeof guidance !== 'string' || guidance.length > 8000) throw new Error('guidance must be at most 8000 characters')
  if (!allowCommands || typeof allowCommands !== 'object' || Array.isArray(allowCommands)
    || Object.keys(allowCommands).some(tool => !shellTools.includes(tool))) {
    throw new Error('allowCommands must be a mapping of bash and/or pwsh to exact command arrays')
  }
  const allowed = new Map()
  for (const tool of shellTools) {
    const commands = allowCommands[tool] ?? defaults[tool]
    if (!Array.isArray(commands) || commands.length > 100
      || commands.some(command => typeof command !== 'string' || !command.trim() || command.length > 1024)) {
      throw new Error('allowCommands.' + tool + ' must contain up to 100 non-empty literal commands')
    }
    allowed.set(tool, new Set(commands))
  }
  return {
    mode, provider, model, reasoningEffort, guidance, auditFile, allowed,
    timeoutMs: integer(timeoutMs, 15000, 50, 120000, 'timeoutMs'),
    maxOutputTokens: integer(maxOutputTokens, 1024, 128, 8192, 'maxOutputTokens'),
    maxAuthorizationBytes: integer(maxAuthorizationBytes, 12000, 512, 64000, 'maxAuthorizationBytes'),
    maxActionBytes: integer(maxActionBytes, 16000, 512, 128000, 'maxActionBytes'),
    maxScriptBytes: integer(maxScriptBytes, 8192, 0, 64000, 'maxScriptBytes'),
  }
}

export function matchesFastPath(config, name, args) {
  const fields = ['command', 'description', 'timeoutMs', 'workdir', 'run_in_background']
  return config.allowed.get(name)?.has(args.command)
    && Object.keys(args).every(key => fields.includes(key))
    && (args.workdir === undefined || args.workdir === '.')
    && (args.run_in_background === undefined || args.run_in_background === false)
}
