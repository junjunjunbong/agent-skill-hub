import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

export function markdownBody(markdown: string): string {
  const normalized = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  if (!normalized.startsWith("---\n") && !normalized.startsWith("---\r\n")) {
    return normalized;
  }
  const match = /^---[\t ]*\r?\n[\s\S]*?\r?\n---[\t ]*(?:\r?\n|$)/.exec(normalized);
  return match === null ? normalized : normalized.slice(match[0].length);
}

/**
 * SKILL.md preview (plan §6.2). remark-gfm for tables/task lists; raw HTML
 * embedded in the markdown is deliberately NOT rendered (no rehype-raw) so a
 * hostile SKILL.md cannot inject markup into the app (plan §18.4 XSS).
 */
export function MarkdownView({ markdown }: { markdown: string }) {
  return (
    <div className="markdown-view">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{markdownBody(markdown)}</ReactMarkdown>
    </div>
  );
}
