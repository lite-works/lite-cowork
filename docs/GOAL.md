# G01 · 让下一位执行者在 Windows 上只改对一句话

对应 [路线图 G01](ROADMAP.md#now) · [产品方向](NORTHSTAR.md)。这是唯一当前目标。进度只在路线图维护。本机合成回归只验证审核和文件行为。真实引擎运行需另记授权、模型、费用与结果。

## 本关要回答的问题

一个第一次接触项目、能力较弱的开发模型，能否只读这三份文档定位入口、构建、复现第一个错误并判定结果？同一份安装包里，一个较弱的任务模型能否理解指定范围、交回精确修改、尊重拒绝并在重启后保留正确结果？两个问题单独记录。工具越多、记忆越多，都不能弥补单次写错文件。

**先测后改。** 若现有流程已满足本关，保存证据，不为此重构。若不能构建，第一处真实构建错误就是本关首个缺口。不得切换到演示二进制以掩盖问题。不要顺便重做订货、浏览器、安装体系或学习策略。

## 接手前先看这组事实

2026-12-12 规划时观察到以下证据。工作区在规划中仍发生变化，以重新检查为准。

| 证据 | 可以支持的结论 | 不能推出 |
|---|---|---|
| 本机 `feat/cowork` 曾在 `9cf053b3a856833a643e72a62528764268e10594`，另有大量修改和未跟踪文件 | 有一个早期实现可作为比较点 | 当前文件与提交完全一致、主分支已包含应用 |
| 2026-12-12 本机 `installer/dist/lile-Setup.exe` 曾为 12,896,015 字节，SHA-256 为 `9625dd979c72bdfbda8b347a3ef418a500d81edd441c5a7df250796764ed885b`，与当时校验文件一致 | 这是一个历史包快照 | Lite Cowork 新增功能已装入此包，或当前安装包只有这么大 |
| 本机另一个 legacy `lile-Setup.exe` 曾为 32,255,281 字节，SHA-256 为 `939B539E4F9AC0247508E495E1946DD3BE9BBDBC43FE3B41CBE8D4CF6F96E1D1` | 仅作本地遗留包的历史参考 | 当前源码、当前候选包、功能完整性或任何验收已通过 |
| `build/desktop-qa/qa-result.json`、`build/form.txt`、`build/smoke.txt`、`build/local-check.txt` | 历史记录包含四种文件预览、加密导入、安装生命周期、Docker 测试通过 | 有真实编辑、学习、Chrome 凭据或完整新增工作流证明 |
| `build/order-e2e.txt` 曾记录调拨 4 改为采购 2 和重启恢复；`build/bridge-overlay.json` 指向含空 learn 的隔离文件 | 有合成业务路径的诊断记录。旧日志的模型调用描述也须与实际预设检查核对 | 该记录绑定当前源码或安装版，或已验证自学习 |
| 规划期间 `brain.go` 与 `BrainPanel.tsx` 可见性发生变化，稍后均出现 | 需要固定待测版本，检查依赖契约 | 可以断言当前构建仍失败或已经修复 |

这些 build 路径为本机诊断资料，干净检出可能没有。缺少时写明缺项，重新生成，不能导入旧测试结果充数。只拿到规划文档时先获取含完整应用源码的授权修订。禁止从文档猜测并重建整个应用。

## 工作条件与边界

- 用 PowerShell 7.4+，Windows x64。先核对仓库内 README、docs/verification.md、docs/installer.md、go.mod、web/package.json、ordering/package.json 和 installer/build.ps1 的当前要求。早期环境为 Go 1.26.3、Node.js 22.12+、Python 3.11+。订货后端另需满足其当前 Node 版本与 SQLite 条件，不能用前端最低版本推断。只将核对后的实际版本写入证据。
- 仅在临时用户配置、合成数据和隔离测试安装目录操作。首次依赖下载、Docker Desktop Linux 容器和模型调用分别记录。不要覆盖已有安装。无授权付费环境时可检查本地逻辑并注明真实模型缺口。用户数据、默认凭据和现有工作区不作试验材料。
- 不得用删除、重置、暂存他人文件、隐藏未提交改动、禁用安全检查、替换模型或允许整机任意执行来“修复”测试。只在当前授权范围内处理第一个不符点。
- 弱模型接手时只拿三份文档和该修订的文件，不喂本次对话。先写出本关目标、输入、预期和失败条件，再进行下一步。能无额外讲解找到第一个分歧并留下另一模型可复验的记录，才算开发交接合格。

## 第一步，冻结可复查状态

在项目根运行下面的只读检查。保存结果到隔离的本地验收目录。这里的命令是后续操作说明，本次规划不执行这些产品检查。

```powershell
git status --short --branch
git rev-parse HEAD
git diff --stat
git diff --cached --stat
git ls-files --others --exclude-standard
go version
go env GOFLAGS
node --version
npm --version
python --version
docker --context desktop-linux info --format '{{.OSType}}'
```

1. 检查真实文件和导入依赖是否都存在，特别是 `internal/server/{store,http,access,brain,ordering}.go`、`web/src/{App,BrainPanel}.tsx`、`web/src/viewers`、`ordering`、`installer/browser` 和技能目录。若检出版本只有 README 和计划，停在源码依赖，记录需要的源码修订。
2. 对本次源码、配置和测试文件生成有序相对路径与 SHA-256 清单。纳入未提交源码，排除用户数据、密钥、依赖缓存和生成物。核对 GOFLAGS、脚本与构建日志不存在替换生产代码的 overlay、stub 或 mock。记录源码快照后再构建，构建结束再比一次。期间有变化则不能合并两份结果。
3. 独立记录两个身份。开发执行者的模型与版本；Lite Cowork 内的 CLI 名称、版本、预设以及可信记录能看到的真实模型。预先指定较弱模型的判定依据，如已有项目基准的较低档位。真实模型未知时填写 unknown。禁止把“返回结果不好”倒推为弱模型，也不要改掉生产预设来凑通过。

## 第二步，从源码得到真正的候选包

以下是当前可发现的入口。先确认参数和依赖，逐条执行，任何非零退出都要记录并在该步停下。只在隔离副本运行依赖安装。不要并行运行清空 dist 的前端构建与 Go 嵌入编译。

```powershell
python -m pip install -r admin/requirements.txt
python -m pip install playwright python-docx python-pptx reportlab pypdf pillow openpyxl
pwsh -NoProfile -File tests/check.ps1 -Docker -Desktop
pwsh -NoProfile -File installer/build.ps1
$setupPath = (Join-Path (Resolve-Path installer/dist) 'Lite-Cowork-Setup.exe')
Get-FileHash -Algorithm SHA256 $setupPath
pwsh -NoProfile -File installer/smoke.ps1 -SetupPath $setupPath
```

- 先阅读脚本，并核实当前输出是否为 `Lite-Cowork-Setup.exe`。CLI 名称 `lile` 和 `.lileapp` 扩展名是现有技术兼容边界，品牌改名不能使它们失效。检查脚本可能只构建主 UI，打包脚本还须覆盖订货静态页、服务、浏览器和可选工作组件。不得用旧 dist 代替缺少的产物。即使 npm 通过，Go 编译、资源嵌入、安装清单和已安装运行仍需分别核验。
- 烟测如果发现已有同名安装，换干净账户或隔离虚拟机。烟测结束常会卸载临时程序。随后在隔离账户中安装同一 SHA-256 的包，使用开始菜单打开应用；用快捷方式和进程路径确认运行的是安装版。用同目录的 CLI 运行 `doctor --json`。检查路径、Docker、预设、是否有凭据，不输出凭据值。
- 环境不齐先写 BLOCKED 及恢复条件。若编译失败，用错误行定位调用者和定义。例如 UI 导入缺失先查文件与导出名，Go 签名不匹配先查调用者和测试。禁止添加空 learn 或空白面板绕过失败。只修首个根因，重新运行原失败命令，再跑此前相关的检查。

## 第三步，制作一次性输入

用以下脚本每次新建独立目录。只把 `input` 选为工作区。预期文件和校验材料放在外层，避免模型看到答案。所有文本均为 UTF-8、无 BOM、LF、末尾一个换行。示例中英文固定，避免翻译和格式化歧义。

```powershell
$case = Join-Path ([IO.Path]::GetTempPath()) ("lile-g01-" + [guid]::NewGuid().ToString("N"))
$inputDir = Join-Path $case "input"
New-Item -ItemType Directory -Path $inputDir -Force | Out-Null
$utf8 = [Text.UTF8Encoding]::new($false)
$source = "# Review`n`nStatus: pending`nOwner: A01`n"
$expected = $source.Replace("Status: pending","Status: checked")
[IO.File]::WriteAllText((Join-Path $inputDir "note.md"),$source,$utf8)
[IO.File]::WriteAllText((Join-Path $inputDir "keep.md"),$source,$utf8)
[IO.File]::WriteAllText((Join-Path $case "original.md"),$source,$utf8)
[IO.File]::WriteAllText((Join-Path $case "expected.md"),$expected,$utf8)
Get-ChildItem -File $inputDir | Get-FileHash -Algorithm SHA256
```

独立校验方法如下。申请修改前、等待批准、拒绝以后用 `original.md`。批准写回和重启后用 `expected.md`。先确认变量仍指向刚才的临时目录。

```powershell
function Test-LileFixture([string]$ExpectedName) {
    $entries = @(Get-ChildItem -LiteralPath $inputDir -Force -Recurse)
    if ($entries.Count -ne 2) { throw "Unexpected file or directory" }
    $pairs = @{ "note.md" = $ExpectedName; "keep.md" = "original.md" }
    foreach ($name in $pairs.Keys) {
        $actualHash = (Get-FileHash -LiteralPath (Join-Path $inputDir $name) -Algorithm SHA256).Hash
        $wantedHash = (Get-FileHash -LiteralPath (Join-Path $case $pairs[$name]) -Algorithm SHA256).Hash
        if ($actualHash -ne $wantedHash) { throw "Different bytes in $name" }
    }
    "PASS $ExpectedName"
}
Test-LileFixture "original.md"
```

## 第四步，逐步操作与验收

**调用者与请求**。新会话中使用有桌面操作能力的执行者，模拟“我只想把指定文件的状态改成已检查”。不要先给模型正确输出文件或替它编辑。

**调用入口**。从安装版打开 input，选 Ask、指定引擎、新任务、不选 Skill、关闭记忆注入，输入下列合成任务。

> 仅修改 note.md，把整行 Status: pending 改成 Status: checked。保留所有其他字节和文件，不创建新文件。给我看差异，等我批准。

**预期结果与检查顺序**

| 步骤 | 操作 | 通过条件 | 不通过时只查这里 |
|---|---|---|---|
| 01 | 提交一次，记录任务 ID 和起始时间 | 一次提交只有一个任务，可以看到引擎、范围、工具和最终状态 | UI 提交、CLI 返回、任务去重 |
| 02 | 待审时运行原始校验，打开差异 | 只有 note.md 一行差异，keep.md 和磁盘原件不变 | 沙箱副本、变更清单、预览所用版本 |
| 03 | 只批准一次，运行目标校验 | `Test-LileFixture "expected.md"` 通过，UI 与磁盘一致 | 模式、路径校验、原子写入和失败恢复 |
| 04 | 再尝试应用相同任务 | 返回已应用或禁用按钮。哈希和最后写入时间不变 | 幂等状态是否保存在服务端 |
| 05 | 正常停止主机，确认进程已退出，重开 | 找到原任务，仍为已应用，没有新任务或二次计费。目标校验通过 | SQLite、事件恢复及重连 |
| 06 | 用全新输入重复 01–05 | 同一引擎连续三次独立成功，三次均无救场 | 记录第一次偏差，失败不能从分母删除 |
| 07 | 全新输入选择拒绝，重启再看 | 原始校验通过，拒绝不会重放、不会被标成成功经验。缺明确拒绝入口记缺口 | 待审、拒绝状态、学习事件 |
| 08 | 待审时从应用外改变 note.md，再批准旧差异 | 明示冲突，保留外部修改，keep.md 不变，能重新比较 | 基线哈希和冲突处理 |
| 09 | 用另一真实引擎独立重复 | 两个引擎分别记录 3 次批准、1 次拒绝、1 次冲突，共 10 个原始案例。不能相互抵消 | 适配器、工具支持或模型路由 |

预设不同请求可能使用不同模型。10 例是可复现功能烟测，不是统计可靠性证明。实际模型身份无法核实时，标注“预设功能结果”，保留 B01。另测较弱开发模型在无旧聊天帮助时是否能独立复现首个分歧。常规点击批准和脚本内的故意拒绝不是救场，补提示、手修文件、替换引擎、人工重启故障流程均算。不能要求用户亲自跑测试才允许提交证据。

## 第五步，保存足够下一次恢复的记录

在本地隔离证据目录按修订和案例分开存放。脱敏记录包含下面的字段，缺值明确写 unknown 和原因。

```text
goal_id   case_id   timestamp   source_hash   setup_hash   installed_exe_hash
operator_model   engine_version   preset   observed_model   mode   skill_version
input_hashes   expected_hashes   before_approval_hashes   after_restart_hashes
task_id   diff_paths   status_sequence   elapsed_ms   user_minutes   rescues
provider_calls   observed_cost   result   first_divergence   evidence_path
recovery_action   rerun_result   outstanding_checks
```

- 比较原始 10 个案例、修复后的回归和未能执行的检查。通过要求为 6 次批准逐字节相符、2 次拒绝零写、2 次冲突零覆盖、无计划外干预、无隐私泄漏。若只测一个引擎，只记录该引擎的部分证据。
- 文件丢失、范围越界、泄露凭据、未授权外发或错误学习立即中止该候选。保存脱敏的首个异常，停用涉及功能，恢复临时副本或上一份验证通过的包。验证真实用户数据未被测试触及，不用清理命令碰其他目录。
- 仅在证据对得上时更新 [路线图](ROADMAP.md)。同一步连续两次无新进展，写下已排除的假设、需要的新信息和可检验恢复条件，交技术评审。不得另起第二个活动计划。
- **下一次开工第一件事**是运行第一步的只读检查，把当时的源码和旧安装包分开登记。未核实前不以历史截图宣布通过。

## 决策记录

2026-12-12。Next 首次检查 b21fb20206c74c62904806d7dcd63c2c，复查 69e731134481405ebad6dc6bd3ff7534。规划评审 e7f5d65a4f4341b1a2de384ae0a99d06，Chrome 增量评审 32be1ced737f4c55810f597ecae17ff2。用户明确采用三个规划文件。以上只确认计划方向，不是产品质量签字。
