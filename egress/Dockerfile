# The pinned OpenSandbox egress sidecar with two Python packages moved to fixed releases.
#
# The sidecar holds the provider credential, and upstream ships it with Brotli 1.1.0
# (GHSA-9v8h-qqgm-4m35, known to be exploited) and h11 0.14.0 (GHSA-vqfr-h8mv-ghfj), because
# mitmproxy 11.0.2 declares those as its upper bounds. No upstream release fixes this yet.
# Nothing else in the image is changed. Remove this file when an OpenSandbox release carries
# the fixes, and point docker-compose.yml back at the upstream image.
FROM opensandbox/egress:release-1.3.1@sha256:848590c0e39639f6054337834b200bbc610e3cb3a0769bad5faf978b2956c9dd
COPY requirements.txt /tmp/incorta-egress-requirements.txt
# --no-deps: mitmproxy's declared ranges exclude these versions; the import check below and the
# credential tests (pnpm test:integration, pnpm test:tls) are what show they work together.
RUN python3 -m pip install --no-deps --no-cache-dir --break-system-packages --require-hashes \
      --requirement /tmp/incorta-egress-requirements.txt \
 && rm /tmp/incorta-egress-requirements.txt \
 && python3 -c "import brotli, h11; from mitmproxy.net import encoding; assert encoding.decode(brotli.compress(b'ok'), 'br') == b'ok'; assert (brotli.__version__, h11.__version__) == ('1.2.1', '0.16.0')"
