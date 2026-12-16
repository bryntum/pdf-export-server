# Automated security patches

The [Security patch](../.github/workflows/security-patch.yml) workflow runs every day at 00:00 UTC. It
looks for vulnerabilities which already have a fix, updates Node.js and the packages to the latest versions
allowed, and opens a pull request for review. It never merges or releases anything: publishing the fix is
still a manual run of the Release workflow.

Looking for known vulnerabilities is not enough. A fix is often released days or weeks before its advisory
gets to the databases npm audit and Docker Scout read, and some never get there. That is why the workflow
also takes every patch release, whether a vulnerability is known or not.

## What it does

1. **Docker Scout report** for the published image `bryntum/pdf-export-server:latest`. It covers system
   (Debian) packages and npm packages inside the image. Only findings with a fix available are acted on.
   The report is run on the [SBOM](#sbom) attached to the latest release, the image is not pulled. When
   the release has no SBOM, the image itself is scanned.
2. **npm audit** for `package-lock.json`. It covers development dependencies too, which are not in the image.
3. **Updates**, made by [scripts/security-patch.js](../scripts/security-patch.js):
   - **Node.js**: the version in the `Dockerfile` (`FROM node:<version>-trixie-slim AS node`) is set to the
     latest release of the same major version which has its image on Docker Hub. Releases are listed by
     nodejs.org, the image of a release is published later, sometimes days later: a release without the
     image is skipped and taken by one of the next runs. The report tells when security releases are
     included.
   - **Packages**: `npm update` moves `package-lock.json` to the latest versions `package.json` allows.
     Dependencies and `overrides` use `~` ranges, so these are patch releases. Packages which are not
     pinned follow the ranges of the packages requiring them, which can allow more than a patch.
   - **Known vulnerabilities** left after that need a version outside of the allowed range: a vulnerable
     transitive package gets its `overrides` entry in `package.json` bumped or added, a vulnerable direct
     dependency gets its version bumped. When the new version requires newer versions of other pinned
     packages, those are bumped too. `npm audit fix` is not used, because it does not touch `overrides`.
4. **Image build without cache.** Tests run during the build, so a failing update fails the workflow.
   System packages are upgraded by `apt-get upgrade` in the Dockerfile, the rebuild alone fixes them.
5. **Docker Scout report** for the new image.
6. **Pull request** from the `security-patch/auto` branch with the report: initial state, updates applied,
   new state. The branch belongs to the workflow, do not commit to it: it is made again (force-pushed)
   whenever the updates change or the default branch moves, so it is always one commit on top of the
   current default branch.

### Which version is picked

For a known vulnerability: the lowest version above the installed one which no advisory affects. The
smallest step wins. For everything else: the latest version the ranges allow.

| Update | What happens |
|---|---|
| patch | applied |
| minor | applied, the pull request is titled "minor updates, review required" |
| major | applied only when there is no other fix, the pull request is titled "MAJOR updates, testing required" and starts with a warning |

The level of the pull request comes from changes of `package.json` and `Dockerfile` and from the packages
the server uses. Development dependencies and type declarations (`@types`) do not raise it: they are not
in the image or have no code, and the tests run with them. The report lists every changed package with
its level, where it is used and whether an advisory is known for it.

The pull request is titled "Security patches" when a known vulnerability is fixed and "Package updates"
otherwise.

### When the image does not build with the updates

An update can break the build or the tests. The workflow then gives up a part of the updates and builds
again: first without `npm update` (only known vulnerabilities are fixed then), then without major updates,
then with patch updates only. The pull request has the updates which work. What was given up is listed
under "Needs manual action": it has to be applied and tested manually. When the image does not build even
with patch updates only, the workflow fails.

### When there is no pull request

- Nothing to update: the workflow ends after the scans, the image is not built.
- Fixed by the rebuild alone (system packages), or a fix which has to be made manually (for example an
  update the image does not build with): an issue "Security patch: action needed" is opened with the same
  report. It is updated when findings change and closed automatically when nothing is left.
- The workflow failed: an issue "Security patch: workflow failed" is opened with a link to the run.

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

## Notifications

- Set the repository variable `SECURITY_PATCH_NOTIFY` (Settings → Secrets and variables → Actions →
  Variables) to a comma-separated list of GitHub logins. They are requested as reviewers of the pull
  request and assigned to the issues, GitHub notifies them by email and in the web inbox.
- Everybody watching the repository gets the usual notifications about new pull requests and issues.
- Everything the workflow opens has the `security-patch` label. For Slack, install the GitHub app and run
  `/github subscribe bryntum/pdf-export-server pulls issues +label:"security-patch"` in a channel.
- The same findings are not reported twice: the branch is pushed and the issue is commented only when
  something changed.

## Running it

- Manually: Actions → Security patch → Run workflow. "Dry run" only writes the report to the run summary.
- Locally, with Docker logged in to Docker Hub (`mkdir tmp/security-patch` first, `tmp` is ignored by git):

  ```shell
  docker scout cves bryntum/pdf-export-server:latest --platform linux/amd64 --format sarif --output tmp/security-patch/scout-before.sarif
  node scripts/security-patch.js apply --dir tmp/security-patch
  docker build --no-cache --pull -t pdf-export-server:security-patch .
  docker scout cves local://pdf-export-server:security-patch --format sarif --output tmp/security-patch/scout-after.sarif
  node scripts/security-patch.js report --dir tmp/security-patch
  ```

  `apply --dry-run` prints the updates and restores the files. `apply --max-level minor` (or `patch`) does
  not apply bigger updates, `apply --no-refresh` does not run `npm update`. What is skipped is reported.

## Limitations

- The image installs dependencies from `package-lock.json` (`npm ci`). A fix released within the allowed
  version range is not picked up by a rebuild, it has to get into the lockfile: `npm update` of the workflow
  does that.
- Every patch release is taken the day after it is published at the latest. A compromised release of a
  dependency would be taken as well. The pull request is the place to notice it: nothing is merged or
  released automatically.
- A fix which is neither a patch release nor has a published advisory is not found: for example a
  vulnerability fixed in a new minor version of a dependency pinned with `~`, before its advisory is out.
- Node.js is updated within its major version. A new major version is a manual change.
- The workflow still checks out the repository: it needs the script, and it changes `package.json`,
  `package-lock.json` and `Dockerfile`. The SBOM saves pulling and starting the published image.
- Development dependencies are not in the published image, but they are in `package-lock.json`: npm audit
  reports them and the workflow updates them, so the tests keep running on patched packages.
- GitHub disables scheduled workflows in a public repository after 60 days without repository activity.
