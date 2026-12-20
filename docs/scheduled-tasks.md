# Scheduled tasks

Lite Cowork can keep local task definitions and run them while the app is
open. The definitions and the run history live on this computer in
`schedules.sqlite` beside the other host state, so they survive a restart.

## Schedule a news draft

1. Open the signed News.liteapp package in Lite App Manager. Review its permissions and choose **Install and open**. Set up an AI service in Cowork Settings.
2. On Home, choose **Schedule a task**, then **New schedule** and **App automation**. Choose the news region, English or Simplified Chinese, and one to ten stories.
3. Pick a local time and a frequency. Choose **Once** for the next occurrence of that time. Save and check the next run shown on the card.
4. Keep Cowork running. The News Editor window can be closed. Cowork reads the signed action, checks the permitted sources and sends selected public article text to the configured provider.
5. Expand **Run history** to check the outcome. Open News Editor and select **My drafts** to compare a draft with its source. If an older editor window is open, reopen it to load new drafts.

Drafts require human review. The scheduler skips existing drafts and preserves earlier saves if a later story fails. If no stories can be collected, check the source availability and network connection. If generation fails, check the AI service in Settings and use **Run now** to retry.

## 计划生成新闻稿

打开 News.liteapp，确认权限并安装。在设置中配置 AI 服务。返回首页，选择「计划任务」并新建应用自动化任务。选择地区、稿件语言、篇数和本地时间，保存后保持 Lite Cowork 运行。新闻编辑器窗口可以关闭。

在「运行记录」中查看结果。重新打开新闻编辑器，进入「我的稿件」核对来源和正文。系统会跳过已有稿件，未审核的稿件不会自动发布。若生成失败，请检查网络和 AI 服务配置后重试。

## HTTP API

| Method | Path | Body | Answer |
| --- | --- | --- | --- |
| `GET` | `/api/schedules` | — | `{"schedules": [...]}` |
| `POST` | `/api/schedules` | definition | the created schedule |
| `GET` | `/api/schedules/{id}/runs` | — | `{"runs": [...]}` newest first |
| `POST` | `/api/schedules/{id}/run` | — | `{"ok": true, "run": {...}}` |
| `POST` | `/api/schedules/{id}/toggle` | — | the updated schedule |
| `DELETE` | `/api/schedules/{id}` | — | `{"ok": true, "id": "..."}` |

A definition is:

```json
{
  "name": "Daily News",
  "kind": "app",
  "prompt": "",
  "appId": "news",
  "action": "daily-news",
  "config": {"region": "Calgary", "count": 5, "language": "zh-CN"},
  "cadence": "daily",
  "time": "08:00",
  "enabled": true
}
```

- `kind` is `prompt` or `app`. A prompt schedule needs a `prompt`, an app
  schedule needs an `appId`.
- `cadence` is `once`, `daily` or `weekly`. A weekly schedule repeats on the
  weekday of its creation, unless the request carries an explicit `weekday`
  from 0 (Sunday) to 6 (Saturday).
- `time` is a local time of day as `HH:MM`.
- `enabled` is optional and defaults to true.

A schedule answers with `nextRun`, `lastRun`, `lastError`, `flow` and `result`
next to its definition.

## The runner

- The host checks the schedules every 20 seconds while it is open.
- When the host starts again, every schedule whose run was missed while the
  host was closed runs once. The next run moves forward before the work
  starts, so a missed run never becomes a duplicate.
- A schedule never runs twice at the same time. A run that is still in flight
  blocks a second one, and a manual run through `/api/schedules/{id}/run`
  refuses to start while another run is active.
- A run that was in flight when the host closed is marked `interrupted` in the
  run history on the next start.
- `once` schedules have no further run after they ran.
