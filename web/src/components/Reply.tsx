import { memo, useRef, useState, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import gfm from "remark-gfm";
import { Copy } from "lucide-react";

function CodeBlock({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [message, setMessage] = useState("");
  return (
    <div className="snippet">
      <button
        onClick={async () => {
          const text = ref.current?.textContent ?? "";
          try {
            await navigator.clipboard.writeText(text);
            setMessage("已复制");
          } catch {
            setMessage("请手动复制");
          }
        }}
      >
        <Copy />
        {message || "复制代码"}
      </button>
      <pre ref={ref}>{children}</pre>
    </div>
  );
}

// Restrict model output to inert text and formatting. Even links and image labels
// are text: only authenticated file cards elsewhere initiate previews/downloads.
const components: Components = {
  img: ({ alt }) => <span>{alt}</span>,
  a: ({ children, href }) => (
    <span>
      {children}
      {href && href !== children && " (" + href + ")"}
    </span>
  ),
  pre: CodeBlock,
  table: ({ children }) => (
    <div className="table-scroll">
      <table>{children}</table>
    </div>
  ),
};
export const Reply = memo(function Reply({ text }: { text: string }) {
  return (
    <div className="response markdown">
      <Markdown remarkPlugins={[gfm]} components={components}>
        {text}
      </Markdown>
    </div>
  );
});
