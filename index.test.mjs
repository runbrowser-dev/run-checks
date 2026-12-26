// Runs the action as GitHub would, against a stand-in for the API.
//   node --test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const here = new URL('.', import.meta.url).pathname

function answering(status, body) {
  const seen = []
  const server = createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: b })
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    })
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, seen, url: `http://127.0.0.1:${server.address().port}` })))
}

async function act(api, inputs = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rb-action-'))
  const env = {
    PATH: process.env.PATH,
    RUNNER_TEMP: dir,
    'INPUT_SUITE-ID': 'suite-1',
    'INPUT_API-KEY': 'ab_test',
    'INPUT_API-URL': `${api.url}/`,
    'INPUT_FAIL-ON-CHECK-FAILURE': 'true',
    GITHUB_OUTPUT: join(dir, 'output'),
    GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    ...inputs,
  }
  const out = await new Promise((ok) =>
    execFile(process.execPath, [join(here, 'index.js')], { env }, (err, stdout) => ok({ code: err ? err.code : 0, stdout })),
  )
  const read = (f) => { try { return readFileSync(join(dir, f), 'utf8') } catch { return '' } }
  api.server.close()
  // Where a started tunnel agent was put, to read what it was started with.
  const agentDir = readdirSync(dir).filter((f) => f.startsWith('runbrowser-tunnel-')).map((f) => join(dir, f))[0]
  return { ...out, output: read('output'), summary: read('summary'), agentDir }
}

const result = (cases) => {
  const passed = cases.filter((c) => c.status === 'passed').length
  return {
    run: { passed, failed: cases.length - passed, total: cases.length, passRate: cases.length ? Math.round((100 * passed) / cases.length) : 0 },
    cases,
  }
}

test('a suite that holds passes, and says what it ran', async () => {
  const api = await answering(200, result([{ name: 'Checkout reaches payment', status: 'passed' }]))
  const r = await act(api)
  assert.equal(r.code, 0)
  assert.deepEqual(api.seen, [{ method: 'POST', url: '/v1/suites/suite-1/run', auth: 'Bearer ab_test', body: '{}' }])
  assert.match(r.stdout, /✓ Checkout reaches payment/)
  assert.match(r.output, /passed=1\nfailed=0\ntotal=1\npass-rate=100\nneeds-review=0/)
  assert.match(r.summary, /1 passed · 0 failed of 1 · 100%/)
})

test('a failed check fails the job, as an annotation', async () => {
  const api = await answering(200, result([
    { name: 'Basket', status: 'passed' },
    { name: 'Checkout', status: 'failed', detail: 'step 2 (click #pay): the server answered HTTP 500\nsecond line' },
  ]))
  const r = await act(api)
  assert.equal(r.code, 1)
  // The newline is escaped, or the annotation would stop at it.
  assert.match(r.stdout, /::error::✗ Checkout — step 2 \(click #pay\): the server answered HTTP 500%0Asecond line/)
  assert.match(r.stdout, /::error::1 check\(s\) failed/)
  assert.match(r.summary, /\| ✗ \| Checkout \| step 2 \(click #pay\): the server answered HTTP 500 second line \|/)
})

test('a changed page nobody approved fails too, and says where to answer', async () => {
  const api = await answering(200, result([
    { name: 'Checkout', status: 'healed', detail: 'the page changed', reviewUrl: 'https://app.example/heals/1' },
  ]))
  const r = await act(api)
  assert.equal(r.code, 1)
  assert.match(r.stdout, /::error::\? Checkout — the page changed%0A  answer here: https:\/\/app.example\/heals\/1/)
  assert.match(r.stdout, /1 changed page\(s\) need somebody to say whether that was meant/)
  assert.match(r.output, /needs-review=1/)
})

test('below Team a changed page passes the job with a warning and where to answer', async () => {
  const healed = { name: 'Checkout', status: 'healed', detail: 'the page changed', reviewUrl: 'https://app.example/heals/1' }
  const body = result([healed])
  body.run = { passed: 1, failed: 0, total: 1, passRate: 100 }
  body.fixesNeedApproval = false
  const r = await act(await answering(200, body))
  assert.equal(r.code, 0)
  assert.match(r.stdout, /::warning::\? Checkout — the page changed%0A  answer here: https:\/\/app.example\/heals\/1/)
  assert.match(r.output, /needs-review=0/)
})

test('a failure can be reported without failing the job', async () => {
  const api = await answering(200, result([{ name: 'Checkout', status: 'failed' }]))
  const r = await act(api, { 'INPUT_FAIL-ON-CHECK-FAILURE': 'false' })
  assert.equal(r.code, 0)
  assert.match(r.stdout, /::warning::1 check\(s\) failed/)
})

test('a suite that checked nothing is not a pass', async () => {
  const api = await answering(200, result([]))
  const r = await act(api)
  assert.equal(r.code, 1)
  assert.match(r.stdout, /no check in this suite produced a result/)
})

test('a refusal fails the job with what the API said', async () => {
  const api = await answering(400, { error: 'this suite has no enabled checks in it' })
  const r = await act(api)
  assert.equal(r.code, 1)
  assert.match(r.stdout, /::error::RunBrowser answered 400: .*no enabled checks/)
})

test('a missing key is named, and nothing is called', async () => {
  const api = await answering(200, result([]))
  const r = await act(api, { 'INPUT_API-KEY': '' })
  assert.equal(r.code, 1)
  assert.match(r.stdout, /input required and not supplied: api-key/)
  assert.equal(api.seen.length, 0)
})

test('the suite id cannot reach another path', async () => {
  const api = await answering(200, result([{ name: 'a', status: 'passed' }]))
  await act(api, { 'INPUT_SUITE-ID': '../../orgs/x' })
  assert.equal(api.seen[0].url, '/v1/suites/..%2F..%2Forgs%2Fx/run')
})

// ------------------------------------------------------------------ tunnels

// Stands in for the agent: notes how it was started, says it is up, and
// waits to be stopped.
const FAKE_AGENT = `#!/bin/sh
dir=$(dirname "$0")
echo "$@" > "$dir/args"
echo "$RUNBROWSER_API_KEY" > "$dir/key"
trap 'echo stopped > "$dir/stopped"; exit 0' TERM
while [ $# -gt 0 ]; do case "$1" in --ready-file) shift; echo up > "$1";; esac; shift; done
echo "tunnel is up"
while :; do sleep 0.1; done
`
const BROKEN_AGENT = `#!/bin/sh
echo "the gateway did not accept the API key (401 Unauthorized)" >&2
exit 1
`

function servingAgent(agent, status, body) {
  const seen = []
  const server = createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url })
      if (req.url.startsWith('/tunnel/agent/')) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(agent)
        return
      }
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    })
  })
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok({ server, seen, url: `http://127.0.0.1:${server.address().port}` })))
}

test('a named tunnel is passed on to the run', async () => {
  const api = await answering(200, result([{ name: 'Orders', status: 'passed' }]))
  const r = await act(api, { INPUT_TUNNEL: 'office' })
  assert.equal(r.code, 0)
  assert.equal(api.seen[0].url, '/v1/suites/suite-1/run?tunnel=office')
})

test('the address of a preview is passed on to the run', async () => {
  const api = await answering(200, result([{ name: 'Orders', status: 'passed' }]))
  await act(api, { 'INPUT_BASE-URL': 'https://pr-7.example.com', INPUT_TUNNEL: 'office' })
  assert.equal(api.seen[0].url, '/v1/suites/suite-1/run?tunnel=office&baseUrl=https%3A%2F%2Fpr-7.example.com')
})

test('start-tunnel starts an agent here, runs the suite through it, and stops it', async () => {
  const api = await servingAgent(FAKE_AGENT, 200, result([{ name: 'Orders', status: 'passed' }]))
  const r = await act(api, {
    'INPUT_START-TUNNEL': 'true',
    'INPUT_TUNNEL-ALLOW': 'localhost:3000',
    'INPUT_CONNECT-URL': api.url,
    GITHUB_RUN_ID: '4242',
    GITHUB_RUN_ATTEMPT: '2',
  })
  assert.equal(r.code, 0, r.stdout)
  const platform = { linux: 'linux', darwin: 'darwin', win32: 'windows' }[process.platform]
  const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch]
  assert.equal(api.seen[0].url, `/tunnel/agent/${platform}-${arch}`)
  const run = api.seen.find((s) => s.url.startsWith('/v1/suites/'))
  assert.match(run.url, /^\/v1\/suites\/suite-1\/run\?tunnel=gh-4242-2-[0-9a-f]{6}$/)
  const name = run.url.split('tunnel=')[1]
  const args = readFileSync(join(r.agentDir, 'args'), 'utf8')
  assert.match(args, new RegExp(`--server ${api.url} --name ${name} --ready-file \\S+ --allow localhost:3000`))
  // The key reaches the agent through its environment, not its arguments.
  assert.equal(readFileSync(join(r.agentDir, 'key'), 'utf8').trim(), 'ab_test')
  assert.doesNotMatch(args, /ab_test/)
  assert.match(r.stdout, /\[tunnel\] tunnel is up/)
  for (let i = 0; i < 20 && !existsSync(join(r.agentDir, 'stopped')); i++) await new Promise((ok) => setTimeout(ok, 100))
  assert.ok(existsSync(join(r.agentDir, 'stopped')), 'the agent is stopped when the step ends')
})

test('an agent that cannot start fails the job with what it said, and runs nothing', async () => {
  const api = await servingAgent(BROKEN_AGENT, 200, result([{ name: 'Orders', status: 'passed' }]))
  const r = await act(api, { 'INPUT_START-TUNNEL': 'true', 'INPUT_CONNECT-URL': api.url })
  assert.equal(r.code, 1)
  assert.match(r.stdout, /::error::the tunnel agent exited with 1 before it was up: .*did not accept the API key/)
  assert.ok(!api.seen.some((s) => s.url.startsWith('/v1/suites/')))
})
