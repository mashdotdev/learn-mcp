// Builds every widget into one self-contained HTML file the server serves as
// a ui:// resource:
//
//   widgets/<name>.html  (entry page, loads widgets/src/<name>.tsx)
//     -> widgets/dist/<name>.html  (all JS and CSS inlined)
//
//   npm run build:widgets   build all, then check each one (dev, test and
//                           deploy run this first, so they never use stale
//                           widgets)
//   npm run dev:widgets     rebuild on every save, unminified, no checks
//
// The Worker imports widgets/dist/<name>.html as text (src/widgets.ts), so a
// widget must be built before the server can be type-bundled, tested or
// deployed. widgets/dist/ is git-ignored: it's always rebuilt from source.
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "vite";
import { OUT_DIR, WIDGETS_DIR, widgetConfig } from "../widgets/vite.config.ts";

// A ceiling, so a widget can't quietly grow (a chart library, a big icon
// set). The host fetches the HTML once and caches it, so this isn't the
// ~130 KB cap hosts put on tool results; that cap is about the data a tool
// returns. The fixed part is ~460 KB: React and react-dom, plus the ext-apps
// App class with the Zod copy it validates messages with (~125 KB gzipped).
// That leaves ~50 KB for the widget's own code, plenty for a table, a chart
// or a form.
const MAX_BYTES = 512 * 1024;

const watch = process.argv.includes("--watch");

// Every widgets/<name>.html is a widget.
const names = readdirSync(WIDGETS_DIR)
  .filter((file) => file.endsWith(".html"))
  .map((file) => file.slice(0, -".html".length))
  .sort();

// Start clean, so a deleted widget can't linger in dist/.
rmSync(OUT_DIR, { recursive: true, force: true });

if (names.length === 0) {
  console.log("No widgets yet: add widgets/<name>.html and widgets/src/<name>.tsx.");
  process.exit(0);
}

for (const name of names) {
  await build(widgetConfig(name, { dev: watch }));
}

if (watch) {
  console.log(`Watching ${names.length} widget(s): ${names.join(", ")}. Press Ctrl+C to stop.`);
} else {
  // The host's sandbox would silently refuse anything loaded from elsewhere,
  // and the widget would render blank. Catch it here instead.
  const problems: string[] = [];
  for (const name of names) {
    const html = readFileSync(join(OUT_DIR, `${name}.html`), "utf8");
    const bytes = Buffer.byteLength(html);
    if (bytes > MAX_BYTES) {
      problems.push(`${name}: ${kb(bytes)} is over the ${kb(MAX_BYTES)} budget`);
    }
    if (/<script\b[^>]*\bsrc\s*=/i.test(html)) {
      problems.push(`${name}: loads a script from a file or URL instead of inlining it`);
    }
    if (/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(html)) {
      problems.push(`${name}: loads a stylesheet from a file or URL instead of inlining it`);
    }
    // Gzipped is roughly what crosses the network to the host.
    console.log(`  ${name}.html  ${kb(bytes)} (${kb(gzipSync(html).length)} gzipped)`);
  }
  if (problems.length > 0) {
    console.error(`Widget checks failed:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  console.log(`Built ${names.length} widget(s) into widgets/dist/.`);
}

function kb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}
