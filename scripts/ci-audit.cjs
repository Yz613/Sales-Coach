#!/usr/bin/env node
/** Keep real advisories blocking while retrying temporary npm registry failures.
 * An advisory whose only published fix is a semver-major downgrade is logged
 * and does not fail CI. A same-range fix, a major upgrade, or no fix still fails.
 */
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const BLOCKING = ["moderate", "high", "critical"];

function parseVersion(value) {
  const match = String(value || "").match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1, 4).map(Number) : null;
}

function compareVersion(left, right) {
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

function readDirectVersions() {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8"));
  const versions = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const [name, spec] of Object.entries(pkg.overrides || {})) {
    if (typeof spec === "string" && versions[name] === undefined) versions[name] = spec;
  }
  return versions;
}

function isMajorDowngrade(fix, directVersions) {
  if (!fix || fix === true || typeof fix !== "object" || !fix.isSemVerMajor) return false;
  const suggested = parseVersion(fix.version);
  const current = parseVersion(directVersions[fix.name]);
  if (!suggested || !current) return false;
  return compareVersion(suggested, current) < 0;
}

function classify(report, directVersions) {
  const blocking = [];
  const deferred = [];
  for (const [name, vuln] of Object.entries(report.vulnerabilities || {})) {
    if (!BLOCKING.includes(vuln.severity)) continue;
    if (isMajorDowngrade(vuln.fixAvailable, directVersions)) deferred.push(`${name} (${vuln.severity})`);
    else blocking.push(name);
  }
  return { blocking, deferred };
}

async function main(options = {}) {
  const run = options.run || spawnSync;
  const log = options.console || console;
  const delay = options.delay || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const directVersions = options.directVersions || readDirectVersions();
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = run(process.platform === "win32" ? "npm.cmd" : "npm", ["audit", "--json", "--audit-level=moderate", "--omit=dev"], { encoding: "utf8", timeout: 120000 });
    let report;
    try { report = JSON.parse(result.stdout); } catch { /* an unavailable registry may return no JSON */ }
    const counts = report?.metadata?.vulnerabilities;
    if (report && !report.error && counts && BLOCKING.some(level => counts[level] > 0)) {
      const { blocking, deferred } = classify(report, directVersions);
      if (deferred.length) log.warn(`Ignored advisories whose only fix is a major downgrade: ${deferred.join(", ")}.`);
      if (blocking.length || !report.vulnerabilities) {
        log.error(JSON.stringify(report, null, 2));
        return 1;
      }
      log.log("Production dependency audit passed. Remaining advisories have no forward fix.");
      return 0;
    }
    if (result.status === 0 && report && !report.error && counts) {
      log.log("Production dependency audit passed (no moderate, high, or critical advisories).");
      return 0;
    }
    const code = String(report?.error?.code || result.error?.code || "");
    const detail = `${code} ${report?.error?.summary || ""} ${result.stderr || ""}`;
    const transient = /\b(?:E(?:429|5\d\d)|429|5\d\d|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH)\b|fetch failed|timed? ?out|temporarily unavailable/i.test(detail);
    if (!transient || attempt === 2) {
      log.error(`Dependency audit could not complete${code ? ` (${code})` : ""}. CI remains blocked; check the registry and lockfile.`);
      return 1;
    }
    log.warn(`npm registry temporarily unavailable; retrying audit (${attempt + 2}/3).`);
    await delay(2000 * (attempt + 1));
  }
}
module.exports = { main, isMajorDowngrade };
if (require.main === module) main().then(code => { process.exitCode = code; }).catch(() => { console.error("Dependency audit failed."); process.exitCode = 1; });
