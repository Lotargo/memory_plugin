# PostgreSQL preview

`2.0.0-beta.1` is an opt-in preview. The normal npm install still uses the stable SQLite release. This preview does not complete the long-term memory plan, the independent PostgreSQL audit, or RAG v2.

## Clean install

```sh
npx -y @lotargo/memory_plugin@2.0.0-beta.1 setup --codex
```

Replace `--codex` with `--opencode`, `--claude`, `--gemini` or `--antigravity` as needed, then restart the client. Setup downloads a checksum-verified runtime from the [GitHub assets](https://github.com/Lotargo/memory_plugin/releases/tag/pg-runtime-v17.12-vec0.8.7) so the first client request does not have to wait for the download. The plugin starts PostgreSQL under the current user on first database use. Subsequent sessions reuse the installed runtime. No PostgreSQL service, Docker, Homebrew, build toolchain or PostgreSQL account is required.

The managed preview targets Windows x64, Linux x64 with glibc (tested on Ubuntu 22.04), and macOS 15 on Apple Silicon and Intel. Other architectures and Linux musl builds are not covered. An existing PostgreSQL server with `vector`, `pg_trgm` and `ltree` can be used via `MEMORY_POSTGRES_URL` instead.

If installing the exact candidate tarball from [GitHub Releases](https://github.com/Lotargo/memory_plugin/releases/tag/v2.0.0-beta.1), Codex and Claude Code can use the installed tarball directly:

```sh
npx -y --package=https://github.com/Lotargo/memory_plugin/releases/download/v2.0.0-beta.1/lotargo-memory_plugin-2.0.0-beta.1.tgz memory-plugin setup --codex
```

OpenCode, Gemini CLI and Antigravity reference the exact npm version in their configuration and need it in the npm registry.

## Upgrade a SQLite profile

1. Close the clients and Web panel using that profile. Back up the entire memory directory, including Notebook files and source blobs, not just `storage/memory.sqlite`.
2. Before configuring preview clients or writing new PostgreSQL data, preview the migration:

   ```sh
   npx -y @lotargo/memory_plugin@2.0.0-beta.1 pg migrate-sqlite
   ```

3. If the source and counts look correct, apply it and then run setup for your client:

   ```sh
   npx -y @lotargo/memory_plugin@2.0.0-beta.1 pg migrate-sqlite --apply
   ```

The preview reports the existing SQLite state without replacing it. The apply step copies the source SQLite file to a backup, preserves the original, migrates the data and verifies the result. It refuses to overwrite a populated PostgreSQL target by default. Keep all clients sharing the profile on the same release line; writes made in PostgreSQL are not synced back to SQLite. To evaluate the preview without upgrading, use a separate `MEMORY_DIR`.

## Release maintainer checks

- Run the PostgreSQL npm release verification workflow. It builds archives from pinned inputs, validates the npm production dependencies, installs the exact tarball on all four targets, and runs the Linux suite including a synthetic SQLite migration.
- Use `npm-candidate` and `postgres-release-assets` from the same successful run. Publish runtime assets under the exact runtime tag first. Check that the generated manifest and each archive are reachable at the URLs the installed package uses.
- Publish the tested tarball to npm with `--tag next`, then confirm `latest` did not move. The workflow itself only builds and tests artifacts; it cannot publish. Do not rebuild the tarball after testing.
