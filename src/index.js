import { appendFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { resolveConfig, shellTools } from './config.js'
import { matchFastPath } from './fast-path.js'
import { authorizationContext, hasLikelySecret, scriptContext } from './context.js'
import { buildRequest, readReview } from './reviewer.js'

export const name = 'approval-guard'
export const inject = ['tools', 'sandboxPolicy', 'workingDirectory', 'llm', 'permissionPresets']
export const guardPreset = 'workspace-write-auto-approval'

const denial = (code, reason) => ({
  kind: 'deny',
  reason,
  info: { name: 'ApprovalGuardError', code },
})
const manual = (reason = 'Approval Guard needs your decision for this shell call.') => ({ kind: 'ask', reason })

function isConfined(mode) {
  return mode === 'workspace-write' || mode === 'read-only'
}

function reviewerRoute(config, session) {
  if (config.provider && config.model) return { provider: config.provider, model: config.model }
  const route = session.requestHeader()?.config
  return route?.provider && route?.model ? { provider: route.provider, model: route.model } : undefined
}

function guardSelected(presets, session) {
  const current = presets.current(session)
  if (current === guardPreset) return true
  if (current !== 'custom' || !presets.names.includes(guardPreset)) return false

  // An explicit headless approval-policy override can make DSH display
  // "custom" while the last selected permission preset still owns the review.
  const selection = session.snapshotEvents().findLast(event => event.type === 'permission/preset')
  return selection?.data.preset === guardPreset
}

function scopeOf(ctx, session) {
  const { mode, workspaceRoot } = ctx.sandboxPolicy.resolve({ session })
  return { mode, workspaceRoot, cwd: ctx.workingDirectory.get(session) }
}

export function apply(ctx, input) {
  const config = resolveConfig(input)
  if (config.auditFile && !isAbsolute(config.auditFile)) throw new Error('auditFile must be absolute')

  const pending = new WeakMap()
  let auditWarned = false
  const disposal = new AbortController()

  async function audit(exec, details) {
    if (!config.auditFile) return
    try {
      const entry = { time: new Date().toISOString(), mode: config.mode, tool: exec.name, ...details }
      await appendFile(config.auditFile, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 })
    } catch {
      if (!auditWarned) {
        auditWarned = true
        console.warn('[dsh-approval-guard] Could not append the audit record.')
      }
    }
  }

  ctx.effect(() => {
    const stopGuard = ctx.tools.guard(exec => {
      if (config.mode !== 'active' || !exec.agent || !shellTools.includes(exec.name)) return
      const scoped = pending.get(exec.token)
      pending.delete(exec.token)
      const session = exec.agent.session
      const selected = guardSelected(ctx.permissionPresets, session)
      if (!scoped && !selected) return
      if (!scoped || !selected) {
        return 'Approval Guard: permission preset changed before dispatch. Submit a fresh call.'
      }
      const now = scopeOf(ctx, session)
      if (!isConfined(now.mode)
        || scoped.mode !== now.mode || scoped.cwd !== now.cwd || scoped.workspaceRoot !== now.workspaceRoot) {
        return 'Approval Guard: shell scope changed before dispatch. Submit a fresh call.'
      }
      try {
        if (scoped.fastRule && scoped.fastRule !== matchFastPath(config, exec.name, exec.arguments, now)) {
          return 'Approval Guard: a fast-path input changed before dispatch. Submit a fresh call.'
        }
        if (scoped.script && !scoped.script.current()) {
          return 'Approval Guard: script evidence changed before dispatch. Submit a fresh call.'
        }
      } catch {
        return 'Approval Guard: script evidence became unavailable before dispatch.'
      }
    })

    const stopReview = ctx.on('tools/pre-execute', async (exec, next) => {
      if (!exec.agent || !shellTools.includes(exec.name)) return next()
      const { session } = exec.agent
      if (!guardSelected(ctx.permissionPresets, session)) return next()

      const args = exec.arguments
      const scope = scopeOf(ctx, session)
      const cancelled = () => exec.signal.aborted || disposal.signal.aborted
        || (config.mode === 'active' && !guardSelected(ctx.permissionPresets, session))
      const finish = async (decision, details) => {
        if (cancelled()) return { kind: 'cancel' }
        await audit(exec, details)
        if (cancelled()) return { kind: 'cancel' }
        return config.mode === 'observe' ? next() : decision
      }

      if (config.mode === 'active') pending.set(exec.token, scope)

      if (!isConfined(scope.mode)) {
        return finish(denial('GUARD_UNCONFINED', 'Approval Guard requires Workspace Write or Read Only for shell calls.'), { source: 'rule', decision: 'deny', code: 'unconfined' })
      }
      if (args === null || typeof args !== 'object' || Array.isArray(args)
        || typeof args.command !== 'string' || !args.command.trim()) {
        return finish(manual(), { source: 'rule', decision: 'ask_human', code: 'invalid_args' })
      }
      if (Object.hasOwn(args, 'sandbox_permissions')) {
        // The native shell tool owns the one-operation sandbox escalation and its UI.
        return finish(config.mode === 'active' ? await next() : undefined, { source: 'native', decision: 'delegate' })
      }

      const downstream = config.mode === 'active' ? await next() : undefined
      if (downstream && downstream.kind !== 'allow') return downstream
      if (cancelled()) return { kind: 'cancel' }

      const fastRule = matchFastPath(config, exec.name, args, scope)
      if (fastRule) {
        scope.fastRule = fastRule
        return finish(downstream, { source: 'rule', decision: 'allow', rule: fastRule })
      }

      const serialized = JSON.stringify(args)
      if (Buffer.byteLength(serialized) > config.maxActionBytes || hasLikelySecret(serialized)
        || Object.values(args).some(value => typeof value === 'string' && hasLikelySecret(value))) {
        return finish(manual(), { source: 'evidence', decision: 'ask_human', code: 'withheld_action' })
      }
      if (!isAbsolute(scope.cwd) || !isAbsolute(scope.workspaceRoot)) {
        return finish(manual(), { source: 'evidence', decision: 'ask_human', code: 'unknown_workspace' })
      }
      const authorization = authorizationContext(session, config.maxAuthorizationBytes)
      if (!authorization.latestComplete) {
        return finish(manual(), { source: 'evidence', decision: 'ask_human', code: 'missing_user_context' })
      }
      const route = reviewerRoute(config, session)
      if (!route) return finish(manual(), { source: 'model', decision: 'ask_human', code: 'missing_route' })

      const callStarted = performance.now()
      const timeout = AbortSignal.timeout(config.timeoutMs)
      const signal = AbortSignal.any([exec.signal, disposal.signal, timeout])
      let result
      let script
      const cwd = typeof args.workdir === 'string' ? resolve(scope.cwd, args.workdir) : scope.cwd
      const fromWorkspace = relative(scope.workspaceRoot, cwd)
      const cwdInsideWorkspace = fromWorkspace !== '..' && !fromWorkspace.startsWith('..' + sep) && !isAbsolute(fromWorkspace)
      try {
        script = await scriptContext(args.command, cwd, scope.workspaceRoot, config.maxScriptBytes, signal)
        const action = {
          tool: exec.name,
          arguments: args,
          cwd,
          workspace_root: scope.workspaceRoot,
          sandbox: scope.mode,
          script: script.status === 'full' ? { status: script.status, path: script.path, text: script.text } : { status: script.status },
        }
        // Use an isolated one-shot request. A live sessionId can attach the main
        // session log through certain DSH provider extensions.
        const request = buildRequest(config, route, authorization, action, signal)
        signal.throwIfAborted()
        result = await readReview(ctx.llm.stream(request), signal)
      } catch {
        result = { failure: timeout.aborted ? 'timeout' : 'invalid_or_unavailable_review' }
      }
      if (cancelled()) return { kind: 'cancel' }

      const { verdict } = result
      const details = {
        source: 'model', provider: route.provider, model: route.model,
        elapsedMs: Math.round(performance.now() - callStarted),
        ...result.usage,
        ...(verdict ? { risk: verdict.risk, authorization: verdict.authorization } : { code: result.failure }),
      }
      if (verdict?.decision === 'deny') {
        const decision = denial('GUARD_MODEL_DENIED', 'Approval Guard reviewer denied this shell call.')
        if (!hasLikelySecret(verdict.reason)) decision.info.reason = verdict.reason.replace(/[\u0000-\u001f\u007f]/g, ' ')
        return finish(decision, { ...details, decision: 'deny' })
      }
      if (verdict?.decision === 'allow' && verdict.risk === 'low' && verdict.authorization === 'clear'
        && cwdInsideWorkspace && args.run_in_background !== true && script.status !== 'unavailable') {
        if (script.status === 'full') scope.script = script
        return finish(downstream, { ...details, decision: 'allow' })
      }
      return finish(manual(), { ...details, decision: 'ask_human' })
    }, { prepend: true })

    return () => {
      disposal.abort()
      stopReview()
      stopGuard()
    }
  })
}
