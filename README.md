# lile

在 Windows 上打开项目，选 Claude Code 或 Codex，交代任务。你可以实时看执行记录，预览结果，确认后再把修改写回原文件夹。

## 试做一份报告

完成[首次设置](#第一次使用)后，打开本仓库的 `demo` 文件夹，选择 `report`，输入“按编号列出销售额并计算总额”。预览 `report.md`，应包含 A01、B02 和合计 **30**。也可以在仓库根目录使用 PowerShell。

```powershell
$lile = "$env:LOCALAPPDATA\Programs\lile\lile.exe"
& $lile doctor --json
& $lile check
$task = & $lile run --workspace demo --skill report --engine claude --prompt total --json | ConvertFrom-Json
& $lile preview --id $task.id --path report.md
```

审核无误后执行 `& $lile apply --id $task.id`。用 `--engine codex` 可切换执行引擎。

## 第一次使用

1. 在 Windows 10 或 11 x64 上启动 Docker Desktop，切换到 Linux 容器模式。双击 `lile-Setup.exe`，从开始菜单打开 **lile**。安装到当前用户。主界面使用 Windows WebView2 Runtime，任务脚本在 Docker 中运行。
2. 在设置里导入管理员提供的 `sk-bar-v1-` 密文、恢复 JSON 和密码。两个引擎固定使用账户的 OpenRouter `@preset/auto`，请确保该预设可用且账户有余额。
3. 打开项目文件夹，选择引擎和可选的 Skill，输入任务。首次执行需要联网构建本地运行镜像，下载两个固定版本的 CLI。此后复用镜像。
4. 查看执行记录和变更，点开文件预览结果，确认后应用。若源文件已发生冲突，请重新运行。续问前先应用希望保留的文件。已应用的修改可通过自己的版本控制或备份撤销。

界面通过 WebView2 内嵌浏览器连接本机 Go 进程，仅监听回环地址。无需维护云后端。Android 和远程网页留待后续版本。模型请求会把任务所需内容发送到 OpenRouter 和对应模型提供商。请只打开适合共享的项目文件夹。

## 文件、权限与记忆

选择本机文件夹，打开文件面板。文本编辑器支持 Markdown 工具栏、撤销、重做和预览。Office 文件可修改 Word 或幻灯片里的文字片段、Excel 工作表单元格。PDF 支持在指定位置添加文字，保存时以图片方式写入页面。可另存副本。直接保存时会校验文件内容是否已经被其他应用改动。复杂排版、旧版二进制 Office 文件的编辑和公式重算不在首版范围内。

| 权限 | 手动保存原件 | Agent 改动 |
| --- | --- | --- |
| Ask（默认） | 确认后覆盖 | 审核后应用 |
| Auto | 直接保存 | 没有删除文件时自动应用 |
| Full | 直接保存 | 包括删除在内自动应用 |

权限保存在当前用户本机。Full 作用于你打开的工作区，权限上限由 Windows 账户决定。任务仍使用隔离副本，网页不继承项目读写权限。更换权限期间已经在跑的任务保留审核步骤。

**Second Brain** 可为同一工作区的 lile 和每个已安装 Skill 分别保存笔记，查找和维护经验。普通笔记默认仅本地可见，标记共享后才可能作为上下文发给模型。任务结果按引擎、技能、状态和改动类型汇总，可按反馈调整偏好。启用自动改进后会参考成功记录，不会自动改写技能的可执行脚本。需要随项目携带的知识，可以运行 `/second-brain` 把概念写入项目里的 `Second Brain/` Markdown 文件夹。与其他项目文件一样，这些文件可供任务读取。

## 门店订货

在侧栏打开「订货」，验证本机 OpenRouter 凭据，导入导出的门店报表并检查映射结果。基于[原订货应用](https://github.com/stancsz/liquor-ordering-poc/tree/7d666c0682c2b88f94319b540a636fe03e569152)复用本地计算、历史分析、回测、调拨和采购审核。只导出人工审核的 CSV 草稿，不会向供应商提交订单。重启后须重新验证，已保存的数据保留。发送标准化记录给模型需另行授权。

订货页首次启动时优先使用系统目录下兼容的 Node.js，否则下载并校验固定版本的运行文件。扫描件识别和实验性预测按需准备[本机计算环境](docs/ordering-workers.md)。首次下载、Docker 镜像和工作区副本会额外占用磁盘空间。

## 管理员凭据

```powershell
py -m pip install -r admin/requirements.txt
py admin/encrypt.py encrypt
py admin/encrypt.py decrypt
```

[管理员脚本](admin/README.md)只在仓库中提供，安装包不含该脚本。加密输出 64 位十六进制密文和单独的恢复文件。换电脑时需要密文、恢复文件和同一个密码。默认解密只验证能否恢复。

**空密码使用公开弱默认值 `qwer1234`，真实密钥请改用独立强密码。** 客户端拒绝原始密钥，编译进程序的导入功能负责解密，再通过当前 Windows 用户的 DPAPI 保护本地凭据。拥有同一 Windows 账户控制权的人仍可能恢复它。请分别保管密文、恢复文件和密码，不要提交到仓库。

## 文件与隔离

- 预览支持 CSV、DOCX、XLSX、PPTX、PDF、Markdown、文本和常见图片。Office 排版可能与原软件有差异。
- 内置 `second-brain`、`report`、`docs`、`ppt`、`research` 和 `data-analysis`，支持导入包含 `SKILL.md` 的受信任文件夹。
- 每个任务在单独的 Linux 容器副本内运行脚本和测试，可通过受限通道安装 npm 和 PyPI 依赖。任务无直接网络连接，不挂载原项目，模型凭据由 Windows 主机使用。
- 数据、任务副本和历史记录保存在 `%LOCALAPPDATA%\lile\data`。卸载时予以保留。详见[安装与升级](docs/installer.md)、[本机认证](docs/pairing.md)和[验证与限制](docs/verification.md)。

下一步可用一份含图表的 Word 报告检验文档生成。两种引擎都能生成可打开的文件、在预览中正确显示图表和总额，并在应用后保持文件内容一致，再扩展更多文档模板。

## 从源码构建

在仓库根目录使用 PowerShell 7.4+、Go 1.26.3+ 和 Node.js 22.12+ 构建。构建脚本先打包前端，再编译主机和启动器，最后生成 `installer\dist\lile-Setup.exe` 和 SHA-256 校验文件。

```powershell
pwsh -NoProfile -File .\installer\build.ps1 -Version 0.1.0
pwsh -NoProfile -File .\installer\smoke.ps1 -SetupPath .\installer\dist\lile-Setup.exe
```

完整本机检查所需的 Python 测试依赖及命令见[验证指南](docs/verification.md)。
