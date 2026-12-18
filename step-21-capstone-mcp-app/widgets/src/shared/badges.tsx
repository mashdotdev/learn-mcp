// Small pieces the inventory widgets share: the state badge and the "ask the
// chat" button behaviour.
import type { App } from "@modelcontextprotocol/ext-apps";

export type Status = "good" | "warning" | "serious" | "critical";

// One icon per status, so the state reads without colour: a tick, a
// triangle, a diamond, a circle with a bar.
const ICONS: Record<Status, string> = {
  good: "M6 0a6 6 0 1 0 0 12A6 6 0 0 0 6 0Zm-1 8.6L2.4 6l1-1L5 6.6 8.6 3l1 1L5 8.6Z",
  warning: "M6 0.5 11.8 11H0.2L6 0.5Zm-.7 4v3h1.4v-3H5.3Zm0 4v1.4h1.4V8.5H5.3Z",
  serious: "M6 0 12 6 6 12 0 6 6 0Zm-.7 3v3.6h1.4V3H5.3Zm0 4.6V9h1.4V7.6H5.3Z",
  critical: "M6 0a6 6 0 1 0 0 12A6 6 0 0 0 6 0ZM2.5 5.3h7v1.4h-7V5.3Z",
};

export function StatusBadge({ status, label, title }: { status: Status; label: string; title?: string }) {
  return (
    <span className={`sr-badge sr-badge-${status}`} title={title}>
      <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <path d={ICONS[status]} />
      </svg>
      {label}
    </span>
  );
}

// Puts a request in the chat as if the user had typed it, so the model picks
// the next screen with its usual judgement (and its usual tool checks).
// Returns an error message, or null when the host took it.
export async function askChat(app: App, text: string): Promise<string | null> {
  try {
    const result = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    return result.isError ? `The chat app didn't accept the request. Type it yourself: "${text}"` : null;
  } catch {
    return `The chat app didn't accept the request. Type it yourself: "${text}"`;
  }
}

// A request id for one submit of a form: the same id on a retry, so the
// server never creates the order or the delivery twice.
export function newRequestId(): string {
  return crypto.randomUUID();
}
