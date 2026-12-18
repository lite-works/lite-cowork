/**
 * One short natural-language task entry with useful chips.
 *
 * The entry is deliberately small: a single line of intent, a few shortcuts
 * and the folder it will run against. Ordinary requests are handed to the
 * existing AI composer; the local report path stays a separate, explicit
 * action so the boundary between the two is never blurred.
 */
import { useState } from "react";
import { ArrowUp, FolderOpen, MessageSquareText } from "lucide-react";
import "./reports.css";

export type TaskEntryLanguage = "zh" | "en";

export interface TaskChip {
  key: string;
  label: string;
  prompt: string;
}

export const taskChips: Record<TaskEntryLanguage, TaskChip[]> = {
  zh: [
    { key: "weekly", label: "每周汇总", prompt: "汇总这个文件夹里的本周数据，列出主要变化和异常。" },
    { key: "compare", label: "比较文件", prompt: "比较这个文件夹里的表格，说明它们的差异和原因。" },
    { key: "aggregate", label: "汇总表格", prompt: "把这个文件夹里的表格合并成一份汇总表，并说明合计方式。" },
    { key: "brief", label: "起草简报", prompt: "根据这个文件夹里的数字起草一份简短的简报。" },
  ],
  en: [
    { key: "weekly", label: "Weekly summary", prompt: "Summarize this week's numbers in this folder and list the main changes." },
    { key: "compare", label: "Compare files", prompt: "Compare the tables in this folder and explain the differences." },
    { key: "aggregate", label: "Aggregate tables", prompt: "Aggregate the tables in this folder into one summary and explain the totals." },
    { key: "brief", label: "Draft brief", prompt: "Draft a short brief from the numbers in this folder." },
  ],
};

export const taskEntryCopy = {
  zh: {
    placeholder: "例如，整理本周会议记录",
    run: "下一步",
    folder: "工作文件夹",
    addFolder: "添加文件夹",
    dependsOn: "依赖",
    hint: "下一步选择工作文件夹，确认后再发送。",
    empty: "先写一句要做的事。",
  },
  en: {
    placeholder: "Summarize the meeting notes",
    run: "Continue",
    folder: "Work folder",
    addFolder: "Add folder",
    dependsOn: "Depends on",
    hint: "Check the folder and instructions before sending.",
    empty: "Write one line of intent first.",
  },
} as const;

export interface TaskEntryProps {
  lang: TaskEntryLanguage;
  value: string;
  onChange: (value: string) => void;
  /** Hands the request to the existing AI composer. */
  onRun: (prompt: string) => void;
  workspaces: { id: string; name: string }[];
  workspace: string;
  onWorkspace: (id: string) => void;
  onAddWorkspace: () => void;
  /** Files or folders the request will depend on. */
  hints?: string[];
  testId?: string;
  runTestId?: string;
}

export function TaskEntry({
  lang,
  value,
  onChange,
  onRun,
  workspaces,
  workspace,
  onWorkspace,
  onAddWorkspace,
  hints,
  testId,
  runTestId,
}: TaskEntryProps) {
  const c = taskEntryCopy[lang];
  const [touched, setTouched] = useState(false);
  const chips = taskChips[lang];

  const run = (prompt: string) => {
    if (!prompt.trim()) {
      setTouched(true);
      return;
    }
    onChange(prompt);
    onRun(prompt);
  };

  return (
    <div className="task-entry" data-testid={testId}>
      <div className="task-entry-row">
        <input
          className="task-entry-input"
          data-testid={testId ? `${testId}-input` : "task-entry-input"}
          value={value}
          placeholder={c.placeholder}
          aria-label={lang === "zh" ? "AI 任务说明" : "AI task instructions"}
          onChange={(event) => {
            setTouched(false);
            onChange(event.target.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              run(value);
            }
          }}
        />
        <button
          className="primary-button task-entry-run"
          data-testid={runTestId ?? (testId ? `${testId}-run` : "task-entry-run")}
          onClick={() => run(value)}
          title={c.run}
          aria-label={c.run}
        >
          <ArrowUp size={23} aria-hidden="true" />
          <span>{c.run}</span>
        </button>
      </div>
      <div className="task-entry-chips" data-testid={testId ? `${testId}-chips` : "task-entry-chips"}>
        {chips.map((chip) => (
          <button
            key={chip.key}
            className="task-chip"
            data-testid={`task-chip-${chip.key}`}
            onClick={() => run(chip.prompt)}
            title={chip.prompt}
          >
            <MessageSquareText size={12} />
            {chip.label}
          </button>
        ))}
      </div>
      <div className="task-entry-foot">
        {workspaces.length > 0 ? (
          <>
            <select
              className="task-entry-select"
              data-testid={testId ? `${testId}-folder` : "task-entry-folder"}
              value={workspace}
              onChange={(event) => onWorkspace(event.target.value)}
              aria-label={c.folder}
            >
              <option value="">{c.folder}</option>
              {workspaces.map((item) => (
                <option key={item.id} value={item.id}>{item.name}</option>
              ))}
            </select>
            <button
              className="task-entry-link"
              data-testid={testId ? `${testId}-add-folder` : "task-entry-add-folder"}
              onClick={onAddWorkspace}
            >
              <FolderOpen size={13} />
              {c.addFolder}
            </button>
          </>
        ) : (
          <button
            className="task-entry-link"
            data-testid={testId ? `${testId}-add-folder` : "task-entry-add-folder"}
            onClick={onAddWorkspace}
          >
            <FolderOpen size={13} />
            {c.addFolder}
          </button>
        )}
        {hints && hints.length > 0 && (
          <span className="task-entry-hints" data-testid={testId ? `${testId}-hints` : "task-entry-hints"}>
            {c.dependsOn}: {hints.join(", ")}
          </span>
        )}
      </div>
      {touched && !value.trim() && (
        <p className="task-entry-error" data-testid={testId ? `${testId}-error` : "task-entry-error"}>
          {c.empty}
        </p>
      )}
      <p className="task-entry-hint">{c.hint}</p>
    </div>
  );
}
