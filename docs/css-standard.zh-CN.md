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
.thread-report-bar {
  width: min(var(--layout-content-width), calc(100% - var(--layout-page-gutter) - var(--layout-page-gutter)));
  gap: var(--space-3);
  margin-inline: auto;
}

.task-entry-input {
  min-height: var(--control-height-touch);
  padding-inline: var(--control-padding-inline);
  border-radius: var(--radius-control);
}
```

窄屏沿用 `--layout-page-gutter` 收缩内容列；只压缩有明确紧凑语义的控件，不移除或隐藏工作流控件。新增样式不使用 `!important` 或全局选择器覆盖查看器正文。

## 检查

运行 `node web/test-css-standard.mjs` 检查 token、主题别名、关键表面消费和本标准；`npm --prefix web run build` 检查 Web 构建。仓库常规检查入口 `tests/check.ps1` 已包含该回归检查。
