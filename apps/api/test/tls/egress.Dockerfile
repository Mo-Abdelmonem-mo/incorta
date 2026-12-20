# Test only. The pinned egress image plus one throwaway certificate authority, so that the
# sidecar can verify the local HTTPS fixture. Certificate verification itself is left on.
ARG EGRESS_IMAGE
FROM ${EGRESS_IMAGE}
COPY trusted-ca.pem /usr/local/share/ca-certificates/incorta-test-authority.crt
RUN update-ca-certificates
