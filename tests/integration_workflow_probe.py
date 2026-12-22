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
import http.server,threading
seen=[]
class Provider(http.server.BaseHTTPRequestHandler):
 def do_POST(self):
  data=self.rfile.read(int(self.headers['Content-Length']))
  seen.append(data)
  output='answer' if b'liteCoworkWrites' not in data else json.dumps(dict(liteCoworkWrites=[dict(path='quote.txt',content='approved')],answer='draft'))
  result=json.dumps({'choices':[{'message':{'role':'assistant','content':output},'finish_reason':'stop'}]}).encode()
  self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(result)));self.end_headers();self.wfile.write(result)
model=http.server.ThreadingHTTPServer(('127.0.0.1',0),Provider)
threading.Thread(target=model.serve_forever,daemon=True).start()
env['LILE_TASK_RUNTIME']='builtin'
post=lambda route,**kw:api('POST',route,json=kw)
file=root/'quote.txt';file.write_text('original-quote-marker')
def submit(intent):
 task=post('tasks',intent=intent,workspace=w,prompt='/edit quote.txt\nreview quote',engine='codex')
 for i in range(70):
  time.sleep(.15)
  task=next(t for t in api('GET','state')['tasks'] if t['id']==task['id'])
  if task['status'] not in ('queued','running'):break
 print(intent,task['status'],task.get('error'),task.get('changes'))
 assert task['status']=='done'
 return task['id']
try:
 start()
 w=post('workspaces',path=str(root))['id']
 post('settings',provider='openai',baseUrl='http://127.0.0.1:%s/v1'%model.server_port,model='local-model',noAuth=True,auth='bearer',protocol='chat')
 submit('ask')
 assert seen and b'original-quote-marker' not in seen[-1] and file.read_text()=='original-quote-marker'
 task=submit('work')
 assert b'original-quote-marker' in seen[-1] and file.read_text()=='original-quote-marker'
 post('tasks/'+task+'/apply')
 assert file.read_text()=='approved'
 print('APPLIED')
 for i in range(2):
  recipe=post('recipes',taskId=task,name='Quote',prompt='/edit quote.txt\nreview {{month}} '+str(i))
  assert recipe['version']==i+1
 print('VERSIONS',len(api('GET','recipes/'+recipe['id']+'/versions')['recipes']))
 sc=post('schedules',name='test',kind='prompt',workspace=w,recipeId=recipe['id'],recipeVersion=1,params={'month':'May'},prompt='/edit quote.txt\nreview May 0',cadence='daily',time='23:59',enabled=True)
 sid=api('GET','schedules')['schedules'][0]['id']
 post('schedules/'+sid+'/run')
 for i in range(40):
  time.sleep(.2)
  runs=api('GET','schedules/'+sid+'/runs')['runs']
  if runs and runs[0]['status']!='running':break
 print(runs[0].get('taskId'),runs[0]['status'],runs[0].get('error'))
 assert runs[0]['status']=='done' and runs[0]['taskId']!=task and b'May 0' in seen[-1]
 print('PASS')
finally:stop();model.shutdown()
