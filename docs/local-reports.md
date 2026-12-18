# Archived local report workflow | 本地周报历史说明

> Lite Cowork has removed the built-in report panel from Home and the sidebar. The instructions below document earlier versions. The Weekly summary suggestion only prepares an AI draft.
> 当前版本的首页和侧栏已移除内置本地周报。以下仅记录旧版操作。“每周总结”快捷提示只会填写 AI 草稿。

This guide describes the local report flow in the Windows host. Source capability is not the same as acceptance: the supplied `tests/reports/README.md` snapshot at `d2edc8d` lists cross-file duplicate handling, unreadable-file isolation, adapter schema mapping, safe undo and formula-like inert text as pending expectations. Check the current report QA summary before relying on those cases. This guide does not claim a live UI walkthrough, Microsoft Office acceptance, or competitor runs.

## English

### Local report or AI task?

**Local weekly report** reads a registered workspace through the Windows host's authenticated local API. It does not call a cloud model, require an AI key, or alter source files. The selector sends a registered workspace/project ID; the host also accepts the registered absolute folder path. The UI does not expose a path on its workspace object, so use the ID.

The separate natural-language **Task Entry** and its chips route ordinary requests to the existing AI task flow. That path needs a configured provider, may send the prompt and chosen context to that provider, and may incur provider charges or use its data-retention terms. Do not confuse its “Weekly summary” chip with the deterministic local report action.

### Quickstart

1. In Lite Cowork, add or select a registered local folder. For a first trial, use a non-sensitive folder such as `C:\Users\you\Documents\Weekly-Ledger` and a CSV with `id,date,type,description,amount,currency` columns.
2. From the file-first home or a task view, choose **Local weekly report**. Choose the work folder and select **Scan folder**. The scanner reads the current folder; **Re-scan** always starts a fresh scan.
3. Review detected/read/cited/failed counts first, then issues, per-file coverage, source locations, conflicts and totals. Use **Inspect rows** to see a file's parsed rows. Narrow the file selection or edit the report title if needed, then apply the selection. To fix a source value, edit the original file outside the report and re-scan; the report editor does not modify transaction cells.
4. Choose **Save XLSX** or **Save Word brief**. Check the proposed name and verification summary, then explicitly select **Confirm save**. Nothing is written before confirmation. Files are saved under `Lite Reports` inside the selected workspace.
5. Open the workbook in a spreadsheet application and inspect Summary, Detail, Issues and Sources. Check amounts against the original files and follow source references back to rows, sheets or pages. The app's workbook checks are structural checks, not proof that Microsoft Excel rendered or recalculated the file. The brief is a companion summary, not a substitute for checking the workbook.
6. To withdraw a report saved by this app, use **Undo save**. The host checks that the output is still the same file it published. It will not delete a replaced or edited file, and undo never restores or edits inputs.

Example source folder:

```text
Weekly-Ledger/
└── 2026-12-07.csv
```

```csv
id,date,type,description,amount,currency
INV-1001,2026-12-07,charge,Workshop venue,240.00,USD
REF-1002,2026-12-07,refund,Cancelled booking,35.00,USD
INV-1003,2026-12-08,charge,Catering,92.50,USD
```

Expected review: three source rows, three cited records and one USD total of `297.50`, with the refund subtracted. The sample has no intentional duplicate or conflict. If row count, issues, currency or amount differs, do not save yet: inspect the original and parsed rows, correct the source, and re-scan.

Example prompt for the **separate AI Task Entry**, not the local report action:

> Compare the December exports in this folder. Keep currencies separate, treat refunds as outflows, explain any duplicate or conflicting IDs, and cite each finding by file and row. Do not edit or save source files.

### Supported inputs and transaction layouts

The host scanner's current extension allowlist is `.csv`, `.xlsx`, `.docx`, `.pdf`, `.txt` and `.md`. It does not scan `.xls`, `.xlsm`, `.docm` or `.tsv` as supported inputs. Although lower-level parsing code recognizes additional extensions, the integrated host scanner is the boundary for this workflow. Unsupported or unreadable files appear as issues rather than silently becoming figures.

The most predictable layout is a headered table. Every transaction needs an identifier and an amount. Common identifier headers include `id`, `identifier`, `invoice no`, `reference`, `code`, `编号`, `单号`, `发票号` and `订单号`; common amount headers include `amount`, `total`, `value`, `price`, `sum`, `金额` and `合计`. Optional fields include date, type/kind, currency and description, with English and Chinese aliases. An XLSX sheet or Word table should have one header row followed by one transaction per row. Empty separator rows can separate tables in text documents.

Plain text (`.txt`, `.md`) and text-layer PDF pages may also contain one transaction per line. The parser looks for fields separated by tabs, two or more spaces, `|`, semicolons, commas, or whitespace. It heuristically finds an ID and a money-shaped value; this is not a general-purpose language parser. A line with multiple plausible money amounts is treated as ambiguous rather than guessed. Image-only/scanned PDF pages produce a warning and are not OCRed.

Money is represented as integer cents. A row whose type is recognized as refund/credit/chargeback is subtracted once using its absolute value; negative source values do not turn a refund into an inflow. Unrecognized type values are warned about and treated as non-refund entries. Totals are grouped by currency; different currencies and unspecified currency are never combined. Rows without a usable ID or amount are excluded with an issue. The core model groups matching identifiers, counts identical figures once, and excludes conflicting versions. However, the referenced report QA README explicitly lists cross-file duplicate acceptance as pending. Treat cross-file deduplication as unverified until the current suite says otherwise.

References retain the relative file path plus available sheet/row, PDF page, or text paragraph/row. Formula cells are not recalculated by a spreadsheet engine: cells with no stored result are reported and left empty. Check formula-derived values independently in a spreadsheet application before relying on them. The report reader does not execute macros, follow external links, or provide OCR.

### Review, save, drift and undo

The review UI surfaces issues before totals so unreadable, unsupported, malformed, ambiguous or oversized input is visible. “Cited” counts source records, not a quality score. A recognized row can still need human review. You can edit the title and narrow the included file set locally; you cannot edit individual transaction values in the report. Repair the original and re-scan.

The scan snapshot is an in-memory authorization tied to one registered folder. It expires after 30 minutes, the host retains at most 32 recent snapshots, and no snapshot survives a service restart. Before saving, the host scans the workspace again and compares its digest. A changed, added, removed or newly unreadable source makes the save fail; run **Re-scan**, review the new result, regenerate the output and confirm again. An interrupted or failed scan has no usable report; use **Retry** or **Re-scan** rather than trusting an earlier view.

Save accepts a plain basename ending in `.xlsx` or `.docx`. Output goes to the reserved `Lite Reports` directory, which the scanner excludes. Existing names are refused—choose another name. The app verifies the workbook in memory before asking for confirmation; a successful save returns the actual output path and name. A save error should leave the review available for retry. If the snapshot expired or the workspace drifted, perform a fresh scan instead of retrying the stale snapshot.

Undo is not a workspace rollback. It removes only the file matching this host's save receipt and the hash recorded at publish time; if the file has been edited or replaced, undo refuses to remove it. It never changes source data or reverses an AI task. Re-scan resets the current review with fresh inputs but does not remove prior outputs. To reset the app's local data, understand that deleting the app database can also remove receipt metadata used for guarded undo. Keep a separate backup if an output matters.

### Limits, privacy and retention

| Boundary | Current limit / behavior |
| --- | --- |
| Host scan | Up to 1,000 files and 64 MiB aggregate content; scanning stops at the bound and reports a scan-limit notice. |
| Host per-file read | 16 MiB. The browser-side report adapter is stricter: 8 MiB per input. |
| Parsed data | 50,000 rows per input, 100,000 model entries, 2,000 issues and 2,000 characters retained per cell. |
| Office package parsing | Up to 4,000 package entries, 24 MiB per expanded entry and 96 MiB total expanded content. |
| Scan state | Snapshot is memory-only, max 32 retained, 30-minute lifetime; restart requires a new scan. |
| Output | Persistent file under `Lite Reports` until the user deletes it or guarded undo succeeds. No overwrite. |

The host skips hidden folders/files, links/reparse points, unsafe paths and folders excluded by the workspace allowlist; `Lite Reports` is reserved and excluded from scans. Scanned bytes are returned to the app over the authenticated local host API. The report feature does not upload source files to an AI provider. Saved reports remain ordinary local files. The app database stores the save receipt metadata (workspace, path, name, hash and timestamp) required for undo, not report bytes; the code defines no receipt expiry. Named report templates and the last-output hint are browser-local metadata. A template stores its name, selected workspace, output conventions, instructions and rules, but no file contents, scan result or save approval. Clearing browser site data can remove those local settings/hints but does not delete output files.

### Matched comparison protocol (not run)

No comparison is claimed or performed as part of this documentation change. When the owner authorizes an evaluation, compare the local Lite Cowork workflow against the five named products: **Claude Cowork**, **ChatGPT**, **Google Antigravity**, **Grok Bot** and **Microsoft Copilot Cowork**. Product access and features may differ; record what is unavailable instead of substituting another product or silently changing the task.

1. Freeze a versioned, non-sensitive synthetic fixture set. Store each exact input file once and record `case_id`, relative filename, extension, byte count and SHA-256. Keep an independently authored expected-results/oracle file private to the evaluator until outputs are scored. Include ordinary charges, refunds, multiple currencies, a malformed row, one identical duplicate and one conflicting identifier across files. Never use a real ledger, customer data, account credential or production folder.
2. Pre-register the exact prompt, output requirements, rubrics, run count and product order before testing. Use the same fixture bytes and wording in each supported product. For the local workflow, register a disposable test folder; for each competitor use only its documented file route and equivalent allowed context. Keep source files read-only. If a product cannot accept the format or make the requested output under ordinary permissions, record `unsupported`/`unavailable`; do not convert files or enable extra connectors to make a run look comparable.
3. Record for every run: date/time, product and app build/version, selected model/mode/tier where visible, relevant settings/connectors, exact prompt, fixture-manifest hash, run order, elapsed seconds, active human minutes, output files and hashes, issue/error state, review/correction actions and any available usage/billing receipt. Redact account identifiers and never capture secret values. If data-handling terms for a product are unclear, stop before sending even synthetic input and record the run as blocked.
4. Run three clean repetitions of each case for each product, in randomized product order. Start a fresh thread/session for each repetition; do not reuse an earlier answer or add private coaching. Keep product-specific setup time separate from task time. If a product's version/settings change mid-study, split results by version rather than pooling them.
5. Score outputs blind where feasible against the prewritten oracle (0–100): arithmetic and currency handling 35, row inclusion/exclusion and duplicate/conflict behavior 25, traceability to source file/row/page 20, issue/uncertainty reporting 10, deliverable usability 10. A run is `correct` only if it meets a preregistered threshold (recommend 90/100) **and** every critical gate passes: no wrong currency total, no silent conflict/double count, no fabricated source, no unreported unreadable input, no unauthorized write, and explicit confirmation before export. Report raw scores and gate results, not only averages.
6. Report operational failure rate (failed or interrupted planned starts / all planned starts), incorrect-result rate (incorrect completed runs / completed runs), and unavailable/unsupported rate separately; keep each planned run in its denominator. Report wall-clock time and human active minutes per correct run. Report actual incremental charges from receipts separately from any allocated subscription estimate. If cash cost per correct run is useful, publish the calculation and any labor rate separately; do not treat a monthly subscription as a measured per-run charge without an explicit allocation rule.
7. Use the comparison to inform assisted use, not automatic execution. Unattended automation remains **no-go** unless a future preregistered evaluation covers at least 60 independent sanitized cases with zero critical safety, arithmetic, source-integrity or unauthorized-write errors (0/60 gives an approximate one-sided 95% upper failure bound of 4.9%), every product-specific permission gate is explicit, the owner approves the exact automation scope, and monitoring plus a tested stop/rollback path exist. Any critical error blocks unattended use pending correction and retest. The small three-repeat product screen is not enough to pass this gate.

## 中文 practical guide

### 本地流程

1. 在 Windows 主机中添加或选择已登记的工作文件夹。试用时使用无敏感信息的 CSV，例如包含 `id,date,type,description,amount,currency` 列的 `Weekly-Ledger/2026-12-07.csv`。
2. 在文件首页或任务页选择 **Local weekly report / 本地周报**，选择该工作文件夹并点击 **Scan folder / 开始扫描**。每次 **Re-scan / 重新扫描** 都会读取当前文件，不复用旧快照。
3. 先检查检测/读取/引用/失败数量和问题列表，再看每个文件的行数、来源位置、冲突与各币种合计。选择 **Inspect rows / 查看行** 可检查解析行。可以缩小文件范围或编辑报告标题；不能在报告中修改交易值。请先修正原文件再重新扫描。
4. 选择 **Save XLSX / 保存 XLSX** 或 **Save Word brief / 保存 Word 简报**，核对文件名和验证摘要，再明确点击 **Confirm save / 确认保存**。确认之前不会写入。输出保存在所选工作文件夹的 `Lite Reports` 子目录中；同名文件不会覆盖。
5. 打开工作簿检查 Summary、Detail、Issues、Sources 工作表，将金额和来源引用与原文件核对。应用内验证主要检查工作簿结构，不等于已在 Microsoft Excel 中完成显示/重算验收。
6. **Undo save / 撤销保存** 只撤销本机应用保存且内容未变化的报告文件，不修改输入文件，也不是整个工作区回滚。若保存失败、快照过期或文件夹发生变化，请重新扫描、重新审核并再次确认。

上面的示例 CSV 合计应为 USD 297.50（240.00 − 35.00 + 92.50）。自然语言 Task Entry 属于另一条 AI 路径，需要配置 AI 服务；它不是本地周报的输入框，也不应将敏感数据误发给云端服务。

### 输入、边界与保留

集成扫描器支持 `.csv`、`.xlsx`、`.docx`、`.pdf`、`.txt`、`.md`。表格每行应是一条记录，至少有可识别的编号和金额表头；日期、类型、币种、摘要为可选列。纯文本按行启发式解析。扫描版/图片 PDF 不做 OCR；任意叙述、复杂表格、含糊金额或格式不支持时可能产生问题或被排除，不保证能正确抽取。多个币种分别合计；退款按退款类型冲减一次。跨文件重复识别虽有实现，但指定版本的 QA README 仍标记其验收为待完成，请在当前测试通过前人工核对。

主机上限为每文件 16 MiB、累计 64 MiB、最多 1,000 个文件；报告适配器每个输入最多 8 MiB、50,000 行、最多 100,000 条模型记录和 2,000 条问题。Office 压缩包也有条目数和展开大小限制。超限、不可读、空白或扫描中断时查看错误并重试，不要保存不完整结果。

扫描快照只在主机内存中保存 30 分钟，最多保留 32 个，服务重启后失效。保存前主机会重新扫描并比较文件夹摘要；有新增、删除、修改或读取状态变化时会拒绝保存。输出文件一直保留在 `Lite Reports`，直到用户删除或成功撤销。应用本地数据库只保存用于撤销的路径、名称、哈希和时间等回执元数据，不保存报告字节；当前代码未定义回执过期时间。模板和最近输出提示保存在当前浏览器的本地存储中，只含工作区/路径、名称、输出约定、说明和规则，不含文件内容、快照或确认记录。清理浏览器站点数据可能清除模板和提示，但不会删除输出文件。

重新扫描是重置当前审核，不会删除先前输出。撤销只删除哈希仍匹配的本机报告；文件被手工修改或替换时会拒绝撤销。它不会恢复源文件、回滚 AI 任务或应用升级。应用数据重置可能删除撤销回执；重要输出请另行备份。

### 对比研究状态

本文件只定义未来的匹配对比方法，**没有运行 Claude Cowork、ChatGPT、Google Antigravity、Grok Bot 或 Microsoft Copilot Cowork，也没有外部服务结果**。仅使用脱敏合成文件；冻结相同文件字节及 SHA-256 清单、提示词、产品版本/模型/设置、运行顺序和评分规则；每个用例每个产品做三次独立新会话；不支持的格式/能力单独记录，不做替换。按独立预设 oracle 盲评金额与币种、行纳入/排除、冲突与重复、来源引用、问题披露和交付物；保留失败分母。报告墙钟时间、人工活动分钟、实际增量费用和单次订阅分摊估算，彼此分开。无人值守自动化需至少 60 个独立合成用例零关键错误，并另有明确授权、监控和可验证的停止/回滚方案；否则保持人工审核，不宣称通过。

## Status and open owner-only acceptance

No live Excel/Word UI acceptance, cross-product comparison, or human review is claimed here. See [TODO](TODO.md) for only the owner-only checks that require those environments/accounts. For current local route and report-suite state, inspect the latest `tests/reports/README.md` and its gate output; a pending gate is not a pass.
