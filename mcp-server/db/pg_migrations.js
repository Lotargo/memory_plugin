function assertSafeSchema(schema = "public") {
  const s = String(schema || "public").trim();
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(s)) {
    throw new Error(`Invalid PostgreSQL schema identifier: ${s}`);
  }
  return `"${s}"`;
}

const PG_MIGRATIONS = [
  {
    version: 1,
    name: "001_initial_postgres_rag_schema",
    up: async (tx) => {
      const q = assertSafeSchema(tx?.schema || "public");
      await tx.exec(`
        CREATE TABLE IF NOT EXISTS ${q}."project_identities" (
          key TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          primary_remote TEXT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ${q}."project_aliases" (
          alias TEXT PRIMARY KEY,
          identity_key TEXT NOT NULL REFERENCES ${q}."project_identities"(key) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          created_at BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_project_aliases_identity ON ${q}."project_aliases"(identity_key);

        CREATE TABLE IF NOT EXISTS ${q}."documents" (
          id TEXT PRIMARY KEY,
          path TEXT UNIQUE NOT NULL,
          blob_hash TEXT NOT NULL,
          title TEXT,
          checksum TEXT NOT NULL,
          toc_json TEXT,
          metadata_json TEXT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS ${q}."sections" (
          id TEXT PRIMARY KEY,
          doc_id TEXT NOT NULL REFERENCES ${q}."documents"(id) ON DELETE CASCADE,
          heading TEXT,
          breadcrumbs TEXT,
          content TEXT NOT NULL,
          token_count INTEGER NOT NULL,
          hierarchy_path public.ltree
        );
        CREATE INDEX IF NOT EXISTS idx_sections_doc_id ON ${q}."sections"(doc_id);
        CREATE INDEX IF NOT EXISTS idx_sections_hierarchy_path ON ${q}."sections" USING GIST (hierarchy_path);

        CREATE TABLE IF NOT EXISTS ${q}."medium_chunks" (
          id TEXT PRIMARY KEY,
          section_id TEXT NOT NULL REFERENCES ${q}."sections"(id) ON DELETE CASCADE,
          doc_id TEXT NOT NULL REFERENCES ${q}."documents"(id) ON DELETE CASCADE,
          content TEXT NOT NULL,
          block_type TEXT NOT NULL,
          token_count INTEGER NOT NULL,
          created_at BIGINT
        );
        CREATE INDEX IF NOT EXISTS idx_medium_chunks_doc_id ON ${q}."medium_chunks"(doc_id);
        CREATE INDEX IF NOT EXISTS idx_medium_chunks_section_id ON ${q}."medium_chunks"(section_id);

        CREATE TABLE IF NOT EXISTS ${q}."micro_chunks" (
          id TEXT PRIMARY KEY,
          section_id TEXT NOT NULL REFERENCES ${q}."sections"(id) ON DELETE CASCADE,
          doc_id TEXT NOT NULL REFERENCES ${q}."documents"(id) ON DELETE CASCADE,
          content TEXT NOT NULL,
          breadcrumbs TEXT NOT NULL DEFAULT '',
          vector BYTEA NOT NULL DEFAULT ''::bytea,
          embedding public.vector,
          token_count INTEGER NOT NULL,
          medium_id TEXT REFERENCES ${q}."medium_chunks"(id) ON DELETE CASCADE,
          retrieval_policy TEXT NOT NULL DEFAULT 'micro_chunk',
          policy_source_id TEXT,
          fts_ru tsvector GENERATED ALWAYS AS (
            to_tsvector('russian', coalesce(breadcrumbs, '') || ' ' || coalesce(content, ''))
          ) STORED,
          fts_en tsvector GENERATED ALWAYS AS (
            to_tsvector('english', coalesce(breadcrumbs, '') || ' ' || coalesce(content, ''))
          ) STORED
        );
        CREATE INDEX IF NOT EXISTS idx_micro_chunks_doc_id ON ${q}."micro_chunks"(doc_id);
        CREATE INDEX IF NOT EXISTS idx_micro_chunks_section_id ON ${q}."micro_chunks"(section_id);
        CREATE INDEX IF NOT EXISTS idx_micro_chunks_medium_id ON ${q}."micro_chunks"(medium_id);
        CREATE INDEX IF NOT EXISTS idx_micro_chunks_retrieval_policy ON ${q}."micro_chunks"(retrieval_policy);
        CREATE INDEX IF NOT EXISTS idx_micro_chunks_fts_ru ON ${q}."micro_chunks" USING GIN (fts_ru);
        CREATE INDEX IF NOT EXISTS idx_micro_chunks_fts_en ON ${q}."micro_chunks" USING GIN (fts_en);
        CREATE INDEX IF NOT EXISTS idx_micro_chunks_content_trgm ON ${q}."micro_chunks" USING GIN (content public.gin_trgm_ops);
        CREATE INDEX IF NOT EXISTS idx_micro_chunks_embedding_hnsw_384
          ON ${q}."micro_chunks" USING hnsw ((embedding::public.vector(384)) public.vector_cosine_ops)
          WHERE embedding IS NOT NULL AND public.vector_dims(embedding) = 384;

        CREATE TABLE IF NOT EXISTS ${q}."document_scopes" (
          doc_id TEXT NOT NULL REFERENCES ${q}."documents"(id) ON DELETE CASCADE,
          scope_key TEXT NOT NULL,
          created_at BIGINT NOT NULL,
          PRIMARY KEY (doc_id, scope_key)
        );
        CREATE INDEX IF NOT EXISTS idx_document_scopes_scope ON ${q}."document_scopes"(scope_key, doc_id);

        CREATE TABLE IF NOT EXISTS ${q}."knowledge_links" (
          id TEXT PRIMARY KEY,
          fact_key TEXT NOT NULL,
          fact_text TEXT NOT NULL,
          doc_id TEXT NOT NULL REFERENCES ${q}."documents"(id) ON DELETE CASCADE,
          section_id TEXT,
          start_line INTEGER,
          end_line INTEGER,
          relation_type TEXT NOT NULL DEFAULT 'LINKS_TO',
          metadata_json TEXT,
          created_at BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_knowledge_links_fact_key ON ${q}."knowledge_links"(fact_key);
        CREATE INDEX IF NOT EXISTS idx_knowledge_links_doc_id ON ${q}."knowledge_links"(doc_id);

        CREATE TABLE IF NOT EXISTS ${q}."graph_nodes" (
          id TEXT PRIMARY KEY,
          scope_key TEXT NOT NULL DEFAULT 'global',
          node_type TEXT NOT NULL,
          label TEXT NOT NULL DEFAULT '',
          doc_id TEXT REFERENCES ${q}."documents"(id) ON DELETE CASCADE,
          metadata_json TEXT,
          embedding public.vector,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_graph_nodes_scope_type ON ${q}."graph_nodes"(scope_key, node_type);
        CREATE INDEX IF NOT EXISTS idx_graph_nodes_doc_id ON ${q}."graph_nodes"(doc_id);
        CREATE INDEX IF NOT EXISTS idx_graph_nodes_label_trgm ON ${q}."graph_nodes" USING GIN (label public.gin_trgm_ops);
        CREATE INDEX IF NOT EXISTS idx_graph_nodes_embedding_hnsw_384
          ON ${q}."graph_nodes" USING hnsw ((embedding::public.vector(384)) public.vector_cosine_ops)
          WHERE embedding IS NOT NULL AND public.vector_dims(embedding) = 384;

        CREATE TABLE IF NOT EXISTS ${q}."graph_edges" (
          source_id TEXT NOT NULL,
          target_id TEXT NOT NULL,
          relation_type TEXT NOT NULL,
          weight DOUBLE PRECISION NOT NULL DEFAULT 1.0,
          metadata_json TEXT,
          created_at BIGINT,
          PRIMARY KEY (source_id, target_id, relation_type)
        );
        CREATE INDEX IF NOT EXISTS idx_graph_edges_source ON ${q}."graph_edges"(source_id, relation_type);
        CREATE INDEX IF NOT EXISTS idx_graph_edges_target ON ${q}."graph_edges"(target_id, relation_type);

        CREATE TABLE IF NOT EXISTS ${q}."rag_document_tombstones" (
          doc_id TEXT PRIMARY KEY,
          path TEXT,
          deleted_at BIGINT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_rag_tombstones_path ON ${q}."rag_document_tombstones"(path);

        CREATE TABLE IF NOT EXISTS ${q}."sync_state" (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at BIGINT NOT NULL
        );
      `);
    },
  },
];

export const LATEST_PG_SCHEMA_VERSION = PG_MIGRATIONS[PG_MIGRATIONS.length - 1].version;

export async function ensurePgExtensions(db) {
  for (const ext of ["vector", "pg_trgm", "ltree"]) {
    const installed = await db.get("SELECT 1 FROM pg_extension WHERE extname = $1", [ext]);
    if (!installed) {
      await db.exec(`CREATE EXTENSION IF NOT EXISTS ${ext} SCHEMA public;`);
    }
  }
}

export async function runPgMigrations(db) {
  await db.withTransaction(async (tx) => {
    const q = assertSafeSchema(tx?.schema || "public");
    await tx.advisoryLock("memory_agent:pg_migrations");
    await ensurePgExtensions(tx);
    await tx.exec(`
      CREATE TABLE IF NOT EXISTS ${q}."schema_migrations" (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at BIGINT NOT NULL
      );
    `);

    const appliedRows = await tx.all(`SELECT version FROM ${q}."schema_migrations" ORDER BY version ASC`);
    const applied = new Set(appliedRows.map((r) => Number(r.version)));

    for (const migration of PG_MIGRATIONS) {
      if (applied.has(migration.version)) continue;
      await migration.up(tx);
      await tx.run(
        `INSERT INTO ${q}."schema_migrations" (version, name, applied_at) VALUES ($1, $2, $3) ON CONFLICT (version) DO NOTHING`,
        [migration.version, migration.name, Date.now()]
      );
    }
  });
}

export async function hasPgKnowledgeSchema(db) {
  const schema = String(db?.schema || "").trim();
  const row = schema && /^[a-z_][a-z0-9_]{0,62}$/.test(schema)
    ? await db.get(
        `SELECT 1 AS present
         FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = 'knowledge_operations'
         LIMIT 1`,
        [schema]
      )
    : await db.get(
        `SELECT 1 AS present
         FROM information_schema.tables
         WHERE table_schema = current_schema() AND table_name = 'knowledge_operations'
         LIMIT 1`
      );
  return Boolean(row);
}

export async function createPgKnowledgeSchema(tx) {
  if (await hasPgKnowledgeSchema(tx)) return;
  const q = assertSafeSchema(tx?.schema || "public");

  await tx.exec(`
    ALTER TABLE ${q}."documents"
      ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS content_revision INTEGER NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS index_revision INTEGER NOT NULL DEFAULT 1;

    ALTER TABLE ${q}."knowledge_links"
      ADD COLUMN IF NOT EXISTS fact_id TEXT,
      ADD COLUMN IF NOT EXISTS revision INTEGER NOT NULL DEFAULT 1,
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'needs_review',
      ADD COLUMN IF NOT EXISTS source_revision INTEGER;

    CREATE TABLE IF NOT EXISTS ${q}."knowledge_scope_revisions" (
      scope_key TEXT PRIMARY KEY,
      generation INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ${q}."knowledge_operations" (
      id TEXT PRIMARY KEY,
      journal_hash TEXT NOT NULL,
      committed_at BIGINT NOT NULL
    );

    INSERT INTO ${q}."knowledge_scope_revisions" (scope_key, generation)
    SELECT DISTINCT scope_key, 1 FROM ${q}."document_scopes"
    ON CONFLICT (scope_key) DO NOTHING;

    CREATE OR REPLACE FUNCTION ${q}."knowledge_document_revision_fn"() RETURNS TRIGGER
    LANGUAGE plpgsql SET search_path = '' AS $$
    BEGIN
      IF current_setting('memory.skip_revision_triggers', true) = 'on' THEN
        RETURN NEW;
      END IF;
      IF NEW.revision = OLD.revision AND NEW.revision >= 0 THEN
        NEW.revision := OLD.revision + 1;
        IF NEW.blob_hash IS DISTINCT FROM OLD.blob_hash OR NEW.checksum IS DISTINCT FROM OLD.checksum THEN
          NEW.content_revision := OLD.content_revision + 1;
        END IF;
      END IF;
      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS knowledge_document_revision ON ${q}."documents";
    CREATE TRIGGER knowledge_document_revision
      BEFORE UPDATE ON ${q}."documents"
      FOR EACH ROW
      EXECUTE FUNCTION ${q}."knowledge_document_revision_fn"();

    CREATE OR REPLACE FUNCTION ${q}."knowledge_link_revision_fn"() RETURNS TRIGGER
    LANGUAGE plpgsql SET search_path = '' AS $$
    BEGIN
      IF current_setting('memory.skip_revision_triggers', true) = 'on' THEN
        RETURN NEW;
      END IF;
      IF NEW.revision = OLD.revision AND NEW.revision >= 0 THEN
        NEW.revision := OLD.revision + 1;
      END IF;
      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS knowledge_link_revision ON ${q}."knowledge_links";
    CREATE TRIGGER knowledge_link_revision
      BEFORE UPDATE ON ${q}."knowledge_links"
      FOR EACH ROW
      EXECUTE FUNCTION ${q}."knowledge_link_revision_fn"();

    CREATE OR REPLACE FUNCTION ${q}."knowledge_scope_added_fn"() RETURNS TRIGGER
    LANGUAGE plpgsql SET search_path = '' AS $$
    BEGIN
      IF current_setting('memory.skip_revision_triggers', true) = 'on' THEN
        RETURN NEW;
      END IF;
      INSERT INTO ${q}."knowledge_scope_revisions" (scope_key, generation)
      VALUES (NEW.scope_key, 1)
      ON CONFLICT (scope_key) DO UPDATE SET generation = ${q}."knowledge_scope_revisions".generation + 1;

      UPDATE ${q}."documents" SET revision = revision + 1 WHERE id = NEW.doc_id;
      RETURN NEW;
    END;
    $$;

    DROP TRIGGER IF EXISTS knowledge_scope_added ON ${q}."document_scopes";
    CREATE TRIGGER knowledge_scope_added
      AFTER INSERT ON ${q}."document_scopes"
      FOR EACH ROW
      EXECUTE FUNCTION ${q}."knowledge_scope_added_fn"();

    CREATE OR REPLACE FUNCTION ${q}."knowledge_scope_removed_fn"() RETURNS TRIGGER
    LANGUAGE plpgsql SET search_path = '' AS $$
    BEGIN
      IF current_setting('memory.skip_revision_triggers', true) = 'on' THEN
        RETURN OLD;
      END IF;
      INSERT INTO ${q}."knowledge_scope_revisions" (scope_key, generation)
      VALUES (OLD.scope_key, 1)
      ON CONFLICT (scope_key) DO UPDATE SET generation = ${q}."knowledge_scope_revisions".generation + 1;

      UPDATE ${q}."documents" SET revision = revision + 1 WHERE id = OLD.doc_id;
      RETURN OLD;
    END;
    $$;

    DROP TRIGGER IF EXISTS knowledge_scope_removed ON ${q}."document_scopes";
    CREATE TRIGGER knowledge_scope_removed
      AFTER DELETE ON ${q}."document_scopes"
      FOR EACH ROW
      EXECUTE FUNCTION ${q}."knowledge_scope_removed_fn"();

    CREATE OR REPLACE FUNCTION ${q}."knowledge_index_change_fn"() RETURNS TRIGGER
    LANGUAGE plpgsql SET search_path = '' AS $$
    DECLARE
      target_doc_id TEXT;
    BEGIN
      IF current_setting('memory.skip_revision_triggers', true) = 'on' THEN
        RETURN COALESCE(NEW, OLD);
      END IF;
      target_doc_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.doc_id ELSE NEW.doc_id END;
      UPDATE ${q}."documents"
        SET revision = revision + 1,
            index_revision = index_revision + 1
        WHERE id = target_doc_id;
      RETURN COALESCE(NEW, OLD);
    END;
    $$;

    DROP TRIGGER IF EXISTS knowledge_sections_insert ON ${q}."sections";
    CREATE TRIGGER knowledge_sections_insert AFTER INSERT ON ${q}."sections" FOR EACH ROW EXECUTE FUNCTION ${q}."knowledge_index_change_fn"();
    DROP TRIGGER IF EXISTS knowledge_sections_update ON ${q}."sections";
    CREATE TRIGGER knowledge_sections_update AFTER UPDATE ON ${q}."sections" FOR EACH ROW EXECUTE FUNCTION ${q}."knowledge_index_change_fn"();
    DROP TRIGGER IF EXISTS knowledge_sections_delete ON ${q}."sections";
    CREATE TRIGGER knowledge_sections_delete AFTER DELETE ON ${q}."sections" FOR EACH ROW EXECUTE FUNCTION ${q}."knowledge_index_change_fn"();

    DROP TRIGGER IF EXISTS knowledge_medium_chunks_insert ON ${q}."medium_chunks";
    CREATE TRIGGER knowledge_medium_chunks_insert AFTER INSERT ON ${q}."medium_chunks" FOR EACH ROW EXECUTE FUNCTION ${q}."knowledge_index_change_fn"();
    DROP TRIGGER IF EXISTS knowledge_medium_chunks_update ON ${q}."medium_chunks";
    CREATE TRIGGER knowledge_medium_chunks_update AFTER UPDATE ON ${q}."medium_chunks" FOR EACH ROW EXECUTE FUNCTION ${q}."knowledge_index_change_fn"();
    DROP TRIGGER IF EXISTS knowledge_medium_chunks_delete ON ${q}."medium_chunks";
    CREATE TRIGGER knowledge_medium_chunks_delete AFTER DELETE ON ${q}."medium_chunks" FOR EACH ROW EXECUTE FUNCTION ${q}."knowledge_index_change_fn"();

    DROP TRIGGER IF EXISTS knowledge_micro_chunks_insert ON ${q}."micro_chunks";
    CREATE TRIGGER knowledge_micro_chunks_insert AFTER INSERT ON ${q}."micro_chunks" FOR EACH ROW EXECUTE FUNCTION ${q}."knowledge_index_change_fn"();
    DROP TRIGGER IF EXISTS knowledge_micro_chunks_update ON ${q}."micro_chunks";
    CREATE TRIGGER knowledge_micro_chunks_update AFTER UPDATE ON ${q}."micro_chunks" FOR EACH ROW EXECUTE FUNCTION ${q}."knowledge_index_change_fn"();
    DROP TRIGGER IF EXISTS knowledge_micro_chunks_delete ON ${q}."micro_chunks";
    CREATE TRIGGER knowledge_micro_chunks_delete AFTER DELETE ON ${q}."micro_chunks" FOR EACH ROW EXECUTE FUNCTION ${q}."knowledge_index_change_fn"();
  `);
}
