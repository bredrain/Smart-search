import crypto from "node:crypto";
import { config, openai, qdrant } from "./config.js";
import { track } from "./usage.js";

const EMBED_BATCH = 64;
const UPSERT_BATCH = 100;

export async function embed(texts) {
    const input = Array.isArray(texts) ? texts : [texts];
    const vectors = [];
    for (let i = 0; i < input.length; i += EMBED_BATCH) {
        const result = await openai.embeddings.create({
            model: config.embeddingModel,
            input: input.slice(i, i + EMBED_BATCH),
        });
        track(config.embeddingModel, result.usage);
        vectors.push(...result.data.map((d) => d.embedding));
    }
    return vectors;
}

const INDEXES = [["source", "keyword"], ["docId", "keyword"], ["postId", "integer"], ["lang", "keyword"], ["pageId", "keyword"]];
const indexed = new Set();

async function ensureIndexes(collection) {
    if (indexed.has(collection)) return;
    const info = await qdrant.getCollection(collection);
    const existing = info.payload_schema || {};
    for (const [field, schema] of INDEXES) {
        if (!existing[field]) {
            await qdrant.createPayloadIndex(collection, { field_name: field, field_schema: schema, wait: true });
        }
    }
    indexed.add(collection);
}

export async function ensureCollection(collection) {
    const { exists } = await qdrant.collectionExists(collection);
    if (!exists) {
        await qdrant.createCollection(collection, {
            vectors: { size: config.vectorSize, distance: "Cosine" },
        });
    }
    await ensureIndexes(collection);
}

export async function dropCollection(collection) {
    const { exists } = await qdrant.collectionExists(collection);
    if (exists) await qdrant.deleteCollection(collection);
    indexed.delete(collection);
}

export async function deleteWhere(collection, conditions) {
    const entries = Object.entries(conditions);
    if (entries.length === 0) {
        throw new Error("deleteWhere needs at least one condition");
    }
    const { exists } = await qdrant.collectionExists(collection);
    if (!exists) return;
    await ensureIndexes(collection);
    await qdrant.delete(collection, {
        wait: true,
        filter: { must: entries.map(([key, value]) => ({ key, match: { value } })) },
    });
}

export async function replaceChunks(collection, conditions, chunks) {
    await ensureCollection(collection);
    const vectors = chunks.length ? await embed(chunks.map((c) => c.embedText || c.text)) : [];
    const points = chunks.map((c, i) => ({
        id: crypto.randomUUID(),
        vector: vectors[i],
        payload: { ...c.payload, text: c.text },
    }));
    await deleteWhere(collection, conditions);
    for (let i = 0; i < points.length; i += UPSERT_BATCH) {
        await qdrant.upsert(collection, { wait: true, points: points.slice(i, i + UPSERT_BATCH) });
    }
    return points.length;
}

export async function countPoints(collection) {
    const { exists } = await qdrant.collectionExists(collection);
    if (!exists) return 0;
    const { count } = await qdrant.count(collection, { exact: true });
    return count;
}

export async function search(collection, vector, limit, filter) {
    const { exists } = await qdrant.collectionExists(collection);
    if (!exists) return [];
    const result = await qdrant.query(collection, { query: vector, limit, filter, with_payload: true });
    return result.points;
}

export async function deleteLegacyChunks(collection) {
    const { exists } = await qdrant.collectionExists(collection);
    if (!exists) return;
    await ensureIndexes(collection);
    await qdrant.delete(collection, {
        wait: true,
        filter: { must: [{ is_empty: { key: "source" } }] },
    });
}
