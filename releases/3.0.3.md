## Security updates

Packages with known vulnerabilities are updated:

- `minimatch` 11.0.1 → 11.0.8, in the application and in the npm bundled with the Docker image
- `glob` 14.0.2 → 14.0.6, in the application and in the npm bundled with the Docker image
- `cross-spawn` 7.0.6 → 7.1.0
- `tar` 7.5.22 → 7.5.24, the latest 7.x release

## Known issue: `tar` vulnerabilities are still reported

Vulnerability scanners report `tar` 7.x in the Docker image and in `node_modules`. The vulnerabilities are fixed in
`tar` 8 only, and `tar` cannot be upgraded to the new major version yet:

- `@mapbox/node-pre-gyp` does not support `tar` 8. `@muhammara/native` uses it to download its prebuilt binary when
  the package is installed, and the installation fails with `tar` 8. The latest `@mapbox/node-pre-gyp` (2.0.3) and
  `@muhammara/native` (7.3.0) still require `tar` 7.
- npm does not support `tar` 8. The npm bundled with the Docker image has its own copy of `tar` 7 and stops
  installing packages when that copy is replaced. The latest npm (12.2.3) still requires `tar` 7.

**`tar` is not used when the server is running.** It unpacks archives while packages are installed: npm uses it to
install dependencies and `@mapbox/node-pre-gyp` uses it to unpack the prebuilt binary of `@muhammara/native`. Both
happen when the Docker image is built (or when you run `npm install`), with packages downloaded from the npm
registry and GitHub. The server never loads `tar`: export requests and exported documents do not reach it, and the
server tests pass with the package removed.

`tar` will be upgraded as soon as `@mapbox/node-pre-gyp` and npm support the new version.

## Other changes

- Docker image installs dependencies from `package-lock.json` (`npm ci`), so it contains exactly the package
  versions which were tested.
- `sbom.spdx.json` is attached to the release. It lists everything installed in the Docker image: system packages
  and npm packages with their versions. Vulnerability scanners can read the file directly, for example
  `docker scout cves sbom://sbom.spdx.json`.
