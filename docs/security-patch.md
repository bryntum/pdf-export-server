# Automated security patches

The [Security patch](../.github/workflows/security-patch.yml) workflow runs every day at 00:00 UTC. It
updates Node.js and the packages to the latest versions allowed, opens a pull request with the updates, and
tells when a new release is recommended. It never merges or releases anything, and it never changes
`package.json`.

Looking for known vulnerabilities is not enough. A fix is often released days or weeks before its advisory
gets to the databases npm audit and Docker Scout read, and some never get there. That is why the workflow
takes every release `package.json` allows, whether a vulnerability is known or not.

## What it does

1. **Docker Scout report** for the published image `bryntum/pdf-export-server:latest`. It covers system
   (Debian) packages, npm packages and Node.js inside the image. The report is run on the [SBOM](#sbom)
   attached to the latest release, the image is not pulled. When the release has no SBOM, the image itself
   is scanned.
2. **Updates**, made by [scripts/security-patch.js](../scripts/security-patch.js):
   - **Node.js**: the version in the `Dockerfile` (`FROM node:<version>-trixie-slim AS node`) is set to the
     latest release of the same major version which has its image on Docker Hub. Releases are listed by
     nodejs.org, the image of a release is published later, sometimes days later: a release without the
     image is skipped and taken by one of the next runs. The report tells when security releases are
     included.
   - **Packages**: `npm update` moves `package-lock.json` to the latest versions `package.json` allows.
3. **npm audit** of the updated `package-lock.json`. What is still reported needs a version `package.json`
   does not allow. The workflow does not change `package.json`: the report names the package, the
   advisory and the vulnerable versions, a human changes `overrides` or the dependency.
4. **When something is updated**: the image is built without cache, tests run during the build. Docker Scout
   report for the new image. A **pull request** is opened from the `security-patch/auto` branch with the
   report. The branch belongs to the workflow, do not commit to it: it is made again (force-pushed) whenever
   the updates change or the default branch moves, so it is always one commit on top of the current default
   branch.
5. **When nothing is updated**, but a release would fix something or `package.json` has to be changed: an
   **issue** "Security patch: action needed" is opened with the same report.

### What `package.json` allows

- Dependencies and `overrides` use `~` ranges: patch releases.
- `puppeteer` uses `^`: minor releases too.
- Packages which are not listed in `package.json` follow the ranges of the packages requiring them. Those
  can allow a minor or a major version.

So an update is not always a patch release. The report lists every changed package with the size of the
step and tells whether the server uses it or it is a development dependency.

| Updates of what the server uses | Pull request |
|---|---|
| patch only | "Security patches" or "Package updates" |
| minor | titled "minor updates, review required", starts with a warning |
| major | titled "MAJOR updates, testing required", starts with a warning |

Node.js and the packages the server uses count. Development dependencies and type declarations (`@types`)
do not raise the level: they are not in the image or have no code, and the tests run with them. They are
still listed with their level.

The pull request is titled "Security patches" when a known vulnerability is involved and "Package updates"
otherwise.

### When a release is recommended

The report ends with a "Release" section. A new release is recommended when:

- system packages of the published image have a fix (Chromium most often). Building the image installs
  the latest ones, nothing has to be changed in the repository;
- an npm package or Node.js with a known vulnerability in the published image is updated or removed on the
  default branch;
- the default branch has updates of Node.js or of the packages the server uses which are not released yet:
  `package-lock.json` and `Dockerfile` of the latest release are compared with the default branch;
- the pull request updates what the image contains (after it is merged).

Updates of development dependencies alone do not need a release.

The issue stays open until the release is made: the next run after the release finds the published image
up to date and closes it.

### Pull requests and issues

- One pull request at a time, updated when the updates change. A pull request which was closed without
  merging is not opened again with the same updates. It comes back when a new version of any package is
  available.
- An open pull request is closed when there is nothing to update anymore.
- The "action needed" issue is updated when the report changes, and closed when a pull request is opened
  or when nothing needs attention.
- When the workflow fails, an issue "Security patch: workflow failed" is opened with a link to the run. It
  is closed by the next successful run. When the image does not build or the tests fail with the updates,
  the workflow fails: there is no pull request that day, the log tells which update is the cause. To skip
  it, pin the package in `overrides`.

## SBOM

The Release workflow generates `sbom.spdx.json` with Docker Scout from the image it has just built, before
the image is pushed. The file lists everything installed in the image, with versions:

- system (Debian) packages,
- npm packages of the app (`/home/pptruser/node_modules`), production dependencies only,
- Node.js.

The image has no npm, so there are no packages installed globally (see [Docker](docker.md)).

There is no other way to get this list for the exact image, so the release is not made without it: when
Docker Scout fails, the workflow stops before the image is pushed and nothing is published.

The file is attached to the GitHub Release when the release is created. A release is never changed
afterwards, and neither is its image: the Release workflow is the only way to publish an image to Docker
Hub. When only system packages have to be updated, a new release is made. Two releases of the same code
can therefore differ in system packages only, comparing their SBOMs shows the difference.

Reports can be run on the file without a checkout and without pulling the image:

```shell
gh release download --repo bryntum/pdf-export-server --pattern sbom.spdx.json
docker scout cves sbom://sbom.spdx.json
docker scout cves sbom://sbom.spdx.json --only-fixed
```

Add a tag (`gh release download v3.0.3 ...`) for a specific release. The file is in the standard SPDX
format, other scanners (Grype, OSV-Scanner, Trivy) read it as well. The latest one is always at
`https://github.com/bryntum/pdf-export-server/releases/latest/download/sbom.spdx.json`.

The Security patch workflow reads the file of the latest release. Releases made before the SBOM was
introduced do not have it, the workflow scans the published image itself then: same report, but the image
is pulled.

## Setup

One of the two is required for the workflow to open pull requests:

- enable Settings → Actions → General → **Allow GitHub Actions to create and approve pull requests**, or
- add a `SECURITY_PATCH_TOKEN` secret: a fine-grained PAT (or a GitHub App token) with read/write access to
  contents, pull requests and issues of this repository.

GitHub does not run workflows on a pull request opened with the default token: a CI run is created, but it
never starts and is marked as failed when the pull request is closed. So the Security patch workflow starts
the CI workflow for the `security-patch/auto` branch itself, every time it pushes new changes or opens a new
pull request. The checks are attached to the commit and are shown in the pull request as usual. With
`SECURITY_PATCH_TOKEN` the pull request starts CI on its own.

`DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` secrets are the same ones the Release workflow uses, Docker
Scout needs them to log in.

`package-lock.json` is written with the npm version the `Dockerfile` installs (`npm install -g npm@...`),
the workflow reads it from there.

## Notifications

- Set the repository variable `SECURITY_PATCH_NOTIFY` (Settings → Secrets and variables → Actions →
  Variables) to a comma-separated list of GitHub logins. They are requested as reviewers of the pull
  request and assigned to the issues, GitHub notifies them by email and in the web inbox.
- Everybody watching the repository gets the usual notifications about new pull requests and issues.
- Everything the workflow opens has the `security-patch` label. For Slack, install the GitHub app and run
  `/github subscribe bryntum/pdf-export-server pulls issues +label:"security-patch"` in a channel.

## Running it

- Manually: Actions → Security patch → Run workflow. "Dry run" only writes the report to the run summary.
  Pull requests and issues are only made when it runs on the default branch.
- Locally, with Docker logged in to Docker Hub (`mkdir tmp/security-patch` first, `tmp` is ignored by git):

  ```shell
  docker scout cves bryntum/pdf-export-server:latest --platform linux/amd64 --format sarif --output tmp/security-patch/scout-before.sarif
  node scripts/security-patch.js apply --dir tmp/security-patch
  docker build --no-cache --pull -t pdf-export-server:security-patch .
  docker scout cves local://pdf-export-server:security-patch --format sarif --output tmp/security-patch/scout-after.sarif
  node scripts/security-patch.js report --dir tmp/security-patch
  ```

  `apply --dry-run` writes the report data and restores the files. `--released-dir <dir>` with
  `package-lock.json` and `Dockerfile` of the latest release adds unreleased changes to the report.

## Limitations

- The image installs dependencies from `package-lock.json` (`npm ci`). A fix released within the allowed
  version range is not picked up by a rebuild, it has to get into the lockfile: `npm update` of the workflow
  does that.
- Every release `package.json` allows is taken the day after it is published at the latest. A compromised
  release of a dependency would be taken as well. The pull request is the place to notice it: nothing is
  merged or released automatically.
- A known vulnerability which needs a version `package.json` does not allow is only reported.
- A fix which neither is allowed by `package.json` nor has a published advisory is not found: for example
  a vulnerability fixed in a new minor version of a dependency pinned with `~`, before its advisory is out.
- When one update breaks the build, none of the updates of that day get into a pull request.
- Node.js is updated within its major version. A new major version is a manual change.
- Development dependencies are not in the published image, but they are in `package-lock.json`: they are
  updated and npm audit covers them, so the tests keep running on patched packages.
- GitHub disables scheduled workflows in a public repository after 60 days without repository activity.
