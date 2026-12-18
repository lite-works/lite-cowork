# Lite Cowork 共享 UI CSS 标准

本标准适用于应用外壳、任务入口与线程、工具栏、设置和文档外框。文档正文的字体、字号和行距仍由各查看器管理，不从共享 UI 继承排版。

## 基础尺度

| 用途 | 变量 | 约定 |
| --- | --- | --- |
| 间距 | `--space-1` 至 `--space-8` | 4、8、12、16、20、24、32 px |
| 内容 | `--layout-content-width`、`--layout-page-gutter` | 820 px 内容列；页面边距 12–24 px |
| 控件 | `--control-height-compact`、`--control-height`、`--control-height-touch` | 36、40、44 px |
| 圆角 | `--radius-control`、`--radius-panel`、`--radius-pill` | 10、14、999 px |
| UI 文本 | `--text-caption`、`--text-small`、`--text-body`、`--text-title` | 11、12、14、20 px |
| 行高 | `--line-height-ui`、`--line-height-body` | 1.25、1.5 |

共享规则定义在 `web/src/styles.css`；任务入口使用同一套变量。颜色通过语义表面、文字、边框和状态变量表达，深色主题在 `[data-theme="dark"]` 中同步覆盖语义别名。交互控件保留可见的 `:focus-visible` 轮廓；禁用态统一使用 `--disabled-opacity`。

## 示例

```css
.thread-composer > .composer-card {
  width: min(var(--layout-content-width), calc(100% - var(--layout-page-gutter) - var(--layout-page-gutter)));
  max-width: var(--layout-content-width);
  margin-inline: auto;
}

.task-entry-input {
  min-height: var(--control-height-touch);
  padding-inline: var(--control-padding-inline);
  border-radius: var(--radius-control);
}
```

对话输入框跟随内容列宽度，窄屏通过 `--layout-page-gutter` 收缩边距。新增样式不使用 `!important` 或全局选择器覆盖查看器正文。

## 窗口与线程

- Windows 工作区的最小客户区为 720 × 560 逻辑像素。桌面窗口按屏幕缩放加上边框和标题栏，外框下限不超过显示器可用区域。普通浏览器窗口保留原有尺寸限制。
- `.app-shell` 随视口使用 `100dvh`，旧浏览器回退到 `100vh`。在更小的可用空间中让对话区滚动，避免给应用外壳设置固定的最小高度。
- 顶栏高度和浮动文件面板的顶部偏移共用 `--layout-toolbar-height`（64 px）。宽度不超过 850 px 时，两者一起切换到 `--layout-toolbar-height-compact`（52 px）。
- 用户可从首页 `open-report` 或对话侧栏 `open-report-thread` 打开本地周报。输入框上方不单独保留周报按钮。

## 检查

运行 `node web/test-css-standard.mjs` 检查 token、主题别名、关键表面消费、输入框尺寸、线程报告入口、工具栏与视口高度和本标准；`npm --prefix web run build` 检查 Web 构建。仓库常规检查入口 `tests/check.ps1` 已包含该回归检查。
