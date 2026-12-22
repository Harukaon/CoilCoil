import { useEffect, useId, useState, type ReactNode } from "react";

let renderer: Promise<typeof import("mermaid").default> | undefined;

function loadMermaid(): Promise<typeof import("mermaid").default> {
  renderer ??= import("mermaid").then(({ default: mermaid }) => {
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", htmlLabels: false, theme: "neutral", suppressErrorRendering: true });
    return mermaid;
  }).catch((error: unknown) => {
    renderer = undefined;
    throw error;
  });
  return renderer;
}

export function MermaidDiagram({ source, children }: { source: string; children: ReactNode }): React.JSX.Element {
  const id = `coil-diagram-${useId().replace(/[^\w-]/g, "")}`;
  const [rendered, setRendered] = useState<{ source: string; url: string }>();
  useEffect(() => {
    if (!source.trim()) return;
    let disposed = false;
    let url: string | undefined;
    const timer = window.setTimeout(() => {
      void loadMermaid().then(async (mermaid) => {
        if (disposed) return;
        if (!await mermaid.parse(source, { suppressErrors: true }) || disposed) return;
        const { svg } = await mermaid.render(id, source);
        if (disposed) return;
        // Display the SVG as an image so diagram markup never enters the app DOM.
        url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
        setRendered({ source, url });
      }).catch(() => { if (!disposed) setRendered(undefined); });
    }, 250);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, source]);

  if (rendered?.source !== source) return <>{children}</>;
  return <figure className="markdown-diagram">
    <img src={rendered.url} alt="Mermaid 图表" />
    <details>
      <summary>查看 Mermaid 源码</summary>
      {children}
    </details>
  </figure>;
}
