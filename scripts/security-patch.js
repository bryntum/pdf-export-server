#!/usr/bin/env node
'use strict';

// Security patch automation, used by .github/workflows/security-patch.yml and runnable locally.
// See docs/security-patch.md.
//
//   node scripts/security-patch.js apply --dir <dir> [--released-dir <dir>] [--dry-run]
//       Updates what can be updated without a decision of a human:
//       - Node.js in the Dockerfile, to the latest release of the same major version which has its image on
//         Docker Hub,
//       - package-lock.json, to the latest versions package.json allows (`npm update`). A fix is often
//         released before its advisory reaches the databases npm audit and Docker Scout read.
//       package.json is never changed. What `npm audit` still reports after the update needs a version
//       package.json does not allow: it is reported, a human changes package.json.
//       Reads <dir>/scout-before.sarif (Docker Scout report of the published image, optional) and
//       <released-dir>/package-lock.json and Dockerfile (the files of the latest release, optional), to tell
//       what a new release would fix. Writes <dir>/updates.json.
//
//   node scripts/security-patch.js report --dir <dir> [--image-before <image>] [--image-after <image>]
//       Builds <dir>/report.md from updates.json and the Docker Scout reports, sets the workflow outputs.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT          = path.resolve(__dirname, '..');
const PACKAGE_LOCK  = path.join(ROOT, 'package-lock.json');
const DOCKERFILE    = path.join(ROOT, 'Dockerfile');
const NODE_RELEASES = 'https://nodejs.org/dist/index.json';
const DOCKER_HUB    = 'https://hub.docker.com/v2';
// Node.js comes from the official image, the tag has its exact version: FROM node:24.22.3-trixie-slim AS node
// 1: "FROM node:", 2: version, 3: the rest of the tag ("-trixie-slim"), 4: " AS node"
const NODE_FROM     = /^(FROM node:)(\d+\.\d+\.\d+)(-\S+)( AS node)$/m;
const SEVERITIES    = ['critical', 'high', 'medium', 'low', 'unspecified'];
// Patch updates need no attention, minor ones are flagged for review, major ones need testing
const LEVELS        = ['major', 'minor', 'patch'];
const LEVEL_MARKS   = { major : ':rotating_light: **MAJOR**', minor : ':warning: minor', patch : 'patch' };

//region Helpers

function run(cmd, args, options = {}) {
    return execFileSync(cmd, args, { cwd : ROOT, encoding : 'utf8', maxBuffer : 256 * 1024 * 1024, ...options });
}

// The script has no dependencies of its own, semver is taken from npm
let semverModule;
function semver() {
    if (!semverModule) {
        semverModule = require(path.join(run('npm', ['root', '-g']).trim(), 'npm', 'node_modules', 'semver'));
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

// How big the step between two versions is. A minor step of a 0.x version is breaking, so it counts as major,
// so does anything which is not a plain upgrade
function updateLevel(from, to) {
    if (!semver().valid(from) || !semver().valid(to) || !semver().gt(to, from) || semver().major(from) !== semver().major(to)) {
        return 'major';
    }
    if (semver().minor(from) !== semver().minor(to)) {
        return semver().major(from) === 0 ? 'major' : 'minor';
    }
    return 'patch';
}

function maxLevel(levels) {
    return LEVELS.find(level => levels.includes(level)) || 'none';
}

function plural(count, word) {
    return `${count} ${word}${count === 1 ? '' : 's'}`;
}

// A long list is cut, the first items are enough to find the rest
function shortList(items, max = 3) {
    return items.slice(0, max).join(', ') + (items.length > max ? ` and ${items.length - max} more` : '');
}

//endregion

//region Node.js

function nodeVersion(dockerfile) {
    const match = NODE_FROM.exec(dockerfile || '');
    return match && { version : match[2], suffix : match[3] };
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
// Docker Hub: { version, security : [security releases it includes], pending : [newer releases which have
// no image yet] }. Releases are listed by nodejs.org, which also tells the security ones. An image is
// published some time after the release (days sometimes), the Dockerfile cannot use it before.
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
            const security = releases.filter(r => r.security && semver().lte(r.version, release.version)).map(r => r.version);
            return { version : release.version, security, pending };
        }
        pending.push(release.version);
    }
    return { version : null, security : [], pending };
}

//endregion

//region Reading reports

// "pkg:npm/%40scope/name@1.2.3?foo=bar" -> { type : 'npm', name : '@scope/name', version : '1.2.3' }
function parsePurl(purl) {
    const match = /^pkg:([^/]+)\/(.+?)@([^@?]+)(\?.*)?$/.exec(purl || '');
    if (!match) {
        return { type : 'unknown', name : 'unknown', version : '' };
    }
    const name = decodeURIComponent(match[2]);
    // "debian/expat" -> "expat"
    return { type : match[1], name : match[1] === 'npm' ? name : name.split('/').pop(), version : decodeURIComponent(match[3]) };
}

// Summary of a `docker scout cves --format sarif` report. Scout reports every CVE separately, findings
// with a fix are collected by package: [{ type, name, version, fixes, ids, severity }]
function readScout(file) {
    if (!fs.existsSync(file)) {
        return null;
    }
    const summary = { total : 0, bySeverity : {}, findings : 0, fixable : [] };
    const packages = new Map();
    for (const sarifRun of JSON.parse(fs.readFileSync(file, 'utf8')).runs || []) {
        const rules = new Map((sarifRun.tool.driver.rules || []).map(rule => [rule.id, rule]));
        for (const result of sarifRun.results || []) {
            const props = (rules.get(result.ruleId) || {}).properties || {};
            const pkg = parsePurl((props.purls || [])[0]);
            const severity = normalizeSeverity(props.cvssV3_severity || (props.tags || [])[0]);
            summary.total++;
            summary.bySeverity[severity] = (summary.bySeverity[severity] || 0) + 1;
            if (props.fixed_version && props.fixed_version !== 'not fixed') {
                const key = `${pkg.type}:${pkg.name}@${pkg.version}`;
                const entry = packages.get(key) || { ...pkg, fixes : [], ids : [], severities : [] };
                entry.ids.push(result.ruleId);
                entry.severities.push(severity);
                if (!entry.fixes.includes(props.fixed_version)) {
                    entry.fixes.push(props.fixed_version);
                }
                packages.set(key, entry);
                summary.findings++;
            }
        }
    }
    summary.fixable = [...packages.values()].map(({ severities, ...entry }) =>
        ({ ...entry, severity : SEVERITIES.find(s => severities.includes(s)) }));
    return summary;
}

// What `npm audit` reports for package-lock.json: packages which have their own advisory, without dependents
function npmAudit(lock) {
    let out;
    try {
        out = run('npm', ['audit', '--json'], { stdio : ['ignore', 'pipe', 'ignore'] });
    }
    catch (e) {
        // npm audit exits with an error code when it finds something
        out = e.stdout;
    }
    const audit = JSON.parse(out || '{}');
    if (!audit.vulnerabilities) {
        throw new Error(`npm audit failed: ${JSON.stringify(audit.error || audit).slice(0, 500)}`);
    }
    const findings = [];
    for (const entry of Object.values(audit.vulnerabilities)) {
        const advisories = (entry.via || []).filter(via => typeof via === 'object');
        if (advisories.length) {
            findings.push({
                name     : entry.name,
                versions : [...new Set((entry.nodes || []).map(node => (lock.packages[node] || {}).version).filter(Boolean))],
                severity : normalizeSeverity(entry.severity),
                urls     : advisories.map(a => a.url),
                ranges   : [...new Set(advisories.map(a => a.range))]
            });
        }
    }
    return findings;
}

// Versions of every installed copy of the package
function lockVersions(lock, name) {
    const suffix = `node_modules/${name}`;
    return Object.entries(lock.packages || {})
        .filter(([key]) => key === suffix || key.endsWith(`/${suffix}`))
        .map(([, node]) => node.version);
}

// Packages which have another version in the second lockfile: [{ name, from, to, level, dev }]
function lockfileChanges(before, after) {
    const changes = new Map();
    for (const [key, node] of Object.entries(after.packages || {})) {
        const previous = (before.packages || {})[key];
        if (!key || !previous || !previous.version || !node.version || previous.version === node.version) {
            continue;
        }
        const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
        const id = `${name}@${previous.version}>${node.version}`;
        const entry = changes.get(id) ||
            { name, from : previous.version, to : node.version, level : updateLevel(previous.version, node.version), dev : true };
        // Used by the server when at least one copy is not a development dependency
        entry.dev = entry.dev && Boolean(node.dev);
        changes.set(id, entry);
    }
    return [...changes.values()].sort((a, b) => a.name.localeCompare(b.name));
}

//endregion

//region `apply` command

async function commandApply(args) {
    if (!args.dir) {
        throw new Error('Usage: apply --dir <dir> [--released-dir <dir>] [--dry-run]');
    }
    fs.mkdirSync(args.dir, { recursive : true });
    const originals = [PACKAGE_LOCK, DOCKERFILE].map(file => [file, fs.readFileSync(file, 'utf8')]);
    const lockBefore = readJson(PACKAGE_LOCK);
    const auditBefore = npmAudit(lockBefore);
    const notes = [];

    // Node.js
    let dockerfile = originals[1][1];
    let node = null;
    const current = nodeVersion(dockerfile);
    if (!current) {
        notes.push('Node.js version is not found in the Dockerfile (`FROM node:<version>-... AS node`), it is not updated.');
    }
    else {
        try {
            const release = await newerNodeRelease(current.version, current.suffix);
            if (release.pending.length) {
                console.log(`Node.js ${release.pending.join(', ')} is released, node:${release.pending[0]}${current.suffix} is not on Docker Hub yet`);
            }
            if (release.version) {
                dockerfile = dockerfile.replace(NODE_FROM, `$1${release.version}$3$4`);
                fs.writeFileSync(DOCKERFILE, dockerfile);
                node = { from : current.version, to : release.version, level : updateLevel(current.version, release.version), security : release.security };
                console.log(`Node.js ${node.from} -> ${node.to} [${node.level}]`);
            }
        }
        catch (e) {
            // Not a reason to give up the rest
            notes.push(`Node.js was not checked for updates, its releases or images are not available: ${e.message}`);
        }
    }

    // Packages
    run('npm', ['update', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { stdio : 'inherit' });
    const lock = readJson(PACKAGE_LOCK);
    const packages = lockfileChanges(lockBefore, lock);
    const audit = npmAudit(lock);

    // What a new release would change in the image. Findings of the published image with a fix:
    //   rebuild - system packages, `apt-get upgrade` in the Dockerfile installs the fix
    //   update  - an npm package or Node.js which the default branch (with these updates) has another version of
    //   manual  - still there, package.json has to be changed
    const scout = readScout(path.join(args.dir, 'scout-before.sarif'));
    const nodeNow = nodeVersion(dockerfile);
    const fixable = (scout ? scout.fixable : []).map(finding => {
        let resolution = 'rebuild';
        if (finding.type === 'npm') {
            resolution = lockVersions(lock, finding.name).includes(finding.version) ? 'manual' : 'update';
        }
        else if (finding.name === 'node') {
            resolution = nodeNow && nodeNow.version !== finding.version ? 'update' : 'manual';
        }
        return { ...finding, resolution };
    });

    // What the default branch already has and the latest release does not, before these updates
    let unreleased = null;
    const releasedLock = args['released-dir'] && readJson(path.join(args['released-dir'], 'package-lock.json'), null);
    if (releasedLock) {
        const releasedNode = nodeVersion(fs.readFileSync(path.join(args['released-dir'], 'Dockerfile'), 'utf8'));
        unreleased = {
            node     : releasedNode && current && releasedNode.version !== current.version ? { from : releasedNode.version, to : current.version } : null,
            // Plain names first: scoped ones are mostly platform binaries and type declarations
            packages : lockfileChanges(releasedLock, lockBefore).filter(change => !change.dev)
                .sort((a, b) => a.name.startsWith('@') - b.name.startsWith('@'))
        };
    }

    const changed = originals.some(([file, content]) => fs.readFileSync(file, 'utf8') !== content);
    fs.writeFileSync(path.join(args.dir, 'updates.json'),
        JSON.stringify({ changed, node, packages, auditBefore, audit, fixable, unreleased, notes }, null, 2) + '\n');

    if (args['dry-run']) {
        originals.forEach(([file, content]) => fs.writeFileSync(file, content));
        console.log('Dry run: package-lock.json and Dockerfile are restored');
    }
    console.log(`Node.js: ${node ? `${node.from} -> ${node.to}` : 'no update'}, packages changed in package-lock.json: ${packages.length}, ` +
        `npm audit: ${auditBefore.length} -> ${audit.length}`);
    setOutput('changed', changed);
}

//endregion

//region `report` command

function severityLine(bySeverity) {
    const parts = SEVERITIES.filter(s => bySeverity[s]).map(s => `${bySeverity[s]} ${s}`);
    return parts.length ? parts.join(', ') : 'none';
}

function scoutSection(lines, image, scout, resolutions) {
    if (image) {
        lines.push(`Image: \`${image}\``, '');
    }
    if (!scout) {
        return lines.push('Docker Scout report is not available.', '');
    }
    lines.push(`Docker Scout: ${scout.total} ${scout.total === 1 ? 'vulnerability' : 'vulnerabilities'} (${severityLine(scout.bySeverity)}), ` +
        `${scout.findings} with a fix available.`, '');
    if (scout.fixable.length) {
        const labels = { rebuild : 'new release (rebuild)', update : 'new release (updates)', manual : '**manual change**' };
        lines.push(`| Package | Installed | Fixed in | Severity | Advisory |${resolutions ? ' Fixed by |' : ''}`,
            `|---|---|---|---|---|${resolutions ? '---|' : ''}`);
        for (const f of scout.fixable) {
            const resolution = resolutions ? ` ${labels[(resolutions.find(r => r.type === f.type && r.name === f.name && r.version === f.version) || {}).resolution] || ''} |` : '';
            lines.push(`| \`${f.name}\` (${f.type}) | ${f.version} | ${f.fixes.join(', ')} | ${f.severity} | ${shortList(f.ids)} |${resolution}`);
        }
        lines.push('');
    }
}

function packagesSection(lines, packages) {
    const counts = LEVELS.map(level => [level, packages.filter(p => p.level === level).length]).filter(([, count]) => count);
    lines.push(`${plural(packages.length, 'package')} updated in package-lock.json: ` +
        counts.map(([level, count]) => `${count} ${level}`).join(', ') + '. ' +
        `${packages.filter(p => !p.dev).length} of them are used by the server, the rest are development dependencies ` +
        'which are not in the Docker image.', '');
    const head = ['| Package | From | To | Update | Used by |', '|---|---|---|---|---|'];
    // Packages of one scope which are released together (@babel/*, binaries of sharp for every platform)
    // take one row
    const rows = list => {
        const groups = new Map();
        for (const p of list) {
            const key = p.name.startsWith('@') ? [p.name.split('/')[0], p.from, p.to, p.dev].join('|') : p.name + p.from;
            groups.set(key, [...(groups.get(key) || []), p]);
        }
        return [...groups.values()].map(group => {
            const name = group.length > 3 ? `\`${group[0].name.split('/')[0]}/*\` (${group.length} packages)` : group.map(g => `\`${g.name}\``).join(', ');
            return `| ${name} | ${group[0].from} | ${group[0].to} | ${LEVEL_MARKS[group[0].level]} | ${group[0].dev ? 'development' : 'server'} |`;
        });
    };
    // What deserves a look goes first, the long tail is folded
    const important = packages.filter(p => !p.dev || p.level !== 'patch');
    const rest = packages.filter(p => !important.includes(p));
    if (important.length) {
        lines.push(...head, ...rows(important), '');
    }
    if (rest.length) {
        lines.push(`<details><summary>${plural(rest.length, 'patch update')} of development dependencies</summary>`, '', ...head, ...rows(rest), '', '</details>', '');
    }
}

function commandReport(args) {
    if (!args.dir) {
        throw new Error('Usage: report --dir <dir> [--image-before <image>] [--image-after <image>]');
    }
    const file = name => path.join(args.dir, name);
    const u = readJson(file('updates.json'));
    const before = readScout(file('scout-before.sarif'));
    const after = readScout(file('scout-after.sarif'));
    const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

    // Packages used by the server and Node.js tell how careful the review has to be. Development dependencies
    // are not in the image and the tests run with them, type declarations (@types) have no code.
    const shipped = u.packages.filter(p => !p.dev && !p.name.startsWith('@types/'));
    const level = maxLevel([...(u.node ? [u.node.level] : []), ...shipped.map(p => p.level)]);

    // Known vulnerabilities which the updates do not fix
    const manual = u.audit.map(f => `\`${f.name}\` ${f.versions.join(', ')} (${f.severity}): ${shortList(f.urls)}. ` +
        `Vulnerable versions: ${f.ranges.join(', ')}. package.json does not allow a fixed version: add or change ` +
        'an entry in `overrides`, or update the dependency which requires it.');
    for (const f of u.fixable.filter(f => f.resolution === 'manual' && !u.audit.some(a => a.name === f.name))) {
        manual.push(`\`${f.name}\` ${f.version} (${f.severity}) in the published image: ${shortList(f.ids)}, fixed in ${f.fixes.join(', ')}. ` +
            (f.name === 'node' ? 'There is no newer Node.js image of this major version yet.' : 'The updates do not change its version.'));
    }
    manual.push(...u.notes);

    // Reasons to make a release
    const reasons = [];
    const rebuild = u.fixable.filter(f => f.resolution === 'rebuild');
    const updated = u.fixable.filter(f => f.resolution === 'update');
    if (rebuild.length) {
        reasons.push(`${plural(rebuild.length, 'system package')} with known vulnerabilities ${rebuild.length === 1 ? 'has' : 'have'} a fix ` +
            `(${shortList(rebuild.map(f => `\`${f.name}\``))}). Building the image installs it, no change in the repository is needed.`);
    }
    if (updated.length) {
        reasons.push(`${shortList(updated.map(f => `\`${f.name}\` ${f.version}`))} with known vulnerabilities in the published image ` +
            `${updated.length === 1 ? 'is' : 'are'} updated or removed ${u.changed ? 'by this pull request or already on the default branch' : 'on the default branch'}.`);
    }
    if (u.unreleased && (u.unreleased.node || u.unreleased.packages.length)) {
        const parts = [];
        if (u.unreleased.node) {
            parts.push(`Node.js ${u.unreleased.node.from} → ${u.unreleased.node.to}`);
        }
        if (u.unreleased.packages.length) {
            parts.push(`${plural(u.unreleased.packages.length, 'package')} used by the server (${shortList(u.unreleased.packages.map(p => `\`${p.name}\` ${p.to}`))})`);
        }
        reasons.push(`The default branch has updates which are not released: ${parts.join(', ')}.`);
    }
    if (u.changed && (u.node || u.packages.some(p => !p.dev))) {
        reasons.push('This pull request updates what the Docker image contains.');
    }

    const lines = [];
    if (level === 'major') {
        lines.push('> [!CAUTION]', '> **This pull request contains MAJOR version updates of what the server uses. They may break it: test manually before merging.**', '');
    }
    else if (level === 'minor') {
        lines.push('> [!WARNING]', '> This pull request contains minor version updates of what the server uses, review them before merging.', '');
    }

    lines.push('## Published image', '');
    scoutSection(lines, args['image-before'], before, u.fixable);
    lines.push(`npm audit of package-lock.json on the default branch: ${plural(u.auditBefore.length, 'vulnerable package')}` +
        `${u.auditBefore.length ? ` (${shortList(u.auditBefore.map(f => `\`${f.name}\``))})` : ''}.`, '');

    lines.push('## Updates', '');
    if (u.node) {
        lines.push(`Node.js in the Dockerfile: ${u.node.from} → ${u.node.to} (${LEVEL_MARKS[u.node.level]})` +
            (u.node.security.length ? `, includes security release${u.node.security.length > 1 ? 's' : ''} ${u.node.security.join(', ')}.` : '.'), '');
    }
    if (u.packages.length) {
        packagesSection(lines, u.packages);
    }
    if (!u.changed) {
        lines.push('Nothing to update: Node.js and the packages are at the latest versions package.json allows.', '');
    }
    else if (!u.node && !u.packages.length) {
        lines.push('package-lock.json is rearranged by npm, no package has another version.', '');
    }

    if (after) {
        lines.push('## New image', '', 'Built without cache from this branch, tests passed during the build.', '');
        scoutSection(lines, args['image-after'], after);
        lines.push(`npm audit: ${plural(u.audit.length, 'vulnerable package')}.`, '');
    }
    if (manual.length) {
        lines.push('## Needs manual action', '', ...manual.map(m => `- ${m}`), '');
    }

    lines.push('## Release', '');
    if (reasons.length) {
        lines.push(`**A new release is recommended**${u.changed ? ' after this pull request is merged' : ''}:`, '', ...reasons.map(r => `- ${r}`), '');
    }
    else {
        lines.push(u.changed
            ? 'These updates do not change the Docker image (development dependencies only), a release is not needed for them.'
            : 'The published image is up to date, a release is not needed.', '');
    }

    // Tells whether the same updates were proposed before, and whether the report says something new
    const updatesId = hash([u.node && u.node.to, u.packages.map(p => [p.name, p.to])]);
    const fingerprint = hash([updatesId, manual, reasons, after ? after.fixable.map(f => [f.name, f.version]) : []]);
    lines.push(`<!-- security-patch-updates:${updatesId} -->`, `<!-- security-patch-fingerprint:${fingerprint} -->`, '');

    fs.writeFileSync(file('report.md'), lines.join('\n'));
    console.log(lines.join('\n'));

    // Is a known vulnerability involved, or are these routine updates
    const security = u.fixable.length + u.auditBefore.length > 0 || Boolean(u.node && u.node.security.length);
    setOutput('updates_id', updatesId);
    setOutput('fingerprint', fingerprint);
    setOutput('level', level);
    setOutput('kind', security ? 'security' : 'updates');
    setOutput('release', reasons.length > 0);
    // Something a human has to do when there is no pull request: make a release or change package.json
    setOutput('attention', reasons.length + manual.length > 0);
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
