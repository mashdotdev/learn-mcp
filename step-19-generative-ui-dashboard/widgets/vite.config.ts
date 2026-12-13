// How one widget is bundled. scripts/build-widgets.ts calls widgetConfig once
// per widgets/<name>.html, because vite-plugin-singlefile inlines a single
// entry per build.
//
// Why one self-contained HTML file per widget: the host (Claude, ChatGPT)
// renders a widget in a sandboxed iframe whose Content Security Policy blocks
// scripts and styles from anywhere else, CDNs included. So React, the
// ext-apps App class and our CSS are all inlined into the HTML, and the
// server hands that one string to the host as a ui:// resource.
import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import type { InlineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export const WIDGETS_DIR = import.meta.dirname;
export const OUT_DIR = resolve(WIDGETS_DIR, "dist");

export function widgetConfig(name: string, { dev = false } = {}): InlineConfig {
  return {
    // Everything is set here, so Vite doesn't go looking for a config file.
    configFile: false,
    root: WIDGETS_DIR,
    logLevel: "warn",
    plugins: [react(), viteSingleFile()],
    build: {
      outDir: OUT_DIR,
      // Several widgets share dist/, so one build must not wipe another's.
      // The build script empties it once, before the first.
      emptyOutDir: false,
      // Readable output and inline source maps while you iterate; small
      // output for anything the server serves.
      minify: !dev,
      cssMinify: !dev,
      sourcemap: dev ? "inline" : false,
      rolldownOptions: { input: resolve(WIDGETS_DIR, `${name}.html`) },
      // Watch mode rebuilds on every save (npm run dev:widgets).
      watch: dev ? {} : null,
    },
  };
}
