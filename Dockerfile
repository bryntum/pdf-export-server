# Based on https://pptr.dev/troubleshooting#running-puppeteer-in-docker
#
# Stages:
#   node    - official Node.js image, the `node` binary and npm are taken from it
#   runtime - Debian with Chromium, fonts and the `node` binary. Has no npm and no yarn
#   build   - runtime + npm: installs all dependencies and runs the tests, then keeps production dependencies only
#   final   - runtime + the server with its production dependencies. This is the published image
#
# The tests run on the same system layer which is published (Chromium, fonts, Node.js). What is only needed to
# install and test (npm, development dependencies, tests) stays in the build stage.

FROM node:24.22.3-trixie-slim AS node

FROM debian:trixie-slim AS runtime

# Skip Puppeteer's Chrome download - use system Chromium instead
# Required for arm64 Linux since Chrome for Testing lacks arm64 Linux builds
ENV PUPPETEER_SKIP_DOWNLOAD=true
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium

# Install system Chromium and dependencies, then upgrade all packages to fix CVEs
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
    # No build tools (build-essential, python3, gcc, g++): every native module the server uses is
    # downloaded as a prebuilt binary, nothing is compiled when dependencies are installed
    # System Chromium (includes all required dependencies, has arm64 builds)
    chromium \
    # C++ runtime, required by the `node` binary
    libstdc++6 \
    # OpenSSL for certificate generation
    openssl \
    ca-certificates \
    # Fonts for international character support
    fonts-ipafont-gothic fonts-wqy-zenhei fonts-thai-tlwg fonts-kacst-one fonts-freefont-ttf \
    # Upgrade all packages to get security patches (fixes chromium and libpng CVEs)
    && apt-get upgrade -y \
    && rm -rf /var/lib/apt/lists/*

# Only the `node` binary: npm, npx, corepack and yarn of the Node.js image are not used by the server
COPY --from=node /usr/local/bin/node /usr/local/bin/node

# Add user so we don't need --no-sandbox
RUN groupadd -r pptruser && useradd -r -g pptruser -G audio,video pptruser \
    && mkdir -p /home/pptruser/log \
    && mkdir /home/pptruser/cert \
    && mkdir /home/pptruser/src \
    && openssl rand -out /root/.rnd 1024 \
    && openssl genrsa -out /home/pptruser/cert/server.key 2048 \
    && openssl req -new -x509 -key /home/pptruser/cert/server.key -out /home/pptruser/cert/server.crt -days 3650 -subj /CN=localhost \
    && chown -R pptruser:pptruser /home/pptruser

# Run everything after as non-privileged user.
USER pptruser

WORKDIR /home/pptruser


FROM runtime AS build

USER root

# npm of the Node.js image, upgraded to the version used for development.
# It is not published, so the packages it bundles do not have to be patched here.
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && npm install -g npm@12.2.2 \
    && npm --version

USER pptruser

COPY --chown=pptruser:pptruser ["package.json", "package-lock.json", "/home/pptruser/"]
# `postinstall` of the project downloads the prebuilt muhammara binary to /home/pptruser/vendor
COPY --chown=pptruser:pptruser ["scripts/install-muhammara.js", "scripts/muhammara-checksums.json", "/home/pptruser/scripts/"]

# npm 12 blocks install scripts of dependencies by default, no dependency of the server needs one. The muhammara
# binary is downloaded and checked against a pinned checksum by scripts/install-muhammara.js
# Dependencies are installed from package-lock.json, so the image has exactly the versions which were tested
# and audited. `npm ci` fails when the lockfile does not match package.json (including `overrides`)
RUN npm ci

COPY --chown=pptruser:pptruser src /home/pptruser/src
COPY --chown=pptruser:pptruser __tests__ /home/pptruser/__tests__
COPY --chown=pptruser:pptruser ["app.config.js", "babel.config.js", "/home/pptruser/"]

RUN npm run test

# Development dependencies (jest, babel, pkg) are removed after the tests, the rest goes to the final stage
RUN npm prune --omit=dev


FROM runtime AS final

COPY --from=build --chown=pptruser:pptruser /home/pptruser/node_modules /home/pptruser/node_modules
# muhammara binary, downloaded when dependencies were installed
COPY --from=build --chown=pptruser:pptruser /home/pptruser/vendor /home/pptruser/vendor
COPY --chown=pptruser:pptruser ["package.json", "app.config.js", "/home/pptruser/"]
COPY --chown=pptruser:pptruser src /home/pptruser/src

EXPOSE 8080 8081

ENTRYPOINT [ "node", "./src/server.js", "-H", "8081" ]
