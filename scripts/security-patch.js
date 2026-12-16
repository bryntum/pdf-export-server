#!/usr/bin/env node
'use strict';

// Security patch automation, used by .github/workflows/security-patch.yml and runnable locally.
// See docs/security-patch.md.
//
//   node scripts/security-patch.js global --image <image> --out <file> [--platform linux/amd64]
//   node scripts/security-patch.js global --sbom <spdx file> --out <file>
//       Lists npm packages installed globally in the image (npm itself and what it bundles) and checks
//       them against the npm advisory database. `npm audit` cannot do that, it refuses to run globally.
//       The list is taken from the running image, or from its SBOM (published with every release).
//
//   node scripts/security-patch.js apply --dir <dir> [--max-level <major|minor|patch>] [--dry-run]
//       Reads <dir>/scout-before.sarif and <dir>/global-before.json (both optional), runs `npm audit`,
//       then bumps vulnerable packages in package.json (`overrides`, or the dependency itself when it is
//       a direct one) and in the npm swaps of the Dockerfile. Regenerates package-lock.json.
//       `npm audit fix` is not used on purpose: it does not touch `overrides`.
//       Updates above --max-level are not applied, they are reported as needing manual action. The workflow
//       lowers the level when the image does not build with the updates.
//
//   node scripts/security-patch.js report --dir <dir>
//       Builds <dir>/report.md (initial state, updates applied, new state) and sets the workflow outputs.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT          = path.resolve(__dirname, '..');
const PACKAGE_JSON  = path.join(ROOT, 'package.json');
const PACKAGE_LOCK  = path.join(ROOT, 'package-lock.json');
const DOCKERFILE    = path.join(ROOT, 'Dockerfile');
const REGISTRY      = 'https://registry.npmjs.org';
const APP_PATH      = '/home/pptruser/node_modules/';
const GLOBAL_PATH   = '/usr/local/lib/node_modules/';
const SEVERITIES    = ['critical', 'high', 'medium', 'low', 'unspecified'];
const MAX_ROUNDS    = 3;
// Patch updates are applied silently, minor ones are flagged for review, major ones need testing
const LEVELS        = ['major', 'minor', 'patch'];

//region Helpers

function run(cmd, args, options = {}) {
    return execFileSync(cmd, args, { cwd : ROOT, encoding : 'utf8', maxBuffer : 256 * 1024 * 1024, ...options });
}

// Same as `run`, but returns stdout also when the command exits with non-zero code (`npm audit` does that
// when it finds something)
function runLoose(cmd, args) {
    try {
        return run(cmd, args, { stdio : ['ignore', 'pipe', 'ignore'] });
    }
    catch (e) {
        if (e.stdout) {
            return e.stdout;
        }
        throw e;
    }
}

// The script has no dependencies of its own, semver is taken from npm
let semverModule;
function semver() {
    if (!semverModule) {
        const globalRoot = run('npm', ['root', '-g']).trim();
        semverModule = require(path.join(globalRoot, 'npm', 'node_modules', 'semver'));
    }
    return semverModule;
}

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i].startsWith('--')) {
            const key = argv[i].slice(2);
            args[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
        }
    }
    return args;
}

function readJson(file, fallback) {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

function writeJson(file, data) {
    fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

function setOutput(name, value) {
    console.log(`output ${name}=${value}`);
    if (process.env.GITHUB_OUTPUT) {
        fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
    }
}

function normalizeSeverity(severity) {
    const value = String(severity || '').toLowerCase();
    return value === 'moderate' ? 'medium' : (SEVERITIES.includes(value) ? value : 'unspecified');
}

//endregion

//region npm registry

const versionsCache = new Map();
const rangesCache   = new Map();

function npmView(spec, field) {
    const out = runLoose('npm', ['view', spec, field, '--json']).trim();
    return out ? JSON.parse(out) : null;
}

function stableVersions(name) {
    if (!versionsCache.has(name)) {
        const versions = [].concat(npmView(name, 'versions') || []);
        versionsCache.set(name, versions.filter(v => semver().valid(v) && !semver().prerelease(v)));
    }
    return versionsCache.get(name);
}

// Asks the registry which of the given versions are affected by advisories, same endpoint `npm audit` uses.
// Input: { name : [versions] }, output: { name : [{ title, url, severity, vulnerable_versions }] }
async function bulkAdvisories(packages) {
    const names = Object.keys(packages);
    const result = {};
    for (let i = 0; i < names.length; i += 200) {
        const chunk = Object.fromEntries(names.slice(i, i + 200).map(name => [name, packages[name]]));
        const response = await fetch(`${REGISTRY}/-/npm/v1/security/advisories/bulk`, {
            method  : 'POST',
            headers : { 'Content-Type' : 'application/json' },
            body    : JSON.stringify(chunk)
        });
        if (!response.ok) {
            throw new Error(`Advisory request failed: ${response.status} ${response.statusText}`);
        }
        Object.assign(result, await response.json());
    }
    return result;
}

// All known vulnerable ranges of the package
async function vulnerableRanges(name) {
    if (!rangesCache.has(name)) {
        const advisories = (await bulkAdvisories({ [name] : stableVersions(name) }))[name] || [];
        rangesCache.set(name, advisories.map(a => a.vulnerable_versions).filter(r => semver().validRange(r)));
    }
    return rangesCache.get(name);
}

async function isVulnerable(name, version, extraRanges = []) {
    const ranges = [...await vulnerableRanges(name), ...extraRanges];
    return ranges.some(range => semver().satisfies(version, range));
}

// How big the step between two versions is. A minor step of a 0.x version is breaking, so it counts as major
function updateLevel(from, to) {
    if (semver().major(from) !== semver().major(to)) {
        return 'major';
    }
    if (semver().minor(from) !== semver().minor(to)) {
        return semver().major(from) === 0 ? 'major' : 'minor';
    }
    return 'patch';
}

function maxLevel(...levels) {
    return LEVELS.find(level => levels.includes(level)) || 'patch';
}

// Lowest version above `from` which is not affected by any advisory. The smallest step wins: a patch release
// when there is one, then a minor one, a major one as the last resort. `within` limits the candidates to a
// range (used when a dependent requires one).
async function pickFix(name, from, { extraRanges = [], within } = {}) {
    const candidates = [];
    for (const version of stableVersions(name)) {
        if (semver().gt(version, from) && (!within || semver().satisfies(version, within)) &&
            !await isVulnerable(name, version, extraRanges)) {
            candidates.push(version);
        }
    }
    candidates.sort(semver().compare);
    for (const level of ['patch', 'minor', 'major']) {
        const version = candidates.find(candidate => updateLevel(from, candidate) === level);
        if (version) {
            return { version, level };
        }
    }
    return null;
}

//endregion

//region Reading reports

// "pkg:npm/%40scope/name@1.2.3?foo=bar" -> { type : 'npm', name : '@scope/name', version : '1.2.3' }
function parsePurl(purl) {
    const match = /^pkg:([^/]+)\/(.+?)@([^@?]+)(\?.*)?$/.exec(purl || '');
    if (!match) {
        return null;
    }
    const type = match[1];
    let name = decodeURIComponent(match[2]);
    if (type !== 'npm') {
        // "debian/expat" -> "expat"
        name = name.split('/').pop();
    }
    return { type, name, version : decodeURIComponent(match[3]) };
}

// Summary of a `docker scout cves --format sarif` report
function readScout(file) {
    if (!fs.existsSync(file)) {
        return null;
    }
    const sarif = JSON.parse(fs.readFileSync(file, 'utf8'));
    const summary = { total : 0, bySeverity : {}, byType : {}, fixable : [] };
    for (const sarifRun of sarif.runs || []) {
        const rules = new Map((sarifRun.tool.driver.rules || []).map(rule => [rule.id, rule]));
        for (const result of sarifRun.results || []) {
            const props = (rules.get(result.ruleId) || {}).properties || {};
            const pkg = parsePurl((props.purls || [])[0]) || { type : 'unknown', name : 'unknown', version : '' };
            const severity = normalizeSeverity(props.cvssV3_severity || (props.tags || [])[0]);
            summary.total++;
            summary.bySeverity[severity] = (summary.bySeverity[severity] || 0) + 1;
            summary.byType[pkg.type] = (summary.byType[pkg.type] || 0) + 1;
            if (props.fixed_version && props.fixed_version !== 'not fixed') {
                summary.fixable.push({
                    id        : result.ruleId,
                    type      : pkg.type,
                    name      : pkg.name,
                    version   : pkg.version,
                    fixed     : props.fixed_version,
                    severity,
                    // Scout writes ranges as ">=13.0.5,<=14.0.5"
                    range     : String(props.affected_version || '').replace(/,/g, ' '),
                    locations : (result.locations || [])
                        .map(l => l.physicalLocation && l.physicalLocation.artifactLocation.uri).filter(Boolean)
                });
            }
        }
    }
    return summary;
}

// Summary of `npm audit --json`: only packages which have their own advisory, without dependents
function readAudit(audit, lock) {
    const findings = [];
    for (const entry of Object.values((audit && audit.vulnerabilities) || {})) {
        const advisories = (entry.via || []).filter(via => typeof via === 'object');
        if (!advisories.length) {
            continue;
        }
        const versions = [...new Set((entry.nodes || [])
            .map(node => lock.packages[node] && lock.packages[node].version).filter(Boolean))];
        findings.push({
            name     : entry.name,
            versions,
            nodes    : entry.nodes || [],
            severity : normalizeSeverity(entry.severity),
            titles   : advisories.map(a => a.title),
            urls     : advisories.map(a => a.url),
            ranges   : advisories.map(a => a.range).filter(r => semver().validRange(r))
        });
    }
    return findings;
}

function npmAudit() {
    const out = runLoose('npm', ['audit', '--json']);
    const audit = JSON.parse(out);
    if (audit.error) {
        throw new Error(`npm audit failed: ${JSON.stringify(audit.error)}`);
    }
    return audit;
}

//endregion

//region `global` command

// Runs inside the image, prints every package found under the global node_modules
const LIST_GLOBAL_PACKAGES = `
const fs = require('fs'), path = require('path');
// The image may have no npm, there are no global packages then
let root = '/usr/local/lib/node_modules';
try {
    root = require('child_process').execFileSync('npm', ['root', '-g'], { encoding : 'utf8', stdio : ['ignore', 'pipe', 'ignore'] }).trim();
} catch (e) {}
const found = [];
(function walk(dir) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    for (const name of names) {
        if (name.startsWith('.')) continue;
        const full = path.join(dir, name);
        if (name.startsWith('@')) { walk(full); continue; }
        try {
            const pkg = JSON.parse(fs.readFileSync(path.join(full, 'package.json'), 'utf8'));
            if (pkg.name && pkg.version) found.push({ name : pkg.name, version : pkg.version, path : full });
        } catch (e) {}
        walk(path.join(full, 'node_modules'));
    }
})(root);
console.log(JSON.stringify(found));
`;

// npm packages listed in an SPDX SBOM of the image (`docker scout sbom --format spdx`), with the directory
// each one is installed to: [{ name, version, path }]
function sbomNpmPackages(file) {
    const sbom = readJson(file);
    const files = new Map((sbom.files || []).map(f => [f.SPDXID, f.fileName]));
    const manifests = new Map();
    for (const relationship of sbom.relationships || []) {
        const fileName = files.get(relationship.relatedSpdxElement);
        if (fileName && fileName.endsWith('package.json')) {
            manifests.set(relationship.spdxElementId, [...(manifests.get(relationship.spdxElementId) || []), fileName]);
        }
    }
    const packages = [];
    for (const entry of sbom.packages || []) {
        const ref = (entry.externalRefs || []).find(r => r.referenceType === 'purl');
        const purl = parsePurl(ref && ref.referenceLocator);
        if (purl && purl.type === 'npm') {
            for (const fileName of manifests.get(entry.SPDXID) || []) {
                packages.push({
                    name    : purl.name,
                    version : purl.version,
                    path    : '/' + path.posix.dirname(fileName.replace(/^\/+/, ''))
                });
            }
        }
    }
    return packages;
}

async function commandGlobal(args) {
    if ((!args.image && !args.sbom) || !args.out) {
        throw new Error('Usage: global (--image <image> [--platform <platform>] | --sbom <spdx file>) --out <file>');
    }
    let packages;
    if (args.sbom) {
        // No need to pull and start the image when its SBOM is at hand
        packages = sbomNpmPackages(args.sbom).filter(pkg => pkg.path.startsWith(GLOBAL_PATH));
        args.image = args.sbom;
    }
    else {
        const dockerArgs = ['run', '--rm', '--entrypoint', 'node'];
        if (args.platform) {
            dockerArgs.push('--platform', args.platform);
        }
        packages = JSON.parse(run('docker', [...dockerArgs, args.image, '-e', LIST_GLOBAL_PACKAGES]));
    }

    const request = {};
    for (const pkg of packages) {
        (request[pkg.name] = request[pkg.name] || []).includes(pkg.version) || request[pkg.name].push(pkg.version);
    }
    const advisories = await bulkAdvisories(request);

    const findings = [];
    for (const pkg of packages) {
        const hits = (advisories[pkg.name] || [])
            .filter(a => semver().validRange(a.vulnerable_versions) && semver().satisfies(pkg.version, a.vulnerable_versions));
        if (hits.length) {
            const fix = await pickFix(pkg.name, pkg.version);
            findings.push({
                name     : pkg.name,
                version  : pkg.version,
                path     : pkg.path,
                severity : normalizeSeverity(hits.map(a => normalizeSeverity(a.severity))
                    .sort((a, b) => SEVERITIES.indexOf(a) - SEVERITIES.indexOf(b))[0]),
                titles   : hits.map(a => a.title),
                urls     : hits.map(a => a.url),
                ranges   : hits.map(a => a.vulnerable_versions),
                fixed    : fix && fix.version
            });
        }
    }
    writeJson(args.out, { image : args.image, packages, findings });
    console.log(`Global packages in ${args.image}: ${packages.length}, vulnerable: ${findings.length}`);
    findings.forEach(f => console.log(`  ${f.name}@${f.version} (${f.severity}) -> ${f.fixed || 'no fix'}`));
}

//endregion

//region `apply` command

class Patcher {
    constructor(globalPackages, maxLevel = 'major') {
        this.pkg            = readJson(PACKAGE_JSON);
        this.dockerfile     = fs.readFileSync(DOCKERFILE, 'utf8');
        this.globalPackages = globalPackages || [];
        // Updates above this level are not applied, see `allowed`
        this.maxLevel       = maxLevel;
        this.updates        = [];
        this.manual         = [];
        this.skipped        = [];
        this.queue          = [];
        // Packages patched already, a package is reported by several sources
        this.handled        = new Set();
        this.reloadLock();
    }

    // Is the fix within the allowed update level. When it is not, it is remembered as skipped
    allowed(name, from, fix, reason) {
        if (LEVELS.indexOf(fix.level) >= LEVELS.indexOf(this.maxLevel)) {
            return true;
        }
        const known = this.skipped.find(s => s.name === name && s.from === from && s.to === fix.version);
        if (!known) {
            this.skipped.push({ name, from, to : fix.version, level : fix.level, reason });
            console.log(`  skipped: ${name} ${from} -> ${fix.version} [${fix.level}] (${reason})`);
        }
        return false;
    }

    reloadLock() {
        this.lock = readJson(PACKAGE_LOCK, { packages : {} });
    }

    record(where, name, from, to, reason, level = 'patch') {
        if (from === to) {
            return;
        }
        // The same entry may be bumped twice, by a finding and then by a requirement of another package
        const previous = this.updates.find(u => u.where === where && u.name === name && u.to === from);
        if (previous) {
            previous.to = to;
            previous.reason += `; ${reason}`;
            previous.level = maxLevel(previous.level, level);
        }
        else {
            this.updates.push({ where, name, from, to, reason, level });
        }
        console.log(`  ${where}: ${name} ${from || '(none)'} -> ${to} [${level}] (${reason})`);
    }

    addManual(text) {
        if (!this.manual.includes(text)) {
            this.manual.push(text);
            console.log(`  manual: ${text}`);
        }
    }

    //region package.json

    directSection(name) {
        return ['dependencies', 'devDependencies', 'optionalDependencies']
            .find(section => this.pkg[section] && this.pkg[section][name]);
    }

    // Exact pins of the package in `overrides`, on any level: [{ holder, key, version, label }]
    overridePins(name, holder = this.pkg.overrides || {}, trail = []) {
        const pins = [];
        for (const [key, value] of Object.entries(holder)) {
            const isTarget = key === name || (key === '.' && trail[trail.length - 1] === name);
            if (typeof value === 'string') {
                if (isTarget && semver().valid(value)) {
                    pins.push({ holder, key, version : value, label : [...trail, key].join(' > ') });
                }
            }
            else if (value && typeof value === 'object') {
                pins.push(...this.overridePins(name, value, [...trail, key]));
            }
        }
        return pins;
    }

    lockInstances(name) {
        const suffix = `node_modules/${name}`;
        return Object.entries(this.lock.packages)
            .filter(([key]) => key === suffix || key.endsWith(`/${suffix}`))
            .map(([key, value]) => ({ key, version : value.version }));
    }

    // Names of the packages which resolve their dependency `name` to the given lockfile node
    dependents(name, node) {
        const result = new Set();
        for (const [key, value] of Object.entries(this.lock.packages)) {
            const deps = { ...value.dependencies, ...value.optionalDependencies, ...(key === '' ? value.devDependencies : {}) };
            if (!deps[name]) {
                continue;
            }
            // Node resolution: nearest node_modules going up from the dependent
            let dir = key;
            for (;;) {
                const candidate = (dir ? `${dir}/` : '') + `node_modules/${name}`;
                if (this.lock.packages[candidate]) {
                    if (candidate === node) {
                        result.add(key === '' ? '' : key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length));
                    }
                    break;
                }
                if (!dir) {
                    break;
                }
                const index = dir.lastIndexOf('/node_modules/');
                dir = index === -1 ? '' : dir.slice(0, index);
            }
        }
        return [...result];
    }

    async bumpDirect(name, section, version, extraRanges, reason) {
        const spec = this.pkg[section][name];
        const prefix = (/^[~^]/.exec(spec) || [''])[0];
        const fix = await pickFix(name, version, { extraRanges });
        if (!fix) {
            return this.addManual(`\`${name}@${version}\` (${section}) is vulnerable and has no fixed release yet`);
        }
        if (!this.allowed(name, version, fix, reason)) {
            return;
        }
        this.pkg[section][name] = prefix + fix.version;
        this.record(`package.json ${section}`, name, spec, prefix + fix.version, reason, fix.level);
        this.queue.push({ scope : 'app', name, version : fix.version });
    }

    // Makes sure the app does not install the vulnerable version of a transitive dependency
    async bumpOverride(name, version, nodes, extraRanges, reason) {
        const fix = await pickFix(name, version, { extraRanges });
        if (!fix) {
            return this.addManual(`\`${name}@${version}\` is vulnerable and has no fixed release yet`);
        }
        if (!this.allowed(name, version, fix, reason)) {
            return;
        }
        this.pkg.overrides = this.pkg.overrides || {};

        // 1. The version is pinned by an existing override: bump the pin
        const pins = this.overridePins(name).filter(pin => pin.version === version);
        if (pins.length) {
            for (const pin of pins) {
                pin.holder[pin.key] = fix.version;
                this.record('package.json overrides', pin.label, version, fix.version, reason, fix.level);
            }
        }
        else {
            const instances   = this.lockInstances(name);
            const sameMajor   = instances.every(i => semver().major(i.version) === semver().major(version));
            const hasTopLevel = Object.prototype.hasOwnProperty.call(this.pkg.overrides, name);

            // 2. Every installed copy is on the same major: one override for all of them
            if (sameMajor && !hasTopLevel) {
                this.pkg.overrides[name] = fix.version;
                this.record('package.json overrides', name, null, fix.version, `${reason}, was ${version}`, fix.level);
            }
            // 3. Several majors are installed: override only for the packages using the vulnerable copy
            else {
                const parents = new Set();
                (nodes.length ? nodes : instances.filter(i => i.version === version).map(i => i.key))
                    .forEach(node => this.dependents(name, node).forEach(parent => parents.add(parent)));
                parents.delete('');
                if (!parents.size) {
                    return this.addManual(`\`${name}@${version}\` should be updated to ${fix.version}, but no package depending on it was found in package-lock.json`);
                }
                for (const parent of parents) {
                    const current = this.pkg.overrides[parent];
                    const holder = typeof current === 'string' ? { '.' : current } : (current || {});
                    holder[name] = fix.version;
                    this.pkg.overrides[parent] = holder;
                    this.record('package.json overrides', `${parent} > ${name}`, null, fix.version, `${reason}, was ${version}`, fix.level);
                }
            }
        }
        this.queue.push({ scope : 'app', name, version : fix.version });
    }

    async patchApp(name, version, nodes, extraRanges, reason) {
        if (this.handled.has(`app:${name}@${version}`)) {
            return;
        }
        this.handled.add(`app:${name}@${version}`);
        const section = this.directSection(name);
        if (section) {
            await this.bumpDirect(name, section, version, extraRanges, reason);
        }
        else {
            await this.bumpOverride(name, version, nodes, extraRanges, reason);
        }
    }

    //endregion

    //region Dockerfile

    // npm packages replaced in the image manually: curl .../<name>/-/<basename>-<version>.tgz
    dockerSwap(name) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
        const base = name.split('/').pop().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regexp = new RegExp(`(registry\\.npmjs\\.org/${escaped}/-/${base}-)(\\d+\\.\\d+\\.\\d+[^/\\s]*?)(\\.tgz)`);
        const match = regexp.exec(this.dockerfile);
        return match && { regexp, version : match[2] };
    }

    async patchGlobal(name, version, extraRanges, reason) {
        if (this.handled.has(`global:${name}@${version}`)) {
            return;
        }
        this.handled.add(`global:${name}@${version}`);
        const swap = this.dockerSwap(name);
        if (!swap) {
            const fix = await pickFix(name, version, { extraRanges });
            return this.addManual(`Global \`${name}@${version}\` (bundled with npm in the image) is vulnerable` +
                (fix ? `, fixed in ${fix.version}` : ', no fixed release yet') +
                '. It is not swapped in the Dockerfile: update npm there or add a swap for it');
        }
        if (!await isVulnerable(name, swap.version, extraRanges)) {
            // Dockerfile already has a fixed version, the scanned image is just older
            return;
        }
        const fix = await pickFix(name, swap.version, { extraRanges });
        if (!fix) {
            return this.addManual(`Global \`${name}@${swap.version}\` is vulnerable and has no fixed release yet`);
        }
        if (!this.allowed(name, swap.version, fix, reason)) {
            return;
        }
        this.setDockerSwap(name, swap, fix.version, reason, fix.level);
    }

    setDockerSwap(name, swap, version, reason, level) {
        this.dockerfile = this.dockerfile.replace(swap.regexp, `$1${version}$3`);
        this.record('Dockerfile npm swap', name, swap.version, version, reason, level);
        this.queue.push({ scope : 'global', name, version });
    }

    //endregion

    // A bumped package may require newer versions of packages which are pinned next to it
    async cascade() {
        const seen = new Set();
        while (this.queue.length) {
            const { scope, name, version } = this.queue.shift();
            const id = `${scope}:${name}@${version}`;
            if (seen.has(id)) {
                continue;
            }
            seen.add(id);
            // npm may wrap the result of an exact version query into an array
            const dependencies = [].concat(npmView(`${name}@${version}`, 'dependencies') || {}).pop() || {};
            for (const [dep, range] of Object.entries(dependencies)) {
                if (!semver().validRange(range)) {
                    continue;
                }
                const reason = `required by ${name}@${version} (${range})`;
                if (scope === 'app') {
                    for (const pin of this.overridePins(dep)) {
                        // Pins for another major belong to other packages
                        if (!semver().satisfies(pin.version, range) && semver().intersects(`^${pin.version}`, range)) {
                            const fix = await pickFix(dep, pin.version, { within : range });
                            if (fix && !this.allowed(dep, pin.version, fix, reason)) {
                                continue;
                            }
                            if (fix) {
                                pin.holder[pin.key] = fix.version;
                                this.record('package.json overrides', pin.label, pin.version, fix.version, reason, fix.level);
                                this.queue.push({ scope, name : dep, version : fix.version });
                            }
                            else {
                                this.addManual(`Override \`${pin.label}\` ${pin.version} does not satisfy ${reason}, no suitable release found`);
                            }
                        }
                    }
                }
                else {
                    const swap = this.dockerSwap(dep);
                    if (swap) {
                        if (!semver().satisfies(swap.version, range)) {
                            const fix = await pickFix(dep, swap.version, { within : range });
                            if (fix && !this.allowed(dep, swap.version, fix, reason)) {
                                continue;
                            }
                            if (fix) {
                                this.setDockerSwap(dep, swap, fix.version, reason, fix.level);
                            }
                            else {
                                this.addManual(`Dockerfile swap of \`${dep}\` ${swap.version} does not satisfy ${reason}, no suitable release found`);
                            }
                        }
                    }
                    else {
                        // Not swapped: npm's own copy has to satisfy the range
                        const bundled = this.globalPackages.find(p => p.name === dep && p.path.endsWith(`npm/node_modules/${dep}`));
                        if (bundled && !semver().satisfies(bundled.version, range)) {
                            this.addManual(`Global \`${dep}@${bundled.version}\` bundled with npm does not satisfy ${reason}: add a swap for it to the Dockerfile`);
                        }
                    }
                }
            }
        }
    }

    save() {
        writeJson(PACKAGE_JSON, this.pkg);
        fs.writeFileSync(DOCKERFILE, this.dockerfile);
    }
}

async function commandApply(args) {
    if (!args.dir) {
        throw new Error('Usage: apply --dir <dir> [--max-level <major|minor|patch>] [--dry-run]');
    }
    const levelLimit = args['max-level'] || 'major';
    if (!LEVELS.includes(levelLimit)) {
        throw new Error(`Unknown update level "${levelLimit}", expected one of: ${LEVELS.join(', ')}`);
    }
    fs.mkdirSync(args.dir, { recursive : true });

    const scout        = readScout(path.join(args.dir, 'scout-before.sarif'));
    const globalReport = readJson(path.join(args.dir, 'global-before.json'), { packages : [], findings : [] });
    const patcher      = new Patcher(globalReport.packages, levelLimit);
    const originals    = [PACKAGE_JSON, PACKAGE_LOCK, DOCKERFILE].map(file => [file, fs.readFileSync(file)]);

    const auditBefore = readAudit(npmAudit(), patcher.lock);
    let auditAfter = auditBefore;
    writeJson(path.join(args.dir, 'audit-before.json'), auditBefore);

    // Image findings: npm packages of the app and of the global npm
    console.log('Docker Scout and global packages:');
    // Scout reports every CVE separately, a package is patched once for all of them
    const scoutPackages = new Map();
    for (const finding of (scout ? scout.fixable : []).filter(f => f.type === 'npm')) {
        const key = `${finding.name}@${finding.version}`;
        const entry = scoutPackages.get(key) ||
            { name : finding.name, version : finding.version, ids : [], ranges : [], locations : [] };
        entry.ids.push(finding.id);
        if (semver().validRange(finding.range)) {
            entry.ranges.push(finding.range);
        }
        entry.locations.push(...finding.locations);
        scoutPackages.set(key, entry);
    }
    for (const entry of scoutPackages.values()) {
        const reason = entry.ids[0] + (entry.ids.length > 1 ? ` and ${entry.ids.length - 1} more` : '') + ' (Docker Scout)';
        const inGlobal = entry.locations.some(l => l.includes(GLOBAL_PATH));
        const inApp = entry.locations.some(l => l.includes(APP_PATH)) || !inGlobal;
        if (inApp) {
            await patcher.patchApp(entry.name, entry.version, [], entry.ranges, reason);
        }
        if (inGlobal) {
            await patcher.patchGlobal(entry.name, entry.version, entry.ranges, reason);
        }
    }
    for (const finding of globalReport.findings) {
        await patcher.patchGlobal(finding.name, finding.version, finding.ranges, `${finding.urls[0]} (global packages audit)`);
    }
    await patcher.cascade();

    // npm audit findings. Fixing them changes the dependency tree, so audit is repeated
    for (let round = 1; round <= MAX_ROUNDS; round++) {
        console.log(`npm audit, round ${round}:`);
        const before = patcher.updates.length;
        if (round > 1) {
            // The dependency tree is new, a package left in the report has to be looked at again
            patcher.handled.clear();
        }
        for (const finding of auditAfter) {
            for (const version of finding.versions) {
                // Might be handled already by a Scout finding
                const pinned = patcher.overridePins(finding.name).some(pin => pin.version !== version &&
                    semver().major(pin.version) === semver().major(version) && semver().gt(pin.version, version));
                if (!pinned || round > 1) {
                    await patcher.patchApp(finding.name, version, finding.nodes, finding.ranges, `${finding.urls[0]} (npm audit)`);
                }
            }
        }
        await patcher.cascade();
        patcher.save();

        if (patcher.updates.length === before && round > 1) {
            break;
        }
        if (patcher.updates.some(u => u.where.startsWith('package.json'))) {
            run('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { stdio : 'inherit' });
            patcher.reloadLock();
        }
        auditAfter = readAudit(npmAudit(), patcher.lock);
        if (!auditAfter.length || patcher.updates.length === before) {
            break;
        }
    }

    writeJson(path.join(args.dir, 'audit-after.json'), auditAfter);
    writeJson(path.join(args.dir, 'updates.json'), {
        updates  : patcher.updates,
        manual   : patcher.manual,
        skipped  : patcher.skipped,
        // The biggest update applied: the next level to give up when the image does not build
        level    : patcher.updates.length ? maxLevel(...patcher.updates.map(u => u.level)) : 'none',
        maxLevel : patcher.maxLevel
    });

    if (args['dry-run']) {
        originals.forEach(([file, content]) => fs.writeFileSync(file, content));
        console.log('Dry run: package.json, package-lock.json and Dockerfile are restored');
    }

    const scoutFixable = scout ? scout.fixable.length : 0;
    console.log(`Updates: ${patcher.updates.length}, manual actions: ${patcher.manual.length}, ` +
        `npm audit: ${auditBefore.length} -> ${auditAfter.length}`);
    setOutput('updates', patcher.updates.length);
    // Is there anything to rebuild the image for
    setOutput('work', scoutFixable + auditBefore.length + globalReport.findings.length + patcher.updates.length > 0);
}

//endregion

//region `report` command

function severityLine(bySeverity) {
    const parts = SEVERITIES.filter(s => bySeverity[s]).map(s => `${bySeverity[s]} ${s}`);
    return parts.length ? parts.join(', ') : 'none';
}

function stateSection(lines, { image, scout, audit, globalReport }) {
    if (image) {
        lines.push(`Image: \`${image}\``, '');
    }
    lines.push('| Source | Vulnerabilities | With a fix available |', '|---|---|---|');
    if (scout) {
        lines.push(`| Docker Scout (image) | ${scout.total} (${severityLine(scout.bySeverity)}) | ${scout.fixable.length} |`);
    }
    else {
        lines.push('| Docker Scout (image) | not scanned | - |');
    }
    lines.push(`| npm audit (package-lock.json) | ${audit.length} | ${audit.length} |`);
    if (globalReport) {
        lines.push(`| Global npm packages in the image (${globalReport.packages.length}) | ${globalReport.findings.length} | ${globalReport.findings.filter(f => f.fixed).length} |`);
    }
    lines.push('');

    // A package can have a lot of advisories, the first ones are enough to find the rest
    const shortList = (items, max = 3) => items.slice(0, max).join(' ') +
        (items.length > max ? ` and ${items.length - max} more` : '');
    const rows = [];
    // Scout reports every CVE separately, one row per package here
    const scoutPackages = new Map();
    for (const f of scout ? scout.fixable : []) {
        const key = `${f.type}:${f.name}@${f.version}`;
        const entry = scoutPackages.get(key) || { ...f, ids : [], fixes : [], severities : [] };
        entry.ids.push(f.id);
        entry.severities.push(f.severity);
        if (!entry.fixes.includes(f.fixed)) {
            entry.fixes.push(f.fixed);
        }
        scoutPackages.set(key, entry);
    }
    for (const f of scoutPackages.values()) {
        const severity = SEVERITIES.find(s => f.severities.includes(s));
        rows.push(`| Docker Scout | \`${f.name}\` (${f.type}) | ${f.version} | ${f.fixes.join(', ')} | ${severity} | ${shortList(f.ids)} |`);
    }
    for (const f of audit) {
        rows.push(`| npm audit | \`${f.name}\` | ${f.versions.join(', ')} | | ${f.severity} | ${shortList(f.urls)} |`);
    }
    for (const f of globalReport ? globalReport.findings : []) {
        rows.push(`| Global packages | \`${f.name}\` | ${f.version} | ${f.fixed || 'no fix'} | ${f.severity} | ${shortList(f.urls)} |`);
    }
    if (rows.length) {
        lines.push('| Found by | Package | Installed | Fixed in | Severity | Advisory |', '|---|---|---|---|---|---|', ...rows, '');
    }
    else {
        lines.push('Nothing to patch.', '');
    }
}

function commandReport(args) {
    if (!args.dir) {
        throw new Error('Usage: report --dir <dir> [--image-before <image>] [--image-after <image>]');
    }
    const file = name => path.join(args.dir, name);
    const before = {
        image        : args['image-before'],
        scout        : readScout(file('scout-before.sarif')),
        audit        : readJson(file('audit-before.json'), []),
        globalReport : readJson(file('global-before.json'), null)
    };
    const built = fs.existsSync(file('scout-after.sarif'));
    const after = {
        image        : args['image-after'],
        scout        : readScout(file('scout-after.sarif')),
        audit        : readJson(file('audit-after.json'), []),
        globalReport : readJson(file('global-after.json'), null)
    };
    const { updates, manual, skipped = [] } = readJson(file('updates.json'), { updates : [], manual : [] });
    // Updates given up because the image did not build with them, see the build step of the workflow
    for (const skip of skipped) {
        manual.push(`\`${skip.name}\` ${skip.from} → ${skip.to} is a **${skip.level}** update and it was **not applied**: ` +
            `the image does not build or the tests fail with it, see the log of the workflow run. Fixes ${skip.reason}`);
    }

    const level = updates.length ? maxLevel(...updates.map(u => u.level)) : 'none';
    const lines = [];
    if (level === 'major') {
        lines.push('> [!CAUTION]', '> **This pull request contains MAJOR version updates. They may break the server: test it manually before merging.**', '');
    }
    else if (level === 'minor') {
        lines.push('> [!WARNING]', '> This pull request contains minor version updates, review them before merging.', '');
    }
    lines.push('## Initial state', '');
    stateSection(lines, before);

    lines.push('## Updates applied', '');
    if (updates.length) {
        const marks = { major : ':rotating_light: **MAJOR**', minor : ':warning: minor', patch : 'patch' };
        lines.push('| Where | Package | From | To | Update | Reason |', '|---|---|---|---|---|---|');
        updates.forEach(u => lines.push(`| ${u.where} | \`${u.name}\` | ${u.from || '-'} | ${u.to} | ${marks[u.level]} | ${u.reason} |`));
        lines.push('');
    }
    else {
        lines.push('No changes to package.json or Dockerfile.', '');
    }

    lines.push('## New state', '');
    let fixableAfter = 0;
    let rebuildFixed = 0;
    if (built) {
        lines.push('Image rebuilt without cache from this branch, tests passed during the build.', '');
        stateSection(lines, after);
        fixableAfter = after.scout.fixable.length + after.audit.length +
            (after.globalReport ? after.globalReport.findings.length : 0);
        // System packages are upgraded by `apt-get upgrade` in the Dockerfile, a rebuild is enough for them
        const left = new Set(after.scout.fixable.map(f => `${f.id}:${f.name}`));
        rebuildFixed = before.scout ? before.scout.fixable.filter(f => f.type !== 'npm' && !left.has(`${f.id}:${f.name}`)).length : 0;
        if (rebuildFixed) {
            lines.push(`${rebuildFixed} system package ${rebuildFixed === 1 ? 'vulnerability is' : 'vulnerabilities are'} fixed by the rebuild alone: a new release publishes the fix.`, '');
        }
    }
    else {
        lines.push('The image was not rebuilt, nothing to patch.', '');
    }
    if (manual.length) {
        lines.push('### Needs manual action', '', ...manual.map(m => `- ${m}`), '');
    }

    // Changes when findings or updates change, used to avoid repeating the same notification every day
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([
        updates.map(u => [u.where, u.name, u.to]),
        manual,
        (built ? after : before).scout ? (built ? after : before).scout.fixable.map(f => [f.id, f.name, f.version]) : [],
        rebuildFixed
    ])).digest('hex').slice(0, 16);
    lines.push(`<!-- security-patch-fingerprint:${fingerprint} -->`, '');

    fs.writeFileSync(file('report.md'), lines.join('\n'));
    console.log(lines.join('\n'));

    setOutput('fingerprint', fingerprint);
    setOutput('updates', updates.length);
    setOutput('level', level);
    setOutput('fixable_after', fixableAfter);
    setOutput('rebuild_fixed', rebuildFixed);
    setOutput('manual', manual.length);
    // Something a human has to look at when there is no pull request
    setOutput('attention', fixableAfter + rebuildFixed + manual.length > 0);
}

//endregion

async function main() {
    const [command, ...rest] = process.argv.slice(2);
    const args = parseArgs(rest);
    switch (command) {
        case 'global': return commandGlobal(args);
        case 'apply': return commandApply(args);
        case 'report': return commandReport(args);
        default: throw new Error('Usage: security-patch.js <global|apply|report> [options]');
    }
}

main().catch(error => {
    console.error(error.stack || error.message);
    process.exit(1);
});
