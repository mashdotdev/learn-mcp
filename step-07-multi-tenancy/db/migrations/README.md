# Neon migrations

Numbered SQL files, applied in order by `npm run db:migrate` (see `scripts/migrate.ts`).
Name them `NNNN_short_name.sql`, never edit one that has run, and don't add BEGIN or COMMIT.
