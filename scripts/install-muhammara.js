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
// The downloaded archive is NOT verified against a checksum. Neither is it by `@muhammara/native`:
// `@mapbox/node-pre-gyp` downloads the archive over HTTPS and unpacks it, it has no integrity check. This script
// does the same, the download is trusted as much as before.
//
// The archive is unpacked with `tar` package, a development dependency of the project (the tool which builds the
// executable uses it as well), or with `tar` command of the system when development dependencies are not
// installed. Either way `tar` is only used here, when dependencies are installed, not by the running server.
//
// Set MUHAMMARA_SKIP_DOWNLOAD=1 to skip the download, e.g. to install dependencies offline. The binary can be
// put to vendor/muhammara/muhammara.node manually then.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT        = path.resolve(__dirname, '..');
const TARGET_DIR  = path.join(ROOT, 'vendor', 'muhammara');
const BINARY      = path.join(TARGET_DIR, 'muhammara.node');
const STAMP       = path.join(TARGET_DIR, 'installed.json');
const REPOSITORY  = 'julianhille/MuhammaraJS';
// Node-API version the binaries are built for, they work on every supported Node.js version
const NAPI        = 'napi-v8';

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

async function download(url) {
    const response = await fetch(url);
    if (response.status === 404) {
        throw new Error(`${url} is not found. MuhammaraJS has no prebuilt binary for this platform or version`);
    }
    if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}: ${url}`);
    }
    return Buffer.from(await response.arrayBuffer());
}

// Unpacks the archive (napi-v8/muhammara.node) to the target directory, without the top level directory.
// `tar` package is a development dependency of the project. When development dependencies are not installed
// (`npm ci --omit=dev`), `tar` command of the system is used: Linux, macOS and Windows 10+ have it.
async function unpack(archiveFile, targetDir) {
    let tar;
    try {
        tar = require('tar');
    }
    catch (e) {
        if (e.code !== 'MODULE_NOT_FOUND') {
            throw e;
        }
    }
    if (tar) {
        await tar.extract({ file : archiveFile, cwd : targetDir, strip : 1 });
    }
    else {
        execFileSync('tar', ['-xzf', archiveFile, '-C', targetDir, '--strip-components=1'], { stdio : 'inherit' });
    }
}

async function install() {
    const version = coreVersion();
    const asset = assetName();
    const stamp = fs.existsSync(STAMP) ? JSON.parse(fs.readFileSync(STAMP, 'utf8')) : {};
    if (fs.existsSync(BINARY) && stamp.version === version && stamp.asset === asset) {
        return;
    }
    if (process.env.MUHAMMARA_SKIP_DOWNLOAD) {
        console.warn('MUHAMMARA_SKIP_DOWNLOAD is set, muhammara binary is not downloaded');
        return;
    }

    const archive = await download(`https://github.com/${REPOSITORY}/releases/download/native-v${version}/${asset}`);
    const archiveFile = path.join(TARGET_DIR, asset);
    fs.rmSync(TARGET_DIR, { recursive : true, force : true });
    fs.mkdirSync(TARGET_DIR, { recursive : true });
    fs.writeFileSync(archiveFile, archive);
    try {
        await unpack(archiveFile, TARGET_DIR);
    }
    finally {
        fs.rmSync(archiveFile, { force : true });
    }
    if (!fs.existsSync(BINARY)) {
        throw new Error(`muhammara.node is not found in ${asset}`);
    }
    // Tells which binary is installed, it is downloaded again when the version or the platform changes
    fs.writeFileSync(STAMP, JSON.stringify({ version, asset }, null, 2) + '\n');
    console.log(`muhammara ${version} binary installed (${asset})`);
}

install().catch(error => {
    console.error(`Failed to install muhammara binary: ${error.message}`);
    process.exit(1);
});
