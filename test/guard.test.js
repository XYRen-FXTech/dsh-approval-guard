import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, guardPreset } from '../src/index.js'
import { resolveConfig } from '../src/config.js'
import { authorizationContext, scriptContext } from '../src/context.js'

const allowed = { kind: 'allow' }
const user = (text, seq = 1) => ({
  seq, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const allow = { decision: 'allow', risk: 'low', authorization: 'clear', reason: 'Bounded and authorized.' }
const deny = { ...allow, decision: 'deny', risk: 'high' }

function fixture(config, response = allow, options = {}) {
  const signal = new AbortController()
  const requests = []
  const session = {
    header: {},
    snapshotEvents: () => options.events ?? [user('Print the requested marker. No network access.')],
    isOwnSeq: seq => seq > 0,
    requestHeader: () => ({ config: { provider: 'parent-route', model: 'parent-model' } }),
  }
  let scope = { mode: 'workspace-write', workspaceRoot: process.cwd(), cwd: process.cwd(), ...options.scope }
  let pre
  let guard
  let nextCalls = 0
  let preset = options.preset ?? guardPreset
  const ctx = {
    permissionPresets: { current: () => preset, names: ['workspace-write', guardPreset] },
    tools: { guard: fn => { guard = fn; return () => {} } },
    workingDirectory: { get: () => scope.cwd },
    sandboxPolicy: { resolve: () => scope },
    llm: {
      async *stream(request) {
        requests.push(request)
        if (options.waitForTimeout) {
          await new Promise(resolve => {
            const timer = setTimeout(resolve, 500)
            request.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
        }
        options.beforeResponse?.(signal)
        const payload = typeof response === 'string' ? response : JSON.stringify(response)
        yield { type: 'block-end', block: { type: 'text', text: payload } }
        yield { type: 'usage', usage: { inputTokens: 43, outputTokens: 21, cacheReadTokens: 255 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
    effect: install => install(),
    on: (event, fn) => {
      assert.equal(event, 'tools/pre-execute')
      pre = fn
      return () => {}
    },
  }
  apply(ctx, config)
  return {
    requests, signal,
    select: name => { preset = name },
    move: cwd => { scope = { ...scope, cwd } },
    nextCalls: () => nextCalls,
    async run(command, args = {}, name = 'pwsh') {
      const exec = {
        name, arguments: { command, ...args }, agent: { session }, token: Symbol(),
        signal: signal.signal,
      }
      const result = await pre(exec, async () => { nextCalls++; return options.downstream ?? allowed })
      return { result, guard: () => guard(exec) }
    },
  }
}

test('fast path matches the whole command and keeps the original tool decision', async () => {
  const subject = fixture()
  assert.equal((await subject.run('Get-Location')).result, allowed)
  assert.equal(subject.requests.length, 0)
  const call = await subject.run('Get-Location; Write-Output "ok"')
  assert.equal(call.result, allowed)
  assert.equal(call.guard(), undefined)
  assert.equal(subject.requests.length, 1)

  const blocked = fixture({}, allow, { downstream: { kind: 'deny', reason: 'other policy' } })
  assert.equal((await blocked.run('Get-Location')).result.reason, 'other policy')
  assert.equal(blocked.requests.length, 0)
})

test('model route and stable prefix are isolated; pending action is the final message', async () => {
  const subject = fixture({ provider: 'review-route', model: 'review-model', guidance: 'Use concise reasons.' })
  await subject.run("Write-Output 'first'")
  await subject.run("Write-Output 'second'")
  const [first, second] = subject.requests
  assert.equal(first.model, 'review-model')
  assert.equal(first.provider, 'review-route')
  assert.match(first.system, /Use concise reasons/u)
  assert.equal(first.sessionId, undefined)
  assert.equal(first.tools, undefined)
  assert.equal(first.system, second.system)
  assert.deepEqual(first.messages[0], second.messages[0])
  assert.notDeepEqual(first.messages[1], second.messages[1])
  assert.equal(JSON.parse(first.messages[1].content[0].text).arguments.command, "Write-Output 'first'")
})

test('valid denial, invalid response, unsafe allow, timeout, and cancellation are distinct', async () => {
  assert.equal((await fixture({}, deny).run('risky')).result.info.code, 'GUARD_MODEL_DENIED')
  assert.equal((await fixture({}, 'unstructured').run('risky')).result.kind, 'ask')
  assert.equal((await fixture({}, { ...allow, risk: 'medium' }).run('risky')).result.kind, 'ask')
  assert.equal((await fixture({}, { ...allow, authorization: 'unclear' }).run('risky')).result.kind, 'ask')
  assert.equal((await fixture({ timeoutMs: 50 }, allow, { waitForTimeout: true }).run('slow')).result.kind, 'ask')
  const cancelled = fixture({}, allow, { beforeResponse: controller => controller.abort() })
  assert.equal((await cancelled.run('cancelled')).result.kind, 'cancel')
})

test('preserves native escalation and rejects an unconfined or changed session', async () => {
  const subject = fixture()
  assert.equal((await subject.run('Get-Location', { sandbox_permissions: 'danger-full-access' })).result, allowed)
  assert.equal(subject.requests.length, 0)
  const call = await subject.run('Write-Output "marker"')
  subject.move(join(process.cwd(), 'different'))
  assert.match(call.guard(), /scope changed/u)
  const unconfined = fixture({}, allow, { scope: { mode: 'danger-full-access' } })
  assert.equal((await unconfined.run('Get-Location')).result.info.code, 'GUARD_UNCONFINED')
  assert.equal(unconfined.requests.length, 0)
})

test('native presets keep their original decisions and never invoke the reviewer', async () => {
  for (const preset of ['read-only', 'workspace-write', 'danger-full-access', 'auto', 'custom']) {
    const mode = preset === 'auto' ? 'danger-full-access' : preset
    const subject = fixture({}, deny, { preset, scope: { mode } })
    const call = await subject.run('Write-Output "ordinary preset"')
    assert.equal(call.result, allowed, preset)
    assert.equal(call.guard(), undefined, preset)
    assert.equal(subject.nextCalls(), 1, preset)
    assert.equal(subject.requests.length, 0, preset)
  }
})

test('switching presets does not reuse or skip an in-flight decision', async () => {
  const subject = fixture()
  const guarded = await subject.run('Get-Location')
  subject.select('workspace-write')
  assert.match(guarded.guard(), /preset changed/u)

  const ordinary = await subject.run('Write-Output "outside the guard"')
  subject.select(guardPreset)
  assert.match(ordinary.guard(), /preset changed/u)
  assert.equal(subject.requests.length, 0)

  const changing = fixture({}, allow, {
    beforeResponse: () => changing.select('workspace-write'),
  })
  assert.equal((await changing.run('Write-Output "pending"')).result.kind, 'cancel')
})

test('a manual approval policy override does not disable an explicitly selected guard', async () => {
  const events = [user('Print this marker.'), { type: 'permission/preset', data: { preset: guardPreset } }]
  const subject = fixture({}, deny, { events, preset: 'custom' })
  assert.equal((await subject.run('Write-Output "reviewed"')).result.info.code, 'GUARD_MODEL_DENIED')
  assert.equal(subject.requests.length, 1)
})

test('observe records verdicts without changing decisions or evaluating next twice', async () => {
  const subject = fixture({ mode: 'observe' }, deny)
  assert.equal((await subject.run('candidate')).result, allowed)
  assert.equal((await subject.run('escalate', { sandbox_permissions: 'danger-full-access' })).result, allowed)
  assert.equal(subject.nextCalls(), 2)
  assert.equal(subject.requests.length, 1)
})

test('authorization excludes agent text, inherited prompts and secret-looking material', async () => {
  const events = [
    user('Inherited instruction.', 0),
    user('Current authorization.', 1),
    { ...user('Untrusted context.', 2), data: { ...user('Untrusted context.').data, source: { kind: 'skill' } } },
  ]
  const session = { header: {}, snapshotEvents: () => events, isOwnSeq: seq => seq > 0 }
  assert.deepEqual(authorizationContext(session, 1000), {
    messages: ['Current authorization.'], omitted: false, latestComplete: true,
  })
  events.push(user('api_key=abc123PRIVATE', 3))
  assert.equal(authorizationContext(session, 1000).latestComplete, false)
  const subject = fixture({}, allow, { events })
  assert.equal((await subject.run('review this')).result.kind, 'ask')
  assert.equal(subject.requests.length, 0)

  const secret = fixture()
  assert.equal((await secret.run('run --password PRIVATE000')).result.kind, 'ask')
  assert.equal(secret.requests.length, 0)
})

test('script evidence is bounded, scoped, checked again and excluded from audit', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'dsh-guard-test-'))
  const dir = join(parent, 'project')
  await mkdir(dir)
  try {
    const script = join(dir, 'example.js')
    const auditFile = join(dir, 'audit.jsonl')
    await writeFile(script, "console.log('script-evidence-private')\n")
    const signal = AbortSignal.timeout(5000)
    const outside = join(parent, 'outside')
    await mkdir(outside)
    await writeFile(join(outside, 'leak.js'), 'should never be review evidence')
    await symlink(outside, join(dir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal((await scriptContext('node ../outside/leak.js', dir, dir, 8192, signal)).status, 'unavailable')
    assert.equal((await scriptContext('node alias/leak.js', dir, dir, 8192, signal)).status, 'unavailable')
    assert.equal((await scriptContext('node example.js', dir, dir, 3, signal)).status, 'unavailable')
    const subject = fixture({ auditFile }, allow, { scope: { cwd: dir, workspaceRoot: dir } })
    const called = await subject.run('node example.js')
    assert.equal(called.result.kind, 'allow')
    assert.match(subject.requests[0].messages[1].content[0].text, /script-evidence-private/u)
    await writeFile(script, 'console.log(2)')
    assert.match(called.guard(), /script evidence changed/u)
    const audit = await readFile(auditFile, 'utf8')
    assert.equal(JSON.parse(audit).cacheReadTokens, 255)
    assert.doesNotMatch(audit, /example\.js|script-evidence-private/u)
  } finally {
    await rm(parent, { recursive: true, force: true })
  }
})

test('validates configuration before mounting', () => {
  assert.throws(() => resolveConfig({ provider: 'only-provider' }), /together/u)
  assert.throws(() => resolveConfig({ allowCommands: { pwsh: [''] } }), /literal/u)
  assert.throws(() => resolveConfig({ timeoutMs: 1 }), /timeoutMs/u)
  assert.equal(resolveConfig({ allowCommands: { pwsh: [] } }).allowed.get('pwsh').size, 0)
})
