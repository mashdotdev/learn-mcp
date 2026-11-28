# Step 01 notes

**Live MCP URL:** https://learn-mcp-step-01.mashrtx7.workers.dev/mcp

A minimal remote MCP server on Cloudflare Workers, over Streamable HTTP, with no auth. It has two read-only tools:

- `greet`: takes a required `name` and returns a greeting.
- `get_time`: takes an optional IANA `timezone` (default `UTC`) and returns the current time. An unknown timezone returns a recoverable error.

## How it is built

- **Handler:** `src/index.ts` creates the handler once at module level with Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`).
- **Server:** for every request, the handler calls `createServer()`, which builds a new `McpServer` (MCP SDK v2) and registers the tools. Nothing about a request is kept in module scope.
- **Why per request:**
  - From step 4, each request carries its own user and company. A server shared across requests could mix them up.
  - Any copy of the Worker can answer any call.
  - State that must last goes in a store (KV, D1, Neon or a Durable Object), never in memory.

## Run, test and deploy

Run these from this folder:

```bash
npm install
npm run dev        # local server at http://localhost:8787/mcp
npm test           # Vitest in the Workers runtime: 20 concurrent greet calls
npm run typecheck  # wrangler types && tsc (src and test)
npm run deploy     # wrangler deploy (needs `npx wrangler login` first)
```

**Inspect locally.** Run `npx @modelcontextprotocol/inspector`, choose Streamable HTTP and connect to `http://localhost:8787/mcp`.

Opening `/mcp` in a browser shows `Method not allowed`. That is expected, because MCP clients send POST requests, not a browser's plain GET.

## Things I learned

- **2026-07-28 clients send more with each request.** A request must carry `MCP-Protocol-Version` and `Mcp-Method` headers (and `Mcp-Name` for `tools/call`). Its params must include an `_meta` envelope with the protocol version and client capabilities. Older clients that send none of these still work.
- **The test runner was renamed.** `@cloudflare/vitest-pool-workers` is deprecated. Its replacement is `@cloudflare/vitest-plugin`, which supports Vitest 5.
- **The test can't catch a shared server yet.** It still passes if the `McpServer` is created once at module level, because `greet` keeps no per-caller state. It proves concurrent requests stay separate. It will catch a shared server once a tool depends on the caller (step 4).
