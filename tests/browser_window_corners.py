import ctypes, ctypes.wintypes, json, os, pathlib, subprocess, time
import win32gui, win32process, win32con
import pyautogui
import psutil

root = pathlib.Path(__file__).resolve().parents[2]
out = pathlib.Path(__file__).resolve().parent / 'evidence'
out.mkdir(parents=True, exist_ok=True)
user32 = ctypes.windll.user32
gdi32 = ctypes.windll.gdi32
def region(hwnd):
    r = ctypes.wintypes.RECT()
    handle=gdi32.CreateRectRgn(0,0,0,0)
    try:
        kind=int(user32.GetWindowRgn(hwnd,handle))
        if kind: gdi32.GetRgnBox(handle,ctypes.byref(r))
        return {'kind':kind,'rect':(r.left,r.top,r.right,r.bottom)}
    finally: gdi32.DeleteObject(handle)
def find_hwnd(exe):
    result=[]
    allowed={p.pid for p in psutil.process_iter(['exe']) if p.info['exe'] and pathlib.Path(p.info['exe']).resolve()==pathlib.Path(exe).resolve()}
    def cb(hwnd, _):
        if win32gui.IsWindowVisible(hwnd):
            _, p = win32process.GetWindowThreadProcessId(hwnd)
            if p in allowed and win32gui.GetWindowText(hwnd): result.append(hwnd)
    win32gui.EnumWindows(cb, None)
    return result[0] if result else None
def capture(hwnd, name):
    rect=win32gui.GetWindowRect(hwnd)
    pyautogui.screenshot(region=(rect[0],rect[1],rect[2]-rect[0],rect[3]-rect[1])).save(out/(name+'.png'))
    return rect
def run(label, exe, port):
    data=out/(label+'-data'); profile=out/(label+'-profile'); data.mkdir(exist_ok=True); profile.mkdir(exist_ok=True)
    env=os.environ.copy(); env.update(LILE_DATA_DIR=str(data),LILE_BROWSER_DATA_DIR=str(profile),LILE_PORT=str(port))
    p=subprocess.Popen([str(exe),'serve','--open','--port',str(port)],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    try:
        hwnd=None
        for _ in range(80):
            hwnd=find_hwnd(pathlib.Path(exe).parent/'browser'/'lile-browser.exe')
            if hwnd: break
            time.sleep(.25)
        if not hwnd: raise RuntimeError('no window for launched process')
        win32gui.SetForegroundWindow(hwnd); time.sleep(1)
        result={'label':label,'pid':p.pid,'hwnd':hwnd,'title':win32gui.GetWindowText(hwnd),'normal':capture(hwnd,label+'-normal'),'normalRegion':region(hwnd)}
        win32gui.PostMessage(hwnd,win32con.WM_SYSCOMMAND,win32con.SC_MAXIMIZE,0); time.sleep(1)
        result['maximized']=capture(hwnd,label+'-maximized'); result['maxRegion']=region(hwnd)
        win32gui.PostMessage(hwnd,win32con.WM_SYSCOMMAND,win32con.SC_RESTORE,0); time.sleep(1)
        result['restored']=capture(hwnd,label+'-restored'); result['restoreRegion']=region(hwnd)
        return result
    finally:
        subprocess.run([str(exe),'stop','--port',str(port)],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=8)
        time.sleep(.5)

base=run('baseline',root/'build/staging-token/LiteCowork.exe',18771)
cand=run('candidate',root/'build/staging-brand/LiteCowork.exe',18772)
(out/'window-report.json').write_text(json.dumps({'baseline':base,'candidate':cand},indent=2))
print(out/'window-report.json')
