import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  ArrowLeft,
  Plus,
  Search,
  X,
} from "lucide-react";
import type { Lang } from "./viewers/language";

type FileTreeDirectory = {
  name: string;
  path: string;
  directories: Map<string, FileTreeDirectory>;
  files: string[];
};

type WorkspaceFileTreeProps = {
  lang: Lang;
  title: string;
  workspaceName: string;
  files: string[];
  selectedPath: string;
  searchQuery: string;
  searchPlaceholder: string;
  emptyMessage: string;
  emptySearchMessage: string;
  clearSearchLabel: string;
  uploadLabel: string;
  onSearchChange: (value: string) => void;
  onClearSearch: () => void;
  onUpload: () => void;
  onClose: () => void;
  onSelect: (path: string) => void;
};

function buildWorkspaceTree(paths: string[]): FileTreeDirectory {
  const root: FileTreeDirectory = {
    name: "",
    path: "",
    directories: new Map(),
    files: [],
  };

  for (const path of paths) {
    const segments = path.split("/").filter(Boolean);
    if (!segments.length) continue;

    let parent = root;
    let prefix = "";
    for (const segment of segments.slice(0, -1)) {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      let directory = parent.directories.get(segment);
      if (!directory) {
        directory = {
          name: segment,
          path: prefix,
          directories: new Map(),
          files: [],
        };
        parent.directories.set(segment, directory);
      }
      parent = directory;
    }
    if (!parent.files.includes(path)) parent.files.push(path);
  }

  return root;
}

function leafName(path: string): string {
  return path.split("/").filter(Boolean).at(-1) || path;
}

export function WorkspaceFileTree({
  lang,
  title,
  workspaceName,
  files,
  selectedPath,
  searchQuery,
  searchPlaceholder,
  emptyMessage,
  emptySearchMessage,
  clearSearchLabel,
  uploadLabel,
  onSearchChange,
  onClearSearch,
  onUpload,
  onClose,
  onSelect,
}: WorkspaceFileTreeProps) {
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(
    () => new Set(),
  );
  const tree = useMemo(() => buildWorkspaceTree(files), [files]);
  const searching = Boolean(searchQuery);

  const toggleFolder = (path: string) => {
    setExpandedFolders((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const renderDirectory = (directory: FileTreeDirectory, depth: number) => {
    const childDirectories = Array.from(directory.directories.values()).sort(
      (left, right) => left.name.localeCompare(right.name),
    );
    const childFiles = [...directory.files].sort((left, right) =>
      leafName(left).localeCompare(leafName(right)),
    );

    return (
      <>
        {childDirectories.map((child) => {
          const expanded = searching || expandedFolders.has(child.path);
          const label = searching
            ? lang === "zh"
              ? `搜索结果文件夹 ${child.path} 已展开`
              : `Folder ${child.path} is expanded to show matches`
            : lang === "zh"
              ? `${expanded ? "折叠" : "展开"}文件夹 ${child.path}`
              : `${expanded ? "Collapse" : "Expand"} folder ${child.path}`;
          return (
            <div key={`folder:${child.path}`}>
              <button
                type="button"
                className="file-row workspace-folder-row"
                style={{ paddingLeft: `${8 + depth * 14}px` }}
                aria-label={label}
                aria-expanded={expanded}
                disabled={searching}
                onClick={() => toggleFolder(child.path)}
              >
                {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <Folder size={15} />
                <span>{child.name}</span>
              </button>
              {expanded && (
                <div className="workspace-folder-children">
                  {renderDirectory(child, depth + 1)}
                </div>
              )}
            </div>
          );
        })}
        {childFiles.map((path) => (
          <button
            type="button"
            key={`file:${path}`}
            className={`file-row workspace-file-leaf ${selectedPath === path ? "active" : ""}`}
            style={{ paddingLeft: `${22 + depth * 14}px` }}
            title={path}
            aria-label={path}
            aria-pressed={selectedPath === path}
            onClick={() => onSelect(path)}
          >
            <FileText size={15} />
            <span>{leafName(path)}</span>
          </button>
        ))}
      </>
    );
  };

  return (
    <aside className="workspace-explorer" onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      if (searchQuery) onClearSearch();
      else onClose();
    }}>
      <div className="drawer-head">
        <button type="button" className="files-back" onClick={onClose}>
          <ArrowLeft size={16} aria-hidden="true" />{lang === "zh" ? "返回" : "Back"}
        </button>
        <div>
          <span className="drawer-kicker">{title.toUpperCase()}</span>
          <b>{workspaceName}</b>
        </div>
      </div>
      <div className="drawer-tools">
        <label className="drawer-search">
          <Search size={14} />
          <input
            aria-label={searchPlaceholder}
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder={searchPlaceholder}
          />
        </label>
        {searchQuery && (
          <button
            className="icon-button"
            title={clearSearchLabel}
            aria-label={clearSearchLabel}
            onClick={onClearSearch}
          >
            <X size={15} />
          </button>
        )}
        <button type="button" title={uploadLabel} aria-label={uploadLabel} onClick={onUpload}>
          <Plus size={15} />
        </button>
      </div>
      <div className="drawer-file-list workspace-tree">
        {files.length ? (
          renderDirectory(tree, 0)
        ) : (
          <div className="drawer-empty">
            <Folder size={20} />
            {searching ? emptySearchMessage : emptyMessage}
          </div>
        )}
      </div>
    </aside>
  );
}