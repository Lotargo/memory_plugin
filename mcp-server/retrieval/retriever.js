import { getDatabase } from "../db/database.js";
import { normalizeBigIntForJson, runBoundedRead } from "../db/pg_database.js";
import { embedText, embedBatch, rerankHits } from "../ml/model_manager.js";
import { getConfig } from "../config/config_manager.js";
import { floatArrayToVectorLiteral } from "../db/pg_vectors.js";

function extractLexicalTerms(query) {
  if (!query) return [];
  const cleaned = String(query).replace(/[^a-zA-Z0-9_\u0400-\u04FF\s]/g, " ").trim();
  return cleaned.split(/\s+/).filter((w) => w.length > 0);
}

export function sanitizeFtsQuery(query) {
  const words = extractLexicalTerms(query);
  if (words.length === 0) return "";
  return words.join(" OR ");
}

export function parseDocumentMetadata(value) {
  if (!value) return {};
  if (typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeRetrievedTags(tags) {
  if (Array.isArray(tags)) {
    return [...new Set(tags.map((tag) => String(tag).trim().toLowerCase()).filter(Boolean))].sort();
  }
  if (typeof tags === "string") {
    return [...new Set(tags.split(",").map((tag) => tag.trim().toLowerCase()).filter(Boolean))].sort();
  }
  return [];
}

export async function bm25Search(db, query, limit = 30, scopeKeys = null) {
  const terms = extractLexicalTerms(query);
  if (terms.length === 0) return [];

  const scoped = Array.isArray(scopeKeys) && scopeKeys.length > 0;
  const params = [terms];
  let scopeClause = "";
  if (scoped) {
    params.push(scopeKeys);
    scopeClause = `AND EXISTS (
      SELECT 1 FROM document_scopes scoped_ds
      WHERE scoped_ds.doc_id = m.doc_id
        AND scoped_ds.scope_key = ANY($2::text[])
    )`;
  }
  params.push(Math.max(1, Number(limit) || 30));
  const limitIdx = params.length;

  const rows = await db.all(
    `WITH q AS (
       SELECT
         (SELECT string_agg('(' || q_txt || ')', ' | ') FROM (
           SELECT nullif(plainto_tsquery('russian', w)::text, '') AS q_txt
           FROM unnest($1::text[]) AS w
         ) t WHERE q_txt IS NOT NULL)::tsquery AS q_ru,
         (SELECT string_agg('(' || q_txt || ')', ' | ') FROM (
           SELECT nullif(plainto_tsquery('english', w)::text, '') AS q_txt
           FROM unnest($1::text[]) AS w
         ) t WHERE q_txt IS NOT NULL)::tsquery AS q_en
     )
     SELECT
       m.id,
       m.content,
       COALESCE(NULLIF(m.breadcrumbs, ''), s.breadcrumbs, '') AS breadcrumbs,
       GREATEST(
         CASE WHEN q.q_ru IS NOT NULL THEN ts_rank_cd(m.fts_ru, q.q_ru, 32) ELSE 0 END,
         CASE WHEN q.q_en IS NOT NULL THEN ts_rank_cd(m.fts_en, q.q_en, 32) ELSE 0 END
       ) AS raw_rank
     FROM micro_chunks m
     LEFT JOIN sections s ON s.id = m.section_id AND s.doc_id = m.doc_id
     CROSS JOIN q
     WHERE (
       (q.q_ru IS NOT NULL AND m.fts_ru @@ q.q_ru)
       OR (q.q_en IS NOT NULL AND m.fts_en @@ q.q_en)
     )
     ${scopeClause}
     ORDER BY raw_rank DESC, m.id ASC
     LIMIT $${limitIdx};`,
    params
  );
  return rows.map((r, i) => ({
    id: r.id,
    content: r.content,
    breadcrumbs: r.breadcrumbs,
    bm25_rank: i + 1,
    fts_rank: -Number(r.raw_rank || 0),
  }));
}

// Normalize whatever the active driver hands back for a BLOB column into a
// Uint8Array view. Keep null/undefined as null for unit test contracts.
export function toVectorBytes(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return new Uint8Array(Buffer.from(value, "base64"));
  if (value instanceof Uint8Array) return value; // covers Buffer too
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (value.type === "Buffer" && Array.isArray(value.data)) return new Uint8Array(value.data);
  if (Array.isArray(value)) return new Uint8Array(value);
  return null;
}

export async function vectorSearch(db, queryVector, limit = 30, minSim = 0.25, scopeKeys = null, queryModel = null, scanLimitOverride = null) {
  if (!queryVector || queryVector.length === 0) return [];

  const vectorDim = queryVector.length;
  if (!Number.isInteger(vectorDim) || vectorDim < 1) return [];

  let queryLiteral;
  try {
    queryLiteral = floatArrayToVectorLiteral(queryVector);
  } catch {
    return [];
  }

  const activeConfig = getConfig();
  const expectedModel = queryModel || activeConfig.embeddingModel || "Xenova/multilingual-e5-small";
  const scanLimit = scanLimitOverride === null ? Number(activeConfig.vectorScanLimit) || 0 : Number(scanLimitOverride);
  const scoped = Array.isArray(scopeKeys) && scopeKeys.length > 0;

  const distExpr = vectorDim <= 2000
    ? `(m.embedding::vector(${vectorDim})) <=> ($1::vector(${vectorDim}))`
    : `m.embedding <=> $1::vector`;

  const baseParams = [queryLiteral];
  let scopeClause = "";
  if (scoped) {
    baseParams.push(scopeKeys);
    scopeClause = `AND EXISTS (
      SELECT 1 FROM document_scopes scoped_ds
      WHERE scoped_ds.doc_id = m.doc_id
        AND scoped_ds.scope_key = ANY($2::text[])
    )`;
  }

  const runVectorQuery = async (fetchLimit) => {
    const params = [...baseParams, fetchLimit];
    const limitIdx = params.length;
    return db.all(
      `SELECT
         m.id,
         m.section_id,
         m.doc_id,
         m.content,
         COALESCE(NULLIF(m.breadcrumbs, ''), s.breadcrumbs, '') AS breadcrumbs,
         d.metadata_json,
         (1 - (${distExpr})) AS cosine_sim
       FROM micro_chunks m
       JOIN sections s ON m.section_id = s.id AND s.doc_id = m.doc_id
       JOIN documents d ON d.id = m.doc_id
       WHERE m.embedding IS NOT NULL
         AND vector_dims(m.embedding) = ${vectorDim}
         ${scopeClause}
       ORDER BY ${distExpr} ASC
       LIMIT $${limitIdx};`,
      params
    );
  };

  const filterRows = (rows) => {
    const scored = [];
    let skippedByProvenance = 0;
    for (const r of rows) {
      const provenance = parseDocumentMetadata(r.metadata_json).embedding_provenance;
      if (provenance && (provenance.model !== expectedModel || provenance.dimension !== vectorDim)) {
        skippedByProvenance++;
        continue;
      }
      const rawSim = Number(r.cosine_sim);
      if (!Number.isFinite(rawSim)) continue;
      const sim = Math.max(-1, Math.min(1, rawSim));
      if (sim >= minSim) {
        scored.push({
          id: r.id,
          section_id: r.section_id,
          doc_id: r.doc_id,
          content: r.content,
          breadcrumbs: r.breadcrumbs,
          cosine_sim: sim,
        });
      }
    }
    return { scored, skippedByProvenance };
  };

  const targetLimit = Math.max(1, Number(limit) || 30);
  const initialLimit = scanLimit > 0 ? scanLimit : Math.max(targetLimit * 5, 200);
  let rows = await runVectorQuery(initialLimit);
  let { scored, skippedByProvenance } = filterRows(rows);

  if (rows.length === initialLimit && scanLimit === 0 && skippedByProvenance > 0 && scored.length < targetLimit) {
    rows = await runVectorQuery(10000);
    ({ scored } = filterRows(rows));
  }

  scored.sort((a, b) => b.cosine_sim - a.cosine_sim);
  const top = scored.slice(0, targetLimit);

  return top.map((item, idx) => ({
    ...item,
    vector_rank: idx + 1,
  }));
}

export function rrfFusion(bm25Hits, vectorHits, k = 60, scoreThreshold = 0.01) {
  const scoreMap = new Map();

  bm25Hits.forEach((hit) => {
    const existing = scoreMap.get(hit.id) || {
      id: hit.id,
      content: hit.content,
      breadcrumbs: hit.breadcrumbs,
      rrf_score: 0,
      bm25_rank: null,
      vector_rank: null,
    };
    existing.bm25_rank = hit.bm25_rank;
    existing.rrf_score += 1.0 / (k + hit.bm25_rank);
    scoreMap.set(hit.id, existing);
  });

  vectorHits.forEach((hit) => {
    const existing = scoreMap.get(hit.id) || {
      id: hit.id,
      content: hit.content,
      breadcrumbs: hit.breadcrumbs,
      rrf_score: 0,
      bm25_rank: null,
      vector_rank: null,
    };
    existing.vector_rank = hit.vector_rank;
    existing.cosine_sim = hit.cosine_sim;
    existing.rrf_score += 1.0 / (k + hit.vector_rank);
    scoreMap.set(hit.id, existing);
  });

  const merged = Array.from(scoreMap.values()).map((item) => ({
    ...item,
    score: item.rrf_score,
  }));
  merged.sort((a, b) => b.rrf_score - a.rrf_score);

  return merged.filter((item) => item.rrf_score >= scoreThreshold);
}

export function rsfFusion(bm25Hits, vectorHits, alpha = 0.5, scoreThreshold = 0.01) {
  const scoreMap = new Map();

  let minFts = Infinity;
  let maxFts = -Infinity;
  bm25Hits.forEach((hit) => {
    const r = hit.fts_rank !== undefined ? hit.fts_rank : -hit.bm25_rank;
    if (r < minFts) minFts = r;
    if (r > maxFts) maxFts = r;
  });

  let minSim = Infinity;
  let maxSim = -Infinity;
  vectorHits.forEach((hit) => {
    const sim = hit.cosine_sim || 0;
    if (sim < minSim) minSim = sim;
    if (sim > maxSim) maxSim = sim;
  });

  bm25Hits.forEach((hit) => {
    const r = hit.fts_rank !== undefined ? hit.fts_rank : -hit.bm25_rank;
    let normLexical = 1.0;
    if (maxFts > minFts) {
      normLexical = (maxFts - r) / (maxFts - minFts);
    }
    scoreMap.set(hit.id, {
      id: hit.id,
      content: hit.content,
      breadcrumbs: hit.breadcrumbs,
      bm25_rank: hit.bm25_rank,
      vector_rank: null,
      cosine_sim: null,
      norm_lexical: normLexical,
      norm_semantic: 0.0,
    });
  });

  vectorHits.forEach((hit) => {
    const existing = scoreMap.get(hit.id) || {
      id: hit.id,
      content: hit.content,
      breadcrumbs: hit.breadcrumbs,
      bm25_rank: null,
      vector_rank: null,
      cosine_sim: hit.cosine_sim,
      norm_lexical: 0.0,
      norm_semantic: 0.0,
    };
    existing.vector_rank = hit.vector_rank;
    existing.cosine_sim = hit.cosine_sim;

    let normSemantic = hit.cosine_sim || 0;
    if (maxSim > minSim) {
      normSemantic = (hit.cosine_sim - minSim) / (maxSim - minSim);
    }
    existing.norm_semantic = normSemantic;

    scoreMap.set(hit.id, existing);
  });

  const merged = Array.from(scoreMap.values()).map((item) => {
    const rsfScore = alpha * item.norm_semantic + (1.0 - alpha) * item.norm_lexical;
    return {
      ...item,
      rsf_score: rsfScore,
      score: rsfScore,
    };
  });

  merged.sort((a, b) => b.rsf_score - a.rsf_score);
  return merged.filter((item) => item.rsf_score >= scoreThreshold);
}

/**
 * Execute multiple hybrid queries in a single batch.
 * Optimizes ONNX inference by embedding all queries in one pass.
 * Each query still gets independent BM25 + vector search + fusion.
 *
 * @param {string[]} queries - Array of query strings
 * @param {object} options - Same as hybridQuery, applied to all queries
 * @returns {Promise<Array<Array>>} - Array of result arrays (one per query)
 */
export async function batchHybridQuery(queries, options = {}) {
  if (!Array.isArray(queries) || queries.length === 0) return [];

  const {
    limit = 5,
    scoreThreshold = 0.01,
    customDb = null,
    includeGraphContext = true,
    fusionAlgorithm = null,
    alpha = null,
    embeddingModel = null,
    rerankerModel = null,
    rerankerEnabled = null,
    rerankerTopN = null,
    instruction = null,
    generateEmbeddings = true,
    policyExpansion = null,
    scopeKeys = null,
  } = options;

  const db = customDb || await getDatabase();
  const activeConfig = getConfig();

  const algo = fusionAlgorithm || activeConfig.fusionAlgorithm || "rsf";
  const alphaWeight = alpha !== null && alpha !== undefined ? alpha : (activeConfig.alpha ?? 0.5);
  const embModel = embeddingModel || activeConfig.embeddingModel || "Xenova/multilingual-e5-small";
  const usePolicyExpansion = policyExpansion !== null && policyExpansion !== undefined ? policyExpansion : (activeConfig.policyExpansion ?? true);
  const useReranker = rerankerEnabled !== null ? rerankerEnabled : (activeConfig.rerankerEnabled ?? false);
  const useRerankerTopN = rerankerTopN !== null && rerankerTopN !== undefined ? rerankerTopN : (activeConfig.rerankerTopN ?? 20);

  // Batch embed all queries in one ONNX pass (major latency saving)
  const queryVectors = generateEmbeddings
    ? await embedBatch(queries.map((q) => q), true, embModel, null, instruction)
    : queries.map(() => null);

  // Execute all queries in parallel (BM25 + vector search are independent per query)
  const results = await Promise.all(
    queries.map((query, i) =>
      hybridQuery({
        query,
        limit,
        scoreThreshold,
        customDb: db,
        includeGraphContext,
        fusionAlgorithm: algo,
        alpha: alphaWeight,
        embeddingModel: embModel,
        rerankerModel,
        rerankerEnabled: useReranker,
        rerankerTopN: useRerankerTopN,
        instruction,
        generateEmbeddings,
        policyExpansion: usePolicyExpansion,
        scopeKeys,
        _precomputedVector: queryVectors[i] || null,
      })
    )
  );

  return results;
}

export async function hybridQuery({
  query,
  limit = 5,
  scoreThreshold = 0.01,
  customDb = null,
  includeGraphContext = true,
  fusionAlgorithm = null,
  alpha = null,
  embeddingModel = null,
  rerankerModel = null,
  rerankerEnabled = null,
  rerankerTopN = null,
  instruction = null,
  generateEmbeddings = true,
  policyExpansion = null, // null = use config default
  scopeKeys = null, // null = all documents; tool surfaces pass global/current-project keys
  vectorScanLimit = null,
  _precomputedVector = null, // internal: skip embedText if batch already computed
}) {
  const db = customDb || await getDatabase();
  const activeConfig = getConfig();

  // If embeddings are disabled (e.g. fast/offline test mode or model not cached),
  // fall back to pure lexical search instead of attempting to load the model.
  if (generateEmbeddings === false) {
    fusionAlgorithm = "lexical_only";
  }

  const algo = fusionAlgorithm || activeConfig.fusionAlgorithm || "rsf";
  const alphaWeight = alpha !== null && alpha !== undefined ? alpha : (activeConfig.alpha ?? 0.5);
  const embModel = embeddingModel || activeConfig.embeddingModel || "Xenova/multilingual-e5-small";
  const useReranker = rerankerEnabled !== null ? rerankerEnabled : (activeConfig.rerankerEnabled ?? false);
  const rerankModelName = rerankerModel || activeConfig.rerankerModel || "SugoLabs/mmarco-mMiniLMv2-L12-H384-v1";
  const useRerankerTopN = rerankerTopN !== null && rerankerTopN !== undefined ? rerankerTopN : (activeConfig.rerankerTopN ?? 20);
  const usePolicyExpansion = policyExpansion !== null && policyExpansion !== undefined ? policyExpansion : (activeConfig.policyExpansion ?? true);

  // Precompute query embedding BEFORE opening the REPEATABLE READ database snapshot
  // so local ONNX inference never holds a PostgreSQL transaction/client open.
  const needsDense =
    generateEmbeddings !== false &&
    (algo === "semantic_only" ||
      algo === "vector_only" ||
      algo === "rrf" ||
      (algo !== "lexical_only" && algo !== "bm25_only"));
  const queryVector = needsDense
    ? _precomputedVector || (await embedText(query, true, embModel, null, instruction))
    : null;

  const runSearch = async (exec) => {
    let fusedHits = [];

    if (algo === "lexical_only" || algo === "bm25_only") {
      const bm25Hits = await bm25Search(exec, query, limit * 4, scopeKeys);
      fusedHits = bm25Hits.map((hit) => ({
        ...hit,
        score: 1.0 / hit.bm25_rank,
      }));
    } else if (algo === "semantic_only" || algo === "vector_only") {
      const vectorHits = await vectorSearch(exec, queryVector, limit * 4, 0.10, scopeKeys, embModel, vectorScanLimit);
      fusedHits = vectorHits.map((hit) => ({
        ...hit,
        score: hit.cosine_sim,
      }));
    } else if (algo === "rrf") {
      const bm25Hits = await bm25Search(exec, query, 30, scopeKeys);
      const vectorHits = await vectorSearch(exec, queryVector, 30, 0.10, scopeKeys, embModel, vectorScanLimit);
      fusedHits = rrfFusion(bm25Hits, vectorHits, 60, scoreThreshold);
    } else {
      // Default: RSF
      const bm25Hits = await bm25Search(exec, query, 30, scopeKeys);
      const vectorHits = await vectorSearch(exec, queryVector, 30, 0.10, scopeKeys, embModel, vectorScanLimit);
      fusedHits = rsfFusion(bm25Hits, vectorHits, alphaWeight, scoreThreshold);
    }

    if (useReranker && rerankModelName !== "none") {
      fusedHits = await rerankHits(query, fusedHits, rerankModelName, { topN: useRerankerTopN });
    }

    // Parent-Child Rollup: Deduplicate hits sharing the same medium_id or section_id to prevent noise.
    // Policy chunks (table_summary, code_signature) get a distinct parent key so they coexist
    // with micro_chunks that share the same medium_id — otherwise BM25 would lose raw rows.
    const parentDeduplicatedHits = [];
    if (fusedHits.length > 0) {
      const hitIds = fusedHits.map((h) => h.id);
      const rows = await exec.all(
        `SELECT id, medium_id, section_id, retrieval_policy, policy_source_id
         FROM micro_chunks
         WHERE id = ANY($1::text[])`,
        [hitIds]
      );
      const parentMap = new Map(rows.map((r) => [r.id, r]));

      const seenParents = new Set();
      for (const hit of fusedHits) {
        const row = parentMap.get(hit.id);
        const isPolicy = usePolicyExpansion && (row?.retrieval_policy === "table_summary" || row?.retrieval_policy === "code_signature");
        const baseKey = row ? (row.medium_id || row.section_id) : hit.id;
        const parentKey = isPolicy ? `policy:${baseKey}` : `micro:${baseKey}`;
        if (!seenParents.has(parentKey)) {
          seenParents.add(parentKey);
          parentDeduplicatedHits.push({ ...hit, retrieval_policy: isPolicy ? row?.retrieval_policy : "micro_chunk", policy_source_id: isPolicy ? (row?.policy_source_id || null) : null });
        }
      }
    }

    // Policy-Based Deduplication: if multiple hits resolve to the same policy_source_id, keep only the highest-scored one
    // When policy expansion is disabled, skip — all chunks are already treated as micro_chunk
    const policyDeduplicatedHits = usePolicyExpansion
      ? (() => {
        const result = [];
        const seenPolicySources = new Set();
        for (const hit of parentDeduplicatedHits) {
          if (hit.policy_source_id && (hit.retrieval_policy === "table_summary" || hit.retrieval_policy === "code_signature")) {
            if (!seenPolicySources.has(hit.policy_source_id)) {
              seenPolicySources.add(hit.policy_source_id);
              result.push(hit);
            }
          } else {
            result.push(hit);
          }
        }
        return result;
      })()
      : parentDeduplicatedHits;

    const topHits = policyDeduplicatedHits.slice(0, limit);
    const results = [];

    if (topHits.length > 0) {
      const topIds = topHits.map((h) => h.id);
      const hasScopeFilter = Array.isArray(scopeKeys) && scopeKeys.length > 0;
      const detailParams = hasScopeFilter ? [topIds, scopeKeys] : [topIds];
      const detailScopeClause = hasScopeFilter
        ? `AND EXISTS (
            SELECT 1 FROM document_scopes scoped_ds
            WHERE scoped_ds.doc_id = m.doc_id
              AND scoped_ds.scope_key = ANY($2::text[])
          )`
        : "";
      const details = await exec.all(
        `SELECT m.id AS micro_id, m.doc_id AS doc_id, m.retrieval_policy, m.policy_source_id,
                s.id AS section_id, s.heading, s.breadcrumbs, s.content AS section_content,
                med.content AS medium_content,
                d.title AS doc_title, d.path AS doc_path, d.metadata_json,
                d.created_at AS doc_created_at, d.updated_at AS doc_updated_at
         FROM micro_chunks m
         JOIN sections s ON m.section_id = s.id AND s.doc_id = m.doc_id
         JOIN documents d ON m.doc_id = d.id
         LEFT JOIN medium_chunks med ON m.medium_id = med.id AND med.doc_id = m.doc_id AND med.section_id = m.section_id
         WHERE m.id = ANY($1::text[])
         ${detailScopeClause}`,
        detailParams
      );

      const detailMap = new Map(details.map((d) => [d.micro_id, d]));

      let symbolsBySection = new Map();
      if (includeGraphContext) {
        const sectionIds = [...new Set(details.map((d) => d.section_id).filter(Boolean))];
        if (sectionIds.length > 0) {
          const { getRelatedSymbolsBatch } = await import("../graph/graph_extractor.js");
          symbolsBySection = await getRelatedSymbolsBatch(exec, sectionIds);
        }
      }

      // Fetch full content for policy-based expansion (table_summary -> full table, code_signature -> full code)
      // When policy expansion is disabled, skip — snippets stay as micro_chunk content
      const policySourceIds = usePolicyExpansion
        ? details
          .filter((d) => d.policy_source_id && (d.retrieval_policy === "table_summary" || d.retrieval_policy === "code_signature"))
          .map((d) => d.policy_source_id)
        : [];
      const uniquePolicySourceIds = [...new Set(policySourceIds)];

      let expandedContentMap = new Map();
      if (uniquePolicySourceIds.length > 0) {
        const expandedRows = await exec.all(
          `SELECT id, doc_id, section_id, content, block_type
           FROM medium_chunks
           WHERE id = ANY($1::text[])`,
          [uniquePolicySourceIds]
        );
        expandedContentMap = new Map(expandedRows.map((r) => [r.id, r]));
      }

      for (const hit of topHits) {
        const detail = detailMap.get(hit.id);
        if (!detail) continue;

        const symbols = symbolsBySection.get(detail.section_id) || [];
        const metadata = parseDocumentMetadata(detail.metadata_json);
        const sourceType = metadata.source_type || (String(detail.doc_path || "").startsWith("memory://note/") ? "note" : null);
        const noteKind = sourceType === "note" ? (metadata.note_kind || "note") : null;
        const tags = normalizeRetrievedTags(metadata.tags);

        let snippet = hit.content;
        let paragraphContext = detail.medium_content || hit.content;

        const expanded = expandedContentMap.get(detail.policy_source_id);
        const expansionApplied = usePolicyExpansion &&
          ["table_summary", "code_signature"].includes(detail.retrieval_policy) &&
          expanded?.doc_id === detail.doc_id && expanded.section_id === detail.section_id;
        if (expansionApplied) {
          snippet = expanded.content;
          paragraphContext = expanded.content;
        }

        results.push({
          chunk_id: hit.id,
          doc_id: detail.doc_id,
          doc_title: detail.doc_title,
          doc_path: detail.doc_path,
          source_type: sourceType,
          note_kind: noteKind,
          tags,
          metadata,
          doc_created_at: normalizeBigIntForJson(detail.doc_created_at ?? null),
          doc_updated_at: normalizeBigIntForJson(detail.doc_updated_at ?? null),
          heading: detail.heading,
          breadcrumbs: detail.breadcrumbs,
          snippet,
          paragraph_context: paragraphContext,
          full_section_content: detail.section_content,
          bm25_rank: hit.bm25_rank ?? null, fts_rank: hit.fts_rank ?? null,
          policy_source_id: detail.policy_source_id ?? null, stored_retrieval_policy: detail.retrieval_policy ?? "UNKNOWN",
          fragment: {level:expansionApplied ? "medium" : "micro", chunkId:expansionApplied ? detail.policy_source_id : hit.id},
          score: parseFloat((hit.score || 0).toFixed(4)),
          rsf_score: hit.rsf_score ? parseFloat(hit.rsf_score.toFixed(4)) : null,
          rrf_score: hit.rrf_score ? parseFloat(hit.rrf_score.toFixed(4)) : null,
          cosine_sim: hit.cosine_sim != null ? parseFloat(hit.cosine_sim.toFixed(4)) : null,
          rerank_score: hit.rerank_score !== undefined && hit.rerank_score !== null
            ? parseFloat(Number(hit.rerank_score).toFixed(4))
            : null,
          defined_symbols: symbols,
          retrieval_policy: (usePolicyExpansion ? (detail.retrieval_policy || "micro_chunk") : "micro_chunk"),
        });
      }
    }

    return results;
  };

  if (db._client) return runSearch(db);
  return runBoundedRead(db, runSearch, { isolation: "REPEATABLE READ" });
}
