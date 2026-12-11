// Locked PostgreSQL + pgvector runtime versions for portable distribution and CI builds.
export const PG_MAJOR = 17;
export const PG_VERSION = "17.12";
export const PG_EDB_BUILD = "1";
export const PG_EDB_WIN64_SHA256 = "a2cd8a774389347b70be7748ac4a37ef43cb6ee539c5fc3e85ae264b15e4a04c";
export const PG_SOURCE_SHA256 = "9cf136a703d8ee2f83465c43be4e9e8e7930c82b0bfba13be7e2537be769ac55";
export const PGVECTOR_TAG = "v0.8.7";
export const PGVECTOR_COMMIT = "f37c13f68b57d2c3472b2214fbcff699d6d34876";
export const PGVECTOR_VERSION = "0.8.7";
export const PG_RUNTIME_SCHEMA_VERSION = 1;
export const PG_RUNTIME_PLATFORMS = Object.freeze(["win32-x64", "linux-x64", "darwin-arm64", "darwin-x64"]);
export const DEFAULT_PG_RELEASE_REPO = "Lotargo/memory_plugin";
export const DEFAULT_PG_RELEASE_TAG = `pg-runtime-v${PG_VERSION}-vec${PGVECTOR_VERSION}`;

export function getEdbWindowsUrl(version = PG_VERSION, build = PG_EDB_BUILD) {
  return `https://get.enterprisedb.com/postgresql/postgresql-${version}-${build}-windows-x64-binaries.zip`;
}

export function getDefaultManifestUrl(
  repo = DEFAULT_PG_RELEASE_REPO,
  tag = DEFAULT_PG_RELEASE_TAG,
) {
  return `https://github.com/${repo}/releases/download/${tag}/pg-runtime-manifest.json`;
}
