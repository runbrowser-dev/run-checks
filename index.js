// Runs a RunBrowser suite and fails the job if the site is broken.
//
// The GitHub twin of integrations/azure-devops/RunChecksTask, and thin for the
// same reason: the endpoint is synchronous and returns the whole result, so
// there is no polling and no state to get wrong. A step that returned at once
// and passed would be a step that can never fail.
//
// No dependencies, so nothing has to be bundled or installed before it runs:
// inputs come from the environment and results go out as workflow commands.

const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

// `healed` is not a pass: the page changed, the check found another way
// through, and nobody has said whether that was a redesign or a bug.
const MARKS = { passed: '✓', healed: '?' }

// A suite waits for its slowest checks. Node's fetch gives up on a response
// after five minutes without headers, which a big suite can outlast, so the
// request is made by hand with a limit we chose.
const LIMIT_MS = 60 * 60 * 1000

function input(name, required) {
  const value = (process.env[`INPUT_${name.replace(/ /g, '_').toUpperCase()}`] || '').trim()
  if (required && !value) throw new Error(`input required and not supplied: ${name}`)
  return value
}

// Workflow commands end at a newline, so one in a message would cut it short.
const escape = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
const command = (name, message) => console.log(`::${name}::${escape(message)}`)

function append(file, text) {
  if (file) fs.appendFileSync(file, text)
}

function post(url, apiKey) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = (u.protocol === 'http:' ? http : https).request(
      u,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'Content-Length': 2 },
        timeout: LIMIT_MS,
      },
      (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (c) => (body += c))
        res.on('end', () => resolve({ status: res.statusCode, body }))
        res.on('error', reject)
      },
    )
    req.on('timeout', () => req.destroy(new Error(`no answer from RunBrowser in ${LIMIT_MS / 60000} minutes`)))
    req.on('error', reject)
    req.end('{}')
  })
}

// ---------------------------------------------------------------- tunnel
//
// With start-tunnel, the checks test the app this job started, on localhost,
// before anything is deployed. The tunnel agent is fetched from the gateway it
// connects to, started here under a name of its own, and every check of the
// run opens its pages through it: from this runner, as if a browser were
// running on it.

const AGENT_PLATFORMS = { linux: 'linux', darwin: 'darwin', win32: 'windows' }
const AGENT_ARCHES = { x64: 'amd64', arm64: 'arm64' }
const AGENT_READY_MS = 30 * 1000

function download(url, file) {
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const req = (u.protocol === 'http:' ? http : https).get(u, { timeout: 60 * 1000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume()
        reject(new Error(`could not download the tunnel agent from ${url}: HTTP ${res.statusCode}`))
        return
      }
      const out = fs.createWriteStream(file, { mode: 0o755 })
      res.pipe(out)
      out.on('finish', () => out.close(resolve))
      out.on('error', reject)
    })
    req.on('timeout', () => req.destroy(new Error(`no answer from ${u.host} while downloading the tunnel agent`)))
    req.on('error', reject)
  })
}

// A name nothing else in this run uses: parallel jobs of one run each start
// their own agent, and each must reach its own runner.
function tunnelName() {
  const run = process.env.GITHUB_RUN_ID || 'local'
  const attempt = process.env.GITHUB_RUN_ATTEMPT || '1'
  return `gh-${run}-${attempt}-${crypto.randomBytes(3).toString('hex')}`.slice(0, 64)
}

async function startTunnel({ connectUrl, apiKey, name, allow }) {
  const platform = AGENT_PLATFORMS[process.platform]
  const arch = AGENT_ARCHES[process.arch]
  if (!platform || !arch) throw new Error(`there is no tunnel agent for ${process.platform}/${process.arch}`)
  const dir = fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'runbrowser-tunnel-'))
  const bin = path.join(dir, platform === 'windows' ? 'runbrowser-tunnel.exe' : 'runbrowser-tunnel')
  await download(`${connectUrl}/tunnel/agent/${platform}-${arch}`, bin)
  fs.chmodSync(bin, 0o755)

  const ready = path.join(dir, 'ready')
  const args = ['--server', connectUrl, '--name', name, '--ready-file', ready]
  if (allow) args.push('--allow', allow)
  // The key goes in the environment, not the arguments, where any process
  // on the runner could read it.
  const child = spawn(bin, args, {
    env: { ...process.env, RUNBROWSER_API_KEY: apiKey },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const said = []
  const echo = (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (!line.trim()) continue
      said.push(line)
      console.log(`[tunnel] ${line}`)
    }
  }
  child.stdout.on('data', echo)
  child.stderr.on('data', echo)
  let exited = null
  child.on('exit', (code) => (exited = code === null ? 'was stopped' : `exited with ${code}`))
  child.on('error', (err) => (exited = err.message))

  const started = Date.now()
  while (!fs.existsSync(ready)) {
    if (exited) throw new Error(`the tunnel agent ${exited} before it was up: ${said.slice(-3).join(' / ')}`)
    if (Date.now() - started > AGENT_READY_MS) {
      child.kill()
      throw new Error(`the tunnel agent was not up within ${AGENT_READY_MS / 1000} seconds: ${said.slice(-3).join(' / ')}`)
    }
    await new Promise((r) => setTimeout(r, 200))
  }
  return { name, stop: () => child.kill() }
}

async function run() {
  const suiteId = input('suite-id', true)
  const apiKey = input('api-key', true)
  const apiUrl = (input('api-url') || 'https://api.runbrowser.dev').replace(/\/+$/, '')
  const failOnCheckFailure = (input('fail-on-check-failure') || 'true').toLowerCase() !== 'false'
  const connectUrl = (input('connect-url') || 'https://connect.runbrowser.dev').replace(/\/+$/, '')
  const startsTunnel = (input('start-tunnel') || 'false').toLowerCase() === 'true'
  let tunnel = input('tunnel')

  let agent = null
  if (startsTunnel) {
    agent = await startTunnel({ connectUrl, apiKey, name: tunnel || tunnelName(), allow: input('tunnel-allow') })
    tunnel = agent.name
  }
  try {
    await runSuite({ suiteId, apiKey, apiUrl, failOnCheckFailure, target: { tunnel, baseUrl: input('base-url') } })
  } finally {
    if (agent) agent.stop()
  }
}

async function runSuite({ suiteId, apiKey, apiUrl, failOnCheckFailure, target }) {
  const url = new URL(`${apiUrl}/v1/suites/${encodeURIComponent(suiteId)}/run`)
  for (const [name, value] of Object.entries(target)) if (value) url.searchParams.set(name, value)
  const res = await post(url, apiKey)
  if (res.status < 200 || res.status >= 300) {
    // A 4xx here is a configuration problem (wrong key, wrong suite, an empty
    // suite) and none of them is made better by the job passing.
    throw new Error(`RunBrowser answered ${res.status}: ${res.body}`)
  }

  const { run: summary, cases, fixesNeedApproval } = JSON.parse(res.body)
  // Approve-the-fix is Team and up. Below it a healed check counted as passed
  // in the run, so it is a warning here rather than a failure; a server too
  // old to say counts as approving, which is how it behaved.
  const approving = fixesNeedApproval !== false
  const rows = []
  for (const c of cases) {
    const line = `${MARKS[c.status] || '✗'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`
    const annotated = c.reviewUrl ? `${line}\n  answer here: ${c.reviewUrl}` : line
    // Failures are annotations, so they show on the run's summary page rather
    // than only in the raw log nobody scrolls to.
    if (c.status === 'passed') console.log(line)
    else if (c.status === 'healed' && !approving) command('warning', annotated)
    else command('error', annotated)
    const what = c.reviewUrl ? `${c.detail || ''} [answer here](${c.reviewUrl})` : c.detail || ''
    rows.push(`| ${MARKS[c.status] || '✗'} | ${cell(c.name)} | ${cell(what)} |`)
  }
  const tally = `${summary.passed} passed · ${summary.failed} failed of ${summary.total} · ${summary.passRate}%`
  console.log(`\n${tally}`)

  // A changed page nobody has approved fails the job like anything else that
  // did not pass, but says so: the fix is a click, not a commit.
  const waiting = approving ? cases.filter((c) => c.status === 'healed').length : 0
  const broken = summary.failed - waiting
  const why = [
    broken > 0 && `${broken} check(s) failed`,
    waiting > 0 && `${waiting} changed page(s) need somebody to say whether that was meant`,
  ]
    .filter(Boolean)
    .join(', ')

  append(
    process.env.GITHUB_OUTPUT,
    `passed=${summary.passed}\nfailed=${summary.failed}\ntotal=${summary.total}\npass-rate=${summary.passRate}\nneeds-review=${waiting}\n`,
  )
  append(
    process.env.GITHUB_STEP_SUMMARY,
    `### Browser checks\n\n${tally}\n\n| | Check | |\n|---|---|---|\n${rows.join('\n')}\n`,
  )

  if (summary.total === 0) {
    // Nothing failed because nothing was checked, which is not a pass.
    throw new Error('no check in this suite produced a result')
  } else if (summary.failed > 0 && failOnCheckFailure) {
    throw new Error(why)
  } else if (summary.failed > 0) {
    command('warning', why)
  } else {
    console.log('all checks held')
  }
}

// A table cell ends at a pipe or a newline.
const cell = (s) => String(s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')

run().catch((err) => {
  command('error', err instanceof Error ? err.message : String(err))
  process.exitCode = 1
})
