import os,sys,subprocess,tempfile,time,hashlib,json,requests,pathlib,docx,pptx,openpyxl,socket
from pathlib import Path
tmp=Path(tempfile.mkdtemp(prefix="lc-office-roundtrip-"))
root=tmp/'project'; root.mkdir()
exe=Path(sys.argv[1]).resolve()
env=dict(os.environ,LILE_DATA_DIR=str(tmp/'profile'))
s=socket.socket();s.bind(('127.0.0.1',0));port=s.getsockname()[1];s.close()
base=f'http://127.0.0.1:{port}'
session=requests.Session();session.trust_env=False;session.headers.update({'Origin':base})
def start():
 global proc
 proc=subprocess.Popen([str(exe),'serve','--port',str(port)],env=env,creationflags=subprocess.CREATE_NO_WINDOW,stdout=open(tmp/'out.log','ab'),stderr=subprocess.STDOUT)
 for i in range(50):
  try:
   if not (tmp/'profile/local.token').exists():time.sleep(.1);continue
   session.headers['Authorization']='Bearer '+(tmp/'profile/local.token').read_text().strip()
   if session.get(base+'/api/state',timeout=1).ok:return
  except requests.RequestException: pass
  time.sleep(.2)
 raise RuntimeError(str(tmp))
def api(method,path,**kw):
 r=session.request(method,base+'/api/'+path,timeout=10,**kw)
 if not r.ok: raise Exception((r.status_code,r.text[:160]))
 return r.json() if r.content else {}
def stop():
 if proc.poll() is None:proc.terminate();proc.wait(timeout=5)
def make(dst,i):
 f=dst/'demo.py';f.write_text('value = '+str(i))
 d=docx.Document();d.add_paragraph('note '+str(i));d.save(dst/'demo.docx')
 w=openpyxl.Workbook();a=w.active;a['A1']=i;a['B1']='=A1*2';a['B1'].font=openpyxl.styles.Font(bold=True);w.save(dst/'demo.xlsx')
 p=pptx.Presentation()
 for j in range(i):p.slides.add_slide(p.slide_layouts[6])
 p.save(dst/'demo.pptx')
def check(i):
 assert docx.Document(root/'demo.docx').paragraphs[0].text=='note '+str(i)
 assert len(pptx.Presentation(root/'demo.pptx').slides)==i
 a=openpyxl.load_workbook(root/'demo.xlsx').active
 assert a['A1'].value==i and a['B1'].value=='=A1*2' and a['B1'].font.bold
 assert (root/'demo.py').read_text()=='value = '+str(i)
make(root,1);make(tmp,2)
before={f.name:f.read_bytes() for f in root.iterdir()}
(root/'untouched.txt').write_text('keep')
print(exe,hashlib.sha256(exe.read_bytes()).hexdigest(),tmp)
try:
 start()
 w=api('POST','workspaces',json={'path':str(root)})['id']
 for f,b in before.items():
  api('PUT','file',params={'workspace':w,'path':f},headers={'X-Original-SHA256':hashlib.sha256(b).hexdigest(),'X-Confirm-Write':'yes','X-Instruction':'change '+f},data=(tmp/f).read_bytes())
  print('write',f)
 check(2);stop();start()
 items=api('GET','checkpoints',params={'workspace':w})
 for f,b in before.items():
  item=next(v for v in items if v['phase']=='before' and f in v['paths'])
  api('POST','checkpoints/'+item['id']+'/restore',params={'workspace':w},json={})
  assert (root/f).read_bytes()==b
  print('restored',f,item.get('prompt'))
 check(1);assert (root/'untouched.txt').read_text()=='keep'
 from collections import Counter
 phases=Counter(v["phase"] for v in api('GET','checkpoints',params={'workspace':w}))
 print(phases)
 assert phases=={'before':4,'after':8,'before_restore':4}
 print('PASS')
finally:stop()

