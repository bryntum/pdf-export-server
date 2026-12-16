## Security updates

### `tar` is removed

Previous releases reported vulnerabilities of `tar` 7.x, which could not be upgraded: neither npm nor
`@mapbox/node-pre-gyp`, used by `@muhammara/native` to download its prebuilt binary, work with `tar` 8. `tar` was
never used when the server was running, and now it is not installed:

- The server depends on `@muhammara/native-core` and downloads the same prebuilt `muhammara` binary itself when
  dependencies are installed (`scripts/install-muhammara.js`). `@muhammara/native`, `@mapbox/node-pre-gyp` and
  `tar` are removed from the dependencies of the server. The downloaded archive is now checked against a SHA-256
  checksum stored in the repository, which was not done before.
- The Docker image does not contain npm anymore (see below), so the copy of `tar` bundled with npm is gone too.

`tar` remains a dependency of the development tool which builds the executable (`@yao-pkg/pkg`), it is updated
to 8.1.5 which has no known vulnerabilities. It is not in the Docker image.

## Docker image

The image is now built in stages and contains only what the server needs to run: Debian with Chromium and fonts,
the `node` binary, the server and its production dependencies. It is about a quarter smaller.

**npm, yarn and corepack are not in the image anymore**, as well as compilers (`gcc`, `g++`, `make`, `python3`),
development dependencies and tests. Vulnerability scanners do not report them. If you extend the image and need
npm, see the [Docker guide](https://github.com/bryntum/pdf-export-server/blob/main/docs/docker.md).

## Other changes

- If you start the server from sources, run `npm install` after updating: it downloads the `muhammara` binary to
  `vendor/muhammara`. Access to `github.com` is required for that, as before.
