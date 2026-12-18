// The agent's answers are Markdown (headings, bold, lists, [KB-003] citations).
// react-markdown builds React elements, never innerHTML: HTML inside an answer (for example from
// a prompt injection in a customer's message) is not rendered, and unsafe link targets
// (javascript:) are removed.
import type { ElementType, HTMLAttributes } from "react";
import ReactMarkdown, { type Components, type ExtraProps } from "react-markdown";
import { cn } from "../../lib/utils";

/** An element with the page's styles. Drops `node`, which react-markdown passes and the DOM doesn't want. */
const styled =
  (Tag: ElementType, className: string, extra: Record<string, string> = {}) =>
  ({ node: _node, ...props }: HTMLAttributes<HTMLElement> & ExtraProps) => <Tag className={className} {...extra} {...props} />;

// Tailwind resets every element's styles, so each one gets its own here: compact, for a panel.
// Headings are all one size: inside a card, a "#" title shouldn't shout.
const heading = styled("h4", "mt-3 mb-1 font-semibold first:mt-0");
const components: Components = {
  h1: heading,
  h2: heading,
  h3: heading,
  h4: heading,
  h5: heading,
  h6: heading,
  p: styled("p", "my-1.5 first:mt-0 last:mb-0"),
  ul: styled("ul", "my-1.5 list-disc pl-5 first:mt-0 last:mb-0"),
  ol: styled("ol", "my-1.5 list-decimal pl-5 first:mt-0 last:mb-0"),
  li: styled("li", "my-0.5 marker:text-muted"),
  strong: styled("strong", "font-semibold text-ink"),
  a: styled("a", "text-live underline underline-offset-2", { target: "_blank", rel: "noreferrer" }),
  code: styled("code", "rounded bg-raised px-1 font-mono text-[12px]"),
  pre: styled("pre", "my-1.5 overflow-x-auto rounded-md bg-ground p-2 font-mono text-[12px]"),
  blockquote: styled("blockquote", "my-1.5 border-l-2 border-edge pl-3 text-ink-2"),
  hr: styled("hr", "my-3 border-line"),
};

export function Markdown({ children, className }: { children: string; className?: string }) {
  return (
    <div className={cn("break-words", className)}>
      <ReactMarkdown components={components}>{children}</ReactMarkdown>
    </div>
  );
}
