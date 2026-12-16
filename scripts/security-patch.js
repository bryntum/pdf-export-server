#!/usr/bin/env node
'use strict';

// Security patch automation, used by .github/workflows/security-patch.yml and runnable locally.
// See docs/security-patch.md.
//
//   node scripts/security-patch.js apply --dir <dir> [--max-level <major|minor|patch>] [--no-refresh] [--dry-run]
//       Reads <dir>/scout-before.sarif (optional) and runs `npm audit`, then:
//       - bumps Node.js in the Dockerfile to the latest release of the same major version,
//       - updates package-lock.json to the latest versions package.json allows (`npm update`). A fix is often
//         released before its advisory reaches the databases npm audit and Docker Scout read,
//       - bumps packages which are still vulnerable in package.json: `overrides`, or the dependency itself
//         when it is a direct one. `npm audit fix` is not used on purpose: it does not touch `overrides`.
//       Updates above --max-level are not applied, --no-refresh skips `npm update`. What is skipped is
//       reported as needing manual action. The workflow uses both when the image does not build with the
//       updates, <dir>/updates.json tells it what to give up next (`fallback`).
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
const NODE_RELEASES = 'https://nodejs.org/dist/index.json';
const DOCKER_HUB    = 'https://hub.docker.com/v2';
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

//region Registries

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

// Is the tag of the official Node.js image published on Docker Hub, for the platform the image is built for
async function nodeImageExists(tag) {
    const url = `${DOCKER_HUB}/repositories/library/node/tags/${tag}`;
    const response = await fetch(url);
    if (response.status === 404) {
        return false;
    }
    if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}: ${url}`);
    }
    const images = (await response.json()).images || [];
    return images.some(image => image.os === 'linux' && image.architecture === 'amd64');
}

// The latest Node.js release of the same major version which is newer than `current` and has its image on
// Docker Hub: { version, security : [versions of the security releases it includes], pending : [newer
// releases which have no image yet] }. Releases are listed by nodejs.org, which also tells the security ones.
// An image is published some time after the release (days sometimes), the Dockerfile cannot use it before.
async function newerNodeRelease(current, tagSuffix) {
    const response = await fetch(NODE_RELEASES);
    if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}: ${NODE_RELEASES}`);
    }
    const releases = (await response.json())
        .map(release => ({ version : String(release.version).replace(/^v/, ''), security : Boolean(release.security) }))
        .filter(release => semver().valid(release.version) &&
            semver().major(release.version) === semver().major(current) && semver().gt(release.version, current))
        .sort((a, b) => semver().rcompare(a.version, b.version));
    const pending = [];
    for (const release of releases) {
        if (await nodeImageExists(release.version + tagSuffix)) {
            return {
                version  : release.version,
                security : releases.filter(r => r.security && semver().lte(r.version, release.version)).map(r => r.version),
                pending
            };
        }
        pending.push(release.version);
    }
    return pending.length ? { version : null, security : [], pending } : null;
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
                    id       : result.ruleId,
                    type     : pkg.type,
                    name     : pkg.name,
                    version  : pkg.version,
                    fixed    : props.fixed_version,
                    severity,
                    // Scout writes ranges as ">=13.0.5,<=14.0.5"
                    range    : String(props.affected_version || '').replace(/,/g, ' ')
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

// "node_modules/a/node_modules/@scope/b" -> "@scope/b"
function nodeName(key) {
    return key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
}

// Packages which have another version in the second lockfile: [{ name, from, to, level, dev }]
function lockfileChanges(before, after) {
    const changes = new Map();
    for (const [key, node] of Object.entries(after.packages || {})) {
        const previous = (before.packages || {})[key];
        if (!key || !previous || !previous.version || !node.version || previous.version === node.version) {
            continue;
        }
        const name = nodeName(key);
        const id = `${name}@${previous.version}>${node.version}`;
        const entry = changes.get(id) || {
            name,
            from  : previous.version,
            to    : node.version,
            level : semver().valid(previous.version) && semver().valid(node.version)
                ? (semver().gt(node.version, previous.version) ? updateLevel(previous.version, node.version) : 'major')
                : 'major',
            dev   : true
        };
        // Used by the server when at least one copy is not a development dependency
        entry.dev = entry.dev && Boolean(node.dev);
        changes.set(id, entry);
    }
    return [...changes.values()].sort((a, b) => a.name.localeCompare(b.name));
}

//endregion

//region `apply` command

class Patcher {
    constructor(levelLimit = 'major') {
        this.pkg        = readJson(PACKAGE_JSON);
        this.dockerfile = fs.readFileSync(DOCKERFILE, 'utf8');
        // Updates above this level are not applied, see `allowed`
        this.maxLevel   = levelLimit;
        this.updates    = [];
        this.manual     = [];
        this.skipped    = [];
        this.queue      = [];
        // Packages patched already, a package is reported by several sources
        this.handled    = new Set();
        this.reloadLock();
    }

    reloadLock() {
        this.lock = readJson(PACKAGE_LOCK, { packages : {} });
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

    //region Dockerfile

    // Node.js comes from the official image, the tag has its exact version: FROM node:24.22.3-trixie-slim AS node
    async patchNode() {
        // 1: "FROM node:", 2: version, 3: the rest of the tag ("-trixie-slim"), 4: " AS node"
        const match = /^(FROM node:)(\d+\.\d+\.\d+)(-\S+)( AS node)$/m.exec(this.dockerfile);
        if (!match) {
            return this.addManual('Node.js version is not found in the Dockerfile (`FROM node:<version>-... AS node`), it is not updated');
        }
        let release;
        try {
            release = await newerNodeRelease(match[2], match[3]);
        }
        catch (e) {
            // Not a reason to give up the rest
            return console.warn(`  Node.js releases or images are not available, Node.js is not updated: ${e.message}`);
        }
        if (!release) {
            return;
        }
        if (release.pending.length) {
            // Nothing to do about it, the next runs take the release when its image is published
            console.log(`  Node.js ${release.pending.join(', ')} is released, node:${release.pending[0]}${match[3]} is not on Docker Hub yet`);
        }
        if (!release.version) {
            return;
        }
        const fix = { version : release.version, level : updateLevel(match[2], release.version) };
        const reason = release.security.length
            ? `includes Node.js security release${release.security.length > 1 ? 's' : ''} ${release.security.join(', ')}`
            : 'new Node.js release';
        if (!this.allowed('node', match[2], fix, reason)) {
            return;
        }
        this.dockerfile = this.dockerfile.replace(match[0], `${match[1]}${fix.version}${match[3]}${match[4]}`);
        this.record('Dockerfile', 'node', match[2], fix.version, reason, fix.level);
    }

    //endregion

    //region package.json

    directSection(name) {
        return ['dependencies', 'devDependencies', 'optionalDependencies']
            .find(section => this.pkg[section] && this.pkg[section][name]);
    }

    // Versions pinned in `overrides`, on any level: an exact version, or a ~ or ^ range.
    // [{ holder, key, raw, prefix, version, label }]
    overridePins(name, holder = this.pkg.overrides || {}, trail = []) {
        const pins = [];
        for (const [key, value] of Object.entries(holder)) {
            const isTarget = key === name || (key === '.' && trail[trail.length - 1] === name);
            if (typeof value === 'string') {
                const match = /^([~^]?)(\d+\.\d+\.\d+\S*)$/.exec(value);
                if (isTarget && match && semver().valid(match[2])) {
                    pins.push({ holder, key, raw : value, prefix : match[1], version : match[2], label : [...trail, key].join(' > ') });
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
                        result.add(key === '' ? '' : nodeName(key));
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
        this.queue.push({ name, version : fix.version });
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

        // 1. An existing override allows the vulnerable version: move it
        const pins = this.overridePins(name).filter(pin => semver().satisfies(version, pin.raw));
        if (pins.length) {
            for (const pin of pins) {
                pin.holder[pin.key] = pin.prefix + fix.version;
                this.record('package.json overrides', pin.label, pin.raw, pin.prefix + fix.version, reason, fix.level);
            }
        }
        else {
            // New overrides allow patch updates, they are applied by `npm update`
            const value       = `~${fix.version}`;
            const instances   = this.lockInstances(name);
            const sameMajor   = instances.every(i => semver().major(i.version) === semver().major(version));
            const hasTopLevel = Object.prototype.hasOwnProperty.call(this.pkg.overrides, name);

            // 2. Every installed copy is on the same major: one override for all of them
            if (sameMajor && !hasTopLevel) {
                this.pkg.overrides[name] = value;
                this.record('package.json overrides', name, null, value, `${reason}, was ${version}`, fix.level);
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
                    holder[name] = value;
                    this.pkg.overrides[parent] = holder;
                    this.record('package.json overrides', `${parent} > ${name}`, null, value, `${reason}, was ${version}`, fix.level);
                }
            }
        }
        this.queue.push({ name, version : fix.version });
    }

    async patch(name, version, nodes, extraRanges, reason) {
        if (this.handled.has(`${name}@${version}`)) {
            return;
        }
        this.handled.add(`${name}@${version}`);
        const section = this.directSection(name);
        if (section) {
            await this.bumpDirect(name, section, version, extraRanges, reason);
        }
        else {
            await this.bumpOverride(name, version, nodes, extraRanges, reason);
        }
    }

    // A bumped package may require newer versions of packages which are pinned in `overrides` too
    async cascade() {
        const seen = new Set();
        while (this.queue.length) {
            const { name, version } = this.queue.shift();
            if (seen.has(`${name}@${version}`)) {
                continue;
            }
            seen.add(`${name}@${version}`);
            // npm may wrap the result of an exact version query into an array
            const dependencies = [].concat(npmView(`${name}@${version}`, 'dependencies') || {}).pop() || {};
            for (const [dep, range] of Object.entries(dependencies)) {
                if (!semver().validRange(range)) {
                    continue;
                }
                const reason = `required by ${name}@${version} (${range})`;
                for (const pin of this.overridePins(dep)) {
                    // Pins for another major belong to other packages
                    if (semver().intersects(pin.raw, range) || !semver().intersects(`^${pin.version}`, range)) {
                        continue;
                    }
                    const fix = await pickFix(dep, pin.version, { within : range });
                    if (!fix) {
                        this.addManual(`Override \`${pin.label}\` ${pin.raw} does not satisfy ${reason}, no suitable release found`);
                    }
                    else if (this.allowed(dep, pin.version, fix, reason)) {
                        pin.holder[pin.key] = pin.prefix + fix.version;
                        this.record('package.json overrides', pin.label, pin.raw, pin.prefix + fix.version, reason, fix.level);
                        this.queue.push({ name : dep, version : fix.version });
                    }
                }
            }
        }
    }

    //endregion

    save() {
        writeJson(PACKAGE_JSON, this.pkg);
        fs.writeFileSync(DOCKERFILE, this.dockerfile);
    }
}

function updateLockfile(args) {
    run('npm', [...args, '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { stdio : 'inherit' });
}

async function commandApply(args) {
    if (!args.dir) {
        throw new Error('Usage: apply --dir <dir> [--max-level <major|minor|patch>] [--no-refresh] [--dry-run]');
    }
    const levelLimit = args['max-level'] || 'major';
    if (!LEVELS.includes(levelLimit)) {
        throw new Error(`Unknown update level "${levelLimit}", expected one of: ${LEVELS.join(', ')}`);
    }
    const refresh = !args['no-refresh'];
    fs.mkdirSync(args.dir, { recursive : true });

    const scout      = readScout(path.join(args.dir, 'scout-before.sarif'));
    const patcher    = new Patcher(levelLimit);
    const originals  = [PACKAGE_JSON, PACKAGE_LOCK, DOCKERFILE].map(file => [file, fs.readFileSync(file)]);
    const lockBefore = patcher.lock;

    const auditBefore = readAudit(npmAudit(), lockBefore);
    writeJson(path.join(args.dir, 'audit-before.json'), auditBefore);

    console.log('Node.js:');
    await patcher.patchNode();

    // Latest versions package.json allows. Fixes arrive this way before their advisories are published.
    if (refresh) {
        console.log('npm update:');
        updateLockfile(['update']);
        patcher.reloadLock();
    }
    else {
        console.log('npm update is skipped');
    }
    let auditAfter = refresh ? readAudit(npmAudit(), patcher.lock) : auditBefore;

    // Image findings in npm packages. Scout reports every CVE separately, a package is patched once for all
    console.log('Docker Scout:');
    const scoutPackages = new Map();
    for (const finding of (scout ? scout.fixable : []).filter(f => f.type === 'npm')) {
        const key = `${finding.name}@${finding.version}`;
        const entry = scoutPackages.get(key) || { name : finding.name, version : finding.version, ids : [], ranges : [] };
        entry.ids.push(finding.id);
        if (semver().validRange(finding.range)) {
            entry.ranges.push(finding.range);
        }
        scoutPackages.set(key, entry);
    }
    for (const entry of scoutPackages.values()) {
        // The published image may be older than the lockfile, the version may be gone already
        if (patcher.lockInstances(entry.name).some(instance => instance.version === entry.version)) {
            const reason = entry.ids[0] + (entry.ids.length > 1 ? ` and ${entry.ids.length - 1} more` : '') + ' (Docker Scout)';
            await patcher.patch(entry.name, entry.version, [], entry.ranges, reason);
        }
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
                await patcher.patch(finding.name, version, finding.nodes, finding.ranges, `${finding.urls[0]} (npm audit)`);
            }
        }
        await patcher.cascade();
        patcher.save();

        if (patcher.updates.length === before && round > 1) {
            break;
        }
        if (patcher.updates.some(u => u.where.startsWith('package.json'))) {
            updateLockfile(['install']);
            patcher.reloadLock();
        }
        auditAfter = readAudit(npmAudit(), patcher.lock);
        if (!auditAfter.length || patcher.updates.length === before) {
            break;
        }
    }

    // Every package which got another version, whatever the reason
    const advisoryNames = new Set([...auditBefore, ...scoutPackages.values()].map(f => f.name));
    const packages = lockfileChanges(lockBefore, patcher.lock)
        .map(change => ({ ...change, advisory : advisoryNames.has(change.name) }));

    // What the workflow should give up next when the image does not build with these changes:
    // first the general update of the lockfile, then major updates, then minor ones
    const applied = patcher.updates.length ? maxLevel(...patcher.updates.map(u => u.level)) : 'none';
    let fallback = null;
    if (refresh && packages.length) {
        fallback = `--no-refresh --max-level ${levelLimit}`;
    }
    else if (applied === 'major' || applied === 'minor') {
        fallback = `${refresh ? '' : '--no-refresh '}--max-level ${applied === 'major' ? 'minor' : 'patch'}`;
    }

    writeJson(path.join(args.dir, 'audit-after.json'), auditAfter);
    writeJson(path.join(args.dir, 'updates.json'), {
        updates  : patcher.updates,
        manual   : patcher.manual,
        skipped  : patcher.skipped,
        packages,
        refresh,
        maxLevel : patcher.maxLevel,
        fallback
    });

    if (args['dry-run']) {
        originals.forEach(([file, content]) => fs.writeFileSync(file, content));
        console.log('Dry run: package.json, package-lock.json and Dockerfile are restored');
    }

    const scoutFixable = scout ? scout.fixable.length : 0;
    console.log(`Updates: ${patcher.updates.length}, packages changed in package-lock.json: ${packages.length}, ` +
        `manual actions: ${patcher.manual.length}, npm audit: ${auditBefore.length} -> ${auditAfter.length}`);
    setOutput('updates', patcher.updates.length + packages.length);
    // Is there anything to rebuild the image for
    setOutput('work', scoutFixable + auditBefore.length + patcher.updates.length + packages.length > 0);
}

//endregion

//region `report` command

const LEVEL_MARKS = { major : ':rotating_light: **MAJOR**', minor : ':warning: minor', patch : 'patch' };

function severityLine(bySeverity) {
    const parts = SEVERITIES.filter(s => bySeverity[s]).map(s => `${bySeverity[s]} ${s}`);
    return parts.length ? parts.join(', ') : 'none';
}

// A package can have a lot of advisories, the first ones are enough to find the rest
function shortList(items, max = 3) {
    return items.slice(0, max).join(' ') + (items.length > max ? ` and ${items.length - max} more` : '');
}

function stateSection(lines, { image, scout, audit }) {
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
    lines.push(`| npm audit (package-lock.json) | ${audit.length} | ${audit.length} |`, '');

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
    if (rows.length) {
        lines.push('| Found by | Package | Installed | Fixed in | Severity | Advisory |', '|---|---|---|---|---|---|', ...rows, '');
    }
    else {
        lines.push('No known vulnerabilities with a fix available.', '');
    }
}

function packagesSection(lines, packages) {
    lines.push('### Packages in package-lock.json', '');
    if (!packages.length) {
        return lines.push('No package got another version.', '');
    }
    const counts = LEVELS.map(level => [level, packages.filter(p => p.level === level).length]).filter(([, count]) => count);
    lines.push(`${packages.length} package${packages.length === 1 ? '' : 's'} updated: ` +
        counts.map(([level, count]) => `${count} ${level}`).join(', ') + '. ' +
        `${packages.filter(p => !p.dev).length} of them are used by the server, the rest are development dependencies ` +
        'which are not in the Docker image.', '');

    const head = ['| Package | From | To | Update | Used by | Known advisory |', '|---|---|---|---|---|---|'];
    // Packages of one scope which are released together (@babel/*, binaries of sharp for every platform)
    // take one row
    const rows = list => {
        const groups = new Map();
        for (const p of list) {
            const scope = p.name.startsWith('@') ? p.name.split('/')[0] : null;
            const key = scope ? [scope, p.from, p.to, p.dev, p.advisory].join('|') : p.name + p.from;
            groups.set(key, [...(groups.get(key) || []), p]);
        }
        return [...groups.values()].map(group => {
            const p = group[0];
            const name = group.length > 3
                ? `\`${p.name.split('/')[0]}/*\` (${group.length} packages)`
                : group.map(g => `\`${g.name}\``).join(', ');
            return `| ${name} | ${p.from} | ${p.to} | ${LEVEL_MARKS[p.level]} | ${p.dev ? 'development' : 'server'} | ${p.advisory ? 'yes' : 'not published'} |`;
        });
    };
    // What deserves a look goes first, the long tail is folded
    const important = packages.filter(p => !p.dev || p.advisory || p.level !== 'patch');
    const rest = packages.filter(p => !important.includes(p));
    if (important.length) {
        lines.push(...head, ...rows(important), '');
    }
    if (rest.length) {
        lines.push(`<details><summary>${rest.length} patch update${rest.length === 1 ? '' : 's'} of development dependencies</summary>`, '',
            ...head, ...rows(rest), '', '</details>', '');
    }
}

function commandReport(args) {
    if (!args.dir) {
        throw new Error('Usage: report --dir <dir> [--image-before <image>] [--image-after <image>]');
    }
    const file = name => path.join(args.dir, name);
    const before = {
        image : args['image-before'],
        scout : readScout(file('scout-before.sarif')),
        audit : readJson(file('audit-before.json'), [])
    };
    const built = fs.existsSync(file('scout-after.sarif'));
    const after = {
        image : args['image-after'],
        scout : readScout(file('scout-after.sarif')),
        audit : readJson(file('audit-after.json'), [])
    };
    const { updates, manual, skipped = [], packages = [], refresh = true } =
        readJson(file('updates.json'), { updates : [], manual : [] });

    // Updates given up because the image did not build with them, see the build step of the workflow
    for (const skip of skipped) {
        manual.push(`\`${skip.name}\` ${skip.from} → ${skip.to} is a **${skip.level}** update and it was **not applied**: ` +
            `the image does not build or the tests fail with it, see the log of the workflow run. Reason for the update: ${skip.reason}`);
    }
    if (!refresh) {
        manual.push('Packages were **not updated** to the latest versions package.json allows (`npm update`): the image ' +
            'does not build or the tests fail with them, see the log of the workflow run. Only packages with a known ' +
            'advisory are updated.');
    }

    // What raises the level of the pull request: changes of package.json and Dockerfile, and packages used by
    // the server. Development dependencies are not in the image and the tests cover them, type declarations
    // (@types) have no code.
    const levels = [
        ...updates.map(u => u.level),
        ...packages.filter(p => !p.dev && !p.name.startsWith('@types/')).map(p => p.level)
    ];
    const level = levels.length ? maxLevel(...levels) : (packages.length ? 'patch' : 'none');
    const lines = [];
    if (level === 'major') {
        lines.push('> [!CAUTION]', '> **This pull request contains MAJOR version updates. They may break the server: test it manually before merging.**', '');
    }
    else if (level === 'minor') {
        lines.push('> [!WARNING]', '> This pull request contains minor version updates, review them before merging.', '');
    }
    lines.push('## Initial state', '');
    stateSection(lines, before);

    lines.push('## Updates applied', '', '### package.json and Dockerfile', '');
    if (updates.length) {
        lines.push('| Where | Package | From | To | Update | Reason |', '|---|---|---|---|---|---|');
        updates.forEach(u => lines.push(`| ${u.where} | \`${u.name}\` | ${u.from || '-'} | ${u.to} | ${LEVEL_MARKS[u.level]} | ${u.reason} |`));
        lines.push('');
    }
    else {
        lines.push('No changes.', '');
    }
    packagesSection(lines, packages);

    lines.push('## New state', '');
    let fixableAfter = 0;
    let rebuildFixed = 0;
    if (built) {
        lines.push('Image rebuilt without cache from this branch, tests passed during the build.', '');
        stateSection(lines, after);
        fixableAfter = after.scout.fixable.length + after.audit.length;
        // System packages are upgraded by `apt-get upgrade` in the Dockerfile, a rebuild is enough for them
        const left = new Set(after.scout.fixable.map(f => `${f.id}:${f.name}`));
        rebuildFixed = before.scout ? before.scout.fixable.filter(f => f.type !== 'npm' && !left.has(`${f.id}:${f.name}`)).length : 0;
        if (rebuildFixed) {
            lines.push(`${rebuildFixed} system package ${rebuildFixed === 1 ? 'vulnerability is' : 'vulnerabilities are'} fixed by the rebuild alone: a new release publishes the fix.`, '');
        }
    }
    else {
        lines.push('The image was not rebuilt, nothing to update.', '');
    }
    if (manual.length) {
        lines.push('### Needs manual action', '', ...manual.map(m => `- ${m}`), '');
    }

    // Changes when findings or updates change, used to avoid repeating the same notification every day
    const state = built ? after : before;
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify([
        updates.map(u => [u.where, u.name, u.to]),
        packages.map(p => [p.name, p.to]),
        manual,
        state.scout ? state.scout.fixable.map(f => [f.id, f.name, f.version]) : [],
        rebuildFixed
    ])).digest('hex').slice(0, 16);
    lines.push(`<!-- security-patch-fingerprint:${fingerprint} -->`, '');

    fs.writeFileSync(file('report.md'), lines.join('\n'));
    console.log(lines.join('\n'));

    // Is a known vulnerability involved, or are these routine updates
    const security = (before.scout ? before.scout.fixable.length : 0) + before.audit.length > 0 ||
        updates.some(u => u.name === 'node' && /security/.test(u.reason));
    setOutput('fingerprint', fingerprint);
    setOutput('updates', updates.length + packages.length);
    setOutput('level', level);
    setOutput('kind', security ? 'security' : 'updates');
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
        case 'apply': return commandApply(args);
        case 'report': return commandReport(args);
        default: throw new Error('Usage: security-patch.js <apply|report> [options]');
    }
}

main().catch(error => {
    console.error(error.stack || error.message);
    process.exit(1);
});
