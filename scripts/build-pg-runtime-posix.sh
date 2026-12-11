#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
PLATFORM="$(node -p 'process.platform + "-" + process.arch')"
case "$PLATFORM" in linux-x64|darwin-arm64|darwin-x64) ;; *) echo "Unsupported build platform: $PLATFORM" >&2; exit 1 ;; esac
DEST="$(node -e 'console.log(require("node:path").resolve(process.argv[1]))' "${1:?archive output directory required}")"
VERSIONS="$(node --input-type=module -e '
  import * as v from "./mcp-server/db/pg_versions.js";
  console.log(v.PG_VERSION, v.PG_SOURCE_SHA256, v.PGVECTOR_TAG, v.PGVECTOR_COMMIT);
')"
read -r PG_VERSION PG_SHA VECTOR_TAG VECTOR_COMMIT <<< "$VERSIONS"
mkdir -p "$DEST"
WORK="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/memory-pg-build.XXXXXX")"
trap 'rm -rf -- "$WORK"' EXIT
# PostgreSQL otherwise adds "/postgresql" to shared/extension directories.
PREFIX="$WORK/pgsql"
RUNTIME="$WORK/runtime"
mkdir -p "$RUNTIME"/{bin,lib,licenses}

curl -fsSL --retry 3 "https://ftp.postgresql.org/pub/source/v${PG_VERSION}/postgresql-${PG_VERSION}.tar.bz2" -o "$WORK/postgresql.tar.bz2"
printf '%s  %s\n' "$PG_SHA" "$WORK/postgresql.tar.bz2" | shasum -a 256 -c -
tar -xjf "$WORK/postgresql.tar.bz2" -C "$WORK"
git clone --depth 1 --branch "$VECTOR_TAG" https://github.com/pgvector/pgvector.git "$WORK/pgvector"
test "$(git -C "$WORK/pgvector" rev-parse HEAD)" = "$VECTOR_COMMIT"

cd "$WORK/postgresql-${PG_VERSION}"
JOBS="$(getconf _NPROCESSORS_ONLN)"
# The managed server runs on loopback with SCRAM. Do not link it to Homebrew,
# distro OpenSSL or other optional libraries that are absent on end-user hosts.
if [[ "$PLATFORM" == darwin-* ]]; then
  export MACOSX_DEPLOYMENT_TARGET=13.0
  export LDFLAGS="-Wl,-headerpad_max_install_names"
fi
./configure --prefix="$PREFIX" --disable-rpath --without-icu --without-readline --without-zlib > "$WORK/configure.log" || { tail -100 "$WORK/configure.log"; exit 1; }
make -s -j"$JOBS"
make -s install
test "$("$PREFIX/bin/pg_config" --pkglibdir)" = "$PREFIX/lib"
test "$("$PREFIX/bin/pg_config" --sharedir)" = "$PREFIX/share"
for module in pg_trgm ltree; do
  make -s -j"$JOBS" -C "contrib/$module"
  make -s -C "contrib/$module" install
done
make -s -j"$JOBS" -C "$WORK/pgvector" PG_CONFIG="$PREFIX/bin/pg_config" OPTFLAGS=""
make -s -C "$WORK/pgvector" PG_CONFIG="$PREFIX/bin/pg_config" OPTFLAGS="" install

for cmd in postgres initdb pg_ctl pg_isready; do
  cp -p "$PREFIX/bin/$cmd" "$RUNTIME/bin/"
done
for module in dict_snowball plpgsql pg_trgm ltree vector; do
  # PostgreSQL extension modules may use .so even on macOS.
  if [[ -f "$PREFIX/lib/$module.so" ]]; then
    cp -p "$PREFIX/lib/$module.so" "$RUNTIME/lib/"
  else
    cp -p "$PREFIX/lib/$module.dylib" "$RUNTIME/lib/"
  fi
done
cp -R "$PREFIX/share" "$RUNTIME/share"
cp "$WORK/postgresql-${PG_VERSION}/COPYRIGHT" "$RUNTIME/licenses/PostgreSQL.txt"
cp "$WORK/pgvector/LICENSE" "$RUNTIME/licenses/pgvector.txt"

if [[ "$PLATFORM" == darwin-* ]]; then
  cp -Lp "$PREFIX/lib/libpq.5.dylib" "$RUNTIME/lib/"
  PQ_ID="$(otool -D "$RUNTIME/lib/libpq.5.dylib" | sed -n '2p')"
  test -n "$PQ_ID"
  install_name_tool -id "@loader_path/libpq.5.dylib" "$RUNTIME/lib/libpq.5.dylib"
  for file in "$RUNTIME"/bin/*; do
    if otool -L "$file" | grep -F "$PQ_ID" >/dev/null; then
      install_name_tool -change "$PQ_ID" "@loader_path/../lib/libpq.5.dylib" "$file"
    fi
  done
  for file in "$RUNTIME"/bin/* "$RUNTIME"/lib/*; do
    codesign --force --sign - "$file"
    codesign --verify "$file"
    # otool reports the libpq id as well as linked libraries.
    if otool -L "$file" | tail -n +2 | awk '{print $1}' | grep -Ev '^(/usr/lib/|/System/Library/|@loader_path/)' ; then
      echo "Non-portable dynamic library in $file" >&2
      exit 1
    fi
  done
else
  cp -Lp "$PREFIX/lib/libpq.so.5" "$RUNTIME/lib/"
  for file in "$RUNTIME"/bin/*; do
    patchelf --set-rpath '$ORIGIN/../lib' "$file"
  done
  for file in "$RUNTIME"/bin/* "$RUNTIME"/lib/*; do
    deps="$(ldd "$file")"
    printf '%s\n' "$deps"
    if grep -q 'not found' <<< "$deps"; then exit 1; fi
    # libpq must resolve to the packaged copy, never to the builder's system.
    if grep -E 'libpq\.so.*=>' <<< "$deps" | grep -Fv -e "$RUNTIME/bin/../lib/" -e "$RUNTIME/lib/" ; then exit 1; fi
  done
fi

# Test the relocated executables even if the build-time prefix is unavailable.
mv "$PREFIX" "$WORK/install-not-on-runtime-path"
"$RUNTIME/bin/postgres" --version
"$RUNTIME/bin/initdb" --version
"$RUNTIME/bin/pg_ctl" --version
"$RUNTIME/bin/pg_isready" --version
# initdb dynamically loads dict_snowball and other files not covered by ldd/otool.
"$RUNTIME/bin/initdb" -D "$WORK/bootstrap-probe" --no-sync --auth=trust \
  --encoding=UTF8 --locale-provider=builtin --builtin-locale=C.UTF-8

cd "$ROOT"
node --input-type=module - "$RUNTIME" "$PLATFORM" <<'NODE'
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PG_MAJOR, PG_VERSION, PGVECTOR_VERSION, PG_RUNTIME_SCHEMA_VERSION } from './mcp-server/db/pg_versions.js';
const [root, platform] = process.argv.slice(2);
const digest = file => createHash('sha256').update(readFileSync(join(root, file))).digest('hex');
const vector = ['lib/vector.so', 'lib/vector.dylib'].find(file => existsSync(join(root, file)));
writeFileSync(join(root, 'runtime-manifest.json'), JSON.stringify({
  schemaVersion: PG_RUNTIME_SCHEMA_VERSION, platform, pgMajor: PG_MAJOR,
  pgVersion: PG_VERSION, pgvectorVersion: PGVECTOR_VERSION,
  postgresExeSha256: digest('bin/postgres'), vectorExtensionSha256: digest(vector),
  builtAt: new Date().toISOString(),
}, null, 2) + '\n');
NODE

if find "$RUNTIME" -type l | grep .; then echo "Runtime contains a symbolic link" >&2; exit 1; fi
file="pg-runtime-$PLATFORM.tar.gz"
tar -czf "$DEST/$file" -C "$RUNTIME" .
(cd "$DEST" && shasum -a 256 "$file" > "$file.sha256")
