FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 python3-pip python3-openpyxl python3-xlrd ripgrep && rm -rf /var/lib/apt/lists/*
RUN python3 -c 'import openpyxl, xlrd; print("spreadsheet readers ready")' && bash -lc 'python3 -c "import openpyxl, xlrd; print(\"login-shell spreadsheet readers ready\")"'
RUN npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.251 @openai/codex@0.154.0 && npm cache clean --force && claude --version && codex --version
RUN mkdir /work && chown node:node /work
WORKDIR /work
USER node
ENV PATH="/home/node/.local/bin:${PATH}" PYTHONUSERBASE=/home/node/.local PIP_BREAK_SYSTEM_PACKAGES=1 PIP_USER=1
ENTRYPOINT ["node","/tmp/lile.cjs"]
