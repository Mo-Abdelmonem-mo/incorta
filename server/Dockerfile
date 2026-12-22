# The pinned OpenSandbox lifecycle server, with what it does not need taken out.
#
# It is the only component that holds the Docker socket, so whoever gets into it controls the
# host. This makes getting in harder; it does not change what the socket allows. The server's own
# code is untouched:
#
# 1. curl and its library are removed. The server never runs them (its health check uses Python),
#    and they carry most of the image's Critical scanner matches.
# 2. The remaining Debian packages are upgraded to what Debian 13 offered on a fixed date.
# 3. The package installers of the base image's Python are removed. The server runs from its own
#    environment in /app/.venv, which has none.
#
# Remove a change when an OpenSandbox release makes it unnecessary.
FROM opensandbox/server:release-1.3.1@sha256:2e529fbadc4ac4758303a08020bb4661b98f2d594b758fa895d30d7b2aaa2985
# Debian's dated archive and not the archive of the day, so every build gets the same packages. To
# pick up later fixes, move the date and run the sandbox tests.
ARG DEBIAN_SNAPSHOT=20261221T000000Z
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
 && printf '%s\n' \
      "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} trixie main" \
      "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} trixie-updates main" \
      "deb [check-valid-until=no] http://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT} trixie-security main" \
      > /etc/apt/sources.list \
 && apt-get update \
 && apt-get purge -y curl libcurl4t64 \
 && apt-get autoremove -y --purge \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* \
 && ! command -v curl
RUN /usr/local/bin/python3 -m pip uninstall --yes --root-user-action=ignore setuptools wheel pip \
 && /app/.venv/bin/python -c "import ssl, sqlite3, docker, opensandbox_server.config; print(ssl.OPENSSL_VERSION)" \
 && opensandbox-server --help > /dev/null
