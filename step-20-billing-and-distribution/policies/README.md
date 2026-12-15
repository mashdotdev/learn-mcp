# Sample sales policies

Fictional policies for two Stockroom customers, loaded by `npm run embed` (see `scripts/embed.ts`):

| Set | Company | Tier in the tests | Discount limit |
|---|---|---|---|
| `harbor` | Harbor Foods, a food wholesaler | shared | 15% |
| `northline` | Northline Retail, a large retailer | enterprise (its own Neon project) | 10% |

Each file is one document: a `# Title` line, then one numbered rule per line. Each rule becomes one passage, cited by its file (without `.md`) and the line it is on. Edit a rule, then run `npm run embed` again to replace that company's documents.
