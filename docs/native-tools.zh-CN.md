# 机器自检与按需安装

机器自检只读取本机组件信息。打开依赖安装包后，缺失或需要更新的组件会默认勾选，已满足要求的组件会跳过。核对清单，点击「安装所选」。也可以按清单中的官方链接自行安装。完成后回到小一，点击「检查连接」。如果刚修改了系统路径，请先重启小一。

## 操作网页

1. 安装 [Chrome](https://www.google.com/chrome/) 144 或更新版本、[Node.js LTS](https://nodejs.org/en/download/) 和 [Chrome DevTools MCP](https://www.npmjs.com/package/chrome-devtools-mcp)。已有兼容版本可直接复用。
2. 在 Chrome 地址栏打开 `chrome://inspect/#remote-debugging`，开启远程调试。建议使用独立的工作资料，关闭不相关的标签页。
3. 打开要处理的网站，自己登录并完成验证。不要向小一发送密码、验证码或 Cookie。
4. 回到小一检查连接，核对 Chrome 的授权提示，再选择目标标签页。任务中需要登录时，先在原标签页完成验证，再点「已登录，重新检查」。如果页面无法确认，请重新选择标签页。用完后可以关闭远程调试。

## 操作桌面和隔离执行

桌面操作需要 [Windows MCP](https://pypi.org/project/windows-mcp/)。需要隔离执行的任务还要按提示安装并启动 [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/)。已安装只说明找到了组件，能否操作还取决于运行状态、目标和授权。

如果本机尚未安装 Chrome，展开「复制网址」，用现有浏览器打开官方下载页。
