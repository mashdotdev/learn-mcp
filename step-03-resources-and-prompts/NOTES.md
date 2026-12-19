# Step 03 notes

**Live `/mcp` URL:** <https://learn-mcp-step-03.mashrtx7.workers.dev/mcp>

## The `summarize_notes` prompt

`summarize_notes` is registered in [src/index.ts](src/index.ts) with one optional argument, `tag`.

- **`tag` is a note category.** Notes have a category (`customer`, `order`, `product`, `supplier` or `general`), not free-form tags, so `tag` accepts only those five values. Any other value is rejected with a `-32602` error, and leaving it empty means all notes.
- **The prompt reads nothing itself.** A prompt only builds messages. It doesn't read KV, so it stays small and never goes stale.
- **The message hands the work to the model.** It tells the model to:
  1. call `list_notes` with `since` set to 7 days ago, and `category` set to the `tag` if one was given, so the server does the filtering;
  2. keep calling it with `nextCursor` and the same filters until there are no more pages;
  3. read each note from an attached `note://` resource if the user attached it, or else with `get_note`;
  4. write a summary grouped by category, then a list of action items;
  5. end with the titles of the notes it used, and say plainly if nothing matched.

The prompt is the user's shortcut, and the tools and resources do the actual reading.

## Why MCP prompts are rarely used today

Prompts are still in the 2026-07-28 spec and aren't deprecated, but few servers ship them and MCP's maintainers say they have mostly fallen out of use. The reasons follow from how they work:

1. **The user has to find and pick them.** A prompt only runs when a person opens a menu (often a slash menu), finds it, fills in its arguments and sends it. Most users never open that menu, so even a good prompt goes unused. The model can't reach for one by itself in the middle of a task.
2. **Clients show them differently, or not at all.** Each client decides how to show prompts: a slash command, an attach menu, or nothing. A prompt that works well in one client may be invisible in another, so it can't be relied on as part of the product.
3. **They only start a conversation.** A prompt drops some messages into the chat and then it's done. It can't add files or step-by-step instructions for later, and it can't come back when the task changes halfway through.
4. **Skills do the same job better.** Packaged know-how that the model loads when the task needs it covers what prompts were meant for (a repeatable "how we do this" procedure), without the user having to remember a command.

## How a skill served over MCP (step 10) differs

| | MCP prompt (`summarize_notes`) | Skill over MCP (step 10) |
|---|---|---|
| **Who picks it** | The **user**, from the client's prompt menu | The **model**, when the task matches the skill's short description. The client asks the user to approve a server's skill before it is first loaded |
| **When it loads** | Only when the user runs it. Its messages go into the chat once, at the start | On demand, part way through a task (progressive disclosure). Only the skill's name and description are in context up front; the full instructions and any files load when needed |
| **What it carries** | A few messages, with string arguments | Instructions plus optional files, which can coordinate several tools ("prepare the monthly sales review") |
| **Where it lives** | On the server, as `prompts/list` and `prompts/get` | On the server too, served as `skill://` resources, so it is versioned and deployed with the tools it describes |
| **Per company** | The same prompt for everyone | The server can serve a shared skill to everyone plus one built for each company, listed only to that company (step 10) |

**Why a skill works better across clients:**

- **It doesn't depend on a menu.** It doesn't rely on each client showing prompts well, or on the user remembering a command. Any client that supports the Skills extension lets the model find the skill from its description and load it when the task calls for it, the same way it picks tools.
- **It's cheap on context.** Only a short description sits in context until the skill is needed, so a server can offer many skills without bloating every conversation.
- **It updates with the server.** The know-how lives on the server next to the tools, so every client gets the same, current version on the next deploy, and users install nothing.
- **Support is still rolling out.** Skills over MCP is a Beta extension. Step 10 says Claude has public beta support and ChatGPT partial support, so check the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) for the current status.

**For this step:** `summarize_notes` stays a prompt, because step 03 is about learning the primitive. In a real Stockroom server, "summarize this week's notes" would become a skill in step 10, so the model can load it whenever a manager asks, in any wording, without anyone opening a menu.

## Tool, resource or prompt? A review of the whole server

The test for each feature is **who should decide when it is used**: the model (tool), the app or user (resource), or the user, explicitly (prompt). Two more rules settle the rest: anything that changes data must be a tool, because resources and prompts are read-only by design, and anything the model must reach by itself needs a tool, because most clients don't let the model read resources on its own.

| Feature | Primitive | Why |
|---|---|---|
| `list_notes` | Tool | The model needs it mid-task, with arguments it chooses (`limit`, `cursor`, `category`, `since`), for example to find an ID before reading or deleting. Read-only, and annotated so. |
| `get_note` | Tool | The model reads a note when the conversation calls for it. It overlaps the `note://{id}` resource on purpose: the resource is for the user attaching a note, the tool is for the model fetching one, and it is the only way in clients that don't show resources. |
| `create_note` | Tool | It writes to KV. Side effects can only be tools. Not idempotent, since each call makes a new note. |
| `delete_note` | Tool | It deletes data and can't be undone, so it is a tool marked `destructiveHint: true`, which lets the host ask before running it. |
| `note://{id}` | Resource (template) | A note is data at a stable address that the user picks and attaches as context ("use this note"). It is read, not called, takes no arguments beyond the ID in the URI, and has no side effects. |
| `summarize_notes` | Prompt | A repeated job the user starts on purpose ("summarize this week's notes"), with one optional argument. It only builds messages and leaves the reading to the tools and resources. |
| Resource list-changed notification | None (part of resources) | A notification is not a primitive. It tells listening clients that `resources/list` changed (on Workers it isn't delivered yet; see the step 3 comment in `src/index.ts`). |

### What should move or change

1. **Move `summarize_notes` to a skill in step 10.** It is a procedure ("list, filter, read, summarize, list action items"), which is what skills are for. As a skill, the model loads it whenever a manager asks for a summary, in any wording, instead of waiting for someone to pick it from a menu.
2. **Done: optional `category` and `since` filters on `list_notes` (it stays a tool).** The prompt used to ask the model to page through every note and filter by category and date itself, which spends calls and context as notes grow. Now the server filters on the category and `createdAt` it already gets from KV metadata, so no note bodies are read. Because filtering can leave a KV page with few or no matches, `listNotes` keeps reading pages until it has `limit` matches. It stops after 10 KV reads, so one call stays bounded, and then returns what it found with a `nextCursor`. `summarize_notes` now tells the model to pass these filters.
3. **Later, a resource per customer account.** Stockroom's ask is to attach _an account's_ notes, but notes have no account field, only a category. When customers become real records on Neon (step 5), a template such as `customer://{id}/notes` would let a rep attach all of one account's notes in one go. That is a resource, because the rep picks it.
4. **Done: removed `src/bad-create-note.ts` from this step.** It was step 02's "bad tool" example and was never registered. It belongs to that lesson, and step 02 still has it.
5. **Keep the overlap between tools and resources.** Removing `get_note` because the resource exists would leave the model unable to read a note by itself in most clients, and removing the resource would take away the user's choice of what to attach.
6. **No move for confirmations yet.** `delete_note` is correctly a tool. Asking the user to confirm through elicitation comes in step 16 and changes how the tool runs, not which primitive it is.

## Reflection

**What I learned:** I learned that MCP tools, resources and prompts serve different purposes, and the biggest difference is who decides when they're used.

- **Tools:** the model decides when to call them to perform an action or retrieve specific information.
- **Resources:** the user or host application decides when to read them. They provide data or context through a URI.
- **Prompts:** the user deliberately selects them to start a predefined workflow or provide structured instructions.

One thing that changed my perspective is that not everything needs to be a tool. Previously, I would probably expose every feature as a tool, but now I understand that choosing the right MCP primitive makes the server easier to use and more predictable. I also learned why MCP prompts are less commonly used in many modern AI workflows. They require explicit selection by the user or application, whereas tools can be selected dynamically by the model. Skills are also becoming a more flexible way to package reusable instructions and workflows. However, they serve different purposes and don't completely replace MCP prompts.

**What was hard, and how I got past it:** The most interesting challenge was understanding why `get_note` and the `note://{id}` resource overlap. Both can return the contents of a note, but their purpose is different. `get_note` is a tool that the model can decide to call when it needs a particular note. The resource provides a standard URI that the application or user can read directly.

Another thing I had to think about was moving category and date filtering into `list_notes` instead of relying on the model to retrieve everything and filter it itself. I understood that filtering should happen on the server because it reduces unnecessary data transfer, saves tokens and makes pagination more reliable. The server should handle deterministic operations rather than leaving that responsibility to the model. Thinking about each feature through the question "Who decides when it's used?" helped me understand which primitive was appropriate.

**What I will learn next on my own:** I want to explore MCP resource templates, resource subscriptions and how clients handle resource updates. I also want to understand MCP prompts and skills more deeply, especially how they differ in practical agentic workflows and when one makes more sense than the other. Finally, I want to experiment with building a more complete MCP server that combines tools, resources and skills, and test how different AI clients interact with it.
