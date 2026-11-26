export const meta = {
  name: 'probe',
  description: 'Test a running app with one QA tester per area, each in its own browser session or on its own device, then replay every finding in a fresh session before reporting it',
  whenToUse: 'Called by /qa after it has mapped the app and signed in; run /qa rather than this directly. Pass args {mode, areas, roles, baseUrl, runDir, driver, chromeRole, devices, readOnly, maxTesters, keyPrefix, firstId, context, findings}.',
  phases: [
    { title: 'Explore', detail: 'one tester per area: web areas in parallel lanes, each device\'s areas one after another' },
    { title: 'Reproduce', detail: 'a fresh session replays each area\'s findings; only what reproduces is reported', model: 'sonnet' },
    { title: 'Recheck', detail: 'after fixes: replay each finding to see whether it still happens', model: 'sonnet' },
  ],
}

// args: {
//   mode?: 'explore' | 'recheck'   default 'explore'
//   areas?: {name, platform, role, entry, pages, flows, files, shell, device}[]   explore: the areas from /qa's map
//   roles?: {name, seed?, auth?, profile?, canAccess?}[]   how each role signs in, first match wins:
//     seed: the project file holding this role's test account (each tester signs in itself, in its own session)
//     auth: a saved state file; profile: a signed-in browser profile each tester copies
//     canAccess: the names of the areas this role may use ('*': all); roles barred from an area get access checks there
//   baseUrl?: string               the web app's URL; web areas must be on it
//   runDir: string                 where screenshots and flow files go, e.g. {{TASKS_DIR}}/qa/2026-11-26
//   driver?: 'playwright' | 'chrome'   default 'playwright'; with chrome, web testers run one at a time in the QA browser
//   chromeRole?: string            chrome: the role the QA browser is signed in as (areas for other roles are skipped)
//   devices?: {platform, id, name, appId, role}[]   booted simulators or emulators, the app installed and signed in as role
//   readOnly?: bool                production: nothing that creates, changes or deletes data, or sends anything
//   maxTesters?: number            web testers at once, default 4 (at most 6)
//   keyPrefix?: string             explore: prefix of the refs findings get before they're confirmed, default 'A' (a rerun uses 'B', …)
//   firstId?: number               explore: the number of the first confirmed id (QA-n), default 1, so a rerun continues the numbering
//   context?: string               notes for every agent: test accounts, side effects to avoid, what the user wants looked at
//   findings?: finding[]           recheck: the findings to replay ({id, severity, title, platform, device, role, where, viewport, steps, expected, actual})
// }
let a = args || {}
if (typeof a === 'string') {
  try {
    a = JSON.parse(a)
  } catch {
    throw new Error('probe: pass args as an object; run /qa rather than this directly')
  }
}
const mode = a.mode === 'recheck' ? 'recheck' : 'explore'
const driver = a.driver === 'chrome' ? 'chrome' : 'playwright'
const chromeRole = typeof a.chromeRole === 'string' ? a.chromeRole : ''
const maxTesters = driver === 'chrome' ? 1 : Math.max(1, Math.min(Number(a.maxTesters) || 4, 6))
const runDir = String(a.runDir || '{{TASKS_DIR}}/qa/run').replace(/\/+$/, '')
const baseUrl = typeof a.baseUrl === 'string' ? a.baseUrl.replace(/\/+$/, '') : ''
const roles = (Array.isArray(a.roles) ? a.roles : []).filter(r => r && r.name)
const devices = (Array.isArray(a.devices) ? a.devices : []).filter(d => d && d.id)
const keyPrefix = typeof a.keyPrefix === 'string' && /^[A-Za-z]+$/.test(a.keyPrefix) ? a.keyPrefix : 'A'
const firstId = Math.max(1, Math.floor(Number(a.firstId)) || 1)
const notes = typeof a.context === 'string' && a.context.trim() ? `\n\nNotes from /qa: ${a.context.trim()}` : ''
const readOnly = a.readOnly ? '\n\nRead-only: this is a production app. Don\'t submit anything that creates, changes or deletes data or sends a message.' : ''

const list = v => (Array.isArray(v) ? v : typeof v === 'string' && v ? [v] : []).map(String).filter(Boolean)
const slug = (s, i) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || `area-${i + 1}`
const PLATFORMS = ['web', 'ios', 'android']
const platformOf = p => {
  const v = p == null || p === '' ? 'web' : String(p).trim().toLowerCase()
  return PLATFORMS.includes(v) ? v : null
}
const originOf = u => {
  const m = /^(https?:\/\/[^/?#]+)/i.exec(String(u || ''))
  return m ? m[1].toLowerCase() : ''
}
const RANK = { critical: 0, important: 1, minor: 2 }

const FINDINGS = {
  type: 'object',
  required: ['findings', 'blocked', 'covered', 'summary'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'title', 'where', 'role', 'steps', 'expected', 'actual'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'important', 'minor'] },
          title: { type: 'string' },
          category: { type: 'string' },
          where: { type: 'string' },
          role: { type: 'string' },
          viewport: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          expected: { type: 'string' },
          actual: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
          files: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    more: { type: 'integer' },
    blocked: {
      type: 'array',
      items: {
        type: 'object',
        required: ['what', 'reason', 'needs'],
        properties: {
          what: { type: 'string' },
          reason: { type: 'string' },
          needs: { type: 'string', enum: ['sign-in', 'data', 'side-effect', 'device', 'other'] },
          role: { type: 'string' },
          url: { type: 'string' },
        },
      },
    },
    covered: { type: 'string' },
    summary: { type: 'string' },
  },
}
const VERDICTS = {
  type: 'object',
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'result', 'reason'],
        properties: {
          id: { type: 'string' },
          result: { type: 'string', enum: ['reproduced', 'not-reproduced', 'not-a-bug', 'blocked'] },
          reason: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
        },
      },
    },
  },
}

// ── How each agent signs in and drives its browser or device ──
const roleOf = name => roles.find(r => r.name === name)
// true or false when the map says whether a role may use an area, null when it doesn't say
const mayUse = (r, area) => (Array.isArray(r.canAccess) ? r.canAccess.includes('*') || r.canAccess.includes(area.name) : null)
const signIn = name => {
  const guest = !name || name === 'guest'
  if (driver === 'chrome') {
    if (guest) return 'as a guest, which the QA browser can\'t do (it has one sign-in, which must stay): mark it `blocked`'
    if (chromeRole && name !== chromeRole) return `as ${name}, which the QA browser can't do (it's signed in as ${chromeRole}): mark it \`blocked\``
    return `as ${name}: the QA browser is already signed in`
  }
  if (guest) return 'as a guest: a fresh session with no sign-in'
  const r = roleOf(name)
  if (r && r.seed) return `as ${name}: sign in yourself, in your own session, with ${name}'s test account in \`${r.seed}\``
  if (r && r.auth) return `as ${name}: run \`state-load ${r.auth}\` after \`open\``
  if (r && r.profile) return `as ${name}: open a copy of the signed-in profile \`${r.profile}\` (see Driving a Browser)`
  return `as ${name}, but there is no saved sign-in for that role: test what a guest can reach and list the rest under \`blocked\` (needs \`sign-in\`, role ${name})`
}
const signInHow = r => {
  if (r.seed) return `sign in with its test account in \`${r.seed}\``
  if (r.auth) return `\`state-load ${r.auth}\``
  if (r.profile) return `a copy of the profile \`${r.profile}\``
  return ''
}
// Who should be kept out of an area: guests (unless the map lets them in), and roles the map bars from it
const barred = area => {
  if (driver === 'chrome') return []
  const out = []
  const guest = roleOf('guest')
  if (area.role && area.role !== 'guest' && (!guest || mayUse(guest, area) !== true)) out.push('a guest session (no sign-in)')
  for (const r of roles) {
    if (r.name === 'guest' || r.name === area.role || mayUse(r, area) !== false || !signInHow(r)) continue
    out.push(`${r.name} (${signInHow(r)})`)
  }
  return out
}
const webDriver = session => (driver === 'chrome'
  ? 'Driver: Claude in Chrome. Work in a new tab of your own in the QA browser the caller selected, and close it when you finish.'
  : `Driver: Playwright CLI, session \`${session}\`. Use \`-s=${session}\` on every call; name any second session (a guest, another role) \`${session}-guest\`, \`${session}-<role>\`.`)
const deviceDriver = d => `Device: ${d.name || d.platform} (${d.platform}, id \`${d.id}\`), app \`${d.appId || 'from the area'}\`, installed and signed in${d.role ? ` as ${d.role}` : ''}. Never sign out of it. Drive it as in Driving a Device.`
const deviceRole = (area, d) => {
  const want = area.role || 'guest'
  const have = d.role || ''
  if (!have || want === have) return `Test as the device is signed in${have ? ` (${have})` : ''}.`
  if (want === 'guest') return `This area is for signed-out users, but the device is signed in as ${have} and must stay that way for the other testers. Test what you can reach as ${have} (give those findings role ${have}), and list the rest under \`blocked\` (needs \`sign-in\`, role guest).`
  return `This area is meant for ${want}, but the device is signed in as ${have}. Test as ${have}, give your findings role ${have}, and list what needs ${want} under \`blocked\` (needs \`sign-in\`, role ${want}).`
}

// ── Explore mode: the areas, one tester each ──
const skipped = []
const usedSlugs = new Set()
const names = (Array.isArray(a.areas) ? a.areas : []).filter(x => x && x.name).map(x => String(x.name))
const areas = []
;(Array.isArray(a.areas) ? a.areas : []).filter(x => x && x.name).forEach((x, i) => {
  const platform = platformOf(x.platform)
  const name = String(x.name)
  const label = names.filter(n => n === name).length > 1 ? `${name} (${platform || x.platform})` : name
  if (!platform) {
    skipped.push({ area: label, reason: `unknown platform "${x.platform}" (use web, ios or android)` })
    return
  }
  let s = slug(name, i)
  if (usedSlugs.has(s)) s = `${s}-${platform}`
  for (let n = 2; usedSlugs.has(s); n++) s = `${slug(name, i)}-${platform}-${n}`
  usedSlugs.add(s)
  areas.push({ ...x, name, label, key: `${keyPrefix}${i + 1}`, slug: s, platform, pages: list(x.pages), flows: list(x.flows), files: list(x.files) })
})

const explorePrompt = (area, how) => {
  const web = area.platform === 'web'
  const others = areas.filter(o => o !== area).map(o => o.label)
  const keepOut = web ? barred(area) : []
  const device = !web && deviceFor(area)
  const start = area.entry || (web ? baseUrl : 'the app\'s first screen')
  return `Explore mode. Test this area of the app: ${area.label} (${area.platform}).
Start at ${start}${web && baseUrl && !/^https?:/i.test(start) ? ` on ${baseUrl}` : ''}.${area.pages.length ? ` Pages or screens: ${area.pages.join(', ')}.` : ''}${area.flows.length ? ` Flows to cover: ${area.flows.join('; ')}.` : ''}${area.files.length ? ` Its code: ${area.files.join(', ')}.` : ''}
${web ? `Sign in ${signIn(area.role)}.` : deviceRole(area, device)}${keepOut.length ? ` These shouldn't reach this area, so check each is refused: ${keepOut.join(', ')}.` : ''}
${how}
Save screenshots and flow files under \`${runDir}/${area.slug}/\`.${web ? (area.shell ? ' You own the app shell: navigation, header, footer, the 404 page, and errors that show on every page.' : ' Another tester owns the app shell (navigation, header, footer, the 404 page): skip issues there.') : ''}${others.length ? ` Other testers cover ${others.join(', ')}; stay in your area.` : ''}${readOnly}${notes}

Follow your Explore Mode instructions.`
}

const reproPrompt = (items, how, recheck, folder) => {
  const web = items.some(f => f.platform === 'web')
  const rolesUsed = [...new Set(items.map(f => f.role || 'guest'))]
  return `Reproduce mode${recheck ? ' (recheck after fixes)' : ''}. ${recheck ? 'These findings have been fixed. Replay each one to see whether it still happens.' : 'Another tester reported these findings. Replay each one from a fresh start to see whether it happens.'}
${web && baseUrl ? `App: ${baseUrl} (paths in the findings are on it).\n` : ''}${how}
${web ? `Sign in per finding: ${rolesUsed.map(r => `${r}: ${signIn(r)}`).join('; ')}.` : 'The device is signed in already.'}
Save screenshots under \`${runDir}/${folder}/\`, named after the finding's id.${readOnly}${notes}

${JSON.stringify(items.map(f => ({ id: f.id, severity: f.severity, title: f.title, role: f.role, where: f.where, viewport: f.viewport, steps: f.steps, expected: f.expected, actual: f.actual })), null, 2)}

Return a verdict for every id. Follow your Reproduce Mode instructions.`
}

// Verdicts by finding id. Batches of 8, each in a session of its own; a finding with no verdict gets one more try.
const verdicts = new Map()
const BATCH = 8
const replay = (items, how, recheck, folder, label, phaseName) => agent(reproPrompt(items, how, recheck, folder), {
  label, phase: phaseName, agentType: 'qa', schema: VERDICTS, model: 'sonnet',
})
const checkBatches = async (items, howFor, suffix, label, phaseName, recheck, folder) => {
  const many = items.length > BATCH
  for (let i = 0, b = 1; i < items.length; i += BATCH, b++) {
    const batch = items.slice(i, i + BATCH)
    const r = await replay(batch, howFor(`${suffix}${many ? `-${b}` : ''}`), recheck, folder, `${label}${many ? ` (${b})` : ''}`, phaseName)
    const ids = new Set(batch.map(f => f.id))
    for (const v of (r && r.verdicts) || []) if (ids.has(v.id) && !verdicts.has(v.id)) verdicts.set(v.id, v)
  }
}
const check = async (items, howFor, label, phaseName, recheck) => {
  const folder = recheck ? 'recheck' : 'reproduce'
  await checkBatches(items, howFor, '', label, phaseName, recheck, folder)
  const unanswered = items.filter(f => !verdicts.has(f.id))
  if (unanswered.length) await checkBatches(unanswered, howFor, '-retry', `${label} (retry)`, phaseName, recheck, folder)
  // A critical finding that didn't show up may be intermittent: one more try on its own, before it's dropped or called fixed.
  for (const f of items.filter(x => x.severity === 'critical' && (verdicts.get(x.id) || {}).result === 'not-reproduced')) {
    const r = await replay([f], howFor('-2nd'), recheck, folder, `${label}: ${f.id} (2nd try)`, phaseName)
    const v = ((r && r.verdicts) || []).find(x => x.id === f.id)
    if (v && v.result === 'reproduced') verdicts.set(f.id, v)
  }
}

// Lanes: web testers at once, at most maxTesters. Each device runs its own areas one after another.
const lanesOf = (items, count) => {
  const out = Array.from({ length: Math.min(count, items.length) }, () => [])
  items.forEach((x, i) => out[i % out.length].push(x))
  return out
}
function deviceFor(x) {
  return devices.find(d => d.id === x.device) || devices.find(d => d.platform === x.platform)
}
const groupByDevice = (items, skip) => {
  const groups = new Map()
  for (const x of items) {
    const d = deviceFor(x)
    if (!d) {
      skip(x)
      continue
    }
    if (!groups.has(d.id)) groups.set(d.id, { device: d, items: [] })
    groups.get(d.id).items.push(x)
  }
  return [...groups.values()]
}
const brief = f => ({
  id: f.id, severity: f.severity, title: f.title, category: f.category, area: f.area, platform: f.platform,
  role: f.role, where: f.where, viewport: f.viewport, steps: f.steps, expected: f.expected, actual: f.actual,
  evidence: f.evidence, files: f.files,
})

if (mode === 'recheck') {
  // ── Recheck: replay fixed findings ──
  const findings = []
  const couldNotCheck = []
  for (const f of (Array.isArray(a.findings) ? a.findings : []).filter(x => x && x.id)) {
    const platform = platformOf(f.platform)
    if (!platform) couldNotCheck.push({ id: String(f.id), title: f.title, reason: `unknown platform "${f.platform}"` })
    else findings.push({ ...f, id: String(f.id), platform, steps: list(f.steps), evidence: list(f.evidence), files: list(f.files) })
  }
  if (!findings.length && !couldNotCheck.length) throw new Error('probe: recheck needs args.findings, the findings to replay')
  phase('Recheck')
  const web = findings.filter(f => f.platform === 'web')
  const lanes = lanesOf(web, Math.min(maxTesters, Math.ceil(web.length / 4)))
  const groups = groupByDevice(findings.filter(f => f.platform !== 'web'), f => couldNotCheck.push({ id: f.id, title: f.title, reason: `no ${f.platform} device is ready` }))
  log(`Rechecking ${findings.length} finding(s): ${web.length} on the web in ${lanes.length} lane(s), ${findings.length - web.length} on ${groups.length} device(s)`)
  await parallel([
    ...lanes.map((lane, li) => () => check(lane, s => webDriver(`qa-recheck-${li + 1}${s}`), `recheck: web ${li + 1}`, 'Recheck', true)),
    ...groups.map(g => () => check(g.items, () => deviceDriver(g.device), `recheck: ${g.device.name || g.device.id}`, 'Recheck', true)),
  ])
  const fixed = []
  const stillFailing = []
  const disputed = []
  for (const f of findings) {
    if (couldNotCheck.some(c => c.id === f.id)) continue
    const v = verdicts.get(f.id)
    if (!v || v.result === 'blocked') couldNotCheck.push({ id: f.id, title: f.title, reason: v ? v.reason : 'no verdict came back' })
    else if (v.result === 'reproduced') stillFailing.push({ id: f.id, title: f.title, reason: v.reason, evidence: list(v.evidence) })
    else if (v.result === 'not-a-bug') disputed.push({ id: f.id, title: f.title, reason: v.reason })
    else fixed.push({ id: f.id, title: f.title, reason: v.reason })
  }
  log(`${fixed.length} no longer happen, ${stillFailing.length} still failing, ${disputed.length} disputed, ${couldNotCheck.length} not checked`)
  return {
    mode, fixed, stillFailing, disputed, couldNotCheck,
    howToApply: 'Mark each finding in the report: fixed (only if a fixer changed code for it; otherwise "no longer reproduces"), still failing, disputed (the replay calls the behavior intended: show the reason and let the user decide), or not checked. Send still-failing ones back to a fixer with the recheck reason (at most one more round), then recheck those again.',
  }
}

// ── Explore: one tester per area, then a fresh session replays what it found ──
if (!areas.length && !skipped.length) throw new Error('probe: no areas to test; /qa maps the app first')
const web = []
for (const x of areas.filter(y => y.platform === 'web')) {
  const entryOrigin = originOf(x.entry)
  if (!baseUrl && !entryOrigin) skipped.push({ area: x.label, reason: 'no URL for the web app' })
  else if (!baseUrl) skipped.push({ area: x.label, reason: `its entry ${x.entry} wasn't checked as a safe host (pass baseUrl)` })
  else if (entryOrigin && entryOrigin !== originOf(baseUrl)) skipped.push({ area: x.label, reason: `its entry ${x.entry} is on another host than ${baseUrl}` })
  else if (driver === 'chrome' && (!x.role || x.role === 'guest')) skipped.push({ area: x.label, reason: 'it needs a signed-out browser, and the QA browser has one sign-in' })
  else if (driver === 'chrome' && chromeRole && x.role !== chromeRole) skipped.push({ area: x.label, reason: `it needs ${x.role}, and the QA browser is signed in as ${chromeRole}` })
  else web.push(x)
}
// Someone has to own the shared layout and errors on every page
if (web.length && !web.some(x => x.shell)) web[0].shell = true
const lanes = lanesOf(web, maxTesters)
const groups = groupByDevice(areas.filter(x => x.platform !== 'web'), x => skipped.push({ area: x.label, reason: `no ${x.platform} device is ready` }))
const testable = web.length + groups.reduce((n, g) => n + g.items.length, 0)
if (skipped.length) log(`Skipped: ${skipped.map(s => `${s.area} (${s.reason})`).join(', ')}`)
if (!testable) throw new Error(`probe: nothing can be tested (${skipped.map(s => `${s.area}: ${s.reason}`).join('; ')})`)
log(`${web.length} web area(s) in ${lanes.length} lane(s)${groups.length ? `, ${testable - web.length} area(s) on ${groups.length} device(s)` : ''}`)

phase('Explore')
const reports = new Map()
const missingTesters = []
const found = []
const explore = async (area, how) => {
  const r = await agent(explorePrompt(area, how), { label: `explore: ${area.label}`, phase: 'Explore', agentType: 'qa', schema: FINDINGS })
  if (!r) {
    missingTesters.push(area.label)
    return []
  }
  reports.set(area.key, r)
  const device = area.platform === 'web' ? null : deviceFor(area)
  const items = (r.findings || []).map((f, k) => ({
    ...f, id: `${area.key}-${k + 1}`, n: k, key: area.key, area: area.label, platform: area.platform,
    role: f.role || (device && device.role) || area.role || 'guest',
    steps: list(f.steps), evidence: list(f.evidence), files: list(f.files),
  }))
  found.push(...items)
  return items
}
await parallel([
  ...lanes.map((lane, li) => async () => {
    for (const area of lane) {
      const items = await explore(area, webDriver(`qa-${li + 1}-${area.slug}`))
      if (items.length) await check(items, s => webDriver(`qa-${li + 1}-check-${area.slug}${s}`), `reproduce: ${area.label}`, 'Reproduce', false)
    }
  }),
  ...groups.map(g => async () => {
    const how = deviceDriver(g.device)
    const items = []
    for (const area of g.items) items.push(...await explore(area, how))
    if (items.length) await check(items, () => how, `reproduce: ${g.device.name || g.device.id}`, 'Reproduce', false)
  }),
])
if (missingTesters.length === testable) throw new Error('probe: no tester returned a result')
if (missingTesters.length) log(`No result from the testers of: ${missingTesters.join(', ')}`)

const order = new Map(areas.map((x, i) => [x.key, i]))
found.sort((x, y) => RANK[x.severity] - RANK[y.severity] || order.get(x.key) - order.get(y.key) || x.n - y.n)
const confirmed = []
const unverified = []
const dropped = []
for (const f of found) {
  const v = verdicts.get(f.id)
  if (!v || v.result === 'blocked') unverified.push({ ...brief(f), reason: v ? v.reason : 'no reproducer returned a verdict' })
  else if (v.result === 'reproduced') confirmed.push({ ...brief(f), id: `QA-${firstId + confirmed.length}`, ref: f.id, evidence: [...f.evidence, ...list(v.evidence)] })
  else dropped.push({ ...brief(f), result: v.result, reason: v.reason })
}
const inOrder = areas.filter(x => reports.has(x.key))
const blocked = inOrder.flatMap(x => (reports.get(x.key).blocked || []).map(b => ({ area: x.label, ...b })))
const leftOut = inOrder.reduce((n, x) => n + (reports.get(x.key).more || 0), 0)
if (leftOut) log(`Testers left out ${leftOut} lower-priority finding(s) over their limit`)
log(`${confirmed.length} confirmed, ${dropped.length} dropped, ${unverified.length} unverified, ${blocked.length} blocked`)
return {
  mode, driver,
  areas: areas.map(x => x.label),
  confirmed, unverified, dropped, blocked, skipped, missingTesters, leftOut,
  nextId: firstId + confirmed.length,
  coverage: inOrder.map(x => `${x.label}: ${reports.get(x.key).covered}`),
  summaries: inOrder.map(x => `${x.label}: ${reports.get(x.key).summary}`),
  howToApply: 'Write the report: confirmed findings by severity with their ids, unverified ones separately and flagged, how many were dropped and why, then blocked, skipped and missing areas as Not tested, and the coverage. For blocked sign-ins, sign in again and rerun only those areas, narrowed to what was blocked, with keyPrefix "B" and firstId set to nextId. Then offer fixes.',
}
