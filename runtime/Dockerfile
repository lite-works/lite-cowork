FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 python3-pip python3-venv ripgrep && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/lile-python && /opt/lile-python/bin/pip install --no-cache-dir openpyxl==3.1.5 xlrd==2.0.2
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.251 @openai/codex@0.154.0 && npm cache clean --force && claude --version && codex --version
RUN mkdir /work && chown node:node /work
WORKDIR /work
USER node
ENV PATH="/opt/lile-python/bin:/home/node/.local/bin:${PATH}" PYTHONUSERBASE=/home/node/.local PIP_BREAK_SYSTEM_PACKAGES=1 PIP_USER=1
ENTRYPOINT ["node","/tmp/lile.cjs"]
