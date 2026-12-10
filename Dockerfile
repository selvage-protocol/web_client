# syntax=docker/dockerfile:1
#
# selvage-web — the browser client's page on an origin of its own, for a
# deployment that puts the page in front of one or more `selvaged` instances
# instead of sharing one listener with a server.
#
# One origin is the default and stays it: `selvaged --serve-page` answers the
# page, `/meta` and `/session` together, which is what makes a single terminator
# enough for TLS and what lets the page's advisory `/meta` read land. This image
# is the page half on its own. Configured with `SELVAGE_SERVER` it also relays
# `/session` and `/meta` to that server, so a page whose server cannot serve one is
# still the single origin of a room: those two paths are proxied there and everything
# else, the page included, is served here. With no server configured the relay is absent
# and the two endpoints answer 404. `docs/serving-the-page.md` owns the two shapes and what each
# costs, including that this relay is a route on the origin and not the front
# `PROTOCOL.md` §12 asks a public deployment for.
#
# The bundle is built in the first stage from this commit's sources, so the
# image always serves what the tree names: `dist/` is generated output and is
# not committed. The build stage is the same shape the `checks` job in
# .github/workflows/ci.yml runs the bundle build in (`node:22-trixie-slim` with
# ImageMagick 7, which renders the sized icons). A page that must overlap the
# image can still be served by mounting a locally built `dist/` over
# `/usr/share/nginx/html`, which needs no command override.
#
# The runtime is `nginxinc/nginx-unprivileged`, nginx with two changes of its own:
# it runs as uid 101 and it listens on 8080, so nothing in the image needs a
# capability or a privileged port. Its third-party surface is one well-known base
# image and no plugin; the alternatives a static page could run on (a language's
# `http.server`, or the busybox one) each need a MIME table written into the build
# or answer the wrong type for a `.map`, and the point of this image is that it
# answers what the reference deployment answers. `packaging/nginx.conf` and
# `packaging/default.conf` replace the base's configuration with the media-type
# table, the cache policy and the page's policy that
# `reference_server`'s `crates/selvaged/src/page.rs` decides for the one-origin
# deployment, and they move nginx's writable paths — the pid file and its five
# temp directories — onto `/dev/shm`, the tmpfs the container runtime mounts
# itself. That is what lets this image run under `--read-only` with every
# capability dropped and nothing mounted at all, which scripts/container-smoke.sh
# asserts against the daemon's own record of the container.
#
# The relay is the same shape as `reference_server/deploy/proxy`'s: the base
# image's entrypoint runs `packaging/40-selvage-relay.sh` before nginx starts, and
# that writes the two proxied locations from `SELVAGE_SERVER` into a file under
# `/dev/shm` — the runtime's tmpfs, because the root filesystem is read-only — that
# `packaging/default.conf` includes. With no server configured it writes an empty
# file, so the include adds nothing and the image is what it was before. The value's
# shape is checked there rather than interpolated as it arrives, and an `https://`
# base is verified against the base image's own CA bundle with the upstream's name
# sent as SNI.
FROM node:22-trixie-slim AS build
RUN apt-get update \
    && apt-get install -y --no-install-recommends imagemagick \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY scripts/build.mjs scripts/dist-icons.mjs ./scripts/
RUN npm run build

FROM nginxinc/nginx-unprivileged:1.30-alpine-slim

# The version comes from package.json in the release path
# (`scripts/release-tags.sh`), and the revision is the commit the image was built
# from. Both are read back off the image by `scripts/assert-image-page.sh`, so a
# tag cannot name a bundle it does not carry.
ARG VERSION=dev
ARG REVISION=unknown

# nginx is BSD-2-Clause and this repository's own licence is the pair below; the
# page's dependencies travel in the bundle itself under their own licences.
LABEL org.opencontainers.image.title="selvage-web" \
      org.opencontainers.image.description="The Selvage browser client's page, served on an origin of its own" \
      org.opencontainers.image.source="https://github.com/selvage-protocol/web_client" \
      org.opencontainers.image.licenses="MIT OR Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

COPY --chown=101:101 packaging/nginx.conf /etc/nginx/nginx.conf
COPY --chown=101:101 packaging/default.conf /etc/nginx/conf.d/default.conf
# The entrypoint runs a `*.sh` here only when it is executable, and this file is mode 755
# in the tree, which COPY carries over; `scripts/test-relay-config.sh` asserts the mode.
COPY --chown=101:101 packaging/40-selvage-relay.sh /docker-entrypoint.d/40-selvage-relay.sh
COPY --chown=101:101 packaging/relay.conf.template /etc/nginx/relay.conf.template
COPY --from=build --chown=101:101 /build/dist/ /usr/share/nginx/html/
COPY --chown=101:101 LICENSE-MIT LICENSE-APACHE /licenses/

# The relay's TLS directives name this bundle, and whether the base image carries it is
# a property of the base image rather than of this tree. nginx reads the file when it loads
# a configuration with an `https://` upstream, so a deployment that configures one fails at
# startup without it while one that never does would not — which is why the check belongs
# here, where base-image drift is caught once for every shape instead of in whichever
# deployment first names an `https://` server.
RUN test -e /etc/ssl/certs/ca-certificates.crt

# Declared and empty, so the one knob this image has shows up in `docker image
# inspect`, and the image with nothing set is what it has always been: the page on
# its own, with `/session` and `/meta` answering 404.
ENV SELVAGE_SERVER=""

EXPOSE 8080
