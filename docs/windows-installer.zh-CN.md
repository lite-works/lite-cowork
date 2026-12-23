# Lite Cowork 普通 Windows 安装包制作与验收

Lite Cowork 主程序和自动化依赖分开安装、独立更新。日常升级只需下载主程序安装包。首次使用桌面或浏览器自动化时，可运行依赖安装包。

## 先看清楚哪些东西需要随包走

| 环节 | 需要什么 |
| --- | --- |
| 构建电脑 | Windows 10/11 x64、PowerShell 7.4+、Go 1.26.3 或更高的 1.26 系列、Node.js 22.12+、npm、Git、已登录的 GitHub CLI（查询 PR 和发布记录）、可联网下载依赖。浏览器宿主编译还要有 Windows .NET Framework 的 C# 编译器。 |
| 安装包 | 内嵌前端的 Go 主程序、启动器、浏览器宿主及 DLL、微软 WebView2 在线安装引导程序、中英文快速入门和示例。WebView2 用于显示应用界面。网页任务由 Chrome 执行。 |
| 用户电脑 | Windows x64，系统具备 .NET Framework 4.6.2 或更高版本。安装器检查此组件，缺失时需先补齐。WebView2 缺失时会先询问，联网后由包内的微软引导程序安装。 |
| 本地编辑和基础 AI | 本地编辑可断网。普通文字对话和报告问答无需用户安装 Docker、Go、Python、Node.js 或开发工具。云端 AI 仍要配置可达的服务、模型和自己的密钥。 |
| 其他功能 | 执行隔离脚本仍需 Docker。0.4.5 候选版已支持无 Docker 发送多附件和通过 /read、/edit 指定文本文件。普通包不包含私有业务应用。只有明确制作私有版时才传 `-LiteAppsDir` 并校验签名包。 |

主程序只附带微软的 WebView2 在线安装引导程序。若本机缺少 WebView2，安装前会询问是否联网下载。离线时请先用依赖安装包安装 WebView2。

## 1. 锁定版本，保留上一版

在仓库根目录运行。先核对上次交付的 EXE、发布标签、各工作树未提交改动和开放 PR。确认需要保留的功能已进入主线。遇到只存在于本地的已交付功能，先在独立分支提取、验证并合并，再从新主线构建。

```powershell
git fetch origin main
git status --short --branch
git rev-parse HEAD origin/main
git worktree list
gh pr list
gh release view --json tagName,assets
```

干净且与主线一致的 main 可执行 `git pull --ff-only origin main`。有改动、落后或分叉时保留原目录。下面的示例从最新主线创建独立工作树，目录名不能与已有工作树重复。后续命令都在新工作树根目录运行。

```powershell
$releaseDir = "../lite-cowork-build-$(Get-Date -Format yyyyMMdd-HHmmss)"
git worktree add --detach $releaseDir origin/main
if ($LASTEXITCODE -ne 0) { throw '无法创建构建工作树' }
Set-Location -LiteralPath $releaseDir
git rev-parse HEAD
git status --porcelain
```

构建前对照上一版检查首页、会话侧栏、浏览文件返回、输入框与附件。记录提交号和差异。不要把其他工作树里的旧前端或主程序复制过来。

## 2. 一条命令构建普通版

```powershell
$releaseVersion = Read-Host '输入本次版本号，例如 0.4.3，不带 v'
pwsh -NoProfile -File .\installer\build.ps1 -Version $releaseVersion
if ($LASTEXITCODE -ne 0) { throw '构建失败，不得使用目录中遗留的 EXE' }
```

版本号以发布计划为准。不要依赖脚本的旧默认版本。普通发布不传 `-UseExistingWebDist`，这样脚本会执行 `npm ci` 和 `npm run build`。只有已在同一份最终源码上刚完成前端构建并核对成功，才能跳过这一步。

[构建脚本](../installer/build.ps1) 会准备 Inno Setup 7.1.1、编译 WebView2 宿主、准备 WebView2 在线安装引导程序、生成图标、构建主程序与启动器，最后调用 [Inno Setup 配方](../installer/lile.iss)。本机已有对应版本的编译器时可传 `-CompilerRoot` 指向包含 `ISCC.exe` 的目录。WebView2 用于显示应用界面。网页任务由 Chrome 执行。

**最容易踩的坑是 WebView2。** SDK、加载器 DLL 和在线引导程序都不能代替完整运行时。主程序将在线引导程序放进安装包，只有本机缺少 WebView2 且用户同意联网安装时才运行。离线安装时先通过 Lite Cowork 依赖安装包安装 WebView2。构建脚本在 `build/browser-deps/` 缓存微软引导程序并验证 Microsoft Authenticode 签名；缓存校验失败时，只移走报错指明的缓存文件后重新构建。每次记录引导程序 SHA-256。

## 3. 验证交付文件

```powershell
$setup = Get-Item -LiteralPath .\installer\dist\Lite-Cowork-Setup.exe -ErrorAction Stop
$expected = ((Get-Content -LiteralPath "$($setup.FullName).sha256" -Raw -ErrorAction Stop).Trim() -split '\s+')[0]
$actual = (Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash
if ($actual -ne $expected) { throw '安装包校验失败' }
$setup | Select-Object FullName,Length
if ($setup.Length -ge 500000000) { Write-Warning '达到或超过 500 MB，检查新增内容并说明原因' }
Get-FileHash -Algorithm SHA256 -LiteralPath $setup.FullName,'.\build\Lite-Cowork.exe','.\build\Lite-Cowork-Launcher.exe','.\build\MicrosoftEdgeWebView2Setup.exe' | Format-List
pwsh -NoProfile -File .\tests\branding.ps1
if ($LASTEXITCODE -ne 0) { throw '产物名称或校验检查失败' }
```

`installer/dist/` 只应有安装包及同名 `.sha256` 文件。安装时 `build/Lite-Cowork.exe` 改名为 `lile.exe`，`build/Lite-Cowork-Launcher.exe` 改名为 `lile-launcher.exe`。按这组对应关系比较哈希。若另外进行了发布签名，以签名后的最终 EXE 重新生成校验文件并复验。复制到交付目录后再算一次哈希。

## 4. 用最终 EXE 验收

1. **首次安装。** 还原干净 Windows x64 虚拟机快照，确认未安装 Lite Cowork 和 WebView2，记录 Windows 版本、.NET 版本及 WebView2 安装前状态。用普通用户运行主程序安装包。选「否」时核实安装终止且应用文件未更改；还原快照并联网，选「是」时核实 WebView2 已注册且主程序能启动。另用依赖安装包完成 WebView2 安装后，再验证主程序安装会跳过提示。已有 WebView2 的电脑也应跳过提示。
2. **核实版本。** 新装默认目录为 `%LOCALAPPDATA%\Programs\Lite Cowork`，升级可能沿用旧路径。执行下面命令，比较实际运行路径和第 3 步的哈希，避免测到旧快捷方式或旧进程。
3. **离线编辑。** 打开本地文件，新建 Markdown，修改、撤销、另存为，关闭后重开核对内容和原件。检查首页与会话侧栏没有内置 Local weekly report 入口，浏览文件可以返回。
4. **对话。** 在隔离环境使用本地模拟服务，或联网后用获准的测试账户。依次验证保存配置、模型检查、发消息、收到回复、停止后重试。记录是否安装 Docker。检查首页、新任务、会话的居中圆形上箭头、运行中方形停止图标、Enter、Shift+Enter、真实中文输入法选词、语音、附件和小窗。模拟服务不能证明用户的真实 API 可用，模拟键盘事件也不能证明真实输入法可用。
5. **升级与卸载。** 在另一份快照先装上一版，准备样例文档和设置，再运行新版安装包。核对原目录、快捷方式、文件和设置。测试卸载与重装，确认用户数据未被误删。保留用户未保存工作，结束后关闭测试启动的应用。

```powershell
Get-Process -Name lile,lile-browser -ErrorAction SilentlyContinue |
    Select-Object Id,Path
Get-Process -Name lile -ErrorAction Stop |
    ForEach-Object { Get-FileHash -LiteralPath $_.Path -Algorithm SHA256 }
```

每项记录版本、步骤、预期、实测、截图和失败原因。保留安装日志、进程路径、哈希与关键画面。可在**无现有安装的专用测试账户**使用 [installed-beta.ps1](../tests/installed-beta.ps1) 对照同一工作树的构建文件。脚本会实际安装并写入当前用户注册表。不要在日用账户绕过已有安装保护。

```powershell
$sessionDir = Join-Path $env:TEMP ("lc-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $sessionDir -ErrorAction Stop | Out-Null
pwsh -NoProfile -File .\tests\installed-beta.ps1 -SetupPath $setup.FullName -SessionDir $sessionDir
if ($LASTEXITCODE -ne 0) { throw "保留现场排查 $sessionDir" }
# 核对并保存证据，关闭测试实例后再清理
pwsh -NoProfile -File .\tests\installed-beta.ps1 -SessionDir $sessionDir -Cleanup
```

## 5. 快速定位失败

| 现象 | 先查什么 |
| --- | --- |
| WebView2 在线安装失败 | 核对 Microsoft 签名、网络连接和安装日志；也可先用依赖安装包安装 WebView2 后重试主程序安装。 |
| 安装后打不开 | 检查 .NET、WebView2 注册状态、快捷方式目标和本地回环端口。默认端口 17841，可用 `LILE_PORT` 调整。无需开放公网入站端口。 |
| 设置无法保存 | 先看服务、地址、协议、模型、密钥和本地写入错误。更换服务或地址后重新输入密钥。 |
| 保存成功，模型测试失败 | 检查代理、DNS、证书、服务商出站限制、鉴权、余额和模型支持。安装器提供的连接诊断只验证服务器是否响应，401 或 405 也可能表示网络可达。 |
| 检查通过，实际任务失败 | 分清文字对话、报告问答和沙箱任务。查看任务实际走的执行路径、Docker 可用性和镜像状态。 |

## 6. Lite Cowork、News、Cellar 三文件交付

用户需要这三项时，先构建普通版，不传 `-LiteAppsDir`。保持 `installer/dist/` 只含安装包与校验文件。另建交付目录，里面只放以下三个文件。

1. `Lite-Cowork-Setup.exe` 是唯一需要运行的安装程序。
2. `News.liteapp` 是 News 签名包。
3. `Cellar.liteapp` 是 Cellar 签名包。打包工具仍使用 `Ordering.liteapp` 和内部 ID `ordering`，复制到交付目录时只改外部文件名，保留签名内容。

先用相同发布公钥通过 `cmd/verify-bundle` 校验原始包目录，再逐个对照交付文件与原件的 SHA-256。用最终版本在隔离资料目录里导入两个交付文件，确认能分别打开 News、Cellar。不要把私有应用包提交到公开仓库。用户先安装 Lite Cowork，再通过管理应用导入两个文件。

## 7. 交付记录示例

2026-12-20 的候选包 0.4.3 来自 `5f25855`，基线 `347b0a7`，大小 303,537,589 字节。其中 WebView2 完整安装程序为 295,136,992 字节。候选包 SHA-256 为 `A89B79B2422B2430BBE4C26AFB50014E38A13DA8E05D5831578D77A52925C790`。

当时验证了 13 个解包文件、Windows 实际窗口、本地模拟服务对话与停止、附件和 Markdown 编辑。尚未验证无 WebView2 的干净系统断网安装、真实中文输入法和语音听写。此记录仅适用于该候选包。主线后来合并了另一套直连 AI 和安装逻辑，新版本必须重新构建并记录自己的证据。
