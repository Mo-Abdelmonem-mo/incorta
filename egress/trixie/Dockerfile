# NOT THE DEFAULT. An optional alternative to egress/Dockerfile: the same
# OpenSandbox egress sidecar, rebuilt from upstream source on Debian 13 (trixie), with the same
# hardening. It exists because three of the five Critical scanner matches in the default
# sidecar (glibc and SQLite) have no fix in Debian 12, which is what upstream publishes.
#
# Tested on 21 Dec 2026 on x86-64: the real-sandbox suite and the HTTPS credential suite pass
# with it (pnpm test:integration, pnpm test:tls), scripted provider only. That was before the
# default image gained the port filter and the preview guard, which this one lacks. What stands between
# it and being the default: the lock file is x86-64 only, the build
# fetches upstream source from GitHub, and it has never carried a live provider request.
#
#   pnpm egress:build:trixie            builds incorta-egress:trixie
#   OPENSANDBOX_EGRESS_IMAGE=incorta-egress:trixie   in .env, then pnpm infra:up, to use it
#
# Differences from upstream's components/egress/Dockerfile at the pinned commit:
#   - the runtime base is Debian 13 with CPython 3.11 (python:3.11-slim-trixie), not
#     debian:bookworm-slim. Debian 13's own python3 is 3.13, which upstream's H2 credential
#     adapter rejects (CPython 3.10/3.11 only), so the interpreter comes from the official
#     Python image built on trixie, and is patched by moving that digest, not by apt;
#   - the debugging tools (curl, sudo, tcpdump, nmap, ...) are never installed;
#   - Debian packages come from a dated snapshot.debian.org archive;
#   - every Python distribution is pinned by sha256 (requirements.lock.txt);
#   - incorta_guard.py is added as in egress/Dockerfile.
# The three Go binaries built here are byte-identical to those in the pinned upstream image.

ARG OPENSANDBOX_COMMIT=32f4a2d710abb3f07c7439281514cb2ee5bac5ee

# The commit the release-1.3.1 binaries report as their own (egress --help: "Git Commit").
FROM scratch AS upstream
ARG OPENSANDBOX_COMMIT
ADD https://github.com/alibaba/OpenSandbox.git#${OPENSANDBOX_COMMIT} /

# Upstream's builder stage, unchanged apart from the digest pin and the retry on downloads.
# CGO is off, so the binaries are static and do not depend on the builder's Debian release.
FROM golang:1.26.11-bookworm@sha256:ea47ee45f1284d60f9cc09cb2c3bb4f508c256b640bd8bb30342ff13d1adcb52 AS builder
ARG OPENSANDBOX_COMMIT
ARG VERSION=32f4a2d
ARG BUILD_TIME=2026-12-14T02:47:33Z
ENV CGO_ENABLED=0
WORKDIR /workspace
COPY --from=upstream /components/egress/go.mod /components/egress/go.sum ./components/egress/
COPY --from=upstream /components/internal ./components/internal
WORKDIR /workspace/components/egress
# Module downloads are checked against go.sum; the loop only repeats a failed connection.
RUN for i in 1 2 3 4 5 6 7 8; do go mod download && exit 0; sleep 3; done; exit 1
RUN cd /workspace/components/internal \
 && for i in 1 2 3 4 5 6 7 8; do go mod download && exit 0; sleep 3; done; exit 1
COPY --from=upstream /components/egress ./
RUN go build -trimpath -buildvcs=false \
      -ldflags "-buildid= -B none \
        -X 'github.com/alibaba/opensandbox/internal/version.Version=${VERSION}' \
        -X 'github.com/alibaba/opensandbox/internal/version.BuildTime=${BUILD_TIME}' \
        -X 'github.com/alibaba/opensandbox/internal/version.GitCommit=${OPENSANDBOX_COMMIT}'" \
      -o /out/egress .
RUN cd /workspace/components/internal \
 && go build -trimpath -buildvcs=false \
      -ldflags "-buildid= -B none \
        -X 'github.com/alibaba/opensandbox/internal/version.Version=${VERSION}' \
        -X 'github.com/alibaba/opensandbox/internal/version.BuildTime=${BUILD_TIME}' \
        -X 'github.com/alibaba/opensandbox/internal/version.GitCommit=${OPENSANDBOX_COMMIT}'" \
      -o /out/opensandbox-supervisor ./cmd/supervisor
RUN go build -trimpath -buildvcs=false -ldflags "-s -w -buildid= -B none" \
      -o /out/egress-trace ./tools/egress-trace
RUN sha256sum /out/*

# Debian 13 (trixie) with CPython 3.11 under /usr/local.
FROM python:3.11-slim-trixie@sha256:d53230baf257e695b3d3096b8bfe47bb24ebde171eb74b9d3c5164cf017849cf

# Debian packages from the dated archive, over https with the base image's own CA store.
# Only what the sidecar runs: no curl, sudo, wget, tcpdump, nmap, strace, DNS or ping tools.
ARG DEBIAN_SNAPSHOT=20261221T000000Z
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
 && printf '%s\n' \
      "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} trixie main" \
      "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} trixie-updates main" \
      "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT} trixie-security main" \
      > /etc/apt/sources.list \
 && echo 'Acquire::Retries "8";' > /etc/apt/apt.conf.d/80retries \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      iptables iproute2 nftables ca-certificates procps \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* \
 && ! command -v curl && ! command -v sudo && ! command -v wget && ! command -v tcpdump \
 && command -v pkill && command -v nft && command -v iptables && command -v ip6tables \
 && command -v update-ca-certificates

# mitmdump runs as this user; the firewall rules skip its uid.
# pip, setuptools and wheel come with the base image and are needed only to install (pyperclip
# is built from its sdist); they are removed afterwards. The setuptools copy vendors a wheel and
# a jaraco.context release that the scanner reports as High.
COPY trixie/requirements.lock.txt /tmp/requirements.lock.txt
RUN useradd -r -u 10042 -d /var/lib/mitmproxy -s /usr/sbin/nologin mitmproxy \
 && mkdir -p /var/lib/mitmproxy/.mitmproxy \
 && chown -R mitmproxy:mitmproxy /var/lib/mitmproxy \
 && for i in 1 2 3 4 5 6 7 8; do \
      python3 -m pip install --no-cache-dir --disable-pip-version-check --no-deps \
        --no-build-isolation --require-hashes --requirement /tmp/requirements.lock.txt && break; \
      [ "$i" != 8 ] || exit 1; sleep 3; \
    done \
 && rm /tmp/requirements.lock.txt \
 && python3 -m pip uninstall -y --disable-pip-version-check setuptools wheel pip \
 && ! command -v pip && ! command -v pip3 \
 && python3 -c "import brotli, h11; from mitmproxy.net import encoding; assert encoding.decode(brotli.compress(b'ok'), 'br') == b'ok'; assert (brotli.__version__, h11.__version__) == ('1.2.1', '0.16.0')" \
 && command -v mitmdump && mitmdump --version \
 && mkdir -p /var/egress/mitmscripts

COPY --from=upstream /components/egress/mitmproxy/config.yaml /var/lib/mitmproxy/.mitmproxy/config.yaml
RUN chown mitmproxy:mitmproxy /var/lib/mitmproxy/.mitmproxy/config.yaml \
 && chmod 0644 /var/lib/mitmproxy/.mitmproxy/config.yaml

COPY --from=builder /out/egress /opt/opensandbox-egress/egress
COPY --from=upstream /components/egress/third_party /opt/opensandbox-egress/licenses
COPY --from=builder /out/opensandbox-supervisor /opt/opensandbox-egress/supervisor
COPY --from=builder /out/egress-trace /opt/opensandbox-egress/egress-trace
COPY --from=upstream /components/egress/scripts/cleanup.sh /opt/opensandbox-egress/cleanup.sh
RUN chmod 0755 /opt/opensandbox-egress/cleanup.sh \
               /opt/opensandbox-egress/egress \
               /opt/opensandbox-egress/supervisor \
               /opt/opensandbox-egress/egress-trace \
 && ln -s /opt/opensandbox-egress/egress /egress \
 && ln -s /opt/opensandbox-egress/egress-trace /usr/local/bin/egress-trace

COPY --from=upstream /components/egress/mitmscripts /var/egress/mitmscripts
# Upstream's own gate, unchanged: the build fails unless the interpreter and the three pinned
# packages are the ones the H2 credential adapter was proven against.
RUN chmod -R a+rX /var/egress/mitmscripts \
 && PYTHONPATH=/var/egress/mitmscripts python3 -c \
      'import sys; from credential_bound_h2 import PINS, dependency_versions_supported; \
       raise SystemExit(0 if dependency_versions_supported() else f"unsupported H2 runtime: interpreter={sys.implementation.name}, sys.version={sys.version!r}; required CPython 3.10/3.11 and packages={PINS}")'

# Read by mitmdump, which runs as its own unprivileged user.
COPY --chmod=0444 incorta_guard.py /opt/incorta_guard.py
RUN python3 -c "import ast; ast.parse(open('/opt/incorta_guard.py').read())"
ENV OPENSANDBOX_EGRESS_MITMPROXY_SCRIPT=/opt/incorta_guard.py \
    INCORTA_MAX_INJECTED_REQUESTS_PER_MINUTE=60

ENTRYPOINT ["/opt/opensandbox-egress/supervisor", \
            "--pre-start=/opt/opensandbox-egress/cleanup.sh", \
            "--name=egress", \
            "--grace-period=20s", \
            "--", \
            "/opt/opensandbox-egress/egress"]
