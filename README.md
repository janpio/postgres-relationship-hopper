# Postgres Relationship Hopper 🐇

Lightweight Postgres browser with bidirectional foreign key navigation.

Click through FK values to jump to referenced rows. Click "← ref" on any row to see all rows in other tables that reference it.

## Usage

```bash
# Run directly (from project directory)
npx . postgres://user:pass@localhost:5432/mydb

# Or install globally
npm install -g .
hopper postgres://user:pass@localhost:5432/mydb
```

Opens a browser at `http://localhost:4444`.

## Features

- **Table browser** — sidebar with search, browse any table with pagination
- **Forward FK navigation** — click any FK value (purple, underlined) to jump to the referenced row
- **Reverse FK navigation** — click "← ref" on any row to see which tables reference it, then jump there with filters applied
- **Breadcrumb trail** — full navigation history, click any crumb to jump back
- **Back/Forward** — browser-like navigation (also Alt+←/→)
- **Filtering** — filter by column value, supports `%` wildcards for ILIKE
- **PK/FK highlighting** — primary keys in yellow, foreign keys in purple

## Architecture

Single Node.js process:
- Express serves a static HTML frontend + JSON API
- `pg` connects directly to your Postgres database
- Schema/FK metadata comes from `information_schema`
- No build step, no bundler, no framework

## Customization

- `PORT` env var changes the port (default: 4444)
- `--limit` not yet implemented, default 50 rows per page
