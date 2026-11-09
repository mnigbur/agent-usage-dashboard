# Bun, SQLite, and React in a single local process

The dashboard is a TypeScript app on Bun, using Bun's built-in SQLite driver and a React UI, served from one process bound to `127.0.0.1` with one local database file. It is a single-user tool holding at most a few hundred thousand rows, so a separate database server or analytics engine would add setup without adding capability. It runs strictly on localhost—and rejects unknown `Host` headers to prevent DNS rebinding—because the data describes private work.
