FROM debian:13-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    xvfb \
    openbox \
    x11vnc \
    novnc \
    websockify \
    socat \
    dumb-init \
    ca-certificates \
    curl \
    fonts-wqy-zenhei \
    fonts-dejavu-core \
    fontconfig \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*

# Match default macOS user UID (501) so bind-mounted profile dirs stay writable under OrbStack.
RUN groupadd -g 501 kith 2>/dev/null || groupadd kith \
    && useradd -m -u 501 -g kith -s /bin/sh kith \
    && mkdir -p /data/browser-profile \
    && chown -R kith:kith /data

COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod 755 /usr/local/bin/entrypoint.sh

EXPOSE 9222 6080

USER kith

ENTRYPOINT ["/usr/bin/dumb-init", "--", "/usr/local/bin/entrypoint.sh"]
