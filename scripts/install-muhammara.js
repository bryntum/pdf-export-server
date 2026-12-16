#!/usr/bin/env node
'use strict';

// Downloads the prebuilt muhammara binary (the native addon which merges PDF files) for the current platform.
// Runs as `postinstall` of this project, see package.json. Loaded by src/muhammara.js.
//
// The binary comes from the GitHub release of MuhammaraJS, the same archive `@muhammara/native` installs. That
// package downloads it with `@mapbox/node-pre-gyp`, which depends on `tar`. The server only needs the binary
// and `@muhammara/native-core`, so the download is done here: no install script of a dependency is involved,
// and `@mapbox/node-pre-gyp` and `tar` are not dependencies of the server.
//
// The archive is checked against SHA-256 pinned in muhammara-checksums.json before anything is unpacked.
// After changing the version of `@muhammara/native-core` run:
//
//   node scripts/install-muhammara.js --update-checksums
//
// Set MUHAMMARA_SKIP_DOWNLOAD=1 to skip the download, e.g. to install dependencies offline. The binary can be
// put to vendor/muhammara/muhammara.node manually then.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const ROOT        = path.resolve(__dirname, '..');
const TARGET_DIR  = path.join(ROOT, 'vendor', 'muhammara');
const BINARY      = path.join(TARGET_DIR, 'muhammara.node');
const STAMP       = path.join(TARGET_DIR, 'installed.json');
const CHECKSUMS   = path.join(__dirname, 'muhammara-checksums.json');
const REPOSITORY  = 'julianhille/MuhammaraJS';
// Node-API version the binaries are built for, they work on every supported Node.js version
const NAPI        = 'napi-v8';

function readJson(file, fallback) {
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

// The binary has to match the JavaScript part of muhammara
function coreVersion() {
    const file = path.join(ROOT, 'node_modules', '@muhammara', 'native-core', 'package.json');
    if (!fs.existsSync(file)) {
        throw new Error('@muhammara/native-core is not installed, run `npm install` first');
    }
    return JSON.parse(fs.readFileSync(file, 'utf8')).version;
}

function libc() {
    if (process.platform !== 'linux') {
        return 'unknown';
    }
    return process.report.getReport().header.glibcVersionRuntime ? 'glibc' : 'musl';
}

function assetName() {
    return `${NAPI}-${process.platform}-${process.arch}-${libc()}.tar.gz`;
}

function sha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function download(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}: ${url}`);
    }
    return Buffer.from(await response.arrayBuffer());
}

// Returns content of the first regular file in the tar archive which name ends with `suffix`.
// The archive has a single file, so a full tar implementation is not needed.
function readFileFromTar(archive, suffix) {
    let offset = 0;
    while (offset + 512 <= archive.length) {
        const header = archive.subarray(offset, offset + 512);
        if (header.every(byte => byte === 0)) {
            break;
        }
        const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
        const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/[\0 ]+$/, ''), 8);
        const type = String.fromCharCode(header[156]);
        const start = offset + 512;
        if (Number.isNaN(size) || start + size > archive.length) {
            throw new Error('Unexpected content of the archive');
        }
        if ((type === '0' || type === '\0') && name.endsWith(suffix)) {
            return archive.subarray(start, start + size);
        }
        offset = start + Math.ceil(size / 512) * 512;
    }
    throw new Error(`${suffix} is not found in the archive`);
}

// Takes checksums of every archive of the release from GitHub and saves them
async function updateChecksums(version) {
    const api = `https://api.github.com/repos/${REPOSITORY}/releases/tags/native-v${version}`;
    const release = JSON.parse(await download(api, { headers : { Accept : 'application/vnd.github+json' } }));
    const checksums = {};
    for (const asset of release.assets.filter(a => a.name.endsWith('.tar.gz'))) {
        // GitHub calculates the digest when a file is uploaded. Older releases do not have it.
        checksums[asset.name] = asset.digest && asset.digest.startsWith('sha256:')
            ? asset.digest.slice('sha256:'.length)
            : sha256(await download(asset.browser_download_url));
    }
    if (!Object.keys(checksums).length) {
        throw new Error(`Release native-v${version} has no archives`);
    }
    // Only the installed version is kept
    fs.writeFileSync(CHECKSUMS, JSON.stringify({ [version] : checksums }, null, 2) + '\n');
    console.log(`Saved checksums of ${Object.keys(checksums).length} archives of muhammara ${version}`);
}

async function install(version) {
    const asset = assetName();
    const stamp = readJson(STAMP, {});
    if (fs.existsSync(BINARY) && stamp.version === version && stamp.asset === asset) {
        return;
    }
    if (process.env.MUHAMMARA_SKIP_DOWNLOAD) {
        console.warn('MUHAMMARA_SKIP_DOWNLOAD is set, muhammara binary is not downloaded');
        return;
    }

    const expected = (readJson(CHECKSUMS, {})[version] || {})[asset];
    if (!expected) {
        throw new Error(`No checksum of ${asset} for muhammara ${version} in ${path.relative(ROOT, CHECKSUMS)}. ` +
            'Either this platform has no prebuilt binary, or the checksums are not updated for this version: ' +
            'run `node scripts/install-muhammara.js --update-checksums`');
    }

    const url = `https://github.com/${REPOSITORY}/releases/download/native-v${version}/${asset}`;
    const archive = await download(url);
    const actual = sha256(archive);
    if (actual !== expected) {
        throw new Error(`Checksum of ${url} does not match: expected ${expected}, got ${actual}`);
    }

    const binary = readFileFromTar(zlib.gunzipSync(archive), 'muhammara.node');
    fs.mkdirSync(TARGET_DIR, { recursive : true });
    fs.writeFileSync(BINARY, binary, { mode : 0o755 });
    fs.writeFileSync(STAMP, JSON.stringify({ version, asset, sha256 : expected }, null, 2) + '\n');
    console.log(`muhammara ${version} binary installed (${asset})`);
}

async function main() {
    const version = coreVersion();
    if (process.argv.includes('--update-checksums')) {
        await updateChecksums(version);
    }
    await install(version);
}

main().catch(error => {
    console.error(`Failed to install muhammara binary: ${error.message}`);
    process.exit(1);
});
