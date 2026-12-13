import { useMemo } from "react";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { useEditorText } from "./viewers/language";

const allowedTags = [
  "p",
  "br",
  "strong",
  "em",
  "b",
  "i",
  "del",
  "blockquote",
  "ul",
  "ol",
  "li",
  "pre",
  "code",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "table",
  "thead",
  "tbody",
  "tr",
  "th",
  "td",
];

export function ReplyRenderer({ content }: { content: string }) {
  const t = useEditorText();
  const html = useMemo(() => {
    const rendered = marked.parse(content, {
      gfm: true,
      breaks: false,
    }) as string;
    return DOMPurify.sanitize(rendered, {
      ALLOWED_TAGS: allowedTags,
      ALLOWED_ATTR: [],
    });
  }, [content]);
  return (
    <div
      className="agent-output markdown-reply"
      aria-label={t("Agent response", "智能体回复")}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
