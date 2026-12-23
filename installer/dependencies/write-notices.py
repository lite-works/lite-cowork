import importlib.metadata as md, os, pathlib
p=pathlib.Path(os.environ['LC_DEP_PAYLOAD']); v=pathlib.Path(os.environ['LC_DEP_VENV'])
lines=['Lite Cowork Dependencies 1.0.0 — third-party notices','']
for d in sorted(md.distributions(path=[str(v/'Lib'/'site-packages')]),key=lambda x:(x.metadata.get('Name') or '').lower()):
 name=d.metadata.get('Name') or 'unknown'; lic=d.metadata.get('License-Expression') or d.metadata.get('License') or 'See license files'
 lines += [f'{name} {d.version}',f'License: {lic}']
 fs=[f for f in (d.files or []) if pathlib.PurePosixPath(str(f)).name.lower().startswith(('license','copying','notice'))]
 if fs:
  for f in fs:
   try: lines += ['',d.locate_file(f).read_text(errors='replace')]
   except Exception: pass
 else: lines += ['License text not present in wheel metadata; consult package metadata and source distribution.']
 lines += ['', '-'*70, '']
for label, file in [
    ('Node.js v26.15.1', p/'NODE-LICENSE.txt'),
    ('Chrome DevTools MCP 1.17.0', p/'chrome-devtools'/'node_modules'/'chrome-devtools-mcp'/'LICENSE'),
]:
    if file.is_file():
        lines += [label, '', file.read_text(errors='replace'), '', '-'*70, '']
    else:
        raise SystemExit(f'Missing required license text: {file.name}')
(p/'THIRD_PARTY_NOTICES.txt').write_text('\n'.join(lines),encoding='utf-8')
