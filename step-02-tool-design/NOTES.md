# Step 02 notes

**Live `/mcp` URL:** <https://learn-mcp-step-02.mashrtx7.workers.dev/mcp>

## Bad tool vs good tool: `save` vs `create_note`

Both tools save a note to the same KV namespace. The bad one is in [src/bad-create-note.ts](src/bad-create-note.ts) and is never registered on the server. The good one is `create_note` in [src/index.ts](src/index.ts).

| | Bad: `save` | Good: `create_note` |
|---|---|---|
| Name | `save`: says nothing about notes | `create_note`: says the action and the object |
| Description | None | What it does, when to use it, and when *not* to (don't call it again to edit a note) |
| Input | `data`: any string, any length. `type`: any string, optional | `title`: 1 to 120 characters. `body`: 1 to 5,000 characters. `category`: one of five values, default `general`. Every field described, with an example |
| Annotations | None | Not read-only, not destructive, not idempotent, closed world |
| Result | `"ok"` | A one-line summary with the new ID, plus structured content matching an output schema |
| Errors | Zod defaults, or a raw exception | Messages that say how to fix the call |

### Why the good version gets called correctly more often

The model never sees the code. It decides from the tool's name, description and schema alone, so those are a prompt, and every gap in them is a guess.

1. **Picking the tool.** Asked to "remember that Acme wants net-30 terms", the model has to match the request to a tool. `create_note`'s description says this is the tool for "write down, save or remember", so it matches. With `save`, the model has a name that could mean anything and no description. It may skip the tool and answer from memory, or call it for things that aren't notes, such as "save my settings".
2. **Filling in the arguments.** `title`, `body` and an enum of categories tell the model exactly what shape to send. With `data` and `type`, each call can come out different: the whole message in `data` one time, JSON stuffed into a string the next, and `type` as "note", "Note" or "customer-note". The stored notes are then inconsistent, so nothing can list or filter them reliably.
3. **Bad calls are caught early.** The tight schema rejects an empty body or a 10,000-character title before the handler runs, with a message saying how to fix it, so the model can retry correctly. The loose schema accepts anything and stores the mess.
4. **Follow-up calls work.** `create_note` returns the new ID, so the model can read or delete the note next. `save` returns `"ok"`, so the model can't refer to what it just made, and "actually, delete that" has no answer.
5. **The host treats it correctly.** With annotations, the client knows `create_note` only adds data and never touches the outside world, so it can ask for a light confirmation. With none, the client has to assume the worst, so the user gets stronger warnings for a harmless save.
6. **It doesn't steal other calls.** With no description, a vague name like `save` can pull in requests meant for other tools, and that gets worse as the server grows. A specific name and a "when not to use it" line keep each tool in its lane.

**In short:** a model calls tools correctly when the tool explains itself. The good version spends a few hundred characters of description and schema to remove most of the guessing.

## Reflection

- **What I learned:** I learned that designing an MCP tool is more than just writing a function that works. The model never sees the actual implementation, so the tool's name, description and input schema become its entire interface. I now understand why clear naming and detailed descriptions matter so much. The description should explain what the tool does, when to use it, what inputs it expects and when not to use it. A good schema also helps prevent incorrect or unexpected inputs.
- **What was hard, and how I got past it:** The challenging part was understanding how small changes in tool descriptions and schemas can affect the model's tool selection. A tool might work perfectly from a coding perspective, but the model could still misunderstand its purpose. I got past this by comparing poorly designed tools with properly designed ones and focusing on making their responsibilities and boundaries clearer.
- **What I will learn next on my own:** I want to explore structured outputs, error handling and tool annotations in more depth. I also want to experiment with building MCP servers that expose multiple tools and test how reliably different models choose and use them. My goal is to understand how to design MCP tools that are not just functional but reliable in real-world agentic workflows.
