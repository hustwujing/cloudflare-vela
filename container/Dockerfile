FROM node:24.22.0-bookworm-slim AS base
RUN sed -i s/deb.debian.org/mirrors.aliyun.com/ /etc/apt/sources.list.d/debian.sources

FROM base AS build
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev
COPY launcher.c /
RUN gcc -Wall -Wextra -Werror -O2 -static -o /workbench /launcher.c -lseccomp

FROM base AS tools
RUN apt-get update && apt-get install -y --no-install-recommends python3 zip unzip make \
    && mkdir -p /jail/usr/lib /jail/usr/bin /jail/usr/local/lib/node_modules /jail/dev /jail/workspace /jail/tmp \
    && ln -s usr/bin /jail/bin && ln -s python3 /jail/usr/bin/python \
    && cp -a /usr/lib/python3.11 /jail/usr/lib/ \
    && cp -a /usr/local/lib/node_modules/npm /jail/usr/local/lib/node_modules/ \
    && ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /jail/bin/npm \
    && for tool in node python3 bash sh make tar zip unzip gzip gunzip env cat ls head tail cp mv rm mkdir rmdir pwd touch chmod ln cut tr wc sort uniq sed grep find xargs tee echo date basename dirname du df sleep yes true false uname id diff printf readlink realpath stat test sha256sum base64; do \
         cp -L "$(command -v "$tool" | grep ^/ || echo "/usr/bin/$tool")" /jail/usr/bin/$tool; done \
    && find /jail/usr/bin /jail/usr/lib/python3.11/lib-dynload -type f -exec ldd {} \; 2>/dev/null \
        | awk '{ for (i=1;i<=NF;i++) if ($i ~ /^\//) print $i }' | sort -u | xargs cp -L --parents -t /jail/ \
    && touch /jail/dev/null && chmod 666 /jail/dev/null \
    && chown root:node /jail/workspace && chmod 2770 /jail/workspace \
    && chown 1001:node /jail/tmp && chmod 700 /jail/tmp

FROM base
RUN apt-get update && apt-get install -y --no-install-recommends libcap2-bin && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/vela
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
    && ./node_modules/.bin/codex --version \
    && npm cache clean --force
COPY --from=tools /jail/ /opt/workbench/
COPY --from=build /workbench /usr/local/bin/vela-workbench
RUN chmod 755 /usr/local/bin/vela-workbench \
    && setcap cap_sys_chroot,cap_setuid,cap_setgid=ep /usr/local/bin/vela-workbench
COPY src/ ./src/
ENV PATH="/opt/vela/node_modules/.bin:${PATH}"
USER node
EXPOSE 8080
CMD ["node", "/opt/vela/src/server.ts"]
