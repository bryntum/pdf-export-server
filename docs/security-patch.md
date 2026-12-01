# Automated security patches

The [Security patch](../.github/workflows/security-patch.yml) workflow runs every day at 00:00 UTC. It
looks for vulnerabilities which already have a fix, applies the fixes and opens a pull request for review.
It never merges or releases anything: publishing the fix is still a manual run of the Release workflow.

## What it does

1. **Docker Scout report** for the published image `bryntum/pdf-export-server:latest`. It covers system
   (Debian) packages and npm packages inside the image. Only findings with a fix available are acted on.
2. **npm audit** for the app, and an advisory check for the npm packages installed **globally** in the image
   (npm itself and everything it bundles). `npm audit` refuses to run globally, so the script lists those
   packages and asks the same npm advisory database directly.
3. **Updates**, made by [scripts/security-patch.js](../scripts/security-patch.js). `npm audit fix` is not
   used, because it does not touch `overrides`:
   - a vulnerable transitive package gets its `overrides` entry in `package.json` bumped or added,
   - a vulnerable direct dependency gets its version in `dependencies` bumped,
   - a vulnerable package bundled with npm gets its tarball version in the `Dockerfile` bumped, when the
     Dockerfile already swaps that package,
   - when the new version requires newer versions of other pinned packages, those are bumped too,
   - `package-lock.json` is regenerated.
4. **Image build without cache.** Tests run during the build, so a failing update fails the workflow.
   System packages are upgraded by `apt-get upgrade` in the Dockerfile, the rebuild alone fixes them.
5. **Docker Scout report and global packages check** for the new image.
6. **Pull request** from the `security-patch/auto` branch with the report: initial state, updates applied,
   new state. The branch belongs to the workflow and is overwritten on every run, do not commit to it.

### Which version is picked

The lowest version above the installed one which no advisory affects. The smallest step wins:

| Update | What happens |
|---|---|
| patch | applied |
| minor | applied, the pull request is titled "minor updates, review required" |
| major | applied only when there is no other fix, the pull request is titled "MAJOR updates, testing required" and starts with a warning |

### When there is no pull request

- Nothing to patch: the workflow ends after the scans, the image is not built.
- Fixed by the rebuild alone (system packages), or a fix which has to be made manually (for example a
  package bundled with npm which the Dockerfile does not swap yet): an issue "Security patch: action
  needed" is opened with the same report. It is updated when findings change and closed automatically
  when nothing is left.
- The workflow failed: an issue "Security patch: workflow failed" is opened with a link to the run.

## Setup

One of the two is required for the workflow to open pull requests:

- enable Settings → Actions → General → **Allow GitHub Actions to create and approve pull requests**, or
- add a `SECURITY_PATCH_TOKEN` secret: a fine-grained PAT (or a GitHub App token) with read/write access to
  contents, pull requests and issues of this repository.

With the default token GitHub does not start the CI workflow on the pull request. The image is still built
and tested by the Security patch workflow itself. With `SECURITY_PATCH_TOKEN` CI runs as usual.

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
  node scripts/security-patch.js global --image bryntum/pdf-export-server:latest --platform linux/amd64 --out tmp/security-patch/global-before.json
  node scripts/security-patch.js apply --dir tmp/security-patch
  docker build --no-cache --pull -t pdf-export-server:security-patch .
  docker scout cves local://pdf-export-server:security-patch --format sarif --output tmp/security-patch/scout-after.sarif
  node scripts/security-patch.js global --image pdf-export-server:security-patch --out tmp/security-patch/global-after.json
  node scripts/security-patch.js report --dir tmp/security-patch
  ```

  `apply --dry-run` prints the updates and restores the files.

## Limitations

- npm audit reads `package-lock.json`, while the image installs from `package.json` only. The two can
  differ, the Docker Scout report of the built image is the one which describes what is shipped.
- A vulnerable package bundled with npm which is not swapped in the Dockerfile is only reported.
- The base image tag (`FROM node:...`) is not bumped.
- GitHub disables scheduled workflows in a public repository after 60 days without repository activity.
