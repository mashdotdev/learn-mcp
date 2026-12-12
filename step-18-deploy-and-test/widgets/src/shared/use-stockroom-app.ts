// The one hook every Stockroom widget starts with. It connects the widget to
// the host through the standard MCP Apps App class (no Claude-only or
// ChatGPT-only API), follows the host's theme, and hands the widget the tool
// call it was opened for: the arguments the model passed and the result.
import { type App, applyDocumentTheme, type McpUiHostContext } from "@modelcontextprotocol/ext-apps";
import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { useEffect, useState } from "react";

export interface StockroomApp {
  // null until the host has connected.
  app: App | null;
  // Set if connecting to the host failed.
  error: Error | null;
  // The arguments the model called the tool with (e.g. list_orders filters).
  toolInput: Record<string, unknown> | null;
  // The tool's result: text for the model, structuredContent for the widget.
  toolResult: CallToolResult | null;
  // Counts the results received. Use it as a React key, so that a new tool
  // call (even with the same arguments) starts the widget fresh.
  resultSeq: number;
}

export function useStockroomApp(name: string): StockroomApp {
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);
  const [toolResult, setToolResult] = useState<CallToolResult | null>(null);
  const [resultSeq, setResultSeq] = useState(0);

  const { app, error } = useApp({
    appInfo: { name, version: "0.9.0" },
    capabilities: {},
    // Listeners go on before connect(), so the first tool input and result,
    // which the host may send right after connecting, are never missed.
    onAppCreated: (app) => {
      app.addEventListener("toolinput", (params) => setToolInput(params.arguments ?? {}));
      app.addEventListener("toolresult", (result) => {
        setToolResult(result);
        setResultSeq((n) => n + 1);
      });
    },
  });

  // The host's colours, fonts and radii as CSS variables (theme.css reads
  // them), kept in step when the user switches theme.
  useHostStyles(app, app?.getHostContext());

  // Light or dark: sets data-theme and color-scheme on <html>. Safe-area
  // insets: on phones the host reports what a notch or its message box
  // covers, and theme.css pads the widget by that much. Now and on every
  // change.
  useEffect(() => {
    if (!app) return;
    const apply = (ctx?: Partial<McpUiHostContext>) => {
      if (ctx?.theme) applyDocumentTheme(ctx.theme);
      const insets = ctx?.safeAreaInsets;
      if (insets) {
        const root = document.documentElement.style;
        root.setProperty("--sr-safe-top", `${insets.top}px`);
        root.setProperty("--sr-safe-right", `${insets.right}px`);
        root.setProperty("--sr-safe-bottom", `${insets.bottom}px`);
        root.setProperty("--sr-safe-left", `${insets.left}px`);
      }
    };
    apply(app.getHostContext());
    app.addEventListener("hostcontextchanged", apply);
    return () => app.removeEventListener("hostcontextchanged", apply);
  }, [app]);

  return { app, error, toolInput, toolResult, resultSeq };
}

// The text of a result, e.g. a tool's recoverable error message.
export function resultText(result: CallToolResult): string {
  return result.content
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}
