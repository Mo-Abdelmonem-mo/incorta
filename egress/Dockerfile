# The pinned OpenSandbox egress sidecar, hardened where it holds the provider credential.
#
# Seven changes on top of the upstream image; nothing upstream is edited:
#
# 1. Brotli and h11 move to fixed releases. Upstream ships Brotli 1.1.0 (GHSA-9v8h-qqgm-4m35,
#    known to be exploited) and h11 0.14.0 (GHSA-vqfr-h8mv-ghfj), because mitmproxy 11.0.2
#    declares those as its upper bounds.
#    cryptography and pyOpenSSL move as well (44.0.3 and 24.3.0 upstream): the sidecar's TLS,
#    which carries the provider key, runs on the OpenSSL inside the cryptography wheel and not on
#    Debian's. They are at the releases named in requirements.txt, and so are tornado and
#    msgpack. mitmproxy itself stays at 11.0.2: its fixed release (11.1.2) needs Python 3.12,
#    and upstream's credential adapter accepts CPython 3.10 or 3.11 with mitmproxy 11.0.2 only.
# 2. Debugging tools the sidecar never runs are removed: curl and its library, the DNS tools,
#    a packet sniffer, a tracer, sudo and similar. They carry most of the image's Critical
#    scanner matches and are of use only to someone who got into the container.
# 3. The remaining Debian packages are upgraded to what Debian 12 offered on a fixed date.
# 4. incorta_guard.py is loaded after the upstream addon (see that file).
# 5. incorta_ports.py runs first and closes every port of an allowed site but 80 and 443 (see
#    that file).
# 6. The sandbox's preview port takes connections from outside only through incorta_preview.py,
#    which lets nothing but the API in (see that file and incorta_ports.py, which starts it).
# 7. Perl, SQLite and the Kerberos and RPC libraries are deleted. In this image only Debian's
#    package tools, two Python modules mitmproxy does not import (_sqlite3, nis) and `ss` use
#    them. dpkg would not do this unforced, so nothing can be installed with apt after it.
#
# Remove a change when an OpenSandbox release makes it unnecessary.
FROM opensandbox/egress:release-1.3.1@sha256:848590c0e39639f6054337834b200bbc610e3cb3a0769bad5faf978b2956c9dd
COPY requirements.txt /tmp/incorta-egress-requirements.txt
# --no-deps: mitmproxy's declared ranges exclude these versions; the import check below and the
# credential tests (pnpm test:integration, pnpm test:tls) are what show they work together.
RUN python3 -m pip install --no-deps --no-cache-dir --break-system-packages --require-hashes \
      --requirement /tmp/incorta-egress-requirements.txt \
 && rm /tmp/incorta-egress-requirements.txt \
 && python3 -c "import brotli, h11; from mitmproxy.net import encoding; assert encoding.decode(brotli.compress(b'ok'), 'br') == b'ok'; assert (brotli.__version__, h11.__version__) == ('1.2.1', '0.16.0')" \
 && python3 -c "import cryptography, OpenSSL; from OpenSSL import SSL; from mitmproxy import certs; from mitmproxy.addons import tlsconfig; from cryptography.hazmat.backends.openssl import backend; print(backend.openssl_version_text()); assert (cryptography.__version__, OpenSSL.__version__) == ('50.0.2', '26.4.0'); assert SSL._lib.SSL_get_verify_result" \
 && python3 -c "import tornado, msgpack; from mitmproxy.contentviews import msgpack as view; assert (tornado.version, msgpack.version) == ('6.5.10', (1, 2, 4)); assert msgpack.unpackb(msgpack.packb({'a': [1, 2]})) == {'a': [1, 2]}"
RUN SUDO_FORCE_REMOVE=yes apt-get purge -y curl libcurl4 dnsutils bind9-dnsutils bind9-host bind9-libs libxml2 nmap tcpdump strace \
      telnet wget sudo htop lsof netcat-openbsd traceroute iputils-ping net-tools \
 && apt-get autoremove -y --purge \
 && rm -rf /var/lib/apt/lists/* \
 && ! command -v curl && ! command -v sudo && command -v pkill && command -v nft && command -v iptables
# Debian's pending fixes for what stays (glibc, expat, zlib, util-linux, PAM and others), taken
# from Debian's dated archive snapshot and not from the archive of the day, so every build gets
# the same packages. To pick up later fixes, move the date and run the credential tests.
ARG DEBIAN_SNAPSHOT=20261221T000000Z
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
 && printf '%s\n' \
      "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} bookworm main" \
      "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} bookworm-updates main" \
      "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT} bookworm-security main" \
      > /etc/apt/sources.list \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
 && apt-get clean \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -c "import mitmproxy, brotli, h11; assert (brotli.__version__, h11.__version__) == ('1.2.1', '0.16.0')" \
 && mitmdump --version && nft --version && command -v pkill && command -v iptables
# The ldd check shows that no program or library left behind asks for a deleted one; that the
# sidecar still does its work is shown by the integration tests.
RUN dpkg --purge --force-remove-essential --force-depends \
      perl-base libsqlite3-0 libtirpc3 libtirpc-common libnsl2 \
      libgssapi-krb5-2 libkrb5-3 libk5crypto3 libkrb5support0 \
 && rm -f /usr/lib/python3.11/lib-dynload/_sqlite3.*.so /usr/lib/python3.11/lib-dynload/nis.*.so /usr/bin/ss \
 && ! command -v perl \
 && ! find /usr/bin /usr/sbin /usr/lib /opt -xdev -type f \( -perm -u+x -o -name '*.so*' \) -exec ldd {} + 2>/dev/null \
      | grep -E '(sqlite3|tirpc|nsl|gssapi|krb5|k5crypto).* not found' \
 && mitmdump --version && nft --version && iptables --version && update-ca-certificates
# Read by mitmdump, which runs as its own unprivileged user.
COPY --chmod=0444 incorta_guard.py /opt/incorta_guard.py
RUN python3 -c "import ast; ast.parse(open('/opt/incorta_guard.py').read())"
# The guard in front of the preview port. Its self-test checks, with the cryptography library
# installed above, that a right answer is accepted and a wrong one is not.
COPY --chmod=0444 incorta_preview.py /opt/incorta_preview.py
RUN python3 -I /opt/incorta_preview.py --self-test
# Installs its packet filter, starts the guard and then runs upstream's entry point, unchanged,
# as its arguments.
COPY --chmod=0555 incorta_ports.py /opt/incorta_ports.py
RUN python3 -c "import ast; ast.parse(open('/opt/incorta_ports.py').read())" && test -x /opt/opensandbox-egress/supervisor
ENTRYPOINT ["python3", "/opt/incorta_ports.py", "/opt/opensandbox-egress/supervisor", "--pre-start=/opt/opensandbox-egress/cleanup.sh", "--name=egress", "--grace-period=20s", "--", "/opt/opensandbox-egress/egress"]
# The server passes the sidecar only variables on its own list, which does not include this
# one, so the image is where it is set.
ENV OPENSANDBOX_EGRESS_MITMPROXY_SCRIPT=/opt/incorta_guard.py \
    INCORTA_MAX_INJECTED_REQUESTS_PER_MINUTE=60
