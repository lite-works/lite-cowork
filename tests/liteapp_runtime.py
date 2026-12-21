"""Windows integration harness for a temporary install tree with a signed Counter."""
import os, sys, subprocess, time, socket
from pathlib import Path
import requests
from playwright.sync_api import sync_playwright
root=Path(sys.argv[1]).resolve()
children=[]
ports={}
def start(name):
    exe=root/'Programs'/name/'lile.exe'
    with socket.socket() as sock:
        sock.bind(('127.0.0.1',0))
        port=ports.setdefault(name,sock.getsockname()[1])
    data=root/name/'data'
    p=subprocess.Popen([exe,'serve','--port',str(port)],cwd=exe.parent,env=dict(os.environ,LOCALAPPDATA=str(root),LILE_DATA_DIR=str(data)),creationflags=subprocess.CREATE_NO_WINDOW)
    children.append(p)
    url=f'http://127.0.0.1:{port}'
    for _ in range(150):
        if p.poll() is not None: raise RuntimeError(name+' exited')
        try:
            headers={'Authorization':'Bearer '+(data/'local.token').read_text().strip()}
            if requests.get(url+'/api/state',headers=headers,timeout=3).ok:return url,headers
        except (OSError,requests.RequestException):pass
        time.sleep(.2)
    raise RuntimeError(name+' startup timed out')
def post(pair,path,**kw):
    url,h=pair
    return requests.post(url+'/api/'+path,headers={**h,**kw.pop('headers',{})},timeout=15,**kw)
try:
    core=start('lile')
    apps=start('lite-cowork-apps')
    data=(root/'counter.liteapp').read_bytes()
    upload={'Content-Type':'application/octet-stream'}
    assert not post(apps,'miniapps/inspect',data=b'bad',headers=upload).ok
    assert post(apps,'miniapps/inspect',data=data,headers=upload).json()['id']=='counter'
    assert post(apps,'miniapps',data=data,headers=upload).ok
    assert not post(apps,'liteapp/open',json={'id':'counter'}).ok
    for route in ['/miniapps/counter/','/api/desktop/miniapps/counter/','/ordering/']:
        assert not requests.get(apps[0]+route).ok
    print('PASS signed inspection, install, standalone and alias denials',flush=True)
    r=post(core,'apps/open',json={'appId':'counter'})
    assert r.ok,r.text
    r=post(apps,'liteapp/claim')
    assert r.ok and r.json()['appId']=='counter',r.text
    window={'X-LiteApp-Window':r.json()['window']}
    assert not post(apps,'liteapp/claim').ok
    assert not post(apps,'liteapp/open',json={'id':'counter'}).ok
    r=post(apps,'liteapp/open',json={'id':'counter'},headers=window)
    assert r.ok,r.text
    url=r.json()['url']
    assert not requests.get(url).ok
    assert requests.get(url,cookies=r.cookies).ok
    assert not requests.get(url+'../other').ok
    assert not post(apps,'app-bridge/wrong-app',headers={'X-LiteApp-Session':r.json()['session']},json={'method':'storage.get','key':'a'}).ok
    print('PASS live pipe, claim replay, scoped assets',flush=True)
    if os.getenv("LITEAPP_STRESS")=="1":
        from concurrent.futures import ThreadPoolExecutor
        key={'X-LiteApp-Session':r.json()['session']}
        def check(index):
            if index%2:
                return requests.get(url,cookies=r.cookies,timeout=12).status_code
            return post(apps,'liteapp/check',headers=key).status_code
        with ThreadPoolExecutor(max_workers=6) as pool:
            codes=list(pool.map(check,range(120)))
        print('Concurrent checks', {code:codes.count(code) for code in set(codes)},flush=True)
        assert set(codes)=={200,204},codes
    post(apps,'liteapp/close',headers={'X-LiteApp-Session':r.json()['session']}).raise_for_status()
    installed=root/'lite-cowork-apps/data/miniapps/counter/package.liteapp'
    original=installed.read_bytes()
    try:
        installed.write_bytes(b'broken')
        assert not post(apps,'liteapp/open',json={'id':'counter'},headers=window).ok
    finally: installed.write_bytes(original)
    legacy=root/'counter.lileapp'
    legacy.write_bytes(data)
    post(core,'apps/package',json={'path':str(legacy)}).raise_for_status()
    preview=post(apps,'liteapp/claim').json()
    assert preview['preview']['id']=='counter'
    ticket={'X-LiteApp-Pending':preview['pending']}
    assert not post(apps,'liteapp/install',headers={**ticket,**window}).ok
    scoped={**ticket,'X-LiteApp-Window':preview['window']}
    post(apps,'liteapp/install',headers=scoped).raise_for_status()
    assert not post(apps,'liteapp/install',headers=scoped).ok
    print('PASS file handoff, wrong window and duplicate installation denied',flush=True)
    post(core,'apps/open',json={}).raise_for_status()
    with sync_playwright() as pw:
        browser=pw.chromium.launch_persistent_context(root/'edge-test',channel='msedge',headless=True)
        corepage=browser.new_page()
        token=post(core,'bootstrap',json={}).json()['token']
        corepage.goto(core[0]+'/api/desktop#local='+token,wait_until='domcontentloaded')
        corepage.get_by_test_id('open-native-file').wait_for(timeout=15000)
        corepage.screenshot(path=root/'core-home.png')
        installed = corepage.locator('.sidebar .installed-app').get_by_text("Counter",exact=True)
        installed.wait_for(timeout=6500)
        assert installed.count() == 1
        assert corepage.locator('main .installed-app').count() == 0
        corepage.screenshot(path=root/'core-catalog.png')
        corepage.set_viewport_size({"width":400,"height":780})
        corepage.get_by_test_id("menu").click()
        installed.wait_for()
        corepage.get_by_test_id('apps-action').wait_for()
        corepage.screenshot(path=root/'core-mobile.png')
        page=browser.new_page()
        page.on('response',lambda r: print('HTTP',r.status,r.url.split('#')[0].split('?')[0]) if r.status>=400 else None)
        page.on('pageerror',lambda e:print(str(e)[:140]))
        token=post(apps,'bootstrap',json={}).json()['token']
        page.goto(apps[0]+'/api/desktop#local='+token,wait_until='domcontentloaded')
        frame=page.frame_locator('iframe.internal-panel-frame')
        page.get_by_test_id('open-miniapp-counter').click(timeout=15000)
        frame.get_by_test_id('increment').wait_for(timeout=15000)
        frame.get_by_test_id('reset').click()
        page.screenshot(path=root/'counter-before.png')
        frame.get_by_test_id('increment').click()
        page.screenshot(path=root/'counter-after.png')
        assert frame.get_by_test_id('count').inner_text()=='1'
        page.get_by_test_id('back-to-miniapps').click()
        page.get_by_test_id('open-miniapp-counter').click()
        frame.get_by_test_id('increment').wait_for(timeout=15000)
        assert frame.get_by_test_id('count').inner_text()=='1'
        print('PASS restored counter across a new origin',flush=True)
        package=root/'XiaoE-Commerce.liteapp'
        if package.exists():
            page.get_by_test_id('back-to-miniapps').click()
            page.get_by_test_id('miniapp-file').set_input_files(package)
            page.get_by_test_id('install-miniapp').wait_for(timeout=10000)
            page.screenshot(path=root/'commerce-install.png')
            page.get_by_test_id('install-miniapp').click()
            launch=page.get_by_test_id('open-miniapp-xiaoe-commerce')
            launch.wait_for(timeout=15000)
            assert not post(apps,'liteapp/open',json={'id':'xiaoe-commerce'},headers=window).ok
            page.get_by_test_id('install-miniapp').wait_for(state='hidden')
            launch.scroll_into_view_if_needed()
            page.screenshot(path=root/'commerce-library.png')
            launch.click()
            shop=frame.get_by_text('我的店铺',exact=True)
            try: shop.wait_for(timeout=14000)
            finally: page.screenshot(path=root/'commerce-home.png')
            for width,height in [(1280,720),(390,844)]:
                page.set_viewport_size({"width":width,"height":height})
                for view in ["home","slow","ads","group","launch","review","edit","records"]:
                    frame.locator('body').evaluate("(el,key)=>el.ownerDocument.defaultView.location.hash=key",view)
                    page.wait_for_timeout(180)
                    frame.locator("main h1").first.wait_for(timeout=5000)
                    overflow=frame.locator("main").first.evaluate("el=>el.scrollWidth-el.clientWidth")
                    if overflow>2:print("OVERFLOW",width,view,overflow)
                    page.screenshot(path=root/f"commerce-{width}-{view}.png")
            page.set_viewport_size({"width":1280,"height":720})
            frame.locator('body').evaluate("(el)=>el.ownerDocument.defaultView.location.hash='home'")
            shop.click()
            page.on("dialog",lambda d:d.accept())
            confirm=frame.get_by_role("button",name="确认",exact=True)
            frame.get_by_label("导入经营数据").set_input_files({"name":"sample.csv","mimeType":"text/csv","buffer":b"sku,stock,sold,days,revenue,cost,ads\nSKU-01,120,10,30,1200,750,550"})
            try: confirm.click(timeout=1500)
            except Exception: pass
            frame.get_by_text("批准复核",exact=True).click(timeout=10000)
            confirm.click(timeout=3000)
            frame.get_by_text("撤销批准",exact=True).wait_for(timeout=8000)
            page.screenshot(path=root/'commerce-approval.png')
            frame.get_by_text('广告利润',exact=True).click()
            frame.get_by_text('广告后贡献 -100.00',exact=False).wait_for(timeout=5000)
            page.screenshot(path=root/'commerce-profit.png')
            frame.get_by_text('新品冷启动',exact=True).click()
            frame.get_by_label('商品描述').fill('收纳包'+str(time.time_ns()))
            frame.get_by_label('首月推广预算').fill('125')
            frame.get_by_text('批准上架文案',exact=True).click(timeout=5000)
            confirm.click(timeout=3000)
            frame.get_by_text('撤销批准',exact=True).wait_for(timeout=5000)
            assert frame.get_by_text('批准推广预算',exact=True).is_enabled()
            page.screenshot(path=root/'commerce-launch.png')
            page.get_by_test_id('back-to-miniapps').click()
            launch.click()
            shop.click(timeout=12000)
            frame.get_by_text("撤销批准",exact=True).wait_for(timeout=8000)
            frame.get_by_text('工作记录',exact=True).click()
            page.screenshot(path=root/'commerce-history.png')
            frame.get_by_text('滞销诊断',exact=True).click()
            frame.get_by_label("导入经营数据").set_input_files({"name":"bad.csv","mimeType":"text/csv","buffer":b"bad,row\n1,2"})
            frame.get_by_text('请按模板顺序填写七列',exact=True).wait_for(timeout=6000)
            assert frame.get_by_role('heading',name='SKU-01 · 复核滞销库存').is_visible()
            page.screenshot(path=root/'commerce-invalid.png')
            from openpyxl import Workbook
            workbook=Workbook()
            sheet=workbook.active
            sheet.append(['sku','stock','sold','days','revenue','cost','ads'])
            sheet.append(['SKU-02',320,20,60,1000,450,100])
            workbook.save(root/'merchant.xlsx')
            frame.get_by_label("导入经营数据").set_input_files(root/'merchant.xlsx')
            confirm.click(timeout=7000)
            frame.get_by_role('heading',name='SKU-02 · 复核滞销库存').wait_for(timeout=10000)
            page.screenshot(path=root/'commerce-excel.png')
            print('PASS malformed CSV kept prior record and XLSX import replaced it after approval',flush=True)
            print('PASS Xiao-e signed install, import, negative margin, separate approvals and persisted state',flush=True)
        children[0].terminate()
        page.get_by_role('alert').first.wait_for(timeout=12000)
        page.screenshot(path=root/'counter-revoked.png')
        print('PASS Counter click and live revocation',flush=True)
        browser.close()
        children[1].terminate()
        for child in children:child.wait(timeout=10)
        core=start('lile')
        apps=start('lite-cowork-apps')
        post(core,'apps/open',json={'appId':'counter'}).raise_for_status()
        browser=pw.chromium.launch_persistent_context(root/'edge-test',channel='msedge',headless=True)
        page=browser.new_page()
        token=post(apps,'bootstrap',json={}).json()['token']
        page.goto(apps[0]+'/api/desktop#local='+token,wait_until='domcontentloaded')
        count=page.frame_locator('iframe.internal-panel-frame').get_by_test_id('count')
        count.wait_for(timeout=10000)
        assert count.inner_text()=='1'
        print('PASS cold restart preserved Counter at same desktop origin',flush=True)
        browser.close()
finally:
    for child in children:
        if child.poll() is None:child.terminate()
        child.wait(timeout=10)
