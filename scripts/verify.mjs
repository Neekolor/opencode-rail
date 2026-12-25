// Static checks run by npm run verify: syntax, locales, version sync and code budgets.
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => readFileSync(join(root, p), "utf8")
let failures = 0
const fail = (msg) => {
  failures++
  console.error(`FAIL  ${msg}`)
}
const warn = (msg) => console.log(`WARN  ${msg}`)
const pass = (msg) => console.log(`ok    ${msg}`)

try {
  execFileSync(process.execPath, ["--check", join(root, "gui/init.js")], { stdio: "pipe" })
  pass("gui/init.js syntax")
} catch (e) {
  fail(`gui/init.js syntax: ${String(e.stderr || e.message).split("\n")[0]}`)
}

const init = read("gui/init.js")

const zh = JSON.parse(read("gui/locales/zh.json"))
const en = JSON.parse(read("gui/locales/en.json"))
const zhKeys = Object.keys(zh).sort()
const enKeys = Object.keys(en).sort()
if (JSON.stringify(zhKeys) !== JSON.stringify(enKeys)) {
  fail(`locale key mismatch zh-only=[${zhKeys.filter((k) => !enKeys.includes(k))}] en-only=[${enKeys.filter((k) => !zhKeys.includes(k))}]`)
} else {
  pass(`locale parity (${zhKeys.length} keys)`)
}
const usedKeys = new Set([...init.matchAll(/I18n\.T\("([^"]+)"\)/g)].map((m) => m[1]))
// Keys read through a dynamic lookup in the empty-state ternary.
for (const k of ["empty", "loading", "noTurns"]) usedKeys.add(k)
const missing = [...usedKeys].filter((k) => !(k in zh) || !(k in en))
if (missing.length) fail(`I18n.T keys missing from locales: ${missing.join(", ")}`)
const unused = zhKeys.filter((k) => !usedKeys.has(k))
if (unused.length) warn(`locale keys unused in code: ${unused.join(", ")}`)

// OpenCode Desktop interface locale ids (locales.json in opencode-i18n, including non-BCP47 ids like zht/br/no).
const EXPECTED_LOCALE_IDS = [
  "en", "zh", "zht", "ko", "de", "es", "fr", "da", "ja", "pl", "ru", "uk", "bs", "ar", "he", "no", "br",
  "th", "tr", "hi", "nl", "id", "vi", "it", "ur", "pa", "az", "fi", "sv", "am", "bg", "bn", "ca", "cs", "dv",
  "dz", "el", "et", "fa", "fo", "hr", "hu", "hy", "is", "ka", "kab", "km", "lo", "lt", "lv", "mk", "mn", "ms",
  "my", "ne", "ro", "si", "sk", "sl", "sq", "sr", "tg", "tk", "uz",
]
const catalogs = new Map()
const locDir = join(root, "gui/locales")
for (const file of readdirSync(locDir)) {
  if (!file.endsWith(".json")) continue
  const id = file.slice(0, -5)
  if (catalogs.has(id)) fail(`duplicate locale id: ${id}`)
  catalogs.set(id, JSON.parse(readFileSync(join(locDir, file), "utf8")))
}
const fillDir = join(locDir, "fill")
if (existsSync(fillDir)) {
  for (const file of readdirSync(fillDir)) {
    if (!file.endsWith(".json")) continue
    const id = file.slice(0, -5)
    if (catalogs.has(id)) fail(`locale id ${id} present in both locales/ and locales/fill/`)
    catalogs.set(id, JSON.parse(readFileSync(join(fillDir, file), "utf8")))
  }
}
const sortedExpected = [...EXPECTED_LOCALE_IDS].sort()
const sortedActual = [...catalogs.keys()].sort()
if (JSON.stringify(sortedExpected) !== JSON.stringify(sortedActual)) {
  fail(
    `locale set mismatch: missing=[${sortedExpected.filter((id) => !catalogs.has(id)).join(",")}] extra=[${sortedActual.filter((id) => !sortedExpected.includes(id)).join(",")}]`,
  )
} else {
  let catalogErrors = 0
  for (const [id, cat] of catalogs) {
    const keys = Object.keys(cat).sort()
    if (JSON.stringify(keys) !== JSON.stringify(enKeys)) {
      catalogErrors++
      fail(`locale ${id} key mismatch (expected ${enKeys.length} keys matching en.json)`)
      continue
    }
    for (const k of enKeys) {
      const v = cat[k]
      if (typeof v !== "string" || !v.trim() || v !== v.trim() || v.includes("{{")) {
        catalogErrors++
        fail(`locale ${id}.${k} invalid value: ${JSON.stringify(v)}`)
      }
    }
  }
  if (!catalogErrors) pass(`all ${EXPECTED_LOCALE_IDS.length} locale catalogs match en.json (${enKeys.length} keys)`)
}

const pkg = JSON.parse(read("package.json"))
const lock = JSON.parse(read("package-lock.json"))
const toml = read("gui/plugin.toml")
const tomlVersion = (toml.match(/^version\s*=\s*"([^"]+)"/m) || [])[1]
const contract = (toml.match(/^contract\s*=\s*"([^"]+)"/m) || [])[1]
const lockRootVersion = lock.packages && lock.packages[""] && lock.packages[""].version
if (tomlVersion !== pkg.version || lock.version !== pkg.version || lockRootVersion !== pkg.version) {
  fail(`version mismatch package.json=${pkg.version} plugin.toml=${tomlVersion} lock=${lock.version} lockRoot=${lockRootVersion}`)
} else {
  pass(`version sync (${pkg.version}, contract ${contract})`)
}

// Removed identifiers that must stay unused.
for (const name of ["fireSoon", "dataVer", "renderDirty"]) {
  if (new RegExp(`\\b${name}\\b`).test(init)) fail(`dead reference resurrected: ${name}`)
}
pass("no dead references (fireSoon/dataVer/renderDirty)")

const emptyCatches = (init.match(/catch\s*\([^)]*\)\s*\{\s*\}/g) || []).length
const EMPTY_CATCH_BUDGET = 35
if (emptyCatches > EMPTY_CATCH_BUDGET) fail(`empty catch blocks: ${emptyCatches} > budget ${EMPTY_CATCH_BUDGET}`)
else warn(`empty catch blocks: ${emptyCatches} (budget ${EMPTY_CATCH_BUDGET})`)

// BUILD stamp is printed at startup to identify the running version and must be logged.
const buildStamp = (init.match(/^const BUILD = "([^"]+)"/m) || [])[1] || ""
if (!/^const BUILD = "/m.test(init)) {
  fail("BUILD constant missing")
} else if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(buildStamp)) {
  fail(`BUILD stamp must match YYYY-MM-DD HH:mm (got "${buildStamp}")`)
} else {
  pass(`BUILD stamp present (${buildStamp})`)
  // Public changelog is tracked, so this check also runs in CI.
  const changelog = existsSync(join(root, "CHANGELOG.md")) ? read("CHANGELOG.md") : null
  const sections = changelog ? changelog.split(/^## /m).slice(1) : []
  const loggedInPublic = sections.some((s) => s.includes(buildStamp) && (s.startsWith("未发布") || s.includes(pkg.version)))
  if (!loggedInPublic) fail(`CHANGELOG.md is missing BUILD ${buildStamp} under 未发布 or current version section`)
  else pass("CHANGELOG BUILD entry present")

  // Private work log is gitignored: enforce locally whenever present, skip in clean CI checkouts.
  const workLogPath = join(root, "local", "work-log.md")
  if (existsSync(workLogPath)) {
    if (!readFileSync(workLogPath, "utf8").includes(buildStamp)) {
      fail(`local/work-log.md has no entry for current BUILD ${buildStamp}`)
    } else pass("local work-log BUILD entry present")
  }
}

console.log(failures ? `\n${failures} failure(s)` : "\nall checks passed")
process.exit(failures ? 1 : 0)
