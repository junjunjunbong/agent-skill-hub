import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

export function markdownBody(markdown: string): string {
  const normalized = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  if (!normalized.startsWith("---\n") && !normalized.startsWith("---\r\n")) {
    return normalized;
  }
  const match = /^---[\t ]*\r?\n[\s\S]*?\r?\n---[\t ]*(?:\r?\n|$)/.exec(normalized);
  return match === null ? normalized : normalized.slice(match[0].length);
}

/** Absolute http(s) or protocol-relative: leaves this app's origin. */
const EXTERNAL_URL = /^(?:https?:|[\\/]{2})/i;

/**
 * Only http(s), mailto and relative URLs survive. The library default already
 * drops javascript:, data: and file:, but still lets chat protocols through,
 * which can launch other applications. A dropped URL removes the attribute, so
 * the link text stays readable but does nothing.
 */
function safeUrl(url: string): string | undefined {
  const safe = defaultUrlTransform(url);
  return safe === "" || /^(?:ircs?|xmpp):/i.test(safe) ? undefined : safe;
}

/**
 * No image is ever loaded: fetching one would tell a remote host that the
 * skill was opened, and relative images cannot resolve because the server
 * exposes no skill assets. The alt text is shown in its place.
 */
const components: Components = {
  img({ src, alt }) {
    const label =
      typeof src === "string" && EXTERNAL_URL.test(src)
        ? "External image blocked"
        : "Image not displayed";
    return <span className="text-zinc-500">{alt ? `[${label}: ${alt}]` : `[${label}]`}</span>;
  },
  a({ node, ...props }) {
    void node;
    const external = props.href !== undefined && EXTERNAL_URL.test(props.href);
    return <a {...props} rel={external ? "noopener noreferrer" : props.rel} />;
  },
};

/**
 * SKILL.md preview (plan §6.2). remark-gfm for tables/task lists; raw HTML
 * embedded in the markdown is deliberately NOT rendered (no rehype-raw) so a
 * hostile SKILL.md cannot inject markup into the app (plan §18.4 XSS), and
 * previewing one never causes a network request.
 */
export function MarkdownView({ markdown }: { markdown: string }) {
  return (
    <div className="markdown-view">
      <ReactMarkdown remarkPlugins={[remarkGfm]} urlTransform={safeUrl} components={components}>
        {markdownBody(markdown)}
      </ReactMarkdown>
    </div>
  );
}
