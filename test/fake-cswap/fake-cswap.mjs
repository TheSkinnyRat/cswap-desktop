#!/usr/bin/env node
// A stand-in for the real `cswap` CLI. Same verbs, same --json schema v1, same
// stdin prompts — backed by a JSON state file so tests can seed and inspect it.
//   FAKE_CSWAP_STATE  path to the state file (default: ./fake-cswap-state.json)
//   FAKE_CSWAP_DELAY  ms to sleep before answering (default 0)
//   FAKE_CSWAP_FAIL   verb name that should fail with an error envelope
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

const STATE = process.env.FAKE_CSWAP_STATE || 'fake-cswap-state.json'
const argv = process.argv.slice(2)
const out = (s) => process.stdout.write(s + '\n')
const err = (s) => process.stderr.write(s + '\n')

// `plan` as cswap >= 0.30 reports it (json_output.subscription_plan_fields), one of each
// case the app tells apart. Account 1 has none on purpose: the app falls back to the
// credential file for it, as with an older cswap. Account 4 is an API key, which has no
// profile to read a plan from.
const PLANS = {
  teamSeat: { label: 'Team', tier: 'default_claude_max_5x', organizationType: 'claude_team', billingType: 'stripe_subscription', subscriptionStatus: 'active', expired: false },
  canceled: { label: 'Max 20x', tier: 'default_claude_max_20x', organizationType: 'claude_max', billingType: 'stripe_subscription', subscriptionStatus: 'canceled', expired: false },
  lapsed: { label: 'Free', tier: 'default_claude_ai', organizationType: 'claude_max', billingType: 'none', subscriptionStatus: 'canceled', expired: true }
}

const seed = () => ({
  version: '1.9.0',
  activeAccountNumber: 1,
  accounts: {
    // loginExpiresIn (seconds from now, cswap >= 0.27's loginExpiresAt): account 1 inside
    // the app's 7-day warning, 2 far off, 5 already expired; 3 and 4 record none.
    1: { email: 'you@example.com', organizationName: "you@example.com's Organization", organizationUuid: 'org-1111', alias: 'main', usage: { five_hour: 45, seven_day: 12, scoped: [{ name: 'Fable', pct: 17 }] }, loginExpiresIn: 3 * 86400 + 5 * 3600 },
    2: { email: 'work@company.com', organizationName: 'Company Inc', organizationUuid: 'org-2222', usage: { five_hour: 100, seven_day: 61, scoped: [{ name: 'Fable', pct: 100 }] }, resetsIn5h: 1800, loginExpiresIn: 20 * 86400, plan: PLANS.teamSeat },
    3: { email: 'spare@example.com', organizationName: '', organizationUuid: '', disabled: true, usage: { five_hour: 3, seven_day: 40 }, plan: PLANS.canceled },
    4: { email: 'api-key-4@token.local', organizationName: '', organizationUuid: '', usageStatus: 'api_key' },
    5: { email: 'lapsed@example.com', organizationName: '', organizationUuid: 'org-5555', usage: { five_hour: 70, seven_day: 95 }, plan: PLANS.lapsed, loginExpiresIn: -2 * 86400 }
  },
  sequence: [1, 2, 3, 4, 5],
  mappings: { '/home/you/work/client-app': { email: 'work@company.com', organizationUuid: 'org-2222' } },
  settings: {},
  unclaimed: {},
  liveIdentity: 'you@example.com',
  log: []
})

// The state file is read-modify-written by every invocation, and the app runs reads
// (list, status, config, --version) concurrently with each other and with the mutation
// queue, as the real cswap allows because it locks its vault. Without a lock here two
// overlapping writeFileSync calls interleave (truncate, truncate, long write, short
// write) and the next reader sees the short JSON followed by the long one's tail.
// So each invocation holds an exclusive lock from its first read to its exit; `auto`
// holds it per tick. A holder killed mid-command (a timeout, taskkill /t) leaves its pid
// behind; that lock is taken over only once the pid is dead AND the file is older than
// STALE_MS. The age matters on Windows: a waiter reading the file keeps it delete-pending
// after a holder exits normally, sees that holder's pid dead, and would otherwise delete
// the NEXT holder's fresh lock (two holders, lost writes).
const STALE_MS = 2000
const LOCK = `${STATE}.lock`
let locked = false
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}
function lock() {
  if (locked) return
  mkdirSync(dirname(LOCK) || '.', { recursive: true })
  const deadline = Date.now() + 20000
  for (;;) {
    try {
      const fd = openSync(LOCK, 'wx')
      writeSync(fd, String(process.pid))
      closeSync(fd)
      locked = true
      return
    } catch (e) {
      // Windows may answer EPERM/EBUSY while another process is deleting the file.
      if (!['EEXIST', 'EPERM', 'EBUSY'].includes(e.code)) throw e
    }
    let holder = 0
    let age = 0
    try {
      age = Date.now() - statSync(LOCK).mtimeMs
      holder = Number(readFileSync(LOCK, 'utf8'))
    } catch {
      /* gone or just created and still empty: retry */
    }
    if (holder && age > STALE_MS && !alive(holder)) {
      try {
        unlinkSync(LOCK)
      } catch {
        /* someone else cleared it */
      }
      continue
    }
    if (Date.now() > deadline) {
      err(`fake-cswap: state lock held by pid ${holder} for 20 s`)
      process.exit(4)
    }
    pause(5)
  }
}
function unlock() {
  if (!locked) return
  locked = false
  try {
    unlinkSync(LOCK)
  } catch {
    /* already gone */
  }
}
process.on('exit', unlock)

function load() {
  if (!existsSync(STATE)) {
    const s = seed()
    save(s)
    return s
  }
  return JSON.parse(readFileSync(STATE, 'utf8'))
}
function save(s) {
  mkdirSync(dirname(STATE) || '.', { recursive: true })
  writeFileSync(STATE, JSON.stringify(s, null, 2))
}
const iso = (secs) => new Date(Date.now() + secs * 1000).toISOString()
function window(pct, secs, weekly) {
  const w = { pct, resetsAt: iso(secs), countdown: `${Math.floor(secs / 3600)}h ${Math.floor((secs % 3600) / 60)}m`, clock: '09:00' }
  if (weekly) Object.assign(w, { expectedPct: 50.0, aheadOfPace: pct > 55, projectedExhaustionAt: iso(secs * 3), willLastToReset: pct < 90 })
  return w
}
function row(num, a, active) {
  const r = {
    number: Number(num),
    email: a.email,
    organizationName: a.organizationName || '',
    organizationUuid: a.organizationUuid || '',
    isOrganization: !!a.organizationUuid,
    active,
    usageStatus: a.usageStatus || 'ok',
    usage: null
  }
  if (a.alias) r.alias = a.alias
  if (a.disabled) r.disabled = true
  if (a.loginExpiresIn != null) r.loginExpiresAt = iso(a.loginExpiresIn).replace(/\.\d{3}Z$/, 'Z')
  if (a.plan) r.plan = { ...a.plan, fetchedAt: iso(-3600) }
  if (!a.usageStatus && a.usage) {
    r.usage = {
      fiveHour: window(a.usage.five_hour, a.resetsIn5h ?? 3.5 * 3600),
      sevenDay: window(a.usage.seven_day, 2 * 86400 + 3600, true)
    }
    if (a.usage.scoped) r.usage.scoped = a.usage.scoped.map((s) => ({ ...window(s.pct, 2 * 86400, true), name: s.name }))
    r.usageFetchedAt = new Date().toISOString()
    r.usageAgeSeconds = 12.5
  }
  return r
}
const ref = (s, num) => (num == null ? null : { number: Number(num), email: s.accounts[num]?.email ?? '' })
function resolve(s, ident) {
  if (ident == null) return null
  if (/^\d+$/.test(ident)) return s.accounts[ident] ? ident : null
  for (const [n, a] of Object.entries(s.accounts)) if (a.email === ident || a.alias === ident) return n
  return null
}
function readStdin() {
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}
const fail = (type, message, json) => {
  if (json) out(JSON.stringify({ schemaVersion: 1, error: { type, message } }, null, 2))
  else err(`Error: ${message}`)
  process.exit(1)
}

async function main() {
  const delay = Number(process.env.FAKE_CSWAP_DELAY || 0)
  if (delay) await new Promise((r) => setTimeout(r, delay))
  lock()
  const s = load()
  const json = argv.includes('--json')
  const verb = argv[0]
  const VALUE_OPTS = new Set(['--strategy', '--slot', '--email', '--account', '--purge', '--model', '--interval', '--threshold', '--cooldown', '--alias'])
  const pos = argv.filter((a, i) => !a.startsWith('--') && !VALUE_OPTS.has(argv[i - 1]))
  const opt = (name) => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  s.log.push(argv)
  save(s) // every call is recorded, reads included
  if (process.env.FAKE_CSWAP_FAIL && process.env.FAKE_CSWAP_FAIL === verb) {
    save(s)
    fail('ConfigError', `forced failure for ${verb}`, json)
  }

  switch (verb) {
    case '--version':
      out(`cswap ${s.version}`)
      return
    case 'list': {
      if (argv.includes('--token-status')) {
        for (const n of s.sequence) out(`Account-${n}: ${s.accounts[n].email}\n  token: ${s.accounts[n].usageStatus === 'api_key' ? 'api key' : 'valid'} (expires in 6h) source=file`)
        return
      }
      const accounts = s.sequence.map((n) => row(n, s.accounts[n], s.activeAccountNumber === n))
      if (json) out(JSON.stringify({ schemaVersion: 1, activeAccountNumber: s.activeAccountNumber, accounts }, null, 2))
      else for (const r of accounts) out(`${r.active ? '*' : ' '} Account-${r.number}: ${r.email}`)
      return
    }
    case 'status': {
      const n = s.activeAccountNumber
      const a = s.accounts[n]
      const active = a ? { ...row(n, a, true), managed: true } : null
      if (json) out(JSON.stringify({ schemaVersion: 1, active, totalManagedAccounts: s.sequence.length }, null, 2))
      else out(a ? `Current: Account-${n} (${a.email})` : 'No active account')
      return
    }
    case 'switch': {
      const target = pos[1]
      const strategy = opt('--strategy') || 'rotation'
      let to
      if (target) {
        to = resolve(s, target)
        if (!to) fail('AccountNotFoundError', `No account found with identifier: ${target}`, json)
        if (s.accounts[to].disabled && false) fail('ConfigError', 'disabled', json)
      } else {
        const enabled = s.sequence.filter((n) => !s.accounts[n].disabled)
        if (strategy === 'best') {
          to = enabled.slice().sort((a, b) => (s.accounts[a].usage?.five_hour ?? 100) - (s.accounts[b].usage?.five_hour ?? 100))[0]
        } else {
          const i = enabled.indexOf(s.activeAccountNumber)
          to = enabled[(i + 1) % enabled.length]
          if (strategy === 'next-available') while (s.accounts[to].usage?.five_hour >= 100) to = enabled[(enabled.indexOf(to) + 1) % enabled.length]
        }
      }
      const from = s.activeAccountNumber
      const switched = Number(from) !== Number(to)
      s.activeAccountNumber = Number(to)
      s.liveIdentity = s.accounts[to].email
      save(s)
      const payload = {
        schemaVersion: 1,
        switched,
        from: ref(s, from),
        to: ref(s, to),
        strategy,
        reason: switched ? 'switched' : 'already-active',
        message: switched ? `Switched to Account-${to} (${s.accounts[to].email})` : `Already on Account-${to} (${s.accounts[to].email})`,
        warnings: argv.includes('--force') ? ['Activated stored credentials without backing up the current login'] : []
      }
      if (json) out(JSON.stringify(payload, null, 2))
      else out(payload.message)
      return
    }
    case 'add': {
      const slot = opt('--slot')
      const alias = opt('--alias')
      let n = slot
      // cswap >= 1.9: one question for everything the add removes, the account's old slot
      // included.
      const lives = Object.entries(s.accounts).find(([k, a]) => a.email === s.liveIdentity && k !== slot)?.[0]
      const occupant = slot && s.accounts[slot]?.email !== s.liveIdentity ? s.accounts[slot]?.email : undefined
      if (slot && (lives || occupant)) {
        const notes = []
        if (lives) notes.push(`It lives in slot ${lives} now; slot ${lives} will be emptied.`)
        if (occupant) notes.push(`Slot ${slot} holds ${occupant}; it will be removed.`)
        process.stdout.write(`Add ${s.liveIdentity} [personal] to slot ${slot}? ${notes.join(' ')} [y/N] `)
        const ans = readStdin().trim().split('\n')[0]?.trim().toLowerCase()
        if (ans !== 'y') {
          out('Cancelled')
          save(s)
          return
        }
      }
      if (slot && lives) {
        delete s.accounts[lives]
        s.sequence = s.sequence.filter((x) => x !== Number(lives))
      }
      const existing = Object.entries(s.accounts).find(([, a]) => a.email === s.liveIdentity)?.[0]
      if (!n) n = existing ?? String(Math.max(0, ...s.sequence) + 1)
      s.accounts[n] = { ...(s.accounts[n] ?? {}), email: s.liveIdentity, organizationName: 'Live Org', organizationUuid: 'org-live', usage: { five_hour: 0, seven_day: 0 } }
      if (alias) s.accounts[n].alias = alias
      if (!s.sequence.includes(Number(n))) s.sequence.push(Number(n))
      s.sequence.sort((a, b) => a - b)
      s.activeAccountNumber = Number(n)
      save(s)
      out(`Added Account ${n}: ${s.liveIdentity} [personal] (from live login)`)
      return
    }
    // `cswap login` over pipes, as 1.9.0 behaves with Claude Code 2.1.358: a link, a prompt
    // without a newline, then one code. The code's part before `#` is who signed in.
    case 'login': {
      const target = pos[1] ? resolve(s, pos[1]) : null
      if (pos[1] && !target) fail('AccountNotFoundError', `No account found with identifier: ${pos[1]}`, json)
      const wanted = target && s.accounts[target].email
      // A person is in the loop: the vault is not locked while they are.
      unlock()
      out(`Open the link below in a browser window where you can sign in as ${wanted ?? 'the account to add'}, then paste the code it shows here.`)
      out('Opening browser to sign in…')
      out("If the browser didn't open, visit:\nhttps://claude.ai/oauth/authorize?code=true&state=fake")
      process.stdout.write('Paste code here if prompted > ')
      // Still beating = still running: what a test of cancel looks at.
      const beat = setInterval(() => writeFileSync(`${STATE}.login`, String(Date.now())), 50)
      const code = await new Promise((done) => {
        let got = ''
        process.stdin.on('data', (d) => {
          got += d
          if (got.includes('\n')) done(got.split('\n')[0].trim())
        })
        // EOF is not an answer: the real one goes on waiting for the browser.
      })
      clearInterval(beat)
      process.stdin.destroy()
      const email = code.split('#')[0]
      if (!code.includes('#')) {
        err("Couldn't log in: That code wasn't accepted. It may be incomplete, expired, already used, or from an earlier sign-in attempt. Sign in again to get a new code.")
        err("Error: Claude Code's sign-in did not complete (exit 1). Nothing was changed.")
        process.exit(1)
      }
      out('Login successful.')
      if (wanted && email !== wanted) {
        err(`Error: You signed in as ${email} [personal], but Account ${target} is ${wanted} [personal]. Nothing was changed.`)
        process.exit(1)
      }
      lock()
      const st = load()
      const has = Object.entries(st.accounts).find(([, a]) => a.email === email)?.[0]
      if (!target && email === st.liveIdentity) {
        out(`${email} [personal] is Account ${has}, the account Claude Code is using. Its login was kept and the new sign-in was not saved.`)
        return
      }
      const n = has ?? String(Math.max(0, ...st.sequence) + 1)
      st.accounts[n] = { organizationName: '', organizationUuid: '', usage: { five_hour: 0, seven_day: 0 }, ...st.accounts[n], email, loginExpiresIn: 30 * 86400 }
      if (!st.sequence.includes(Number(n))) st.sequence.push(Number(n))
      save(st)
      out(has ? `Updated credentials for Account ${n} (${email} [personal]).` : `Added Account ${n}: ${email} [personal]`)
      return
    }
    case 'add-token': {
      let token = pos[1]
      let stdin = ''
      if (token === '-' || token === undefined) {
        stdin = readStdin()
        token = stdin.split('\n')[0].trim()
      }
      if (!token) fail('ValidationError', 'No token provided', json)
      const isApi = token.startsWith('sk-ant-api')
      const slot = opt('--slot')
      if (slot && s.accounts[slot]) {
        process.stdout.write(`Overwrite slot ${slot}? [y/N] `)
        const ans = (stdin.split('\n')[1] ?? readStdin()).trim().toLowerCase()
        if (ans !== 'y') {
          out('Cancelled')
          save(s)
          return
        }
      }
      const n = slot ?? String(Math.max(0, ...s.sequence) + 1)
      const email = opt('--email') ?? (isApi ? `api-key-${n}@token.local` : `setup-token-${n}@token.local`)
      s.accounts[n] = { email, organizationName: '', organizationUuid: '', ...(isApi ? { usageStatus: 'api_key' } : { usage: { five_hour: 0, seven_day: 0 } }) }
      if (!s.sequence.includes(Number(n))) s.sequence.push(Number(n))
      s.sequence.sort((a, b) => a - b)
      save(s)
      out(`Added Account ${n}: ${email} (from ${isApi ? 'API key' : 'setup-token'})`)
      return
    }
    case 'remove': {
      const n = resolve(s, pos[1])
      if (!n) fail('AccountNotFoundError', `No account found with identifier: ${pos[1]}`, json)
      process.stdout.write(`Are you sure you want to permanently remove Account-${n} (${s.accounts[n].email})? [y/N] `)
      const ans = readStdin().trim().toLowerCase()
      if (ans !== 'y') {
        out('Cancelled')
        save(s)
        return
      }
      delete s.accounts[n]
      s.sequence = s.sequence.filter((x) => x !== Number(n))
      if (s.activeAccountNumber === Number(n)) s.activeAccountNumber = s.sequence[0] ?? null
      save(s)
      out(`Removed Account-${n}`)
      return
    }
    case 'disable':
    case 'enable': {
      const n = resolve(s, pos[1])
      if (!n) fail('AccountNotFoundError', `No account found with identifier: ${pos[1]}`, json)
      s.accounts[n].disabled = verb === 'disable'
      if (!s.accounts[n].disabled) delete s.accounts[n].disabled
      save(s)
      out(`${verb === 'disable' ? 'Disabled' : 'Enabled'} Account-${n}`)
      return
    }
    case 'alias': {
      if (!pos[1]) {
        const rows = s.sequence.filter((n) => s.accounts[n].alias)
        if (!rows.length) out('No aliases set')
        else {
          out('Aliases:')
          for (const n of rows) out(`  ${n}: ${s.accounts[n].alias} (${s.accounts[n].email})`)
        }
        return
      }
      const n = resolve(s, pos[1])
      if (!n) fail('AccountNotFoundError', `No account found with identifier: ${pos[1]}`, json)
      if (argv.includes('--unset')) {
        delete s.accounts[n].alias
        save(s)
        out(`Removed alias for Account ${n}`)
        return
      }
      const name = pos[2]
      if (!name || /^\d+$/.test(name) || !/^[A-Za-z0-9._-]+$/.test(name)) fail('ValidationError', `Invalid alias: ${name}`, json)
      if (Object.values(s.accounts).some((a) => a.alias === name)) fail('ValidationError', `Alias '${name}' is already used`, json)
      s.accounts[n].alias = name
      save(s)
      out(`Set alias '${name}' for Account ${n}`)
      return
    }
    case 'swap':
    case 'move': {
      const a = resolve(s, pos[1])
      if (!a) fail('AccountNotFoundError', `No account found with identifier: ${pos[1]}`, json)
      let b
      if (verb === 'swap') {
        b = resolve(s, pos[2])
        if (!b) fail('AccountNotFoundError', `No account found with identifier: ${pos[2]}`, json)
      } else {
        b = pos[2]
        if (!/^\d+$/.test(b || '') || Number(b) < 1) fail('ValidationError', `Invalid slot: ${pos[2]}`, json)
      }
      if (a === b) {
        out(`Already in slot ${b}: ${s.accounts[a].email}`)
        return
      }
      const A = s.accounts[a]
      const B = s.accounts[b]
      s.accounts[b] = A
      if (B) s.accounts[a] = B
      else delete s.accounts[a]
      s.sequence = Object.keys(s.accounts).map(Number).sort((x, y) => x - y)
      if (s.activeAccountNumber === Number(a)) s.activeAccountNumber = Number(b)
      else if (s.activeAccountNumber === Number(b)) s.activeAccountNumber = Number(a)
      save(s)
      out(B ? `Swapped Account ${a} and Account ${b}:` : `Moved ${A.email} to slot ${b}`)
      return
    }
    case 'map': {
      if (!pos[1]) {
        const keys = Object.keys(s.mappings)
        if (!keys.length) {
          out('No directory mappings yet.')
          out('Map one with: cswap map <NUM|EMAIL> [PATH]')
          return
        }
        out('Directory mappings:')
        for (const p of keys.sort()) {
          const m = s.mappings[p]
          const n = Object.entries(s.accounts).find(([, a]) => a.email === m.email)?.[0]
          out(n ? `  ${p} → ${n}: ${m.email} [personal]` : `  ${p} → ${m.email} (account removed)`)
        }
        return
      }
      const n = resolve(s, pos[1])
      if (!n) fail('AccountNotFoundError', `No account found with identifier: ${pos[1]}`, json)
      const p = pos[2] || process.cwd()
      s.mappings[p] = { email: s.accounts[n].email, organizationUuid: s.accounts[n].organizationUuid }
      save(s)
      out(`Mapped ${p} → Account-${n} (${s.accounts[n].email})`)
      return
    }
    case 'unmap': {
      const p = pos[1] || process.cwd()
      if (s.mappings[p]) {
        delete s.mappings[p]
        save(s)
        out(`Unmapped ${p}`)
      } else out(`No mapping for ${p}`)
      return
    }
    case 'config': {
      const specs = [
        ['autoswitch.threshold', 90.0],
        ['autoswitch.intervalSeconds', 60.0],
        ['autoswitch.cooldownSeconds', 300.0],
        ['autoswitch.hysteresisPct', 10.0],
        ['autoswitch.strategy', 'best'],
        ['autoswitch.includeApiKeyAccounts', false],
        ['autoswitch.unhealthyTicks', 3],
        ['autoswitch.model', ''],
        ['claude.disableAccountDialog', false],
        ['ui.theme', 'auto']
      ]
      const action = pos[1] || 'list'
      const path = join(dirname(STATE), 'settings.json')
      if (action === 'path') return out(path)
      if (action === 'list') {
        const settings = specs.map(([key, def]) => ({ key, value: key in s.settings ? s.settings[key] : def, isSet: key in s.settings }))
        if (json) out(JSON.stringify({ schemaVersion: 1, path, settings }, null, 2))
        else for (const r of settings) out(`${r.key}  ${r.value}${r.isSet ? '' : '  (default)'}`)
        return
      }
      const key = pos[2]
      const spec = specs.find(([k]) => k === key)
      if (!spec) fail('ValidationError', `Unknown setting: ${key}`, json)
      if (action === 'get') {
        const value = key in s.settings ? s.settings[key] : spec[1]
        return out(json ? JSON.stringify({ schemaVersion: 1, key, value, isSet: key in s.settings }, null, 2) : String(value))
      }
      if (action === 'set') {
        let v = pos[3]
        if (typeof spec[1] === 'number') {
          v = Number(v)
          if (Number.isNaN(v)) fail('ValidationError', `${key} must be a number`, json)
          if (key === 'autoswitch.threshold' && (v < 40 || v > 99.9)) fail('ValidationError', `${key} must be between 40 and 99.9`, json)
        } else if (typeof spec[1] === 'boolean') v = /^(1|true|yes|on)$/i.test(v)
        s.settings[key] = v
        save(s)
        return out(`${key} = ${v}`)
      }
      if (action === 'unset') {
        const was = key in s.settings
        delete s.settings[key]
        save(s)
        return was ? out(`${key} unset (default: ${spec[1]})`) : err(`${key} is not set; nothing to do`)
      }
      fail('ValidationError', `Unknown config action ${action}`, json)
    }
    // eslint-disable-next-line no-fallthrough
    case 'export': {
      const path = pos[1]
      if (!path) fail('ValidationError', 'export needs a path', json)
      const only = opt('--account')
      const nums = only ? [resolve(s, only)] : s.sequence.map(String)
      if (nums.includes(null)) fail('AccountNotFoundError', `No account found with identifier: ${only}`, json)
      const envelope = { version: 2, exportedAt: new Date().toISOString(), full: argv.includes('--full'), accounts: nums.map((n) => ({ slot: Number(n), ...s.accounts[n], credentials: 'REDACTED-FAKE' })) }
      writeFileSync(path, JSON.stringify(envelope, null, 2))
      out(`Exported ${nums.length} account(s) to ${path}`)
      return
    }
    case 'import': {
      const path = pos[1]
      if (!path || !existsSync(path)) fail('ConfigError', `File not found: ${path}`, json)
      const envelope = JSON.parse(readFileSync(path, 'utf8'))
      let imported = 0
      let skipped = 0
      for (const a of envelope.accounts ?? []) {
        const exists = Object.values(s.accounts).some((x) => x.email === a.email)
        if (exists && !argv.includes('--force')) {
          out(`Skipped ${a.email} (already exists, use --force)`)
          skipped++
          continue
        }
        const n = String(a.slot ?? Math.max(0, ...s.sequence) + 1)
        const { slot: _s, credentials: _c, ...rest } = a
        s.accounts[n] = rest
        if (!s.sequence.includes(Number(n))) s.sequence.push(Number(n))
        imported++
      }
      s.sequence.sort((x, y) => x - y)
      save(s)
      out(`Imported ${imported} account(s), skipped ${skipped}`)
      return
    }
    case 'unclaimed': {
      const purge = opt('--purge')
      if (purge) {
        if (!s.unclaimed[purge]) fail('ConfigError', `no unclaimed entry ${purge}`, json)
        delete s.unclaimed[purge]
        save(s)
        return out(`Purged ${purge}`)
      }
      const ids = Object.keys(s.unclaimed)
      if (!ids.length) return out('No unclaimed credential entries')
      for (const id of ids.sort()) out(`${id}  slot ${s.unclaimed[id].slot ?? '?'}  ${s.unclaimed[id].reason ?? 'orphaned (no manifest row)'}`)
      return
    }
    case 'upgrade':
      out('claude-swap is already at the latest version (fake)')
      return
    case 'auto': {
      const once = argv.includes('--once')
      const dry = argv.includes('--dry-run')
      const interval = Number(process.env.FAKE_CSWAP_AUTO_INTERVAL || opt('--interval') || 1) * 1000
      const emit = (o) => out(JSON.stringify({ schemaVersion: 1, ts: new Date().toISOString(), ...o }))
      let ticks = 0
      const tick = () => {
        lock()
        const st = load()
        const active = st.activeAccountNumber
        const headroom = {}
        const windows = {}
        for (const n of st.sequence) {
          const u = st.accounts[n].usage
          headroom[n] = u ? 100 - Math.max(u.five_hour, u.seven_day) : null
          if (u) windows[n] = { '5h': u.five_hour, '7d': u.seven_day }
        }
        emit({ event: 'poll', active: ref(st, active), headroomPct: headroom, threshold: 90, windowsPct: windows })
        const a = st.accounts[active]
        if (a?.usage && Math.max(a.usage.five_hour, a.usage.seven_day) >= 90) {
          const best = st.sequence.filter((n) => n !== active && !st.accounts[n].disabled && st.accounts[n].usage).sort((x, y) => headroom[y] - headroom[x])[0]
          if (best) {
            emit({ event: 'switch', trigger: 'at-limit', from: ref(st, active), to: ref(st, best), warnings: [], dryRun: dry })
            if (!dry) {
              st.activeAccountNumber = Number(best)
              save(st)
            }
            return 0
          }
          emit({ event: 'all-exhausted', earliestResetAt: iso(1800) })
          return 3
        }
        emit({ event: 'no-switch', reason: 'below-threshold', detail: `active headroom ${headroom[active]}%` })
        return 2
      }
      const tickUnlocked = () => {
        try {
          return tick()
        } finally {
          unlock()
        }
      }
      if (once) process.exit(tick())
      // The loop must not hold the lock while it sleeps.
      unlock()
      const loop = () => {
        tickUnlocked()
        ticks++
        emit({ event: 'sleep', seconds: interval / 1000, until: iso(interval / 1000) })
        setTimeout(loop, interval)
      }
      process.on('SIGTERM', () => process.exit(0))
      process.on('SIGINT', () => process.exit(130))
      loop()
      return new Promise(() => {})
    }
    case 'help':
    case '--help':
    case undefined:
      out('usage: cswap <command> [args] [options]  (fake)')
      return
    default:
      err(`Error: unknown command ${verb}`)
      process.exit(2)
  }
}
main()
